import type { Caller } from './dispatch.ts';
import { callApi } from './dispatch.ts';
import { HttpError } from '../http/core.ts';
import { loadFile } from '../files/service.ts';
import { zonedToUtc, localParts } from '../util/tz.ts';
import { todayLocal } from '../util/dates.ts';

/**
 * Outils MCP exposés à Claude (claude.ai / Claude Desktop).
 * Les descriptions sont lues par le modèle : elles portent les règles de l'utilisateur.
 */

type Json = Record<string, unknown>;
export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (c: Caller, args: Json) => Promise<unknown | { content: ToolContent[] }>;
}

/** Taille max d'une pièce jointe renvoyée à Claude (base64 ≈ +33 %). */
export const MAX_FILE_FOR_CLAUDE = 3.5 * 1024 * 1024;

// ------------------------------------------------------------------ helpers
const str = (description: string, extra: Json = {}) => ({ type: 'string', description, ...extra });
const int = (description: string, extra: Json = {}) => ({ type: 'integer', description, ...extra });
const num = (description: string, extra: Json = {}) => ({ type: 'number', description, ...extra });
const date = (description: string) => ({ type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description });
const obj = (properties: Json, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

function bad(msg: string): never {
  throw new HttpError(400, 'bad_request', msg);
}

/** CHF (nombre ou texte « 12.50 » / « 12,50 ») → centimes, sans erreur d'arrondi. */
export function toCents(v: unknown, field: string, allowNegative = false): number {
  const s = typeof v === 'number' ? v.toFixed(2) : typeof v === 'string' ? v.trim().replace(',', '.').replace(/[’'\s]/g, '') : '';
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) bad(`${field} : montant en CHF attendu (ex. 12.50)`);
  const neg = s.startsWith('-');
  const [i, f = ''] = s.replace('-', '').split('.');
  const cents = Number(i) * 100 + Number((f + '00').slice(0, 2));
  if (neg && !allowNegative) bad(`${field} : montant positif attendu`);
  if (cents > 1_000_000_000) bad(`${field} : montant trop élevé`);
  return neg ? -cents : cents;
}

const chf = (c: unknown) => (typeof c === 'number' ? Math.round(c) / 100 : c);

/** Retire les champs nuls/vides et convertit les *_cents en CHF pour des réponses compactes. */
function compact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(compact);
  if (v && typeof v === 'object') {
    const out: Json = {};
    for (const [k, val] of Object.entries(v)) {
      if (val === null || val === undefined || val === '') continue;
      if (['created_at', 'updated_at', 'position', 'archived', 'locked'].includes(k)) continue;
      if (k.endsWith('_cents')) out[`${k.slice(0, -6)}_chf`] = chf(val);
      else out[k] = compact(val);
    }
    return out;
  }
  return v;
}

interface Envelope { id: number; name: string; kind: string; expense_account_id: number | null }
interface Account { id: number; code: string; name: string; type: string }

async function envelopes(c: Caller): Promise<Envelope[]> {
  return (await callApi<{ items: Envelope[] }>(c, 'GET', '/api/envelopes?limit=500&archived=false')).items;
}
async function accounts(c: Caller): Promise<Account[]> {
  return (await callApi<{ items: Account[] }>(c, 'GET', '/api/accounts?limit=500&archived=false')).items;
}

interface TaskCategory { id: number; key: string; label: string; archived: number }
async function taskCategories(c: Caller): Promise<TaskCategory[]> {
  return (await callApi<{ items: TaskCategory[] }>(c, 'GET', '/api/task-categories?limit=200&archived=false')).items;
}

const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/** Catégorie donnée par clé (« lessive ») ou libellé (« Lessive ») → clé. */
async function categoryKeyOf(c: Caller, v: unknown): Promise<string | undefined> {
  if (v === undefined || v === null || v === '') return undefined;
  const list = await taskCategories(c);
  const k = list.find((x) => x.key === String(v) || norm(x.label) === norm(String(v)));
  if (!k) bad(`Catégorie inconnue « ${String(v)} ». Disponibles : ${list.map((x) => x.key).join(', ')} (save_task_category pour en créer une, avec l’accord de l’utilisateur)`);
  return k.key;
}

async function envelopeId(c: Caller, v: unknown): Promise<number | null> {
  if (v === undefined || v === null || v === '') return null;
  const list = await envelopes(c);
  const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  const e = typeof v === 'number' ? list.find((x) => x.id === v) : list.find((x) => norm(x.name) === norm(String(v)));
  if (!e) bad(`Enveloppe inconnue « ${String(v)} ». Disponibles : ${list.map((x) => x.name).join(', ')}`);
  return e.id;
}

async function accountId(c: Caller, code: unknown): Promise<number> {
  const list = await accounts(c);
  const a = list.find((x) => x.code === String(code));
  if (!a) bad(`Compte inconnu « ${String(code)} ». Utilisez list_reference_data.`);
  return a.id;
}

/** Écriture visée : entry_id, ou l'écriture d'un mouvement bancaire comptabilisé (bank_transaction_id). */
async function entryOf(c: Caller, a: Json): Promise<number> {
  if (a.entry_id) return Number(a.entry_id);
  if (!a.bank_transaction_id) bad('entry_id ou bank_transaction_id obligatoire');
  const t = await callApi<{ entry_id: number | null; status: string }>(c, 'GET', `/api/bank-transactions/${Number(a.bank_transaction_id)}`);
  if (!t.entry_id) bad(`Mouvement #${Number(a.bank_transaction_id)} pas encore comptabilisé (statut ${t.status}) : utilise book_transaction`);
  return t.entry_id;
}

/** Badge repas visé : par son nom, sinon le seul badge actif. */
async function walletOf(c: Caller, name: unknown): Promise<Json & { id: number; buttons: Json[] }> {
  const list = (await callApi<{ items: (Json & { id: number; buttons: Json[] })[] }>(c, 'GET', '/api/wallets')).items;
  if (!list.length) bad('Aucun badge configuré');
  if (name !== undefined && name !== null && name !== '') {
    const w = list.find((x) => norm(String(x.name)) === norm(String(name)));
    if (!w) bad(`Badge inconnu « ${String(name)} ». Disponibles : ${list.map((x) => x.name).join(', ')}`);
    return w;
  }
  if (list.length > 1) bad(`Plusieurs badges : précise wallet (${list.map((x) => x.name).join(', ')})`);
  return list[0]!;
}

function pick(args: Json, keys: string[]): Json {
  const out: Json = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out;
}

/** Écritures hors banque : aperçu d'abord, écriture seulement après l'accord de l'utilisateur */
const CONFIRM = 'CONFIRMATION OBLIGATOIRE : appelle d’abord sans confirmed (aperçu, rien n’est écrit), montre l’aperçu à l’utilisateur (date, comptes, montants), et ne rappelle avec confirmed=true qu’après son accord explicite. Jamais sur une supposition.';
function confirmNote(r: Json): Json {
  return r.dry_run ? { ...r, note: 'APERÇU — rien n’a été écrit. Montre-le à l’utilisateur et attends son accord avant de rappeler avec confirmed=true.' } : r;
}

const DOC_KINDS = ['invoice', 'letter', 'receipt', 'vote', 'contract', 'tax', 'other'];

// ------------------------------------------------------------------ créneaux
const tz = () => process.env.TZ || 'Europe/Zurich';
const WEEKDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const TIME = { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' };

interface AvailabilityRow {
  id: number; label: string | null; weekday: number | null; on_date: string | null; until_on: string | null;
  start_time: string; end_time: string; kind: 'available' | 'unavailable';
}
interface BlockRow { id: number; task_id: number; start_at: string; end_at: string; locked: number; title?: string }

function describeAvailability(a: AvailabilityRow): Json {
  const allDay = a.start_time === '00:00' && a.end_time === '23:59';
  return compact({
    id: a.id,
    type: a.kind === 'unavailable' ? 'indisponible' : 'disponible',
    quand: a.weekday !== null ? `chaque ${WEEKDAYS[a.weekday]}` : a.until_on ? `du ${a.on_date} au ${a.until_on}` : a.on_date,
    horaire: allDay ? 'toute la journée' : `${a.start_time}–${a.end_time}`,
    label: a.label,
  }) as Json;
}

/** Heure locale lisible d'un horodatage UTC (« 2026-12-27 09:00 »). */
function local(iso: string): string {
  const p = localParts(Date.parse(iso), tz());
  return `${p.date} ${p.time}`;
}

/** Relance le planificateur et renvoie un résumé (les blocs verrouillés ne bougent pas). */
async function replan(c: Caller): Promise<Json> {
  const r = await callApi<{ blocks: { title: string; start_at: string; end_at: string }[]; unscheduled: { title: string; remaining_minutes: number }[]; free_minutes_left: number }>(
    c, 'POST', '/api/schedule/plan', {},
  );
  return compact({
    blocs_planifies: r.blocks.length,
    prochains: r.blocks.slice(0, 8).map((b) => `${local(b.start_at)}–${local(b.end_at).slice(11)} ${b.title}`),
    non_planifie: r.unscheduled.map((u) => `${u.title} (reste ${u.remaining_minutes} min)`),
    minutes_libres_restantes: r.free_minutes_left,
  }) as Json;
}

// ------------------------------------------------------------------ outils
export const TOOLS: ToolDef[] = [
  {
    name: 'get_overview',
    title: 'Vue d’ensemble',
    description: 'Tableau de bord TDApp : tâches en retard et à venir, documents à trier, questions ouvertes, mouvements bancaires à traiter, jokers du mois, soldes et enveloppes à alimenter. Point de départ conseillé.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c) => compact(await callApi(c, 'GET', '/api/dashboard')),
  },
  {
    name: 'list_reference_data',
    title: 'Comptes, enveloppes et catégories',
    description: 'Plan comptable (codes de comptes), enveloppes budgétaires et catégories de tâches. À consulter avant de comptabiliser une dépense, de ventiler un ticket, de créer une enveloppe ou de classer une tâche.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c) => ({
      accounts: (await accounts(c)).map((a) => ({ code: a.code, name: a.name, type: a.type })),
      envelopes: (await envelopes(c)).map((e) => ({ id: e.id, name: e.name, kind: e.kind })),
      task_categories: (await taskCategories(c)).map((k) => ({ key: k.key, label: k.label })),
    }),
  },
  // ------------------------------------------------ Documents
  {
    name: 'list_documents',
    title: 'Lister les documents',
    description: 'Documents (factures, courriers, tickets, votations…). Par défaut ceux « À trier » (status=inbox), typiquement des photos envoyées depuis l’iPhone qui attendent d’être lues. has_file=true signifie qu’une image/PDF est consultable avec view_document_file.',
    inputSchema: obj({
      status: str('inbox (à trier, défaut) | todo | done | archived | all', { enum: ['inbox', 'todo', 'done', 'archived', 'all'] }),
      kind: str('Type', { enum: DOC_KINDS }),
      query: str('Recherche texte (titre, émetteur, référence)'),
      limit: int('Nombre max (défaut 30)', { minimum: 1, maximum: 200 }),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const p = new URLSearchParams({ limit: String(a.limit ?? 30), sort: '-created_at' });
      if ((a.status ?? 'inbox') !== 'all') p.set('status', String(a.status ?? 'inbox'));
      if (a.kind) p.set('kind', String(a.kind));
      if (a.query) p.set('q', String(a.query));
      const r = await callApi<{ items: Json[]; total: number }>(c, 'GET', `/api/documents?${p}`);
      return { total: r.total, documents: r.items.map((d) => compact({ ...d, has_file: d.file_id !== null })) };
    },
  },
  {
    name: 'view_document_file',
    title: 'Voir la pièce jointe',
    description: 'Renvoie l’image (ou le PDF) d’un document pour que tu la lises : émetteur, montant, échéance, référence QR (27 chiffres) ou IBAN, détail d’un ticket. Ensuite, enregistre ce que tu as lu avec save_document (et save_task / plan_payment / add_receipt selon le cas). Si un élément est illisible ou ambigu, demande à l’utilisateur plutôt que de deviner.',
    inputSchema: obj({ document_id: int('Identifiant du document') }, ['document_id']),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const doc = await callApi<Json>(c, 'GET', `/api/documents/${Number(a.document_id)}`);
      if (!doc.file_id) bad('Ce document n’a pas de pièce jointe');
      const f = loadFile(c.db, c.config, Number(doc.file_id));
      if (f.data.length > MAX_FILE_FOR_CLAUDE) bad(`Fichier trop volumineux pour être transmis (${(f.data.length / 1048576).toFixed(1)} Mo > 3,5 Mo). Demande à l’utilisateur de l’ouvrir dans TDApp ou de renvoyer une photo plus légère.`);
      if (f.mime === 'image/heic') bad('Photo au format HEIC (non lisible) : demande à l’utilisateur de la renvoyer en JPEG (le Raccourci iPhone convertit automatiquement).');
      const meta: ToolContent = { type: 'text', text: JSON.stringify(compact({ document: { ...doc, file_id: undefined }, file: { mime: f.mime, size: f.data.length } })) };
      if (f.mime === 'application/pdf') {
        return { content: [meta, { type: 'resource', resource: { uri: `tdapp://documents/${doc.id}/file`, mimeType: f.mime, blob: f.data.toString('base64') } }] };
      }
      return { content: [meta, { type: 'image', data: f.data.toString('base64'), mimeType: f.mime }] };
    },
  },
  {
    name: 'save_document',
    title: 'Créer / compléter un document',
    description: 'Crée un document (sans id) ou met à jour un document existant (avec id), p. ex. après lecture d’une photo. Montants en CHF. Passe le status à « todo » quand le document est lu mais qu’une action reste à faire, « done » quand c’est réglé. Pour une facture : renseigne due_on, amount_chf et reference (QR), puis propose plan_payment et/ou save_task.',
    inputSchema: obj({
      id: int('Document existant à mettre à jour'),
      kind: str('Type', { enum: DOC_KINDS }),
      title: str('Titre court, ex. « Facture Swisscom décembre »'),
      issuer: str('Émetteur'),
      received_on: date('Date de réception'),
      due_on: date('Échéance'),
      amount_chf: num('Montant en CHF'),
      currency: str('Devise ISO (défaut CHF)'),
      reference: str('Référence de paiement (QR 27 chiffres, SCOR…) ou n° de facture'),
      status: str('inbox | todo | done | archived', { enum: ['inbox', 'todo', 'done', 'archived'] }),
      notes: str('Notes'),
      extracted: { type: 'object', description: 'Données brutes extraites (libre)' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const body = pick(a, ['kind', 'title', 'issuer', 'received_on', 'due_on', 'currency', 'reference', 'status', 'notes', 'extracted']);
      if (a.amount_chf !== undefined) body.amount_cents = toCents(a.amount_chf, 'amount_chf');
      if (a.id) return compact(await callApi(c, 'PATCH', `/api/documents/${Number(a.id)}`, body));
      if (!body.kind || !body.title) bad('kind et title sont obligatoires pour créer un document');
      return compact(await callApi(c, 'POST', '/api/documents', body));
    },
  },
  // ------------------------------------------------ Tâches & agenda
  {
    name: 'list_tasks',
    title: 'Lister les tâches',
    description: 'Tâches, par catégorie (admin, rangement, finance, lessive, courses… : voir list_reference_data). Par défaut les tâches ouvertes, triées par échéance.',
    inputSchema: obj({
      status: str('todo,in_progress (défaut) | done | all'),
      category: str('Clé ou libellé de catégorie (ex. courses)'),
      project_id: int('Étapes d’un projet'),
      due_before: date('Échéance au plus tard'),
      query: str('Recherche texte'),
      limit: int('Nombre max (défaut 50)', { minimum: 1, maximum: 300 }),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const p = new URLSearchParams({ limit: String(a.limit ?? 50), sort: 'due_on' });
      const st = String(a.status ?? 'todo,in_progress');
      if (st !== 'all') p.set('status', st);
      const cat = await categoryKeyOf(c, a.category);
      if (cat) p.set('category', cat);
      if (a.project_id) { p.set('project_id', String(Number(a.project_id))); p.set('sort', 'position'); }
      if (a.due_before) p.set('to', String(a.due_before));
      if (a.query) p.set('q', String(a.query));
      const r = await callApi<{ items: Json[]; total: number }>(c, 'GET', `/api/tasks?${p}`);
      return { total: r.total, tasks: compact(r.items) };
    },
  },
  {
    name: 'save_task',
    title: 'Créer / modifier une tâche',
    description: 'Crée une tâche (sans id) ou la modifie (avec id ; status=done pour la terminer). Pour un rappel, renseigne remind_at (ISO 8601 avec fuseau, ex. 2027-01-10T09:00:00+01:00) : l’utilisateur reçoit une notification. estimate_minutes permet au planificateur de placer les tâches de catégorie « rangement » dans ses créneaux. Catégorie : une existante (list_reference_data) ; si aucune ne convient, propose d’en créer une avec save_task_category.',
    inputSchema: obj({
      id: int('Tâche existante'),
      title: str('Titre'),
      description: str('Détails'),
      category: str('Clé ou libellé de catégorie (défaut admin)'),
      status: str('todo | in_progress | done | cancelled', { enum: ['todo', 'in_progress', 'done', 'cancelled'] }),
      priority: int('1 urgent … 4 bas', { minimum: 1, maximum: 4 }),
      due_on: date('Échéance'),
      remind_at: str('Rappel (date-heure ISO 8601 avec fuseau)'),
      estimate_minutes: int('Durée estimée en minutes', { minimum: 1, maximum: 1440 }),
      project_id: int('Projet (rangement)'),
      parent_id: int('Tâche parente (sous-tâche)'),
      document_id: int('Document lié'),
      recurrence: str('weekly | monthly | quarterly | yearly', { enum: ['weekly', 'monthly', 'quarterly', 'yearly'] }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const body = pick(a, ['title', 'description', 'status', 'priority', 'due_on', 'remind_at', 'estimate_minutes', 'project_id', 'parent_id', 'document_id', 'recurrence']);
      const cat = await categoryKeyOf(c, a.category);
      if (cat) body.category = cat;
      if (a.id) return compact(await callApi(c, 'PATCH', `/api/tasks/${Number(a.id)}`, body));
      if (!body.title) bad('title obligatoire');
      return compact(await callApi(c, 'POST', '/api/tasks', body));
    },
  },
  {
    name: 'get_agenda',
    title: 'Agenda de rangement',
    description: 'Blocs planifiés (tâches placées dans les disponibilités), en heure locale, avec leur id et s’ils sont verrouillés. Avec replan=true, recalcule d’abord la planification sur `days` jours (les blocs verrouillés ne bougent pas). Pour engager l’utilisateur sur un bloc : pin_block.',
    inputSchema: obj({ from: date('Début (défaut aujourd’hui)'), to: date('Fin'), replan: { type: 'boolean' }, days: int('Horizon de replanification', { minimum: 1, maximum: 60 }) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (c, a) => {
      let plan: unknown;
      if (a.replan) plan = compact(await callApi(c, 'POST', '/api/schedule/plan', a.days ? { days: a.days } : {}));
      const p = new URLSearchParams();
      if (a.from) p.set('from', String(a.from));
      if (a.to) p.set('to', String(a.to));
      const blocks = await callApi<(BlockRow & { title: string; project_title: string | null; area: string | null; status: string })[]>(c, 'GET', `/api/schedule?${p}`);
      // Heures locales (Suisse) et verrouillage explicites : c'est ce que pin_block manipule
      const agenda = blocks.map((b) => compact({
        id: b.id, task_id: b.task_id, debut: local(b.start_at), fin: local(b.end_at).slice(11), titre: b.title,
        projet: b.project_title, lieu: b.area, statut: b.status, verrouille: b.locked === 1,
      }));
      return { ...(plan ? { plan } : {}), agenda };
    },
  },
  {
    name: 'list_availability',
    title: 'Créneaux de disponibilité',
    description: 'Créneaux où l’utilisateur peut ranger (récurrents chaque semaine ou ponctuels) et ses indisponibilités (vacances, rendez-vous), qui retirent du temps aux créneaux. Les ponctuels passés sont omis.',
    inputSchema: obj({ include_past: { type: 'boolean', description: 'Inclure les créneaux ponctuels passés' } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const today = todayLocal(tz());
      const all = (await callApi<{ items: AvailabilityRow[] }>(c, 'GET', '/api/availability?limit=500&sort=on_date')).items;
      const keep = all.filter((x) => a.include_past || x.on_date === null || (x.until_on ?? x.on_date) >= today);
      const order = (x: AvailabilityRow) => (x.weekday !== null ? `0${(x.weekday + 6) % 7}${x.start_time}` : `1${x.on_date}${x.start_time}`);
      keep.sort((x, y) => order(x).localeCompare(order(y)));
      return {
        recurrents: keep.filter((x) => x.weekday !== null).map(describeAvailability),
        ponctuels: keep.filter((x) => x.weekday === null).map(describeAvailability),
      };
    },
  },
  {
    name: 'save_availability',
    title: 'Créer / modifier un créneau',
    description: 'Ajoute (sans id) ou modifie (avec id) un créneau : soit récurrent (weekday, ex. « chaque mercredi 19:00–20:30 »), soit ponctuel (date, et until pour plusieurs jours). kind=unavailable pour une indisponibilité (« samedi 28 je ne suis pas là », vacances du 24 au 31 avec all_day=true) : elle retire ce temps aux créneaux récurrents. Heures locales (Suisse). Ne modifie les créneaux que si l’utilisateur le demande. Replanifie ensuite automatiquement (replan=false pour l’éviter).',
    inputSchema: obj({
      id: int('Créneau existant'),
      kind: str('available (défaut) | unavailable', { enum: ['available', 'unavailable'] }),
      weekday: str('Jour récurrent', { enum: WEEKDAYS }),
      date: date('Date (ponctuel)'),
      until: date('Dernier jour d’une plage ponctuelle (inclus)'),
      start_time: { ...TIME, description: 'Début HH:MM' },
      end_time: { ...TIME, description: 'Fin HH:MM' },
      all_day: { type: 'boolean', description: 'Journée entière (au lieu de start_time/end_time)' },
      label: str('Libellé (ex. « Vacances », « Soirée »)'),
      replan: { type: 'boolean', description: 'Replanifier ensuite (défaut true)' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      if (a.weekday !== undefined && a.date !== undefined) bad('weekday (récurrent) OU date (ponctuel), pas les deux');
      const body: Json = pick(a, ['kind', 'label']);
      if (a.weekday !== undefined) {
        const wd = WEEKDAYS.indexOf(String(a.weekday).toLowerCase());
        if (wd < 0) bad(`weekday : ${WEEKDAYS.join(', ')}`);
        Object.assign(body, { weekday: wd, on_date: null, until_on: null });
      }
      if (a.date !== undefined) Object.assign(body, { on_date: a.date, weekday: null });
      if (a.until !== undefined) body.until_on = a.until;
      if (a.all_day) Object.assign(body, { start_time: '00:00', end_time: '23:59' });
      else Object.assign(body, pick(a, ['start_time', 'end_time']));
      let row: AvailabilityRow;
      if (a.id) row = await callApi<AvailabilityRow>(c, 'PATCH', `/api/availability/${Number(a.id)}`, body);
      else {
        if (body.weekday === undefined && body.on_date === undefined) bad('weekday ou date obligatoire');
        if (!body.start_time || !body.end_time) bad('start_time et end_time (ou all_day) obligatoires');
        row = await callApi<AvailabilityRow>(c, 'POST', '/api/availability', { kind: 'available', ...body });
      }
      return { creneau: describeAvailability(row), ...(a.replan === false ? {} : { planning: await replan(c) }) };
    },
  },
  {
    name: 'delete_availability',
    title: 'Supprimer un créneau',
    description: 'Supprime un créneau ou une indisponibilité (id via list_availability), puis replanifie (replan=false pour l’éviter). Uniquement à la demande de l’utilisateur.',
    inputSchema: obj({ id: int('Créneau'), replan: { type: 'boolean', description: 'Replanifier ensuite (défaut true)' } }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => {
      await callApi(c, 'DELETE', `/api/availability/${Number(a.id)}`);
      return { supprime: Number(a.id), ...(a.replan === false ? {} : { planning: await replan(c) }) };
    },
  },
  {
    name: 'pin_block',
    title: 'Verrouiller / déplacer un créneau planifié',
    description: 'Engage l’utilisateur sur un moment précis : un bloc verrouillé n’est plus jamais déplacé par le planificateur. '
      + '• block_id seul : verrouille le bloc tel qu’il est planifié (get_agenda donne les id). '
      + '• block_id + date/time : le déplace (durée conservée, ou minutes) et le verrouille. '
      + '• task_id + date + time : réserve un bloc verrouillé pour cette tâche (durée = minutes, sinon l’estimation de la tâche), même hors des disponibilités. '
      + '• locked=false : le libère (le planificateur pourra le replacer). '
      + 'Heures locales (Suisse). Replanifie ensuite le reste autour (replan=false pour l’éviter).',
    inputSchema: obj({
      block_id: int('Bloc planifié (get_agenda)'),
      task_id: int('Tâche à placer (si pas de block_id)'),
      date: date('Jour'),
      time: { ...TIME, description: 'Heure de début HH:MM' },
      minutes: int('Durée en minutes', { minimum: 5, maximum: 720 }),
      locked: { type: 'boolean', description: 'true (défaut) = verrouiller ; false = libérer' },
      replan: { type: 'boolean', description: 'Replanifier ensuite (défaut true)' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const locked = a.locked !== false;
      let block: BlockRow;
      let start: number | null = null;
      let minutes = a.minutes === undefined ? null : Number(a.minutes);
      if (a.block_id) {
        block = await callApi<BlockRow>(c, 'GET', `/api/schedule-blocks/${Number(a.block_id)}`);
        const cur = localParts(Date.parse(block.start_at), tz());
        if (a.date !== undefined || a.time !== undefined) start = zonedToUtc(String(a.date ?? cur.date), String(a.time ?? cur.time), tz());
        minutes ??= Math.round((Date.parse(block.end_at) - Date.parse(block.start_at)) / 60_000);
      } else {
        if (!a.task_id) bad('block_id ou task_id obligatoire');
        if (a.date === undefined || a.time === undefined) bad('date et time obligatoires pour placer une tâche');
        if (!locked) bad('Un nouveau bloc est forcément verrouillé');
        const task = await callApi<{ estimate_minutes: number | null; title: string }>(c, 'GET', `/api/tasks/${Number(a.task_id)}`);
        minutes ??= task.estimate_minutes;
        if (!minutes) bad('minutes obligatoire (la tâche n’a pas d’estimation)');
        start = zonedToUtc(String(a.date), String(a.time), tz());
      }
      if (start !== null && start < Date.now() - 60_000) bad('Ce moment est déjà passé');

      const warnings: string[] = [];
      if (start !== null) {
        const end = start + minutes! * 60_000;
        const day = localParts(start, tz()).date;
        const others = await callApi<BlockRow[]>(c, 'GET', `/api/schedule?from=${day}&to=${day}`);
        for (const o of others) {
          if (o.id === Number(a.block_id) || !o.locked) continue;
          if (Date.parse(o.start_at) < end && Date.parse(o.end_at) > start) warnings.push(`Chevauche le bloc verrouillé « ${o.title} » (${local(o.start_at)}–${local(o.end_at).slice(11)})`);
        }
        const span = { start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString(), locked };
        block = a.block_id
          ? await callApi<BlockRow>(c, 'PATCH', `/api/schedule-blocks/${Number(a.block_id)}`, span)
          : await callApi<BlockRow>(c, 'POST', '/api/schedule-blocks', { task_id: Number(a.task_id), ...span });
      } else {
        block = await callApi<BlockRow>(c, 'PATCH', `/api/schedule-blocks/${Number(a.block_id)}`, { locked });
      }
      return compact({
        bloc: { id: block.id, task_id: block.task_id, debut: local(block.start_at), fin: local(block.end_at), verrouille: Boolean(block.locked) },
        avertissements: warnings.length ? warnings : undefined,
        ...(a.replan === false ? {} : { planning: await replan(c) }),
      });
    },
  },
  {
    name: 'save_task_category',
    title: 'Créer / modifier une catégorie de tâches',
    description: 'Crée une catégorie de tâches (ex. « Lessive », « Courses », « Jardin ») ou en renomme / archive une (avec key). Vérifie d’abord list_reference_data pour ne pas créer de doublon, et ne crée une catégorie que si l’utilisateur le demande ou l’accepte.',
    inputSchema: obj({
      key: str('Catégorie existante à modifier (clé)'),
      label: str('Libellé affiché'),
      color: str('Couleur #RRGGBB', { pattern: '^#[0-9a-fA-F]{6}$' }),
      archived: { type: 'boolean', description: 'Archiver (masquée des choix, tâches conservées)' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const body = pick(a, ['label', 'color']);
      if (a.archived !== undefined) body.archived = Boolean(a.archived);
      if (a.key) {
        const all = (await callApi<{ items: TaskCategory[] }>(c, 'GET', '/api/task-categories?limit=200')).items;
        const k = all.find((x) => x.key === String(a.key));
        if (!k) bad(`Catégorie inconnue « ${String(a.key)} »`);
        return compact(await callApi(c, 'PATCH', `/api/task-categories/${k.id}`, body));
      }
      if (!body.label) bad('label obligatoire');
      return compact(await callApi(c, 'POST', '/api/task-categories', body));
    },
  },
  // ------------------------------------------------ Projets (rangement)
  {
    name: 'list_projects',
    title: 'Lister les projets',
    description: 'Projets (surtout de rangement : une pièce, un placard…) avec l’avancement de leurs étapes. Avec project_id, renvoie aussi les étapes dans l’ordre.',
    inputSchema: obj({
      status: str('active (défaut) | paused | done | archived | all'),
      kind: str('rangement | admin | autre', { enum: ['rangement', 'admin', 'autre'] }),
      project_id: int('Détail d’un projet (avec ses étapes)'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const steps = async (id: number) =>
        (await callApi<{ items: Json[] }>(c, 'GET', `/api/tasks?project_id=${id}&sort=position&limit=300`)).items;
      const progress = (list: Json[]) => {
        const open = list.filter((t) => t.status === 'todo' || t.status === 'in_progress');
        return {
          steps_done: list.filter((t) => t.status === 'done').length,
          steps_open: open.length,
          open_minutes: open.reduce((s, t) => s + (Number(t.estimate_minutes) || 0), 0),
        };
      };
      if (a.project_id) {
        const id = Number(a.project_id);
        const p = await callApi<Json>(c, 'GET', `/api/projects/${id}`);
        const list = await steps(id);
        return compact({ ...p, ...progress(list), steps: list.map((t) => pick(t, ['id', 'title', 'status', 'estimate_minutes', 'position', 'due_on'])) });
      }
      const q = new URLSearchParams({ limit: '200', sort: 'created_at' });
      const st = String(a.status ?? 'active');
      if (st !== 'all') q.set('status', st);
      if (a.kind) q.set('kind', String(a.kind));
      const projects = (await callApi<{ items: Json[] }>(c, 'GET', `/api/projects?${q}`)).items;
      const out = [];
      for (const p of projects) out.push(compact({ ...pick(p, ['id', 'title', 'kind', 'area', 'status']), ...progress(await steps(Number(p.id))) }));
      return { projects: out };
    },
  },
  {
    name: 'save_project',
    title: 'Créer / modifier un projet',
    description: 'Crée un projet (sans id), p. ex. un rangement de pièce, ou modifie un projet existant (avec id ; status=done pour le clore). `steps` ajoute des étapes dans l’ordre, à la suite des étapes existantes : des petits modules de 15–45 min avec une estimation, que le planificateur placera dans les créneaux de rangement (get_agenda replan=true ensuite). Propose le découpage à l’utilisateur avant de le créer.',
    inputSchema: obj({
      id: int('Projet existant'),
      title: str('Titre (ex. « Ranger le garage »)'),
      kind: str('rangement (défaut) | admin | autre', { enum: ['rangement', 'admin', 'autre'] }),
      area: str('Pièce / lieu'),
      description: str('Détails'),
      status: str('active | paused | done | archived', { enum: ['active', 'paused', 'done', 'archived'] }),
      steps: {
        type: 'array',
        description: 'Étapes à ajouter, dans l’ordre',
        maxItems: 50,
        items: obj({
          title: str('Étape'),
          estimate_minutes: int('Durée estimée (min)', { minimum: 1, maximum: 1440 }),
          description: str('Détails'),
        }, ['title']),
      },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      // Étapes validées avant toute écriture : pas de projet à moitié créé
      const steps = Array.isArray(a.steps) ? (a.steps as Json[]) : [];
      if (steps.length > 50) bad('50 étapes maximum par appel');
      for (const [i, s] of steps.entries()) {
        if (typeof s?.title !== 'string' || !s.title.trim() || s.title.length > 200) bad(`steps[${i}].title : texte de 1 à 200 caractères attendu`);
        if (s.estimate_minutes !== undefined && !(Number.isInteger(s.estimate_minutes) && Number(s.estimate_minutes) >= 1 && Number(s.estimate_minutes) <= 1440)) {
          bad(`steps[${i}].estimate_minutes : entier de 1 à 1440 attendu`);
        }
      }
      const body = pick(a, ['title', 'kind', 'area', 'description', 'status']);
      let project: Json;
      if (a.id) project = await callApi<Json>(c, 'PATCH', `/api/projects/${Number(a.id)}`, body);
      else {
        if (!body.title) bad('title obligatoire');
        project = await callApi<Json>(c, 'POST', '/api/projects', { kind: 'rangement', ...body });
      }
      const id = Number(project.id);
      const existing = (await callApi<{ items: Json[] }>(c, 'GET', `/api/tasks?project_id=${id}&sort=-position&limit=1`)).items;
      let position = existing.length ? Number(existing[0]!.position) + 1 : 0;
      const category = project.kind === 'admin' ? 'admin' : project.kind === 'autre' ? 'autre' : 'rangement';
      const created: Json[] = [];
      for (const s of steps) {
        const t = await callApi<Json>(c, 'POST', '/api/tasks', {
          title: String(s.title).trim(), category, project_id: id, position: position++, priority: 3,
          ...(s.estimate_minutes !== undefined ? { estimate_minutes: s.estimate_minutes } : {}),
          ...(s.description ? { description: s.description } : {}),
        });
        created.push(pick(t, ['id', 'title', 'estimate_minutes', 'position']));
      }
      return compact({ project: pick(project, ['id', 'title', 'kind', 'area', 'status']), steps_added: created });
    },
  },
  // ------------------------------------------------ Finances
  {
    name: 'plan_payment',
    title: 'Planifier un paiement',
    description: 'Ajoute un paiement planifié (facture à payer, prime, loyer…), rattaché à une enveloppe : il entre dans le suivi de l’enveloppe (dépassement prévu, solde de réserve) et sera rapproché automatiquement quand le débit apparaîtra au relevé.',
    inputSchema: obj({
      title: str('Libellé'),
      amount_chf: num('Montant CHF'),
      due_on: date('Échéance'),
      envelope: str('Nom de l’enveloppe (voir list_reference_data)'),
      recurrence: str('monthly | quarterly | yearly', { enum: ['monthly', 'quarterly', 'yearly'] }),
      document_id: int('Facture liée'),
    }, ['title', 'amount_chf', 'due_on']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => compact(await callApi(c, 'POST', '/api/planned-payments', {
      ...pick(a, ['title', 'due_on', 'recurrence', 'document_id']),
      amount_cents: toCents(a.amount_chf, 'amount_chf'),
      envelope_id: await envelopeId(c, a.envelope),
    })),
  },
  {
    name: 'get_envelopes',
    title: 'Enveloppes du mois',
    description: 'Budgets du mois. Dépenses et factures (mode budget) : plafond mensuel sans report, dépensé, reste (available, négatif = dépassement), state ok / warn (≥ 90 % ou dépassement prévu avec les paiements planifiés) / over. Épargne et réserve (mode saving) : approvisionnées à la main (pas d’ordre permanent), available = solde reporté de mois en mois, to_fund = apport mensuel prévu encore à faire. Totaux : reste à dépenser, réserves, argent libre, patrimoine net (net_worth : tous les actifs, titres compris, moins les dettes ; other_assets = actifs hors banque comme des actions bloquées, jamais comptés dans l’argent libre ; holdings = avoirs et dettes par compte, groupe bank / other / liability), jokers. Avec envelope : liste des dépenses de cette enveloppe pour le mois (date, libellé, montant).',
    inputSchema: obj({
      month: str('AAAA-MM (défaut mois courant)', { pattern: '^\\d{4}-\\d{2}$' }),
      envelope: str('Nom (ou id) d’une enveloppe pour le détail de ses dépenses'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const q = a.month ? `?${new URLSearchParams({ month: String(a.month) })}` : '';
      if (a.envelope !== undefined && a.envelope !== '') {
        const id = await envelopeId(c, a.envelope);
        return compact(await callApi(c, 'GET', `/api/finance/envelopes/${id}/movements${q}`));
      }
      return compact(await callApi(c, 'GET', `/api/finance/envelopes${q}`));
    },
  },
  {
    name: 'save_envelope',
    title: 'Créer / modifier une enveloppe',
    description: 'Crée une enveloppe budgétaire (sans id) ou modifie une existante (avec id : montant mensuel, objectif, archivage). Vérifie d’abord list_reference_data pour éviter un doublon ; ne crée ou ne modifie une enveloppe que si l’utilisateur le demande ou l’a confirmé (son budget en dépend). kind : spending = dépenses courantes (courses, loisirs), bill = factures récurrentes, reserve = imprévus/réserve, savings = épargne avec objectif.',
    inputSchema: obj({
      id: int('Enveloppe existante'),
      name: str('Nom (ex. « Vacances »)'),
      kind: str('spending | bill | reserve | savings', { enum: ['spending', 'bill', 'reserve', 'savings'] }),
      monthly_chf: num('Montant mensuel CHF : plafond du mois (dépenses, factures) ou apport prévu chaque mois (épargne, réserve, approvisionnée à la main)'),
      target_chf: num('Objectif CHF (réserve/épargne)'),
      expense_account: str('Code du compte de charge par défaut (voir list_reference_data)'),
      archived: { type: 'boolean', description: 'Archiver l’enveloppe' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const body = pick(a, ['name', 'kind']);
      if (a.monthly_chf !== undefined) body.monthly_cents = toCents(a.monthly_chf, 'monthly_chf');
      if (a.target_chf !== undefined) body.target_cents = a.target_chf === null ? null : toCents(a.target_chf, 'target_chf');
      if (a.expense_account !== undefined) body.expense_account_id = await accountId(c, a.expense_account);
      if (a.archived !== undefined) body.archived = Boolean(a.archived);
      if (a.id) return compact(await callApi(c, 'PATCH', `/api/envelopes/${Number(a.id)}`, body));
      if (!body.name || !body.kind) bad('name et kind obligatoires');
      return compact(await callApi(c, 'POST', '/api/envelopes', body));
    },
  },
  {
    name: 'list_transactions_to_process',
    title: 'Mouvements bancaires à traiter',
    description: 'Débits/crédits importés du relevé qui attendent un ticket (needs_receipt) ou une précision (needs_info), avec la suggestion éventuelle (compte/enveloppe déjà utilisés pour ce commerçant). Une suggestion n’est PAS une certitude : fais-la confirmer par l’utilisateur. Épargne par arrondi : si net_purchase_chf est présent, c’est le montant réel de l’achat (à comparer au ticket et à ventiler) ; l’arrondi (roundup_saved_chf) part automatiquement en épargne.',
    inputSchema: obj({
      status: str('needs_receipt,needs_info,unmatched (défaut) | joker | matched | all'),
      query: str('Recherche (commerçant, libellé)'),
      limit: int('Nombre max (défaut 40)', { minimum: 1, maximum: 300 }),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const p = new URLSearchParams({ limit: String(a.limit ?? 40), sort: '-booked_on' });
      const st = String(a.status ?? 'needs_receipt,needs_info,unmatched');
      if (st !== 'all') p.set('status', st);
      if (a.query) p.set('q', String(a.query));
      const r = await callApi<{ items: Json[]; total: number }>(c, 'GET', `/api/bank-transactions?${p}`);
      const accs = new Map((await accounts(c)).map((x) => [x.id, `${x.code} ${x.name}`]));
      const envs = new Map((await envelopes(c)).map((x) => [x.id, x.name]));
      return {
        total: r.total,
        transactions: r.items.map((t) => {
          const s = t.suggestion as { account_id: number; envelope_id: number | null } | null;
          return compact({
            id: t.id, booked_on: t.booked_on, amount_cents: t.amount_cents, counterparty: t.counterparty, description: t.description,
            // Épargne par arrondi : la dépense à justifier/comptabiliser est le montant net
            ...(t.roundup_cents ? { roundup_saved_cents: t.roundup_cents, net_purchase_cents: Math.abs(Number(t.amount_cents)) - Number(t.roundup_cents) } : {}),
            purchased_at: t.purchased_at, payment_method: t.payment_method, reference: t.reference, status: t.status, note: t.note,
            details: t.details, suggestion: s ? { account: accs.get(s.account_id), envelope: s.envelope_id ? envs.get(s.envelope_id) : null } : null,
          });
        }),
      };
    },
  },
  {
    name: 'book_transaction',
    title: 'Comptabiliser un mouvement bancaire',
    description: 'Passe l’écriture d’un mouvement bancaire (compte de charge/produit + enveloppe) et le marque rapproché. RÈGLE : n’utilise cet outil qu’une fois la nature de la dépense CONFIRMÉE par l’utilisateur (ou évidente d’après un ticket/une facture) ; en cas de doute, pose la question au lieu de deviner. Une ventilation (splits) est possible si le montant couvre plusieurs catégories ; la somme doit égaler le mouvement. Jamais pour un crédit d’épargne par arrondi : link_roundup.',
    inputSchema: obj({
      transaction_id: int('Mouvement bancaire'),
      account_code: str('Code du compte (ex. 6100 Alimentation) — si pas de splits'),
      envelope: str('Enveloppe — si pas de splits'),
      memo: str('Précision donnée par l’utilisateur'),
      splits: { type: 'array', items: obj({ account_code: str('Code du compte'), envelope: str('Enveloppe'), amount_chf: num('Montant CHF'), memo: str('Précision') }, ['account_code', 'amount_chf']) },
      remember: { type: 'boolean', description: 'Mémoriser pour ce commerçant (défaut true)' },
    }, ['transaction_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => {
      const id = Number(a.transaction_id);
      let body: Json;
      if (Array.isArray(a.splits) && a.splits.length) {
        body = { splits: await Promise.all((a.splits as Json[]).map(async (s) => ({
          account_id: await accountId(c, s.account_code), envelope_id: await envelopeId(c, s.envelope),
          amount_cents: toCents(s.amount_chf, 'amount_chf'), memo: (s.memo as string | undefined) ?? null,
        }))) };
      } else {
        if (!a.account_code) bad('account_code (ou splits) obligatoire');
        body = { account_id: await accountId(c, a.account_code), envelope_id: await envelopeId(c, a.envelope), memo: (a.memo as string | undefined) ?? null };
      }
      if (a.remember !== undefined) body.remember = a.remember;
      return compact(await callApi(c, 'POST', `/api/bank-transactions/${id}/book`, body));
    },
  },
  {
    name: 'unbook_transaction',
    title: 'Annuler le rapprochement d’un mouvement bancaire',
    description: `Annule la comptabilisation d’un mouvement bancaire rapproché par erreur : son écriture est contre-passée à sa date (rien n’est supprimé, ses corrections de ventilation suivent), le mouvement repasse « à traiter » et les tickets repris sont libérés. À refaire ensuite : book_transaction, link_roundup (crédit d’arrondi) ou le rapprochement. Refusé pour la ligne d’arrondi d’un achat (annule l’achat) et pour le paiement d’un relevé de carte (cancel_card_statement). ${CONFIRM}`,
    inputSchema: obj({ transaction_id: int('Mouvement bancaire'), confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' } }, ['transaction_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => confirmNote(compact(await callApi<Json>(c, 'POST', `/api/bank-transactions/${Number(a.transaction_id)}/unbook`, { dry_run: a.confirmed !== true })) as Json),
  },
  {
    name: 'list_duplicate_transfers',
    title: 'Contrôler les virements internes en double',
    description: 'Liste les virements entre tes propres comptes (courant, épargne, paiement…) comptabilisés deux fois : chaque jambe (une par relevé camt) a sa propre écriture au lieu d’une seule. Pour chaque paire : la jambe dont l’écriture est gardée (la plus ancienne) et celle à fusionner (merge_transfer_leg). Lecture seule.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c) => compact(await callApi(c, 'GET', '/api/bank/transfer-duplicates')),
  },
  {
    name: 'merge_transfer_leg',
    title: 'Fusionner un virement interne compté deux fois',
    description: `Virement interne comptabilisé deux fois : contre-passe l’écriture propre à cette jambe (à sa date, rien n’est supprimé) et rattache la jambe à l’écriture de l’autre jambe (mêmes comptes, montant opposé, même date). transaction_id = la jambe « drop » de list_duplicate_transfers. ${CONFIRM}`,
    inputSchema: obj({ transaction_id: int('Jambe dont l’écriture en double est annulée'), confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' } }, ['transaction_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => confirmNote(compact(await callApi<Json>(c, 'POST', `/api/bank-transactions/${Number(a.transaction_id)}/merge-transfer`, { dry_run: a.confirmed !== true })) as Json),
  },
  {
    name: 'link_roundup',
    title: 'Rattacher un arrondi à son achat',
    description: `Épargne par arrondi : rattache un crédit d’arrondi (« Crédit issu de l’épargne par arrondi ») à l’achat carte qu’il arrondit — même commerçant, même date ET heure d’achat, sur le compte débité cité par la banque (jamais un autre compte). Si l’arrondi avait été comptabilisé seul (virement), cette écriture est contre-passée ; l’achat déjà comptabilisé au brut est recomptabilisé au net + épargne. Un arrondi ne se comptabilise JAMAIS avec book_transaction. purchase_id seulement si plusieurs achats correspondent (l’outil les liste). ${CONFIRM}`,
    inputSchema: obj({
      transaction_id: int('Crédit d’arrondi'),
      purchase_id: int('Achat d’origine, si plusieurs correspondent'),
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' },
    }, ['transaction_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => confirmNote(compact(await callApi<Json>(c, 'POST', `/api/bank-transactions/${Number(a.transaction_id)}/link-roundup`, {
      ...(a.purchase_id ? { purchase_id: a.purchase_id } : {}), dry_run: a.confirmed !== true,
    })) as Json),
  },
  {
    name: 'get_account_ledger',
    title: 'Consulter les écritures d’un compte',
    description: 'Grand livre d’un compte (ex. 1060 Titres) : solde d’ouverture, écritures validées avec leur numéro (entry_id), solde courant et de clôture. À consulter avant toute écriture manuelle ou valorisation, et pour retrouver l’écriture à contre-passer.',
    inputSchema: obj({ account_code: str('Code du compte (list_reference_data)'), from: date('Depuis (inclus)'), to: date('Jusqu’au (inclus)') }, ['account_code']),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const q = new URLSearchParams();
      if (a.from) q.set('from', String(a.from));
      if (a.to) q.set('to', String(a.to));
      const id = await accountId(c, a.account_code);
      const r = await callApi<Json>(c, 'GET', `/api/finance/ledger/${id}${q.size ? `?${q}` : ''}`);
      const acc = r.account as Json;
      return compact({
        account: `${acc.code} ${acc.name}`, type: acc.type,
        opening_balance_cents: r.opening_balance_cents, closing_balance_cents: r.closing_balance_cents,
        entries: (r.lines as Json[]).map((l) => ({
          entry_id: l.entry_id, date: l.entry_date, description: l.description, reference: l.reference, memo: l.memo,
          debit_cents: l.debit_cents || null, credit_cents: l.credit_cents || null, balance_cents: l.balance_cents,
        })),
      });
    },
  },
  {
    name: 'post_manual_entry',
    title: 'Passer une écriture manuelle (hors banque)',
    description: `Écriture qui ne vient pas d’un mouvement bancaire : reprise de solde, titres, impôt anticipé… Lignes au débit/crédit par code de compte, total débit = total crédit. Refusé : comptes bancaires, comptes de charge et enveloppes (ces écritures ne touchent ni le solde bancaire, ni le budget, ni l’argent libre). Contrepartie 2900 = reprise de solde d’ouverture (pas un revenu). Une écriture identique (même date, libellé et lignes) est refusée comme doublon. ${CONFIRM}`,
    inputSchema: obj({
      entry_date: date('Date de l’écriture'),
      description: str('Libellé'),
      reference: str('Référence (ex. « Doc 189 »)'),
      lines: { type: 'array', minItems: 2, description: 'Lignes : chacune soit debit_chf, soit credit_chf', items: obj({ account_code: str('Code du compte'), debit_chf: num('Débit CHF'), credit_chf: num('Crédit CHF'), memo: str('Précision') }, ['account_code']) },
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' },
      allow_duplicate: { type: 'boolean', description: 'Seconde écriture identique voulue, confirmée par l’utilisateur' },
    }, ['entry_date', 'description', 'lines']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      if (!Array.isArray(a.lines)) bad('lines obligatoire');
      const lines = await Promise.all((a.lines as Json[]).map(async (l, i) => {
        const hasD = l.debit_chf !== undefined && l.debit_chf !== null;
        const hasC = l.credit_chf !== undefined && l.credit_chf !== null;
        if (hasD === hasC) bad(`Ligne ${i + 1} : indiquez soit debit_chf, soit credit_chf`);
        return {
          account_id: await accountId(c, l.account_code),
          ...(hasD ? { debit_cents: toCents(l.debit_chf, 'debit_chf') } : { credit_cents: toCents(l.credit_chf, 'credit_chf') }),
          ...(l.memo ? { memo: l.memo } : {}),
        };
      }));
      const r = await callApi<Json>(c, 'POST', '/api/finance/manual-entries', {
        entry_date: a.entry_date, description: a.description, ...(a.reference ? { reference: a.reference } : {}), lines,
        dry_run: a.confirmed !== true, allow_duplicate: a.allow_duplicate === true,
      });
      return confirmNote(compact(r) as Json);
    },
  },
  {
    name: 'set_securities_value',
    title: 'Valoriser des titres',
    description: `Fixe la valeur totale d’un compte de titres (1060 par défaut) à une date : calcule l’écart avec le solde à cette date et le passe contre 3810 Variations de valeur des titres (ou 2900 pour une reprise initiale de solde, pas un revenu). La valeur donnée REMPLACE le solde, elle ne s’y ajoute pas ; rejouer le même appel ne change rien. Vérifie d’abord le compte avec get_account_ledger. ${CONFIRM}`,
    inputSchema: obj({
      as_of: date('Date de valeur'),
      value_chf: num('Valeur totale du compte à cette date, en CHF'),
      account_code: str('Compte de titres (défaut 1060)'),
      counter_account_code: str('Contrepartie : 3810 (défaut, variation de valeur) ou 2900 (reprise initiale)'),
      description: str('Libellé (ex. « Actions Bell : 16 × 262.00 »)'),
      reference: str('Référence (ex. « Doc 189 »)'),
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' },
    }, ['as_of', 'value_chf']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (c, a) => {
      const r = await callApi<Json>(c, 'POST', '/api/finance/valuations', {
        account_id: await accountId(c, a.account_code ?? '1060'),
        counter_account_id: await accountId(c, a.counter_account_code ?? '3810'),
        as_of: a.as_of, value_cents: toCents(a.value_chf, 'value_chf'),
        ...(a.description ? { description: a.description } : {}), ...(a.reference ? { reference: a.reference } : {}),
        dry_run: a.confirmed !== true,
      });
      return confirmNote(compact(r) as Json);
    },
  },
  {
    name: 'reverse_entry',
    title: 'Annuler une écriture (contre-passation)',
    description: `Annule une écriture manuelle ou de valorisation par contre-passation (écriture inverse) : rien n’est supprimé. Refusé pour les écritures issues du rapprochement bancaire ou d’un ticket : pour changer leur compte ou leur enveloppe, utilise correct_entry_allocation. entry_id : voir get_account_ledger. ${CONFIRM}`,
    inputSchema: obj({
      entry_id: int('Écriture à annuler'),
      date: date('Date de la contre-passation (défaut aujourd’hui)'),
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur' },
    }, ['entry_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => confirmNote(compact(await callApi<Json>(c, 'POST', `/api/finance/manual-entries/${Number(a.entry_id)}/reverse`, {
      ...(a.date ? { date: a.date } : {}), dry_run: a.confirmed !== true,
    })) as Json),
  },
  {
    name: 'post_card_statement',
    title: 'Comptabiliser un relevé de carte de crédit',
    description: `Comptabilise un relevé de carte de crédit (compte de dettes 2000 par défaut) ligne par ligne. Achat : débit du compte de charge de son enveloppe, crédit de la carte, à la date de l’achat — il compte dans l’enveloppe. Remboursement du commerçant : l’inverse. Intérêts et frais : 6900, sans enveloppe. Paiement de la carte : jamais inventé, c’est le débit déjà importé du relevé bancaire, passé au débit de la carte sans enveloppe (pas une deuxième dépense) ; s’il n’est pas encore importé, l’outil refuse. Contrôle : solde précédent − paiements + intérêts + frais + achats − remboursements = total du relevé, et solde de la carte = total ; sinon rien n’est écrit. Un ticket déjà saisi pour le même achat est repris avec sa ventilation (pas de doublon) ; un relevé déjà passé est refusé. Relevé déjà repris par une écriture d’ouverture (total de la dette déjà au journal) : indique opening_entry_id, les achats et intérêts sont alors reclassés contre sa contrepartie (2900) sans recompter la dette. L’enveloppe de chaque achat est obligatoire : demande-la si tu ne la connais pas. ${CONFIRM}`,
    inputSchema: obj({
      statement_date: date('Date du relevé (« Facture du »)'),
      previous_balance_chf: num('Montant total du dernier relevé'),
      total_chf: num('Montant total de la facture'),
      document_id: int('Document du relevé'),
      card_account_code: str('Compte de la carte (défaut 2000)'),
      opening_entry_id: int('Écriture d’ouverture qui reprend déjà le total de ce relevé'),
      lines: {
        type: 'array', minItems: 1, maxItems: 300, description: 'Toutes les lignes du relevé (paiements, intérêts, frais, achats, remboursements)',
        items: obj({
          kind: str('purchase (défaut) | refund | interest | fee | payment', { enum: ['purchase', 'refund', 'interest', 'fee', 'payment'] }),
          date: date('Date de l’achat (colonne « Date »)'),
          merchant: str('Commerçant ou libellé'),
          amount_chf: num('Montant en CHF (positif, frais de change compris)'),
          envelope: str('Enveloppe (achats et remboursements)'),
          account_code: str('Compte de charge, si différent de celui de l’enveloppe (6900 par défaut pour intérêts et frais)'),
          receipt_id: int('Ticket déjà saisi pour cet achat, si plusieurs sont possibles'),
          bank_transaction_id: int('Débit bancaire du paiement, si plusieurs sont possibles'),
          memo: str('Précision'),
        }, ['date', 'merchant', 'amount_chf']),
      },
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' },
    }, ['statement_date', 'previous_balance_chf', 'total_chf', 'lines']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      if (!Array.isArray(a.lines)) bad('lines obligatoire');
      const lines = [];
      for (const l of a.lines as Json[]) {
        lines.push({
          kind: l.kind ?? 'purchase', date: l.date, merchant: l.merchant, amount_cents: toCents(l.amount_chf, 'amount_chf'),
          ...(l.envelope ? { envelope_id: await envelopeId(c, l.envelope) } : {}),
          ...(l.account_code ? { account_id: await accountId(c, l.account_code) } : {}),
          ...(l.receipt_id ? { receipt_id: l.receipt_id } : {}),
          ...(l.bank_transaction_id ? { bank_transaction_id: l.bank_transaction_id } : {}),
          ...(l.memo ? { memo: l.memo } : {}),
        });
      }
      const r = await callApi<Json>(c, 'POST', '/api/finance/card-statements', {
        account_id: await accountId(c, a.card_account_code ?? '2000'),
        statement_date: a.statement_date,
        previous_balance_cents: toCents(a.previous_balance_chf, 'previous_balance_chf', true),
        total_cents: toCents(a.total_chf, 'total_chf', true),
        ...(a.document_id ? { document_id: a.document_id } : {}),
        ...(a.opening_entry_id ? { opening_entry_id: a.opening_entry_id } : {}),
        lines, dry_run: a.confirmed !== true,
      });
      return confirmNote(compact(r) as Json);
    },
  },
  {
    name: 'cancel_card_statement',
    title: 'Annuler un relevé de carte de crédit',
    description: `Annule un relevé de carte comptabilisé : contre-passe ses achats, intérêts et frais (rien n’est supprimé) et libère les tickets repris ; les paiements (débits bancaires) restent. Le relevé peut ensuite être repassé corrigé. ${CONFIRM}`,
    inputSchema: obj({
      statement_id: int('Relevé (statement_id renvoyé par post_card_statement)'),
      date: date('Date des contre-passations (défaut : la date de chaque écriture annulée, pour pouvoir repasser le relevé corrigé)'),
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur' },
    }, ['statement_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => confirmNote(compact(await callApi<Json>(c, 'POST', `/api/finance/card-statements/${Number(a.statement_id)}/cancel`, {
      ...(a.date ? { date: a.date } : {}), dry_run: a.confirmed !== true,
    })) as Json),
  },
  {
    name: 'get_entry_allocation',
    title: 'Voir la ventilation d’une écriture',
    description: 'Ventilation effective (compte de charge/produit, enveloppe, montant) d’une écriture issue du rapprochement bancaire, d’un ticket ou d’un relevé de carte, avec ses lignes fixes (banque, carte) et l’historique des corrections. Donne entry_id, ou bank_transaction_id pour un mouvement bancaire comptabilisé. À consulter avant correct_entry_allocation.',
    inputSchema: obj({ entry_id: int('Écriture'), bank_transaction_id: int('Mouvement bancaire comptabilisé') }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => compact(await callApi(c, 'GET', `/api/journal/${await entryOf(c, a)}/allocation`)),
  },
  {
    name: 'correct_entry_allocation',
    title: 'Corriger la ventilation d’une écriture',
    description: `Corrige la ventilation (compte de charge/produit et enveloppe) d’une écriture du rapprochement bancaire, d’un ticket ou d’un relevé de carte, sans changer le montant total ni le lien avec le mouvement bancaire. Donne la NOUVELLE ventilation complète (toutes les lignes, somme = total actuel, voir get_entry_allocation) : seule la différence est passée, par une écriture de reclassement à la date d’origine (l’enveloppe du bon mois est corrigée), et la correction est tracée avec son motif. Pour annuler une correction, corrige à nouveau vers l’ancienne ventilation. Ne corrige que sur demande de l’utilisateur. ${CONFIRM}`,
    inputSchema: obj({
      entry_id: int('Écriture à corriger'),
      bank_transaction_id: int('Ou : mouvement bancaire comptabilisé'),
      splits: { type: 'array', minItems: 1, maxItems: 20, description: 'Nouvelle ventilation complète', items: obj({ account_code: str('Compte de charge/produit (défaut : celui de l’enveloppe)'), envelope: str('Enveloppe'), amount_chf: num('Montant CHF'), memo: str('Précision') }, ['amount_chf']) },
      reason: str('Motif de la correction (ex. « c’était un cadeau, pas des courses »)'),
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' },
    }, ['splits']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const id = await entryOf(c, a);
      if (!Array.isArray(a.splits)) bad('splits obligatoire');
      const envs = await envelopes(c);
      const splits = [];
      for (const s of a.splits as Json[]) {
        const envelope_id = await envelopeId(c, s.envelope);
        let account_id: number | null | undefined = s.account_code ? await accountId(c, s.account_code) : undefined;
        if (account_id === undefined) {
          account_id = envs.find((e) => e.id === envelope_id)?.expense_account_id ?? null;
          if (!account_id) bad(`Ligne « ${String(s.envelope ?? s.memo ?? s.amount_chf)} » : account_code obligatoire (l’enveloppe n’a pas de compte de charge par défaut)`);
        }
        splits.push({ account_id, envelope_id, amount_cents: toCents(s.amount_chf, 'amount_chf'), ...(s.memo ? { memo: s.memo } : {}) });
      }
      return confirmNote(compact(await callApi<Json>(c, 'POST', `/api/journal/${id}/reallocate`, {
        splits, ...(a.reason ? { reason: a.reason } : {}), dry_run: a.confirmed !== true,
      })) as Json);
    },
  },
  {
    name: 'get_badge',
    title: 'Badge repas : solde et mouvements',
    description: 'Badge repas (porte-monnaie prépayé, ex. « Badge Bell ») : solde calculé, boutons à prix fixe (libellé, prix, enveloppe ; prix vide = montant à demander), dernier débit annulable, et les derniers mouvements (recharge = virement depuis la banque, debit = achat sur une enveloppe, adjust = ajustement au ticket, opening = solde d’ouverture, reversal = annulation). opened=false : le solde d’ouverture n’est pas encore saisi (adjust_badge_balance).',
    inputSchema: obj({ wallet: str('Nom du badge (défaut : le seul badge)'), limit: int('Nombre de mouvements (défaut 30)') }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const w = await walletOf(c, a.wallet);
      const m = await callApi<Json>(c, 'GET', `/api/wallets/${w.id}/movements?limit=${Math.min(Number(a.limit) || 30, 200)}`);
      return compact({ ...w, movements: m.items });
    },
  },
  {
    name: 'add_badge_debit',
    title: 'Badge repas : ajouter un débit',
    description: 'Passe un achat payé avec le badge : dépense sur l’enveloppe, débitée du compte du badge, datée du jour (ou de date). Soit button (libellé d’un bouton de get_badge, ex. « Repas » : prix et enveloppe du bouton ; amount_chf si le bouton n’a pas de prix), soit une saisie libre : amount_chf + label + envelope (ex. vitrine → Courses, soda → Cantine). Seulement sur demande explicite de l’utilisateur (« j’ai pris un repas et un café ») : un appel par article. Erreur de saisie → undo_badge_debit.',
    inputSchema: obj({
      wallet: str('Nom du badge (défaut : le seul badge)'),
      button: str('Libellé du bouton (ex. « Repas », « Café »)'),
      amount_chf: num('Montant CHF (saisie libre, ou bouton sans prix)'),
      label: str('Libellé (saisie libre)'),
      envelope: str('Enveloppe (saisie libre ; défaut : celle du bouton)'),
      date: date('Date (défaut : aujourd’hui)'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const w = await walletOf(c, a.wallet);
      const body: Json = {};
      if (a.button) {
        const btn = (w.buttons as Json[]).find((b) => norm(String(b.label)) === norm(String(a.button)));
        if (!btn) bad(`Bouton inconnu « ${String(a.button)} ». Disponibles : ${(w.buttons as Json[]).map((b) => b.label).join(', ')}`);
        body.button_id = btn.id;
      }
      if (a.amount_chf !== undefined) body.amount_cents = toCents(a.amount_chf, 'amount_chf');
      if (a.label) body.label = a.label;
      if (a.envelope) body.envelope_id = await envelopeId(c, a.envelope);
      if (a.date) body.date = a.date;
      return compact(await callApi(c, 'POST', `/api/wallets/${w.id}/debits`, body));
    },
  },
  {
    name: 'undo_badge_debit',
    title: 'Badge repas : annuler le dernier débit',
    description: `Annule le dernier débit encore actif du badge par contre-passation (jamais de suppression), à sa date : l’enveloppe et le solde du badge sont rétablis. ${CONFIRM}`,
    inputSchema: obj({
      wallet: str('Nom du badge (défaut : le seul badge)'),
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const w = await walletOf(c, a.wallet);
      return confirmNote(compact(await callApi<Json>(c, 'POST', `/api/wallets/${w.id}/undo`, { dry_run: a.confirmed !== true })) as Json);
    },
  },
  {
    name: 'adjust_badge_balance',
    title: 'Badge repas : ajuster le solde (ticket)',
    description: `Aligne le badge sur le solde imprimé sur le ticket de caisse. Badge pas encore ouvert (opened=false) : ce solde devient le solde d’ouverture au premier jour du suivi (contrepartie 2900). Ensuite : l’écart ticket − solde calculé (à date, défaut aujourd’hui) est passé en Cantine (écart négatif = achats non saisis) ou rendu à Cantine (écart positif = débits saisis en trop). ${CONFIRM}`,
    inputSchema: obj({
      wallet: str('Nom du badge (défaut : le seul badge)'),
      balance_chf: num('Solde affiché sur le ticket, CHF'),
      date: date('Date du ticket (défaut : aujourd’hui)'),
      confirmed: { type: 'boolean', description: 'true seulement après l’accord explicite de l’utilisateur sur l’aperçu' },
    }, ['balance_chf']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const w = await walletOf(c, a.wallet);
      return confirmNote(compact(await callApi<Json>(c, 'POST', `/api/wallets/${w.id}/adjust`, {
        balance_cents: toCents(a.balance_chf, 'balance_chf'), ...(a.date ? { date: a.date } : {}), dry_run: a.confirmed !== true,
      })) as Json);
    },
  },
  {
    name: 'add_receipt',
    title: 'Enregistrer un ticket de caisse',
    description: 'Enregistre un ticket (lu sur une photo) avec ses articles ventilés par enveloppe, puis lance le rapprochement : si un débit bancaire du même montant existe, il est comptabilisé automatiquement selon la ventilation. Indique la date d’achat exacte. Si une ligne est illisible, demande à l’utilisateur.',
    inputSchema: obj({
      merchant: str('Commerçant'),
      purchased_on: date('Date d’achat'),
      total_chf: num('Total payé CHF'),
      payment_method: str('card | cash | twint | transfer | other', { enum: ['card', 'cash', 'twint', 'transfer', 'other'] }),
      document_id: int('Document (photo) d’origine'),
      items: { type: 'array', description: 'Articles (ou regroupements par catégorie)', items: obj({ label: str('Article'), amount_chf: num('Montant CHF'), quantity: num('Quantité'), envelope: str('Enveloppe') }, ['label', 'amount_chf']) },
      notes: str('Notes'),
      allow_duplicate: { type: 'boolean', description: 'Second achat identique confirmé par l’utilisateur' },
    }, ['merchant', 'purchased_on', 'total_chf']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => {
      const total = toCents(a.total_chf, 'total_chf');
      // Tout est validé AVANT la première écriture : un ticket partiel serait comptabilisé sur une supposition
      const rawItems = (a.items as Json[] | undefined) ?? [];
      if (rawItems.length > 200) bad('200 articles maximum');
      const items: Json[] = [];
      for (const it of rawItems) {
        items.push({
          label: it.label, total_cents: toCents(it.amount_chf, 'amount_chf', true),
          ...(it.quantity !== undefined ? { quantity: it.quantity } : {}), envelope_id: await envelopeId(c, it.envelope),
        });
      }
      const sum = items.reduce((s, it) => s + Number(it.total_cents), 0);
      if (items.length && sum !== total) {
        bad(`La somme des articles (${(sum / 100).toFixed(2)}) ne correspond pas au total (${(total / 100).toFixed(2)}). Ajoute la ligne manquante (rabais, consigne…) ou demande à l’utilisateur.`);
      }
      if (!a.allow_duplicate) {
        // Nouvel essai après une réponse perdue : ne pas créer deux fois le même ticket
        const same = await callApi<{ items: Json[] }>(c, 'GET', `/api/receipts?${new URLSearchParams({ q: String(a.merchant ?? ''), from: String(a.purchased_on ?? ''), to: String(a.purchased_on ?? ''), limit: '50' })}`);
        const d = same.items.find((r) => Number(r.total_cents) === total);
        if (d) bad(`Un ticket identique existe déjà (n° ${String(d.id)}, ${String(d.merchant)}, ${String(d.purchased_on)}). S’il s’agit bien d’un second achat, confirme-le avec l’utilisateur puis renvoie avec allow_duplicate=true.`);
      }
      const receipt = await callApi<Json>(c, 'POST', '/api/receipts', {
        ...pick(a, ['merchant', 'purchased_on', 'payment_method', 'document_id', 'notes']), total_cents: total,
      });
      try {
        for (const it of items) await callApi(c, 'POST', '/api/receipt-items', { receipt_id: receipt.id, ...it });
      } catch (e) {
        await callApi(c, 'DELETE', `/api/receipts/${Number(receipt.id)}`).catch(() => undefined);
        throw e;
      }
      if (a.document_id) await callApi(c, 'PATCH', `/api/documents/${Number(a.document_id)}`, { kind: 'receipt', status: 'done' });
      await callApi(c, 'POST', '/api/bank/reconcile');
      const after = await callApi<Json>(c, 'GET', `/api/receipts/${Number(receipt.id)}`);
      return {
        receipt_id: receipt.id,
        matched_bank_transaction: after.bank_tx_id ?? null,
        note: after.bank_tx_id
          ? 'Débit bancaire correspondant trouvé et comptabilisé selon la ventilation.'
          : 'Aucun débit correspondant pour l’instant (paiement pas encore au relevé, ou espèces) : il sera rapproché au prochain import.',
      };
    },
  },
  {
    name: 'use_joker',
    title: 'Utiliser un joker',
    description: 'Classe une dépense imprévue en « joker » (maximum 2 par mois, contrôlé par le serveur) et la comptabilise aussitôt : charge sans enveloppe (6800 Divers), épargne par arrondi comprise. UNIQUEMENT si l’utilisateur le demande explicitement ; ne le propose pas pour éviter de demander une précision.',
    inputSchema: obj({ transaction_id: int('Mouvement (débit)'), note: str('Justification courte') }, ['transaction_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (c, a) => compact(await callApi(c, 'POST', `/api/bank-transactions/${Number(a.transaction_id)}/joker`, a.note ? { note: a.note } : {})),
  },
  // ------------------------------------------------ Questions
  {
    name: 'list_open_questions',
    title: 'Questions ouvertes',
    description: 'Questions que TDApp pose à l’utilisateur (ticket manquant, dépense à préciser…), avec le mouvement concerné. Pose-les à l’utilisateur, puis traite chaque réponse (book_transaction, add_receipt…) et clôture avec answer_question.',
    inputSchema: obj({ limit: int('Nombre max (défaut 30)', { minimum: 1, maximum: 200 }) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, a) => {
      const r = await callApi<{ items: Json[]; total: number }>(c, 'GET', `/api/questions?status=open&limit=${Number(a.limit ?? 30)}&sort=created_at`);
      return { total: r.total, questions: compact(r.items.map((q) => ({ id: q.id, question: q.question, about: `${q.entity}#${q.entity_id}` }))) };
    },
  },
  {
    name: 'answer_question',
    title: 'Répondre à une question',
    description: 'Enregistre la réponse de l’utilisateur à une question (ou la classe sans suite avec dismiss=true).',
    inputSchema: obj({ question_id: int('Question'), answer: str('Réponse de l’utilisateur'), dismiss: { type: 'boolean' } }, ['question_id']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (c, a) => compact(await callApi(c, 'PATCH', `/api/questions/${Number(a.question_id)}`, {
      ...(a.answer ? { answer: a.answer } : {}), ...(a.dismiss ? { status: 'dismissed' } : a.answer ? { status: 'answered' } : {}),
    })),
  },
];

export const TOOL_INDEX = new Map(TOOLS.map((t) => [t.name, t]));

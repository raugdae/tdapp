import type { ResourceDef } from './crud.ts';
import { insertRow } from './crud.ts';
import { badRequest, conflict } from '../http/core.ts';
import type { Ctx } from '../http/core.ts';
import { nowIso, type Row } from '../db/index.ts';
import { nextOccurrence } from '../util/dates.ts';

const s = (max = 200, required = false) => ({ type: 'string' as const, max, required });
const ns = (max = 200) => ({ type: 'string' as const, max, nullable: true });
const ntext = (max = 10_000) => ({ type: 'text' as const, max, nullable: true });
const nref = (table: string) => ({ type: 'ref' as const, table, nullable: true });
const ref = (table: string, required = true) => ({ type: 'ref' as const, table, required });
const ndate = { type: 'date' as const, nullable: true };
const ncents = { type: 'cents' as const, nullable: true, min: -1_000_000_000, max: 1_000_000_000 };
const cents = (min = -1_000_000_000) => ({ type: 'cents' as const, min, max: 1_000_000_000 });
const enumOf = <T extends readonly string[]>(values: T, required = false) => ({ type: 'enum' as const, values, required });
const nenum = <T extends readonly string[]>(values: T) => ({ type: 'enum' as const, values, nullable: true });
const bool = { type: 'bool' as const };
const CURRENCY = { type: 'string' as const, pattern: /^[A-Z]{3}$/, max: 3 };

const jsonParse = (...fields: string[]) => (row: Row): Row => {
  const out = { ...row };
  for (const f of fields) {
    if (typeof out[f] === 'string') {
      try { out[f] = JSON.parse(out[f] as string); } catch { /* laisse tel quel */ }
    }
  }
  return out;
};

// ------------------------------------------------------------------ Admin
const TASK_STATUS = ['todo', 'in_progress', 'done', 'cancelled'] as const;
const RECURRENCE = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
const CATEGORY_KEY = { type: 'string' as const, max: 30, pattern: /^[a-z0-9][a-z0-9-]*$/ };

/** « Ménage & lessive » → « menage-lessive » */
export function categoryKey(label: string): string {
  return label.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
}

/** Clés des catégories utilisables (non archivées). */
export function activeCategoryKeys(db: Ctx['db']): string[] {
  return (db.prepare('SELECT key FROM task_categories WHERE archived = 0 ORDER BY position, label').all() as { key: string }[]).map((r) => r.key);
}

export const taskCategories: ResourceDef = {
  path: 'task-categories',
  table: 'task_categories',
  entity: 'task_category',
  shape: {
    key: CATEGORY_KEY,
    label: s(40, true),
    color: { type: 'string', max: 7, nullable: true, pattern: /^#[0-9a-fA-F]{6}$/ },
    position: { type: 'int', min: 0, max: 10_000 },
    archived: bool,
  },
  filters: { archived: bool },
  search: ['label', 'key'],
  sortable: ['position', 'label'],
  defaultSort: 'position',
  beforeWrite(ctx, data, mode, existing) {
    if (mode === 'update') {
      // La clé est référencée par les tâches : immuable (le libellé, lui, se renomme librement)
      if (data.key !== undefined && data.key !== existing?.key) throw badRequest('La clé d’une catégorie ne peut pas changer : modifiez son libellé');
      delete data.key;
      if (existing?.builtin && data.archived) throw conflict('Catégorie utilisée par l’application : elle ne peut pas être archivée');
      return;
    }
    data.key ??= categoryKey(String(data.label));
    if (!data.key) throw badRequest('Libellé invalide : il doit contenir au moins une lettre ou un chiffre');
    if (ctx.db.prepare('SELECT 1 FROM task_categories WHERE key = ?').get(data.key as string)) {
      throw conflict(`La catégorie « ${String(data.key)} » existe déjà`);
    }
    if (data.position === undefined) {
      const max = (ctx.db.prepare("SELECT MAX(position) m FROM task_categories WHERE key <> 'autre'").get() as { m: number | null }).m;
      data.position = Math.min((Number(max) || 0) + 10, 999);
    }
  },
  beforeDelete(ctx, existing) {
    if (existing.builtin) throw conflict('Catégorie utilisée par l’application : suppression impossible');
    const n = Number((ctx.db.prepare('SELECT COUNT(*) n FROM tasks WHERE category = ?').get(existing.key as string) as { n: number }).n);
    if (n > 0) throw conflict(`${n} tâche(s) utilisent cette catégorie : archivez-la plutôt que de la supprimer`);
  },
};

export const tasks: ResourceDef = {
  path: 'tasks',
  table: 'tasks',
  entity: 'task',
  hasUpdatedAt: true,
  shape: {
    title: s(200, true),
    description: ntext(),
    category: CATEGORY_KEY,
    status: enumOf(TASK_STATUS),
    priority: { type: 'int', min: 1, max: 4 },
    due_on: ndate,
    remind_at: { type: 'datetime', nullable: true },
    estimate_minutes: { type: 'int', min: 1, max: 24 * 60, nullable: true },
    project_id: nref('projects'),
    parent_id: nref('tasks'),
    document_id: nref('documents'),
    position: { type: 'int', min: 0, max: 1_000_000 },
    recurrence: nenum(RECURRENCE),
  },
  filters: {
    status: enumOf(TASK_STATUS),
    category: CATEGORY_KEY,
    project_id: nref('projects'),
    parent_id: nref('tasks'),
    document_id: nref('documents'),
  },
  search: ['title', 'description'],
  dateField: 'due_on',
  sortable: ['due_on', 'priority', 'created_at', 'updated_at', 'title', 'position', 'status'],
  defaultSort: 'due_on',
  beforeWrite(ctx, data, mode, existing) {
    if (data.category !== undefined && data.category !== existing?.category) {
      const keys = activeCategoryKeys(ctx.db);
      if (!keys.includes(String(data.category))) throw badRequest(`Catégorie inconnue « ${String(data.category)} ». Disponibles : ${keys.join(', ')}`);
    }
    if (mode === 'update' && data.parent_id !== undefined && data.parent_id === existing?.id) {
      throw badRequest('Une tâche ne peut pas être sa propre parente');
    }
    if (data.remind_at !== undefined && data.remind_at !== existing?.remind_at) data.reminded_at = null;
    if (data.status === 'done' && existing?.status !== 'done') data.completed_at = nowIso();
    if (data.status && data.status !== 'done') data.completed_at = null;
  },
  afterWrite(ctx, row, mode, existing) {
    // Tâche récurrente terminée → crée l'occurrence suivante
    if (mode === 'update' && row.status === 'done' && existing?.status !== 'done' && row.recurrence && row.due_on) {
      insertRow(ctx, tasks, {
        title: row.title, description: row.description, category: row.category, priority: row.priority,
        due_on: nextOccurrence(String(row.due_on), String(row.recurrence)), estimate_minutes: row.estimate_minutes,
        project_id: row.project_id, recurrence: row.recurrence,
      });
    }
  },
};

export const projects: ResourceDef = {
  path: 'projects',
  table: 'projects',
  entity: 'project',
  hasUpdatedAt: true,
  shape: {
    title: s(200, true),
    kind: enumOf(['rangement', 'admin', 'autre']),
    area: ns(100),
    description: ntext(),
    status: enumOf(['active', 'paused', 'done', 'archived']),
  },
  filters: { kind: enumOf(['rangement', 'admin', 'autre']), status: enumOf(['active', 'paused', 'done', 'archived']) },
  search: ['title', 'area', 'description'],
  sortable: ['title', 'created_at', 'status'],
  defaultSort: 'created_at',
};

const DOC_KINDS = ['invoice', 'letter', 'receipt', 'vote', 'contract', 'tax', 'other'] as const;
const DOC_STATUS = ['inbox', 'todo', 'done', 'archived'] as const;

export const documents: ResourceDef = {
  path: 'documents',
  table: 'documents',
  entity: 'document',
  hasUpdatedAt: true,
  shape: {
    kind: enumOf(DOC_KINDS, true),
    title: s(200, true),
    issuer: ns(200),
    received_on: ndate,
    due_on: ndate,
    amount_cents: ncents,
    currency: CURRENCY,
    reference: ns(100),
    status: enumOf(DOC_STATUS),
    file_id: nref('files'),
    extracted: { type: 'json', nullable: true },
    notes: ntext(),
  },
  filters: { kind: enumOf(DOC_KINDS), status: enumOf(DOC_STATUS) },
  search: ['title', 'issuer', 'reference', 'notes'],
  dateField: 'due_on',
  sortable: ['due_on', 'received_on', 'created_at', 'title', 'amount_cents'],
  defaultSort: '-created_at',
  present: jsonParse('extracted'),
};

export const availability: ResourceDef = {
  path: 'availability',
  table: 'availability',
  entity: 'availability',
  shape: {
    label: ns(100),
    weekday: { type: 'int', min: 0, max: 6, nullable: true },
    on_date: ndate,
    until_on: ndate,
    start_time: { type: 'time', required: true },
    end_time: { type: 'time', required: true },
    kind: enumOf(['available', 'unavailable'] as const),
  },
  filters: { weekday: { type: 'int', min: 0, max: 6, nullable: true }, kind: enumOf(['available', 'unavailable'] as const) },
  dateField: 'on_date',
  sortable: ['weekday', 'on_date', 'start_time'],
  defaultSort: 'weekday',
  beforeWrite(_ctx, data, _mode, existing) {
    // Passage en récurrent : la plage de dates n'a plus de sens
    if (data.weekday !== undefined && data.weekday !== null) data.until_on ??= null;
    const merged = { ...existing, ...data };
    const has = (v: unknown) => v !== null && v !== undefined;
    if (has(merged.weekday) === has(merged.on_date)) {
      throw badRequest('Indiquez soit un jour de semaine (récurrent), soit une date (ponctuel)');
    }
    if (String(merged.start_time) >= String(merged.end_time)) throw badRequest("L'heure de fin doit suivre l'heure de début");
    if (has(merged.until_on)) {
      if (!has(merged.on_date)) throw badRequest('« Jusqu’au » ne s’applique qu’à un créneau ponctuel (date)');
      const from = String(merged.on_date);
      const to = String(merged.until_on);
      if (to < from) throw badRequest('« Jusqu’au » doit suivre la date de début');
      if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 365) throw badRequest('Plage de dates limitée à un an');
      if (to === from) data.until_on = null;
    }
  },
};

export const scheduleBlocks: ResourceDef = {
  path: 'schedule-blocks',
  table: 'schedule_blocks',
  entity: 'schedule_block',
  shape: {
    task_id: ref('tasks'),
    start_at: { type: 'datetime', required: true },
    end_at: { type: 'datetime', required: true },
    locked: bool,
  },
  filters: { task_id: ref('tasks', false) },
  sortable: ['start_at'],
  defaultSort: 'start_at',
  beforeWrite(_ctx, data, _mode, existing) {
    const m = { ...existing, ...data };
    if (String(m.start_at) >= String(m.end_at)) throw badRequest('Bloc horaire invalide');
  },
};

// ------------------------------------------------------------------ Finances
const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;

export const accounts: ResourceDef = {
  path: 'accounts',
  table: 'accounts',
  entity: 'account',
  shape: {
    code: { type: 'string', max: 20, required: true, pattern: /^[0-9A-Za-z.-]+$/ },
    name: s(100, true),
    type: enumOf(ACCOUNT_TYPES, true),
    is_bank: bool,
    iban: { type: 'string', max: 34, nullable: true, pattern: /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/ },
    currency: CURRENCY,
    archived: bool,
  },
  filters: { type: enumOf(ACCOUNT_TYPES), is_bank: bool, archived: bool },
  search: ['code', 'name'],
  sortable: ['code', 'name', 'type'],
  defaultSort: 'code',
  beforeDelete(ctx, existing) {
    const n = (ctx.db.prepare('SELECT COUNT(*) n FROM journal_lines WHERE account_id = ?').get(existing.id as number) as { n: number }).n;
    if (Number(n) > 0) throw conflict('Compte utilisé dans le journal : archivez-le plutôt que de le supprimer');
  },
};

const ENVELOPE_KINDS = ['spending', 'bill', 'reserve', 'savings'] as const;

export const envelopes: ResourceDef = {
  path: 'envelopes',
  table: 'envelopes',
  entity: 'envelope',
  shape: {
    name: s(80, true),
    kind: enumOf(ENVELOPE_KINDS, true),
    monthly_cents: cents(0),
    target_cents: { ...ncents, min: 0 },
    expense_account_id: nref('accounts'),
    color: { type: 'string', max: 7, nullable: true, pattern: /^#[0-9a-fA-F]{6}$/ },
    position: { type: 'int', min: 0, max: 10_000 },
    archived: bool,
  },
  filters: { kind: enumOf(ENVELOPE_KINDS), archived: bool },
  sortable: ['position', 'name'],
  defaultSort: 'position',
  beforeWrite(ctx, data, _mode, existing) {
    if (data.name === undefined) return;
    const dup = ctx.db.prepare('SELECT id FROM envelopes WHERE lower(name) = lower(?) AND id <> ?').get(String(data.name), Number(existing?.id ?? 0));
    if (dup) throw conflict(`Une enveloppe « ${String(data.name)} » existe déjà`);
  },
};

// Porte-monnaie prépayé (badge repas) : réglages modifiables ; création, ouverture et écritures via /api/wallets
export const wallets: ResourceDef = {
  path: 'wallets-config',
  table: 'wallets',
  entity: 'wallet',
  shape: {
    name: s(80, true),
    adjust_envelope_id: nref('envelopes'),
    recharge_pattern: ns(100),
    recharge_step_cents: { type: 'cents' as const, min: 100, max: 100_000 },
    archived: bool,
  },
  ops: { create: false, delete: false },
  sortable: ['name'],
  defaultSort: 'name',
};

// Boutons à prix fixe du badge (prix vide = montant demandé au clic)
export const walletButtons: ResourceDef = {
  path: 'wallet-buttons',
  table: 'wallet_buttons',
  entity: 'wallet_button',
  shape: {
    wallet_id: ref('wallets'),
    label: s(40, true),
    price_cents: { type: 'cents' as const, nullable: true, min: 1, max: 100_000 },
    envelope_id: nref('envelopes'),
    position: { type: 'int', min: 0, max: 10_000 },
    archived: bool,
  },
  filters: { wallet_id: ref('wallets', false), archived: bool },
  sortable: ['position', 'label'],
  defaultSort: 'position',
  beforeWrite(_ctx, data, mode) {
    if (mode === 'update') delete data.wallet_id;
  },
  beforeDelete(ctx, existing) {
    const used = ctx.db.prepare('SELECT 1 FROM wallet_movements WHERE button_id = ?').get(existing.id as number);
    if (used) throw conflict('Bouton déjà utilisé : archivez-le plutôt que de le supprimer');
  },
};

export const envelopeAllocations: ResourceDef = {
  path: 'envelope-allocations',
  table: 'envelope_allocations',
  entity: 'envelope_allocation',
  shape: {
    envelope_id: ref('envelopes'),
    month: { type: 'month', required: true },
    amount_cents: { ...cents(), required: true },
    note: ns(200),
  },
  filters: { envelope_id: ref('envelopes', false), month: { type: 'month' } },
  sortable: ['month', 'created_at'],
  defaultSort: '-month',
};

const PP_STATUS = ['planned', 'paid', 'cancelled'] as const;

export const plannedPayments: ResourceDef = {
  path: 'planned-payments',
  table: 'planned_payments',
  entity: 'planned_payment',
  shape: {
    title: s(200, true),
    envelope_id: nref('envelopes'),
    account_id: nref('accounts'),
    amount_cents: { ...cents(1), required: true },
    due_on: { type: 'date', required: true },
    recurrence: nenum(['monthly', 'quarterly', 'yearly'] as const),
    document_id: nref('documents'),
    status: enumOf(PP_STATUS),
  },
  filters: { status: enumOf(PP_STATUS), envelope_id: nref('envelopes') },
  search: ['title'],
  dateField: 'due_on',
  sortable: ['due_on', 'amount_cents', 'title'],
  defaultSort: 'due_on',
  afterWrite(ctx, row, mode, existing) {
    if (mode === 'update' && row.status === 'paid' && existing?.status !== 'paid' && row.recurrence) {
      insertRow(ctx, plannedPayments, {
        title: row.title, envelope_id: row.envelope_id, account_id: row.account_id, amount_cents: row.amount_cents,
        due_on: nextOccurrence(String(row.due_on), String(row.recurrence)), recurrence: row.recurrence,
      });
    }
  },
};

const BTX_STATUS = ['unmatched', 'matched', 'needs_receipt', 'needs_info', 'joker', 'ignored'] as const;

export const bankTransactions: ResourceDef = {
  path: 'bank-transactions',
  table: 'bank_transactions',
  entity: 'bank_transaction',
  shape: {
    account_id: ref('accounts'),
    booked_on: { type: 'date', required: true },
    amount_cents: { ...cents(), required: true },
    counterparty: ns(200),
    description: ntext(500),
    external_id: ns(100),
    status: enumOf(BTX_STATUS),
    entry_id: nref('journal_entries'),
    note: ntext(1000),
  },
  filters: {
    status: enumOf(BTX_STATUS), account_id: ref('accounts', false), import_id: nref('import_batches'),
    payment_method: enumOf(['card', 'twint', 'transfer', 'direct_debit', 'cash', 'fee', 'other'] as const),
  },
  search: ['counterparty', 'description', 'note', 'reference'],
  present: jsonParse('details', 'suggestion'),
  dateField: 'booked_on',
  sortable: ['booked_on', 'amount_cents', 'status'],
  defaultSort: '-booked_on',
  beforeWrite(_ctx, data, _mode, existing) {
    // Les jokers passent exclusivement par l'endpoint dédié (contrôle du quota mensuel)
    if (data.status === 'joker' && existing?.status !== 'joker') throw badRequest('Utilisez POST /api/bank-transactions/:id/joker');
    // Intégrité : « rapproché » implique une écriture au journal (sinon journal ≠ banque)
    if (data.status === 'matched' && !(data.entry_id ?? existing?.entry_id)) {
      throw badRequest('Comptabilisez le mouvement (POST /api/bank-transactions/:id/book) pour le rapprocher');
    }
    if (existing?.status === 'joker' && data.status && data.status !== 'joker') data.joker_month = null;
  },
};

export const receipts: ResourceDef = {
  path: 'receipts',
  table: 'receipts',
  entity: 'receipt',
  shape: {
    merchant: s(200, true),
    purchased_on: { type: 'date', required: true },
    total_cents: { ...cents(), required: true },
    currency: CURRENCY,
    payment_method: nenum(['card', 'cash', 'twint', 'transfer', 'other'] as const),
    bank_tx_id: nref('bank_transactions'),
    document_id: nref('documents'),
    notes: ntext(),
  },
  filters: { bank_tx_id: nref('bank_transactions') },
  search: ['merchant', 'notes'],
  dateField: 'purchased_on',
  sortable: ['purchased_on', 'total_cents', 'merchant'],
  defaultSort: '-purchased_on',
};

export const receiptItems: ResourceDef = {
  path: 'receipt-items',
  table: 'receipt_items',
  entity: 'receipt_item',
  shape: {
    receipt_id: ref('receipts'),
    label: s(200, true),
    quantity: { type: 'number', min: 0, max: 100_000 },
    total_cents: { ...cents(), required: true },
    envelope_id: nref('envelopes'),
    category: ns(60),
  },
  filters: { receipt_id: ref('receipts', false), envelope_id: nref('envelopes') },
  sortable: ['id', 'total_cents'],
  defaultSort: 'id',
};

const Q_STATUS = ['open', 'answered', 'dismissed'] as const;

export const questions: ResourceDef = {
  path: 'questions',
  table: 'questions',
  entity: 'question',
  shape: {
    entity: enumOf(['bank_transaction', 'receipt', 'document', 'task', 'journal_entry'] as const, true),
    entity_id: { type: 'int', min: 1, required: true },
    question: s(500, true),
    answer: ntext(2000),
    status: enumOf(Q_STATUS),
  },
  filters: { status: enumOf(Q_STATUS), entity: s(40) },
  sortable: ['created_at', 'status'],
  defaultSort: '-created_at',
  beforeWrite(_ctx, data, _mode, existing) {
    if (typeof data.answer === 'string' && data.answer && !existing?.answer) {
      data.status ??= 'answered';
      data.answered_at = nowIso();
    }
  },
};

export const notifications: ResourceDef = {
  path: 'notifications',
  table: 'notifications',
  entity: 'notification',
  shape: { title: s(200, true), body: ntext(2000), url: ns(300), read_at: { type: 'datetime', nullable: true } },
  filters: { read_at: { type: 'datetime', nullable: true } },
  sortable: ['created_at'],
  defaultSort: '-created_at',
};

export const auditLog: ResourceDef = {
  path: 'audit-log',
  table: 'audit_log',
  entity: 'audit',
  shape: {},
  ops: { list: true, get: true, create: false, update: false, delete: false },
  filters: { action: s(40), entity: s(40), channel: enumOf(['web', 'mcp', 'cli', 'shortcut'] as const) },
  sortable: ['ts'],
  defaultSort: '-ts',
  present: jsonParse('details'),
};

export const ALL_RESOURCES: ResourceDef[] = [
  tasks, taskCategories, projects, documents, availability, scheduleBlocks,
  accounts, envelopes, envelopeAllocations, wallets, walletButtons, plannedPayments, bankTransactions, receipts, receiptItems,
  questions, notifications, auditLog,
];

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../db/index.ts';
import type { Config } from '../config.ts';
import type { Router } from '../http/core.ts';
import { HttpError, readJson } from '../http/core.ts';
import { verifyAccess, SCOPE } from '../oauth/service.ts';
import { cors, json } from '../oauth/http.ts';
import { TOOLS, TOOL_INDEX, type ToolContent } from './tools.ts';
import { auditChannel } from '../audit.ts';

/**
 * Serveur MCP, transport « Streamable HTTP » sans état : une requête JSON-RPC par POST, réponse application/json.
 * Versions : cycle de vie classique (initialize). GET/DELETE → 405 (pas de flux serveur, pas de session).
 */

export const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const LATEST = SUPPORTED_VERSIONS[0]!;
const MAX_BODY = 256 * 1024;

export const INSTRUCTIONS = `TDApp est l'organiseur personnel de l'utilisateur (Suisse, CHF) : administratif (factures, courrier, votations, échéances), rangement planifié dans ses créneaux, et finances (grand journal en partie double, budget par enveloppes, rapprochement bancaire).

Règles impératives de l'utilisateur :
1. En cas de doute sur une dépense, TOUJOURS demander une précision ou un détail. Ne jamais comptabiliser une dépense sur une supposition (book_transaction uniquement si la nature est confirmée ou évidente d'après un ticket/une facture).
2. Les jokers (dépenses imprévues sans justification) sont limités à 2 par mois : use_joker seulement si l'utilisateur le demande explicitement.
3. Si un document est illisible ou ambigu (montant, date, référence), demande plutôt que de deviner.
4. Enveloppes, catégories de tâches et créneaux de disponibilité : n'en crée, n'en modifie ou n'en supprime que si l'utilisateur le demande ou accepte ta proposition.
5. Écritures hors banque et corrections (post_manual_entry, set_securities_value, reverse_entry, post_card_statement, cancel_card_statement, correct_entry_allocation, unbook_transaction, link_roundup, merge_transfer_leg, adjust_badge_balance, undo_badge_debit) : montre toujours l'aperçu (appel sans confirmed) et n'écris qu'après l'accord explicite de l'utilisateur.

Usages typiques :
- « J'ai envoyé des photos » → list_documents (À trier) → view_document_file → save_document (+ save_task avec rappel, plan_payment pour une facture, add_receipt pour un ticket). Votation : save_task catégorie admin avec due_on = date du scrutin et un rappel quelques jours avant.
- « Fais le point sur mes dépenses » → list_open_questions / list_transactions_to_process, pose les questions, puis book_transaction / add_receipt / answer_question.
- « Je veux ranger le garage » → propose un découpage en petites étapes estimées (15–45 min), puis save_project avec steps et get_agenda replan=true.
- Tâches du quotidien (lessive, courses…) : save_task avec la catégorie adaptée (list_reference_data).
- « Samedi je ne suis pas là », « ajoute le mercredi soir » → save_availability (kind=unavailable pour une absence). « Je fais le tri du garage samedi à 9h » → get_agenda puis pin_block : l'utilisateur veut s'engager, le bloc verrouillé ne bougera plus.
- « Mes actions valent X au JJ.MM » → get_account_ledger 1060, puis set_securities_value (aperçu → accord → confirmed=true). Reprise initiale : contrepartie 2900. Une erreur se corrige par reverse_entry, jamais par suppression.
- « Voici mon relevé de carte » → view_document_file, toutes les lignes avec leur enveloppe (demande celles que tu ne connais pas), puis post_card_statement (aperçu → accord → confirmed=true).
- « Cette dépense n'était pas des courses mais un cadeau » → get_entry_allocation (entry_id ou bank_transaction_id), propose la nouvelle ventilation complète, puis correct_entry_allocation avec le motif (aperçu → accord → confirmed=true). Le montant total et le lien bancaire ne changent pas.
- Crédit d'arrondi (« Crédit issu de l'épargne par arrondi ») : jamais book_transaction, toujours link_roundup (rattaché à son achat par la date et l'heure). Mouvement comptabilisé par erreur → unbook_transaction, puis refaire (aperçu → accord → confirmed=true).
- Virement entre mes comptes : ses deux jambes (une par relevé) partagent UNE écriture. « Vérifie les virements internes » → list_duplicate_transfers, puis merge_transfer_leg pour chaque doublon (aperçu → accord → confirmed=true).
- Badge repas Bell (porte-monnaie prépayé, compte 1050) : une recharge bancaire est un virement vers le badge, jamais une dépense. « J'ai pris un repas et un café au badge » → get_badge puis add_badge_debit (un appel par article, bouton ou saisie libre avec enveloppe). « Mon ticket affiche 23.40 » → adjust_badge_balance (aperçu → accord → confirmed=true) ; le premier appel fixe le solde d'ouverture.
- Montants en CHF avec 2 décimales ; dates AAAA-MM-JJ. Réponds en français.`;

interface RpcRequest { jsonrpc?: string; id?: string | number | null; method?: unknown; params?: unknown }

const rpcError = (id: RpcRequest['id'], code: number, message: string, data?: unknown) =>
  ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
const rpcResult = (id: RpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result });

function allowedOrigin(config: Config, origin: string): boolean {
  if (origin === config.appOrigin || origin === 'https://claude.ai' || origin === 'https://claude.com') return true;
  try {
    const u = new URL(origin);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  } catch { return false; }
}

function toolList() {
  return TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...t.annotations } }));
}

async function callTool(db: DB, config: Config, router: Router, userId: number, ip: string, params: Record<string, unknown>) {
  const tool = TOOL_INDEX.get(String(params.name));
  if (!tool) return { error: { code: -32602, message: `Outil inconnu : ${String(params.name)}` } };
  const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {}) as Record<string, unknown>;
  try {
    const out = await auditChannel.run('mcp', () => tool.run({ db, config, router, userId, ip }, args));
    if (out && typeof out === 'object' && 'content' in out && Array.isArray((out as { content: unknown }).content)) {
      return { result: { content: (out as { content: ToolContent[] }).content } };
    }
    const text = JSON.stringify(out ?? { ok: true });
    const structured = out && typeof out === 'object' && !Array.isArray(out) ? { structuredContent: out } : {};
    return { result: { content: [{ type: 'text', text }], ...structured } };
  } catch (e) {
    if (e instanceof HttpError) {
      const details = e.details ? ` ${JSON.stringify(e.details)}` : '';
      return { result: { content: [{ type: 'text', text: `Erreur (${e.status} ${e.code}) : ${e.message}${details}` }], isError: true } };
    }
    console.error(`[mcp] ${tool.name}`, e);
    return { result: { content: [{ type: 'text', text: 'Erreur interne du serveur TDApp.' }], isError: true } };
  }
}

async function dispatch(db: DB, config: Config, router: Router, userId: number, ip: string, msg: RpcRequest): Promise<unknown | null> {
  const isNotification = msg.id === undefined;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // Réponse JSON-RPC d'un client (aucune requête serveur→client n'est émise) ou message invalide
    return isNotification || 'result' in msg || 'error' in msg ? null : rpcError(msg.id, -32600, 'Requête JSON-RPC invalide');
  }
  if (isNotification) return null;
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
  switch (msg.method) {
    case 'initialize': {
      const requested = String(params.protocolVersion ?? '');
      return rpcResult(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'tdapp', title: 'TDApp', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, { tools: toolList() });
    case 'tools/call': {
      const r = await callTool(db, config, router, userId, ip, params);
      return 'error' in r ? rpcError(msg.id, r.error!.code, r.error!.message) : rpcResult(msg.id, r.result);
    }
    case 'resources/list':
      return rpcResult(msg.id, { resources: [] });
    case 'prompts/list':
      return rpcResult(msg.id, { prompts: [] });
    default:
      return rpcError(msg.id, -32601, `Méthode non prise en charge : ${msg.method}`);
  }
}

export async function handleMcp(
  req: IncomingMessage, res: ServerResponse, db: DB, config: Config, router: Router, ip: string, limit: (key: string) => number,
): Promise<void> {
  if (!config.mcp.enabled) { json(res, 404, { error: 'not_found' }); return; }
  cors(res);
  const method = req.method ?? 'GET';
  if (method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }

  // Anti DNS-rebinding : une origine présente doit être connue (une requête serveur-à-serveur n'en a pas)
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== 'null' && !allowedOrigin(config, origin)) {
    json(res, 403, rpcError(null, -32600, 'Origine refusée'));
    return;
  }

  const auth = verifyAccess(db, config, req.headers.authorization);
  if (!auth) {
    const meta = `${config.appOrigin}/.well-known/oauth-protected-resource/mcp`;
    json(res, 401, rpcError(null, -32001, 'Authentification requise'), {
      // error="invalid_token" si un jeton a été présenté (expiré/révoqué) : incite le client à rafraîchir
      'WWW-Authenticate': `Bearer resource_metadata="${meta}", scope="${SCOPE}"${req.headers.authorization ? ', error="invalid_token"' : ''}`,
    });
    return;
  }

  if (method !== 'POST') {
    json(res, 405, rpcError(null, -32600, 'Seul POST est pris en charge (pas de flux SSE ni de session)'), { Allow: 'POST' });
    return;
  }

  const wait = limit(`${auth.userId}:mcp`);
  if (wait) { json(res, 429, rpcError(null, -32000, 'Trop de requêtes'), { 'Retry-After': String(wait) }); return; }

  const pv = req.headers['mcp-protocol-version'];
  if (typeof pv === 'string' && pv && !SUPPORTED_VERSIONS.includes(pv)) {
    json(res, 400, rpcError(null, -32600, `Version de protocole non prise en charge : ${pv}`, { supported: SUPPORTED_VERSIONS }));
    return;
  }

  let body: unknown;
  try {
    body = await readJson(req, MAX_BODY);
  } catch (e) {
    const he = e instanceof HttpError ? e : null;
    json(res, he?.status ?? 400, rpcError(null, -32700, he?.message ?? 'JSON invalide'));
    return;
  }

  if (Array.isArray(body)) {
    // Lots JSON-RPC (révision 2025-03-26)
    if (body.length === 0 || body.length > 20) { json(res, 400, rpcError(null, -32600, 'Lot invalide')); return; }
    const out = [];
    for (const m of body) {
      const r = await dispatch(db, config, router, auth.userId, ip, (m ?? {}) as RpcRequest);
      if (r) out.push(r);
    }
    if (!out.length) { res.statusCode = 202; res.end(); return; }
    json(res, 200, out);
    return;
  }
  if (!body || typeof body !== 'object') { json(res, 400, rpcError(null, -32600, 'Requête JSON-RPC invalide')); return; }
  const r = await dispatch(db, config, router, auth.userId, ip, body as RpcRequest);
  if (r === null) { res.statusCode = 202; res.end(); return; }
  json(res, 200, r);
}

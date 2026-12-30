import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../db/index.ts';
import type { Config } from '../config.ts';
import { HttpError, type Ctx, type Router } from '../http/core.ts';
import { auditChannel } from '../audit.ts';

/**
 * Appel interne d'une route de l'API au nom de l'utilisateur, pour les outils MCP.
 * Réutilise exactement la même validation, les mêmes règles métier et le même audit (canal « mcp »).
 * Seules les routes explicitement autorisées sont accessibles (jamais /api/auth/*).
 */
const ID = '\\d+';
const ALLOWED: [string, RegExp][] = ([
  ['GET', '/api/dashboard'],
  ['GET', '/api/accounts'],
  ['GET', '/api/envelopes'], ['POST', '/api/envelopes'], ['PATCH', `/api/envelopes/${ID}`],
  ['GET', `/api/finance/ledger/${ID}`], ['GET', `/api/journal/${ID}`],
  ['GET', `/api/journal/${ID}/allocation`], ['POST', `/api/journal/${ID}/reallocate`],
  ['POST', '/api/finance/manual-entries'], ['POST', '/api/finance/valuations'], ['POST', `/api/finance/manual-entries/${ID}/reverse`],
  ['POST', '/api/finance/card-statements'], ['POST', `/api/finance/card-statements/${ID}/cancel`],
  ['GET', '/api/wallets'], ['GET', `/api/wallets/${ID}`], ['GET', `/api/wallets/${ID}/movements`],
  ['POST', `/api/wallets/${ID}/debits`], ['POST', `/api/wallets/${ID}/undo`], ['POST', `/api/wallets/${ID}/adjust`],
  ['GET', '/api/finance/envelopes'], ['GET', `/api/finance/envelopes/${ID}/movements`],
  ['GET', '/api/task-categories'], ['POST', '/api/task-categories'], ['PATCH', `/api/task-categories/${ID}`],
  ['GET', '/api/projects'], ['GET', `/api/projects/${ID}`], ['POST', '/api/projects'], ['PATCH', `/api/projects/${ID}`],
  ['GET', '/api/documents'], ['GET', `/api/documents/${ID}`], ['POST', '/api/documents'], ['PATCH', `/api/documents/${ID}`],
  ['GET', '/api/tasks'], ['GET', `/api/tasks/${ID}`], ['POST', '/api/tasks'], ['PATCH', `/api/tasks/${ID}`],
  ['GET', '/api/schedule'], ['POST', '/api/schedule/plan'],
  ['GET', '/api/availability'], ['POST', '/api/availability'], ['PATCH', `/api/availability/${ID}`], ['DELETE', `/api/availability/${ID}`],
  ['GET', `/api/schedule-blocks/${ID}`], ['POST', '/api/schedule-blocks'], ['PATCH', `/api/schedule-blocks/${ID}`],
  ['POST', '/api/planned-payments'],
  ['GET', '/api/bank-transactions'], ['GET', `/api/bank-transactions/${ID}`], ['POST', `/api/bank-transactions/${ID}/book`], ['POST', `/api/bank-transactions/${ID}/joker`],
  ['POST', `/api/bank-transactions/${ID}/unbook`], ['POST', `/api/bank-transactions/${ID}/link-roundup`],
  ['GET', '/api/bank/transfer-duplicates'], ['POST', `/api/bank-transactions/${ID}/merge-transfer`],
  ['POST', '/api/bank/reconcile'],
  ['GET', '/api/receipts'], ['GET', `/api/receipts/${ID}`], ['POST', '/api/receipts'], ['DELETE', `/api/receipts/${ID}`], ['POST', '/api/receipt-items'],
  ['GET', '/api/questions'], ['PATCH', `/api/questions/${ID}`],
] as [string, string][]).map(([m, p]) => [m, new RegExp(`^${p}$`)]);

export interface Caller {
  db: DB;
  config: Config;
  router: Router;
  userId: number;
  ip: string;
}

export async function callApi<T = unknown>(c: Caller, method: string, path: string, body?: unknown): Promise<T> {
  const url = new URL(path, 'http://internal');
  if (!ALLOWED.some(([m, r]) => m === method && r.test(url.pathname))) throw new HttpError(403, 'forbidden', `Route non accessible via MCP : ${method} ${url.pathname}`);
  const match = c.router.match(method, url.pathname);
  if (match === null) throw new HttpError(404, 'not_found', 'Route inconnue');
  if (match === 'method_not_allowed') throw new HttpError(405, 'method_not_allowed', 'Méthode non autorisée');
  if (match.route.opts.auth === 'public' || match.route.opts.auth === 'mfa' || match.route.opts.recentAuthMinutes) {
    throw new HttpError(403, 'forbidden', 'Opération réservée à l’interface web');
  }
  const headers: Record<string, string | number | string[]> = {};
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader: (k: string, v: string | number | string[]) => { headers[k.toLowerCase()] = v; },
    getHeader: (k: string) => headers[k.toLowerCase()],
    end: () => undefined,
  } as unknown as ServerResponse;
  const ctx: Ctx = {
    // Requête factice : tout accès au flux brut échoue explicitement (seul ctx.body() est fourni)
    req: new Proxy({ headers: {}, method }, {
      get(t, k) {
        if (k in t) return t[k as keyof typeof t];
        throw new HttpError(500, 'internal', `Accès non pris en charge à req.${String(k)} via MCP`);
      },
    }) as unknown as IncomingMessage,
    res, db: c.db, config: c.config, url, method, params: match.params, ip: c.ip,
    auth: { userId: c.userId, sessionId: 0, stage: 'active', reauthAt: null, via: 'token' },
    cookies: {},
    body: async () => body ?? {},
  };
  return auditChannel.run('mcp', async () => (await match.route.handler(ctx)) as T);
}

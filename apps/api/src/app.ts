import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from './db/index.ts';
import type { Config } from './config.ts';
import {
  Router, HttpError, sendJson, readJson, parseCookies, clientIp, forbidden, unauthorized, type Ctx,
} from './http/core.ts';
import { securityHeaders, RateLimiter } from './http/security.ts';
import { serveStatic } from './http/static.ts';
import { cookieName, resolveSession } from './auth/service.ts';
import { registerAuthRoutes } from './auth/routes.ts';
import { registerResource } from './resources/crud.ts';
import { ALL_RESOURCES } from './resources/definitions.ts';
import { registerFinanceRoutes } from './finance/routes.ts';
import { registerFileRoutes, RAW_SENT } from './files/routes.ts';
import { registerTokenRoutes, resolveToken } from './auth/tokens.ts';
import { registerScheduleRoutes } from './schedule/routes.ts';
import { registerPushRoutes } from './notify/routes.ts';
import { registerBankRoutes } from './bank/routes.ts';
import { registerOAuthRoutes } from './oauth/routes.ts';
import { handleOAuth } from './oauth/http.ts';
import { handleMcp } from './mcp/server.ts';

export const CSRF_HEADER = 'x-tdapp-csrf';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function buildRouter(): Router {
  const r = new Router();
  registerAuthRoutes(r);
  registerFinanceRoutes(r);
  registerFileRoutes(r);
  registerTokenRoutes(r);
  registerScheduleRoutes(r);
  registerPushRoutes(r);
  registerBankRoutes(r);
  registerOAuthRoutes(r);
  for (const def of ALL_RESOURCES) registerResource(r, def);
  return r;
}

/** Traduit les erreurs SQLite de contrainte en erreurs HTTP lisibles. */
function mapError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  const err = e as { code?: string; errcode?: number; message?: string };
  if (err?.code === 'ERR_SQLITE_ERROR') {
    const msg = err.message ?? '';
    if (msg.includes('FOREIGN KEY')) return new HttpError(409, 'constraint', 'Référence invalide ou élément encore utilisé');
    if (msg.includes('UNIQUE')) return new HttpError(409, 'duplicate', 'Cet élément existe déjà');
    if (msg.includes('CHECK') || msg.includes('NOT NULL')) return new HttpError(400, 'constraint', 'Données incohérentes');
  }
  return new HttpError(500, 'internal', 'Erreur interne');
}

export function createApp(db: DB, config: Config) {
  const router = buildRouter();
  const globalLimiter = new RateLimiter(600, 60_000);
  const authLimiter = new RateLimiter(config.env === 'test' ? 1000 : 10, 60_000);
  // Import de plusieurs factures d'un coup : 120 fichiers/min
  const uploadLimiter = new RateLimiter(120, 60_000);
  const oauthLimiter = new RateLimiter(config.env === 'test' ? 1000 : 60, 60_000);
  const mcpLimiter = new RateLimiter(config.env === 'test' ? 1000 : 240, 60_000);

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res, config.cookieSecure);
    const url = new URL(req.url ?? '/', 'http://internal');
    const method = req.method ?? 'GET';
    const ip = clientIp(req, config.trustProxy);

    if (url.pathname === '/healthz') {
      res.setHeader('Content-Type', 'text/plain');
      res.end('ok');
      return;
    }
    // Connecteur MCP (claude.ai / Claude Desktop) : OAuth 2.1 + JSON-RPC, authentification par jeton porteur
    if (url.pathname === '/mcp') {
      if (globalLimiter.check(ip)) { res.statusCode = 429; res.end(); return; }
      await handleMcp(req, res, db, config, router, ip, (k) => mcpLimiter.check(k));
      return;
    }
    if (await handleOAuth(req, res, url, db, config, ip, (k) => oauthLimiter.check(k))) return;

    if (!url.pathname.startsWith('/api/')) {
      serveStatic(config.webDist, req, res, url.pathname);
      return;
    }

    try {
      const wait = globalLimiter.check(ip);
      if (wait) {
        res.setHeader('Retry-After', String(wait));
        throw new HttpError(429, 'rate_limited', 'Trop de requêtes');
      }

      // Jeton d'API (Raccourci iOS) : pas de cookie ambiant → pas de risque CSRF, mais portée strictement limitée
      const bearer = req.headers.authorization;
      const usesToken = typeof bearer === 'string' && bearer.startsWith('Bearer ');

      // ---- Anti-CSRF : en-tête personnalisé (force un preflight cross-origin, jamais autorisé) + contrôle d'origine
      if (!SAFE_METHODS.has(method) && !usesToken) {
        if (req.headers[CSRF_HEADER] !== '1') throw forbidden('En-tête anti-CSRF manquant');
        const origin = req.headers.origin;
        if (origin && origin !== config.appOrigin) throw forbidden('Origine refusée');
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') throw forbidden('Requête inter-sites refusée');
      }

      const match = router.match(method, url.pathname);
      if (match === null) throw new HttpError(404, 'not_found', 'Route inconnue');
      if (match === 'method_not_allowed') throw new HttpError(405, 'method_not_allowed', 'Méthode non autorisée');
      const { route, params } = match;

      if (route.opts.rateLimit === 'auth') {
        const w = authLimiter.check(`${ip}:auth`);
        if (w) {
          res.setHeader('Retry-After', String(w));
          throw new HttpError(429, 'rate_limited', `Trop de tentatives, réessayez dans ${w} s`);
        }
      }

      if (route.opts.rateLimit === 'upload') {
        const w = uploadLimiter.check(`${ip}:upload`);
        if (w) {
          res.setHeader('Retry-After', String(w));
          throw new HttpError(429, 'rate_limited', 'Trop d’envois, réessayez plus tard');
        }
      }

      const cookies = usesToken ? {} : parseCookies(req.headers.cookie);
      let auth = usesToken ? null : resolveSession(db, config, cookies[cookieName(config)]);
      if (usesToken) {
        if (!route.opts.tokenScope) throw forbidden('Ce jeton ne donne pas accès à cette ressource');
        const t = resolveToken(db, bearer);
        if (!t || t.scope !== route.opts.tokenScope) throw unauthorized('Jeton invalide ou expiré');
        auth = { userId: t.userId, sessionId: 0, stage: 'active', reauthAt: null, via: 'token' };
      }
      const level = route.opts.auth ?? 'user';
      if (level === 'user' && auth?.stage !== 'active') throw unauthorized();
      if (level === 'mfa' && auth?.stage !== 'mfa_pending') throw unauthorized('Étape de connexion invalide');
      if (route.opts.recentAuthMinutes && auth) {
        const t = auth.reauthAt ? Date.parse(auth.reauthAt) : 0;
        if (Date.now() - t > route.opts.recentAuthMinutes * 60_000) {
          throw new HttpError(403, 'reauth_required', 'Confirmez votre identité pour cette opération');
        }
      }

      let bodyPromise: Promise<unknown> | undefined;
      const ctx: Ctx = {
        req, res, db, config, url, method, params, ip, auth, cookies,
        body: () => (bodyPromise ??= readJson(req)),
      };
      const result = await route.handler(ctx);
      if (result === RAW_SENT) return;
      sendJson(res, res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, result ?? { ok: true });
    } catch (e) {
      const he = mapError(e);
      if (he.status >= 500) console.error(`[api] ${method} ${url.pathname}`, e);
      if (!res.headersSent) sendJson(res, he.status, { error: he.code, message: he.message, details: he.details });
      else res.end();
    }
  };
}

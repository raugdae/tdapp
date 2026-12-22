import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../db/index.ts';
import type { Config } from '../config.ts';
import { HttpError, readJson } from '../http/core.ts';
import { OAuthError, RedirectError, SCOPE, registerClient, revokeToken, startAuthorization, tokenRequest } from './service.ts';

/** Points d'accès OAuth publics (hors /api : pas de cookie, pas d'anti-CSRF, CORS ouvert — authentification par PKCE/jeton). */

export function cors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  res.setHeader('Access-Control-Max-Age', '600');
}

export function json(res: ServerResponse, status: number, data: unknown, extra: Record<string, string> = {}): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  res.end(JSON.stringify(data));
}

export function protectedResourceMetadata(config: Config) {
  return {
    resource: config.mcp.resource,
    authorization_servers: [config.appOrigin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'TDApp',
  };
}

export function authorizationServerMetadata(config: Config) {
  const o = config.appOrigin;
  return {
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    revocation_endpoint: `${o}/oauth/revoke`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
}

function readForm(req: IncomingMessage, limit = 16 * 1024): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!ct.startsWith('application/x-www-form-urlencoded')) {
      reject(new OAuthError(400, 'invalid_request', 'Content-Type application/x-www-form-urlencoded attendu'));
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new OAuthError(413, 'invalid_request', 'Corps trop volumineux')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function errorPage(res: ServerResponse, status: number, msg: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(`TDApp – autorisation impossible : ${msg}`);
}

/** Renvoie true si la requête a été traitée. `limit` = contrôle de débit (renvoie un délai en s, ou 0). */
export async function handleOAuth(
  req: IncomingMessage, res: ServerResponse, url: URL, db: DB, config: Config, ip: string, limit: (key: string) => number,
): Promise<boolean> {
  const p = url.pathname;
  const method = req.method ?? 'GET';
  const isWellKnown = p.startsWith('/.well-known/oauth-');
  if (!isWellKnown && !p.startsWith('/oauth/')) return false;

  if (!config.mcp.enabled) { json(res, 404, { error: 'not_found' }); return true; }
  cors(res);
  if (method === 'OPTIONS') { res.statusCode = 204; res.end(); return true; }

  // ---- Métadonnées (RFC 9728 : racine + variante suffixée par le chemin /mcp ; RFC 8414)
  if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp') {
    if (method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' }); return true; }
    json(res, 200, protectedResourceMetadata(config), { 'Cache-Control': 'public, max-age=300' });
    return true;
  }
  if (p === '/.well-known/oauth-authorization-server') {
    if (method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' }); return true; }
    json(res, 200, authorizationServerMetadata(config), { 'Cache-Control': 'public, max-age=300' });
    return true;
  }

  try {
    const wait = limit(`${ip}:oauth`);
    if (wait) { json(res, 429, { error: 'slow_down', error_description: 'Trop de requêtes' }, { 'Retry-After': String(wait) }); return true; }

    if (p === '/oauth/register' && method === 'POST') {
      let body: unknown;
      try { body = await readJson(req, 16 * 1024); } catch (e) { throw new OAuthError(400, 'invalid_client_metadata', e instanceof HttpError ? e.message : 'JSON invalide'); }
      json(res, 201, registerClient(db, config, body, ip));
      return true;
    }

    if (p === '/oauth/authorize' && method === 'GET') {
      try {
        const r = startAuthorization(db, config, url.searchParams, ip);
        // Les cookies SameSite=Strict ne suivent pas une navigation venant de claude.ai :
        // on passe la main à la SPA, qui confirme avec la session (requêtes same-origin).
        res.statusCode = 302;
        res.setHeader('Location', `${config.appOrigin}/autoriser?req=${encodeURIComponent(r.id)}`);
        res.setHeader('Cache-Control', 'no-store');
        res.end();
      } catch (e) {
        if (e instanceof RedirectError) {
          res.statusCode = 302;
          res.setHeader('Location', e.url);
          res.end();
        } else if (e instanceof OAuthError) errorPage(res, e.status, e.message);
        else throw e;
      }
      return true;
    }

    if (p === '/oauth/token' && method === 'POST') {
      json(res, 200, tokenRequest(db, config, await readForm(req), ip), { Pragma: 'no-cache' });
      return true;
    }

    if (p === '/oauth/revoke' && method === 'POST') {
      revokeToken(db, await readForm(req));
      json(res, 200, {});
      return true;
    }

    json(res, 404, { error: 'not_found' });
    return true;
  } catch (e) {
    if (e instanceof OAuthError) {
      json(res, e.status, { error: e.error, error_description: e.message });
      return true;
    }
    console.error('[oauth]', e);
    json(res, 500, { error: 'server_error' });
    return true;
  }
}

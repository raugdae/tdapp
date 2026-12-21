import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../db/index.ts';
import type { Config } from '../config.ts';

export class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message?: string, details?: unknown) {
    super(message ?? code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, 'bad_request', msg, details);
export const unauthorized = (msg = 'Authentification requise') => new HttpError(401, 'unauthorized', msg);
export const forbidden = (msg = 'Accès refusé') => new HttpError(403, 'forbidden', msg);
export const notFound = (msg = 'Introuvable') => new HttpError(404, 'not_found', msg);
export const conflict = (msg: string) => new HttpError(409, 'conflict', msg);

export interface AuthInfo {
  userId: number;
  sessionId: number;
  stage: 'mfa_pending' | 'active';
  reauthAt: string | null;
  /** 'token' = jeton d'API (sessionId = 0) */
  via?: 'session' | 'token';
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  db: DB;
  config: Config;
  url: URL;
  method: string;
  params: Record<string, string>;
  ip: string;
  auth: AuthInfo | null;
  /** Cookies de la requête */
  cookies: Record<string, string>;
  /** Corps JSON parsé (lazy) */
  body: () => Promise<unknown>;
}

export type Handler = (ctx: Ctx) => Promise<unknown> | unknown;

export interface RouteOptions {
  /** 'public' : pas de session ; 'mfa' : session mfa_pending acceptée ; 'user' (défaut) : session active */
  auth?: 'public' | 'mfa' | 'user';
  /** Exige une ré-authentification récente (minutes) */
  recentAuthMinutes?: number;
  /** Clé de limitation de débit spécifique (ex: 'auth') */
  rateLimit?: 'auth' | 'upload' | 'default';
  /** Route aussi accessible avec un jeton d'API (Authorization: Bearer) de cette portée */
  tokenScope?: 'upload';
}

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
  opts: RouteOptions;
}

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler, opts: RouteOptions = {}): void {
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, opts });
  }
  get(p: string, h: Handler, o?: RouteOptions) { this.add('GET', p, h, o); }
  post(p: string, h: Handler, o?: RouteOptions) { this.add('POST', p, h, o); }
  patch(p: string, h: Handler, o?: RouteOptions) { this.add('PATCH', p, h, o); }
  put(p: string, h: Handler, o?: RouteOptions) { this.add('PUT', p, h, o); }
  delete(p: string, h: Handler, o?: RouteOptions) { this.add('DELETE', p, h, o); }

  match(method: string, pathname: string): { route: Route; params: Record<string, string> } | 'method_not_allowed' | null {
    const segs = pathname.split('/').filter(Boolean);
    let pathMatched = false;
    for (const route of this.routes) {
      if (route.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = route.parts[i]!;
        const s = segs[i]!;
        if (p.startsWith(':')) {
          try { params[p.slice(1)] = decodeURIComponent(s); } catch { ok = false; break; }
        } else if (p !== s) { ok = false; break; }
      }
      if (!ok) continue;
      pathMatched = true;
      if (route.method === method) return { route, params };
    }
    return pathMatched ? 'method_not_allowed' : null;
  }
}

export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = data === undefined ? '' : JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

const MAX_JSON = 1024 * 1024; // 1 Mo

export function readJson(req: IncomingMessage, limit = MAX_JSON): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] ?? '';
    if (!ct.toLowerCase().startsWith('application/json')) {
      // corps vide toléré
      if (req.headers['content-length'] === '0' || req.headers['content-length'] === undefined && !req.headers['transfer-encoding']) {
        resolve({});
        return;
      }
      reject(new HttpError(415, 'unsupported_media_type', 'Content-Type application/json attendu'));
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'payload_too_large', 'Corps trop volumineux'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(badRequest('JSON invalide'));
      }
    });
    req.on('error', reject);
  });
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && !(k in out)) {
      try { out[k] = decodeURIComponent(v); } catch { /* ignore */ }
    }
  }
  return out;
}

export interface CookieOpts {
  maxAgeSec?: number;
  secure: boolean;
  path?: string;
}

export function setCookie(res: ServerResponse, name: string, value: string, o: CookieOpts): void {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${o.path ?? '/'}`, 'HttpOnly', 'SameSite=Strict'];
  if (o.secure) parts.push('Secure');
  if (o.maxAgeSec !== undefined) parts.push(`Max-Age=${o.maxAgeSec}`);
  const prev = res.getHeader('Set-Cookie');
  const list = Array.isArray(prev) ? prev : prev ? [String(prev)] : [];
  res.setHeader('Set-Cookie', [...list, parts.join('; ')]);
}

export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    // Un seul proxy de confiance (Traefik) : on prend la DERNIÈRE adresse, celle qu'il a ajoutée.
    // Les premières entrées peuvent être forgées par le client (contournement du rate limit).
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff.join(',') : xff;
    const last = raw?.split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

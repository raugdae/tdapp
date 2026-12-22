import type { DB } from '../db/index.ts';
import { nowIso, tx } from '../db/index.ts';
import type { Config } from '../config.ts';
import { randomToken, sha256, sha256Hex } from '../crypto/secretbox.ts';
import { audit } from '../audit.ts';

/**
 * Serveur d'autorisation OAuth 2.1 minimal, dédié au connecteur MCP.
 * - clients publics uniquement (token_endpoint_auth_method = none), PKCE S256 obligatoire
 * - jetons opaques aléatoires, stockés hachés ; audience liée (RFC 8707)
 * - rotation des jetons de rafraîchissement avec détection de réutilisation (révocation de la famille)
 */

export const SCOPE = 'tdapp';
const CODE_TTL_MS = 5 * 60_000;
const REQUEST_TTL_MS = 10 * 60_000;
const MAX_CLIENTS = 50;
const MAX_REGISTRATIONS_PER_HOUR = 30;
const MAX_PENDING_PER_CLIENT = 5;
const MAX_PENDING = 200;
const REFRESH_GRACE_MS = 30_000;

export class OAuthError extends Error {
  status: number;
  error: string;
  constructor(status: number, error: string, description: string) {
    super(description);
    this.status = status;
    this.error = error;
  }
}
const invalid = (error: string, description: string, status = 400) => new OAuthError(status, error, description);

// ------------------------------------------------------------------ redirect URIs
export function isAllowedRedirect(config: Config, uri: string): boolean {
  if (config.mcp.redirectUris.includes(uri)) return true;
  // Clients natifs (ex. Claude Code) : boucle locale, port quelconque (RFC 8252 §7.3)
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') && !u.username && !u.password && !u.hash;
}

// ------------------------------------------------------------------ clients (RFC 7591)
export interface ClientRow { id: number; client_id: string; client_name: string; redirect_uris: string; created_at: string; last_used_at: string | null }

export function registerClient(db: DB, config: Config, body: unknown, ip: string) {
  const b = (body ?? {}) as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 3 || !uris.every((u) => typeof u === 'string' && u.length <= 300)) {
    throw invalid('invalid_redirect_uri', 'redirect_uris requis');
  }
  const bad = (uris as string[]).filter((u) => !isAllowedRedirect(config, u));
  if (bad.length) throw invalid('invalid_redirect_uri', `URI de retour non autorisée : ${bad[0]}`);
  const grants = (b.grant_types as unknown[] | undefined) ?? ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
    throw invalid('invalid_client_metadata', 'grant_types non pris en charge');
  }
  const rawName = typeof b.client_name === 'string' ? b.client_name : 'Client MCP';
  const name = rawName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) || 'Client MCP';
  const clientId = `mcp_${randomToken(18)}`;
  const createdAt = nowIso();
  tx(db, () => {
    pruneClients(db);
    db.prepare('INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)')
      .run(clientId, name, JSON.stringify(uris), createdAt);
  });
  // Pas d'entrée d'audit ici : point d'accès public, ce serait un vecteur de remplissage disque (le consentement, lui, est audité)
  void ip;
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.parse(createdAt) / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

export function getClient(db: DB, clientId: string): ClientRow | undefined {
  return db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId) as ClientRow | undefined;
}

/**
 * Les clients enregistrés mais jamais autorisés sont éphémères (Claude en recrée un à chaque connexion) :
 * supprimés après 24 h. On ne supprime JAMAIS un client récent pour faire de la place (sinon un tiers pourrait
 * interrompre une connexion légitime en cours) : au-delà des plafonds, l'enregistrement est refusé.
 */
function pruneClients(db: DB, forInsert = true): void {
  const stale = new Date(Date.now() - 24 * 3600_000).toISOString();
  db.prepare(
    `DELETE FROM oauth_clients WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oauth_clients.client_id)`,
  ).run(stale);
  if (!forInsert) return;
  const hour = new Date(Date.now() - 3600_000).toISOString();
  const recent = (db.prepare('SELECT COUNT(*) n FROM oauth_clients WHERE created_at > ?').get(hour) as { n: number }).n;
  const total = (db.prepare('SELECT COUNT(*) n FROM oauth_clients').get() as { n: number }).n;
  if (recent >= MAX_REGISTRATIONS_PER_HOUR || total >= MAX_CLIENTS) {
    throw invalid('temporarily_unavailable', 'Trop d’enregistrements de clients, réessayez plus tard', 429);
  }
}

// ------------------------------------------------------------------ demandes d'autorisation en attente de consentement
export interface PendingRequest {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
  scope: string;
  expiresAt: number;
  /** Origine de la demande, affichée sur l'écran de consentement */
  ip: string;
  createdAt: number;
}
const pending = new Map<string, PendingRequest>();

function gcPending(): void {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expiresAt <= now) pending.delete(k);
}

/** Erreur à renvoyer au client via redirection (RFC 6749 §4.1.2.1) */
export class RedirectError extends Error {
  url: string;
  constructor(url: string) { super('redirect'); this.url = url; }
}

export function redirectWith(config: Config, redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.set(k, v);
  u.searchParams.set('iss', config.appOrigin); // RFC 9207
  return u.toString();
}

/**
 * Valide /oauth/authorize. Les erreurs liées au client ou à redirect_uri NE redirigent PAS (anti open-redirect) ;
 * les autres sont renvoyées au client via redirect_uri.
 */
export function startAuthorization(db: DB, config: Config, q: URLSearchParams, ip: string): PendingRequest {
  const clientId = q.get('client_id') ?? '';
  const client = getClient(db, clientId);
  if (!client) throw invalid('invalid_client', 'Client inconnu');
  const redirectUri = q.get('redirect_uri') ?? '';
  const registered = JSON.parse(client.redirect_uris) as string[];
  if (!registered.includes(redirectUri)) throw invalid('invalid_request', 'redirect_uri ne correspond pas à l’enregistrement');
  const state = q.get('state');
  const fail = (error: string, desc: string) => new RedirectError(redirectWith(config, redirectUri, { error, error_description: desc, state }));
  if (q.get('response_type') !== 'code') throw fail('unsupported_response_type', 'response_type=code attendu');
  const challenge = q.get('code_challenge') ?? '';
  if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw fail('invalid_request', 'PKCE S256 obligatoire');
  const resource = q.get('resource') ?? config.mcp.resource;
  if (normResource(resource) !== config.mcp.resource) throw fail('invalid_target', 'Ressource inconnue');
  gcPending();
  // Plafonds sans éviction (une demande légitime en cours n'est jamais supprimée par un tiers)
  const perClient = [...pending.values()].filter((p) => p.clientId === clientId).length;
  if (perClient >= MAX_PENDING_PER_CLIENT || pending.size >= MAX_PENDING) throw fail('temporarily_unavailable', 'Trop de demandes en attente');
  const req: PendingRequest = {
    id: randomToken(24), clientId, clientName: client.client_name, redirectUri, state, codeChallenge: challenge,
    resource: config.mcp.resource, scope: SCOPE, expiresAt: Date.now() + REQUEST_TTL_MS, ip, createdAt: Date.now(),
  };
  pending.set(req.id, req);
  return req;
}

export function getPending(id: string): PendingRequest | undefined {
  gcPending();
  return pending.get(id);
}

/** Consentement de l'utilisateur connecté → URL de retour (avec code, ou erreur access_denied). */
export function decide(db: DB, config: Config, id: string, userId: number, approve: boolean, ip: string): string {
  const req = getPending(id);
  if (!req) throw invalid('invalid_request', 'Demande expirée : relancez la connexion depuis Claude', 404);
  pending.delete(id);
  if (!approve) {
    audit(db, { userId, action: 'oauth_deny', entity: 'oauth_client', details: { client_id: req.clientId, name: req.clientName }, ip });
    return redirectWith(config, req.redirectUri, { error: 'access_denied', error_description: 'Accès refusé par l’utilisateur', state: req.state });
  }
  const code = randomToken(32);
  db.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, scope, family, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(sha256Hex(code), req.clientId, userId, req.redirectUri, req.codeChallenge, req.resource, req.scope, randomToken(12), new Date(Date.now() + CODE_TTL_MS).toISOString());
  audit(db, { userId, action: 'oauth_consent', entity: 'oauth_client', details: { client_id: req.clientId, name: req.clientName }, ip });
  return redirectWith(config, req.redirectUri, { code, state: req.state });
}

// ------------------------------------------------------------------ jetons
function normResource(r: string): string {
  return r.endsWith('/') ? r.slice(0, -1) : r;
}

function issueTokens(db: DB, config: Config, o: { clientId: string; userId: number; resource: string; scope: string; family: string }) {
  const access = `tdm_${randomToken(32)}`;
  const refresh = `tdr_${randomToken(32)}`;
  const ins = db.prepare(
    'INSERT INTO oauth_tokens (token_hash, kind, family, client_id, user_id, resource, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  ins.run(sha256Hex(access), 'access', o.family, o.clientId, o.userId, o.resource, o.scope, new Date(Date.now() + config.mcp.accessTtlSec * 1000).toISOString());
  ins.run(sha256Hex(refresh), 'refresh', o.family, o.clientId, o.userId, o.resource, o.scope, new Date(Date.now() + config.mcp.refreshTtlDays * 86400_000).toISOString());
  db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?').run(nowIso(), o.clientId);
  return { access_token: access, token_type: 'Bearer', expires_in: config.mcp.accessTtlSec, refresh_token: refresh, scope: o.scope };
}

function revokeFamily(db: DB, family: string): void {
  db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE family = ? AND revoked_at IS NULL').run(nowIso(), family);
}

function unwrap<T>(v: T | OAuthError): T {
  if (v instanceof OAuthError) throw v;
  return v;
}

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function tokenRequest(db: DB, config: Config, f: URLSearchParams, ip: string) {
  const grant = f.get('grant_type');
  const clientId = f.get('client_id') ?? '';
  const client = getClient(db, clientId);
  if (!client) throw invalid('invalid_client', 'Client inconnu', 401);
  const resource = f.get('resource');
  if (resource !== null && normResource(resource) !== config.mcp.resource) throw invalid('invalid_target', 'Ressource inconnue');

  if (grant === 'authorization_code') {
    const code = f.get('code') ?? '';
    const verifier = f.get('code_verifier') ?? '';
    return unwrap(tx(db, () => {
      const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(sha256Hex(code)) as
        | { id: number; client_id: string; user_id: number; redirect_uri: string; code_challenge: string; resource: string; scope: string; family: string; expires_at: string; used_at: string | null }
        | undefined;
      if (!row || row.client_id !== clientId) throw invalid('invalid_grant', 'Code invalide');
      if (row.used_at) {
        // Rejeu d'un code : on révoque ce qui a été émis avec (OAuth 2.1 §4.1.3)
        // (pas d'exception ici : elle annulerait la révocation avec la transaction)
        revokeFamily(db, row.family);
        audit(db, { userId: row.user_id, action: 'oauth_code_replay', entity: 'oauth_client', details: { client_id: clientId }, ip, channel: 'mcp' });
        return invalid('invalid_grant', 'Code déjà utilisé');
      }
      if (Date.parse(row.expires_at) <= Date.now()) throw invalid('invalid_grant', 'Code expiré');
      if (f.get('redirect_uri') !== row.redirect_uri) throw invalid('invalid_grant', 'redirect_uri différente');
      if (!VERIFIER.test(verifier) || sha256(verifier).toString('base64url') !== row.code_challenge) throw invalid('invalid_grant', 'code_verifier invalide');
      db.prepare('UPDATE oauth_codes SET used_at = ? WHERE id = ?').run(nowIso(), row.id);
      audit(db, { userId: row.user_id, action: 'oauth_token', entity: 'oauth_client', details: { client_id: clientId, grant }, ip, channel: 'mcp' });
      return issueTokens(db, config, { clientId, userId: row.user_id, resource: row.resource, scope: row.scope, family: row.family });
    }));
  }

  if (grant === 'refresh_token') {
    const token = f.get('refresh_token') ?? '';
    return unwrap(tx(db, () => {
      const row = db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(sha256Hex(token)) as
        | { id: number; family: string; client_id: string; user_id: number; resource: string; scope: string; expires_at: string; rotated_at: string | null; revoked_at: string | null }
        | undefined;
      if (!row || row.client_id !== clientId || row.revoked_at) throw invalid('invalid_grant', 'Jeton de rafraîchissement invalide');
      if (row.rotated_at && Date.now() - Date.parse(row.rotated_at) < REFRESH_GRACE_MS) {
        // Réponse précédente probablement perdue (timeout, nouvel essai) ou rafraîchissements concurrents :
        // refus simple, sans révoquer l'autorisation
        return invalid('invalid_grant', 'Jeton de rafraîchissement déjà utilisé');
      }
      if (row.rotated_at) {
        // Réutilisation d'un jeton déjà échangé : vol probable → révocation de toute l'autorisation
        revokeFamily(db, row.family);
        audit(db, { userId: row.user_id, action: 'oauth_refresh_reuse', entity: 'oauth_client', details: { client_id: clientId }, ip, channel: 'mcp' });
        return invalid('invalid_grant', 'Jeton de rafraîchissement déjà utilisé');
      }
      if (Date.parse(row.expires_at) <= Date.now()) throw invalid('invalid_grant', 'Jeton de rafraîchissement expiré');
      db.prepare('UPDATE oauth_tokens SET rotated_at = ? WHERE id = ?').run(nowIso(), row.id);
      return issueTokens(db, config, { clientId, userId: row.user_id, resource: row.resource, scope: row.scope, family: row.family });
    }));
  }
  throw invalid('unsupported_grant_type', 'grant_type non pris en charge');
}

/** RFC 7009 : révocation (toujours 200, même si le jeton est inconnu). */
export function revokeToken(db: DB, f: URLSearchParams): void {
  const token = f.get('token') ?? '';
  const row = db.prepare('SELECT family, client_id FROM oauth_tokens WHERE token_hash = ?').get(sha256Hex(token)) as { family: string; client_id: string } | undefined;
  if (row && row.client_id === f.get('client_id')) revokeFamily(db, row.family);
}

export interface AccessInfo { userId: number; clientId: string; scope: string }

/** Valide un jeton d'accès MCP : existence, expiration, révocation et audience. */
export function verifyAccess(db: DB, config: Config, header: string | undefined): AccessInfo | null {
  const m = /^Bearer (tdm_[A-Za-z0-9_-]{40,60})$/.exec(header ?? '');
  if (!m) return null;
  const t = db.prepare("SELECT user_id, client_id, resource, scope, expires_at, revoked_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'")
    .get(sha256Hex(m[1]!)) as { user_id: number; client_id: string; resource: string; scope: string; expires_at: string; revoked_at: string | null } | undefined;
  if (!t || t.revoked_at || Date.parse(t.expires_at) <= Date.now() || t.resource !== config.mcp.resource) return null;
  return { userId: t.user_id, clientId: t.client_id, scope: t.scope };
}

// ------------------------------------------------------------------ gestion (Paramètres)
export function listAuthorizedClients(db: DB, userId: number) {
  return db.prepare(
    `SELECT c.id, c.client_name, c.created_at, c.last_used_at,
            MIN(t.created_at) AS authorized_at, MAX(t.expires_at) AS expires_at
     FROM oauth_clients c JOIN oauth_tokens t ON t.client_id = c.client_id
     WHERE t.user_id = ? AND t.revoked_at IS NULL AND t.expires_at > ?
     GROUP BY c.id ORDER BY c.last_used_at DESC`,
  ).all(userId, nowIso());
}

/** Révoque toutes les autorisations OAuth de l'utilisateur (changement de mot de passe, compromission). */
export function revokeAllForUser(db: DB, userId: number): number {
  return db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso(), userId).changes as number;
}

export function deleteClient(db: DB, id: number): boolean {
  return db.prepare('DELETE FROM oauth_clients WHERE id = ?').run(id).changes > 0;
}

export function purgeOAuth(db: DB): void {
  const now = nowIso();
  db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(new Date(Date.now() - 3600_000).toISOString());
  db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM oauth_tokens WHERE revoked_at IS NOT NULL AND revoked_at < ?').run(new Date(Date.now() - 7 * 86400_000).toISOString());
  pruneClients(db, false);
}

import crypto from 'node:crypto';
import type { DB, Row } from '../db/index.ts';
import { nowIso, tx } from '../db/index.ts';
import type { Config } from '../config.ts';
import { hashPassword, checkPasswordStrength } from './password.ts';
import { generateSecret, base32Encode } from './totp.ts';
import { randomToken, sealString, openString, sha256Hex } from '../crypto/secretbox.ts';
import type { AuthInfo } from '../http/core.ts';

export const MFA_PENDING_MS = 5 * 60_000;
export const MAX_FAILED_LOGINS = 10;
export const LOCK_MS = 15 * 60_000;

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  totp_secret_enc: string | null;
  totp_last_step: number;
  failed_logins: number;
  locked_until: string | null;
}

export function cookieName(cfg: Config): string {
  // Le préfixe __Host- garantit: Secure, Path=/, pas de Domain (non falsifiable par un sous-domaine)
  return cfg.cookieSecure ? '__Host-tdapp' : 'tdapp_sid';
}

export function getUserByName(db: DB, username: string): UserRow | undefined {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
}

export function getUser(db: DB, id: number): UserRow | undefined {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
}

export function userCount(db: DB): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n);
}

export function totpSecretOf(cfg: Config, u: UserRow): string | null {
  return u.totp_secret_enc ? openString(cfg.masterKey, 'totp', u.totp_secret_enc, `user:${u.id}`) : null;
}

/** Le secret TOTP enregistré se déchiffre-t-il avec la MASTER_KEY actuelle ? */
export function totpSecretReadable(cfg: Config, u: UserRow): boolean {
  try {
    return totpSecretOf(cfg, u) !== null;
  } catch {
    return false;
  }
}

/**
 * Remplace le secret TOTP (commande serveur uniquement, après confirmation d'un code du nouveau secret).
 * Lève le verrouillage et ferme toutes les sessions web : reconnexion obligatoire partout.
 */
export function resetTotp(db: DB, cfg: Config, userId: number, secretB32: string, confirmedStep: number): void {
  tx(db, () => {
    db.prepare(
      'UPDATE users SET totp_secret_enc = ?, totp_last_step = ?, failed_logins = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
    ).run(sealString(cfg.masterKey, 'totp', secretB32, `user:${userId}`), confirmedStep, nowIso(), userId);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  });
}

export function generateRecoveryCodes(): string[] {
  return Array.from({ length: 10 }, () => {
    const s = base32Encode(crypto.randomBytes(7)).toLowerCase().slice(0, 10);
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}

export function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z2-7]/g, '');
}

export function replaceRecoveryCodes(db: DB, userId: number): string[] {
  const codes = generateRecoveryCodes();
  tx(db, () => {
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)');
    for (const c of codes) ins.run(userId, sha256Hex(normalizeRecoveryCode(c)));
  });
  return codes;
}

/** Consomme un code de récupération (usage unique). */
export function useRecoveryCode(db: DB, userId: number, code: string): boolean {
  const h = sha256Hex(normalizeRecoveryCode(code));
  const r = db
    .prepare('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL')
    .run(nowIso(), userId, h);
  return Number(r.changes) === 1;
}

export async function createUser(
  db: DB,
  cfg: Config,
  input: { username: string; displayName: string; password: string; totpSecret?: string },
): Promise<{ id: number; totpSecret: string; recoveryCodes: string[] }> {
  const weak = checkPasswordStrength(input.password);
  if (weak) throw new Error(weak);
  if (!/^[a-z0-9._-]{3,32}$/i.test(input.username)) throw new Error("Nom d'utilisateur invalide (3-32 caractères a-z 0-9 . _ -)");
  if (userCount(db) > 0) throw new Error('Un utilisateur existe déjà (instance mono-utilisateur)');
  const hash = await hashPassword(input.password);
  const totpSecret = input.totpSecret ?? generateSecret();
  const id = tx(db, () => {
    const r = db
      .prepare('INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, ?)')
      .run(input.username, input.displayName, hash);
    const uid = Number(r.lastInsertRowid);
    db.prepare('UPDATE users SET totp_secret_enc = ? WHERE id = ?').run(
      sealString(cfg.masterKey, 'totp', totpSecret, `user:${uid}`),
      uid,
    );
    return uid;
  });
  const recoveryCodes = replaceRecoveryCodes(db, id);
  return { id, totpSecret, recoveryCodes };
}

// ----------------------------- Sessions -----------------------------

export function createSession(
  db: DB,
  cfg: Config,
  userId: number,
  stage: 'mfa_pending' | 'active',
  meta: { ip: string; userAgent?: string; method?: string },
): string {
  const token = randomToken(32);
  const now = new Date();
  const expires = new Date(now.getTime() + (stage === 'active' ? cfg.sessionMaxMs : MFA_PENDING_MS));
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, stage, auth_method, created_at, last_seen_at, expires_at, reauth_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sha256Hex(token),
    userId,
    stage,
    meta.method ?? null,
    now.toISOString(),
    now.toISOString(),
    expires.toISOString(),
    stage === 'active' ? now.toISOString() : null,
    meta.ip,
    (meta.userAgent ?? '').slice(0, 300),
  );
  return token;
}

export function resolveSession(db: DB, cfg: Config, token: string | undefined): AuthInfo | null {
  if (!token || token.length > 100) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256Hex(token)) as Row | undefined;
  if (!s) return null;
  const now = Date.now();
  const expired =
    Date.parse(String(s.expires_at)) <= now ||
    (s.stage === 'active' && Date.parse(String(s.last_seen_at)) + cfg.sessionIdleMs <= now);
  if (expired) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id as number);
    return null;
  }
  // Mise à jour de last_seen au plus une fois par minute
  if (now - Date.parse(String(s.last_seen_at)) > 60_000) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(new Date(now).toISOString(), s.id as number);
  }
  return {
    userId: Number(s.user_id),
    sessionId: Number(s.id),
    stage: s.stage as AuthInfo['stage'],
    reauthAt: (s.reauth_at as string | null) ?? null,
  };
}

export function deleteSession(db: DB, sessionId: number): void {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function purgeExpiredSessions(db: DB): void {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso());
}

// ----------------------- Challenges WebAuthn (mémoire) -----------------------

const challenges = new Map<string, { challenge: string; expires: number; purpose: string; userId?: number }>();

export function issueChallenge(purpose: string, userId?: number): { id: string; challenge: string } {
  const now = Date.now();
  for (const [k, v] of challenges) if (v.expires < now) challenges.delete(k);
  if (challenges.size > 1000) throw new Error('Trop de challenges en attente');
  const id = randomToken(16);
  const challenge = randomToken(32);
  challenges.set(id, { challenge, expires: now + 5 * 60_000, purpose, userId });
  return { id, challenge };
}

/** Récupère et invalide (usage unique) un challenge. */
export function takeChallenge(id: unknown, purpose: string, userId?: number): string | null {
  if (typeof id !== 'string') return null;
  const c = challenges.get(id);
  challenges.delete(id);
  if (!c || c.expires < Date.now() || c.purpose !== purpose) return null;
  if (userId !== undefined && c.userId !== userId) return null;
  return c.challenge;
}

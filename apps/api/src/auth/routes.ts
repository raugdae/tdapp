import { revokeAllForUser } from '../oauth/service.ts';
import type { Router, Ctx } from '../http/core.ts';
import { HttpError, badRequest, unauthorized, notFound, setCookie } from '../http/core.ts';
import { nowIso, tx } from '../db/index.ts';
import { audit } from '../audit.ts';
import { verifyPassword, dummyVerify, hashPassword, checkPasswordStrength } from './password.ts';
import { verifyTotp } from './totp.ts';
import {
  cookieName, getUserByName, getUser, totpSecretOf, useRecoveryCode, replaceRecoveryCodes,
  createSession, deleteSession, issueChallenge, takeChallenge, MAX_FAILED_LOGINS, LOCK_MS, type UserRow,
} from './service.ts';
import {
  verifyRegistration, verifyAssertion, ALG_ES256, ALG_RS256,
  type RegistrationResponse, type AssertionResponse,
} from './webauthn.ts';
import { str } from '../resources/validate.ts';

const mfaAttempts = new Map<number, number>(); // sessionId → essais MFA ratés
const MAX_MFA_ATTEMPTS = 5;

function setSessionCookie(ctx: Ctx, token: string | null): void {
  const name = cookieName(ctx.config);
  if (token === null) {
    setCookie(ctx.res, name, '', { secure: ctx.config.cookieSecure, maxAgeSec: 0 });
  } else {
    setCookie(ctx.res, name, token, { secure: ctx.config.cookieSecure, maxAgeSec: Math.floor(ctx.config.sessionMaxMs / 1000) });
  }
}

function startActiveSession(ctx: Ctx, userId: number, method: string): void {
  // Rotation systématique du jeton (anti-fixation de session)
  if (ctx.auth) deleteSession(ctx.db, ctx.auth.sessionId);
  const token = createSession(ctx.db, ctx.config, userId, 'active', {
    ip: ctx.ip, userAgent: ctx.req.headers['user-agent'], method,
  });
  setSessionCookie(ctx, token);
}

function registerFailure(ctx: Ctx, u: UserRow): void {
  const failed = u.failed_logins + 1;
  const lock = failed >= MAX_FAILED_LOGINS ? new Date(Date.now() + LOCK_MS).toISOString() : null;
  ctx.db.prepare('UPDATE users SET failed_logins = ?, locked_until = COALESCE(?, locked_until) WHERE id = ?').run(failed, lock, u.id);
  audit(ctx.db, { userId: u.id, action: lock ? 'account_locked' : 'login_failed', ip: ctx.ip });
}

function isLocked(u: UserRow): boolean {
  return !!u.locked_until && Date.parse(u.locked_until) > Date.now();
}

/** Vérifie un second facteur (TOTP ou code de récupération). */
function checkSecondFactor(ctx: Ctx, u: UserRow, code: string): 'totp' | 'recovery' | null {
  const clean = code.replace(/\s/g, '');
  if (/^\d{6}$/.test(clean)) {
    const secret = totpSecretOf(ctx.config, u);
    if (!secret) return null;
    const step = verifyTotp(secret, clean, u.totp_last_step);
    if (step === null) return null;
    ctx.db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, u.id);
    return 'totp';
  }
  return useRecoveryCode(ctx.db, u.id, clean) ? 'recovery' : null;
}

function rpInfo(ctx: Ctx) {
  return { rpId: ctx.config.rpId, origin: ctx.config.appOrigin };
}

export function registerAuthRoutes(r: Router): void {
  // ---------------- État courant ----------------
  r.get('/api/auth/me', (ctx) => {
    if (!ctx.auth) return { authenticated: false };
    if (ctx.auth.stage === 'mfa_pending') return { authenticated: false, next: 'mfa' };
    const u = getUser(ctx.db, ctx.auth.userId)!;
    const s = ctx.db.prepare('SELECT auth_method FROM sessions WHERE id = ?').get(ctx.auth.sessionId) as { auth_method: string };
    const remaining = (ctx.db.prepare('SELECT COUNT(*) n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(u.id) as { n: number }).n;
    return {
      authenticated: true,
      user: { id: u.id, username: u.username, displayName: u.display_name },
      authMethod: s.auth_method,
      recoveryCodesRemaining: Number(remaining),
      settings: { currency: ctx.config.currency, jokersPerMonth: ctx.config.jokersPerMonth },
    };
  }, { auth: 'public' });

  // ---------------- Mot de passe + TOTP ----------------
  r.post('/api/auth/login', async (ctx) => {
    const b = (await ctx.body()) as Record<string, unknown>;
    const username = str(b.username, 'username', 64);
    const password = str(b.password, 'password', 256);
    const u = getUserByName(ctx.db, username);
    if (!u) {
      await dummyVerify(password);
      audit(ctx.db, { action: 'login_failed', details: { username }, ip: ctx.ip });
      throw unauthorized('Identifiants invalides');
    }
    if (isLocked(u)) throw new HttpError(429, 'locked', 'Compte temporairement verrouillé. Réessayez plus tard.');
    if (!(await verifyPassword(password, u.password_hash))) {
      registerFailure(ctx, u);
      throw unauthorized('Identifiants invalides');
    }
    if (!u.totp_secret_enc) throw new HttpError(403, 'mfa_not_configured', 'Second facteur non configuré');
    if (ctx.auth) deleteSession(ctx.db, ctx.auth.sessionId);
    const token = createSession(ctx.db, ctx.config, u.id, 'mfa_pending', { ip: ctx.ip, userAgent: ctx.req.headers['user-agent'] });
    setSessionCookie(ctx, token);
    return { next: 'mfa' };
  }, { auth: 'public', rateLimit: 'auth' });

  r.post('/api/auth/mfa', async (ctx) => {
    const b = (await ctx.body()) as Record<string, unknown>;
    const code = str(b.code, 'code', 20);
    const auth = ctx.auth!;
    const u = getUser(ctx.db, auth.userId)!;
    if (isLocked(u)) throw new HttpError(429, 'locked', 'Compte temporairement verrouillé.');
    const factor = checkSecondFactor(ctx, u, code);
    if (!factor) {
      const n = (mfaAttempts.get(auth.sessionId) ?? 0) + 1;
      mfaAttempts.set(auth.sessionId, n);
      registerFailure(ctx, u);
      if (n >= MAX_MFA_ATTEMPTS) {
        mfaAttempts.delete(auth.sessionId);
        deleteSession(ctx.db, auth.sessionId);
        setSessionCookie(ctx, null);
        throw unauthorized('Trop de tentatives. Reconnectez-vous.');
      }
      throw unauthorized('Code invalide');
    }
    mfaAttempts.delete(auth.sessionId);
    ctx.db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(u.id);
    startActiveSession(ctx, u.id, `password+${factor}`);
    audit(ctx.db, { userId: u.id, action: 'login', details: { method: `password+${factor}` }, ip: ctx.ip });
    return { ok: true };
  }, { auth: 'mfa', rateLimit: 'auth' });

  r.post('/api/auth/logout', (ctx) => {
    if (ctx.auth) {
      deleteSession(ctx.db, ctx.auth.sessionId);
      audit(ctx.db, { userId: ctx.auth.userId, action: 'logout', ip: ctx.ip });
    }
    setSessionCookie(ctx, null);
    return { ok: true };
  }, { auth: 'public' });

  /** Ré-authentification pour les opérations sensibles. */
  r.post('/api/auth/reauth', async (ctx) => {
    const b = (await ctx.body()) as Record<string, unknown>;
    const u = getUser(ctx.db, ctx.auth!.userId)!;
    const ok = (await verifyPassword(str(b.password, 'password', 256), u.password_hash)) && checkSecondFactor(ctx, u, str(b.code, 'code', 20));
    if (!ok) {
      registerFailure(ctx, u);
      throw unauthorized('Vérification échouée');
    }
    ctx.db.prepare('UPDATE sessions SET reauth_at = ? WHERE id = ?').run(nowIso(), ctx.auth!.sessionId);
    return { ok: true };
  }, { rateLimit: 'auth' });

  r.post('/api/auth/password', async (ctx) => {
    const b = (await ctx.body()) as Record<string, unknown>;
    const next = str(b.newPassword, 'newPassword', 256);
    const weak = checkPasswordStrength(next);
    if (weak) throw badRequest(weak);
    const hash = await hashPassword(next);
    tx(ctx.db, () => {
      ctx.db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hash, nowIso(), ctx.auth!.userId);
      // Révoque toutes les autres sessions
      ctx.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(ctx.auth!.userId, ctx.auth!.sessionId);
      // … et les accès accordés aux applications (connecteur Claude) : à ré-autoriser
      revokeAllForUser(ctx.db, ctx.auth!.userId);
    });
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'password_changed', ip: ctx.ip });
    return { ok: true };
  }, { recentAuthMinutes: 10 });

  r.post('/api/auth/recovery-codes', (ctx) => {
    const codes = replaceRecoveryCodes(ctx.db, ctx.auth!.userId);
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'recovery_codes_regenerated', ip: ctx.ip });
    return { codes };
  }, { recentAuthMinutes: 10 });

  // ---------------- Sessions ----------------
  r.get('/api/auth/sessions', (ctx) => {
    const rows = ctx.db
      .prepare(`SELECT id, auth_method, created_at, last_seen_at, ip, user_agent FROM sessions
                WHERE user_id = ? AND stage = 'active' ORDER BY last_seen_at DESC`)
      .all(ctx.auth!.userId) as Record<string, unknown>[];
    return rows.map((s) => ({ ...s, current: s.id === ctx.auth!.sessionId }));
  });

  r.delete('/api/auth/sessions/:id', (ctx) => {
    const id = Number(ctx.params.id);
    const r2 = ctx.db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(id, ctx.auth!.userId);
    if (!Number(r2.changes)) throw notFound();
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'session_revoked', entity: 'session', entityId: id, ip: ctx.ip });
    return { ok: true };
  });

  // ---------------- Passkeys ----------------
  r.get('/api/auth/passkeys', (ctx) =>
    ctx.db.prepare('SELECT id, name, created_at, last_used_at FROM webauthn_credentials WHERE user_id = ? ORDER BY id')
      .all(ctx.auth!.userId));

  r.post('/api/auth/passkeys/register/options', (ctx) => {
    const u = getUser(ctx.db, ctx.auth!.userId)!;
    const { id, challenge } = issueChallenge('register', u.id);
    const existing = ctx.db.prepare('SELECT credential_id FROM webauthn_credentials WHERE user_id = ?').all(u.id) as { credential_id: string }[];
    return {
      challengeId: id,
      publicKey: {
        challenge,
        rp: { id: ctx.config.rpId, name: 'TDApp' },
        user: { id: Buffer.from(`tdapp-user-${u.id}`).toString('base64url'), name: u.username, displayName: u.display_name },
        pubKeyCredParams: [{ type: 'public-key', alg: ALG_ES256 }, { type: 'public-key', alg: ALG_RS256 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
        timeout: 120_000,
        excludeCredentials: existing.map((c) => ({ type: 'public-key', id: c.credential_id })),
      },
    };
  }, { recentAuthMinutes: 10 });

  r.post('/api/auth/passkeys/register/verify', async (ctx) => {
    const b = (await ctx.body()) as { challengeId?: unknown; name?: unknown; credential?: RegistrationResponse };
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 60) : 'Passkey';
    const challenge = takeChallenge(b.challengeId, 'register', ctx.auth!.userId);
    if (!challenge) throw badRequest('Challenge expiré ou invalide');
    let v;
    try {
      v = verifyRegistration(b.credential as RegistrationResponse, challenge, rpInfo(ctx));
    } catch (e) {
      throw badRequest(`Enregistrement refusé : ${(e as Error).message}`);
    }
    const r2 = ctx.db.prepare(
      'INSERT INTO webauthn_credentials (user_id, credential_id, public_key, alg, sign_count, name) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(ctx.auth!.userId, v.credentialId, JSON.stringify(v.jwk), v.alg, v.signCount, name);
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'passkey_added', entity: 'webauthn_credential', entityId: r2.lastInsertRowid, details: { name }, ip: ctx.ip });
    return { ok: true };
  }, { recentAuthMinutes: 10 });

  r.delete('/api/auth/passkeys/:id', (ctx) => {
    const id = Number(ctx.params.id);
    const r2 = ctx.db.prepare('DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ?').run(id, ctx.auth!.userId);
    if (!Number(r2.changes)) throw notFound();
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'passkey_removed', entity: 'webauthn_credential', entityId: id, ip: ctx.ip });
    return { ok: true };
  }, { recentAuthMinutes: 10 });

  r.post('/api/auth/passkeys/login/options', (ctx) => {
    const { id, challenge } = issueChallenge('login');
    return {
      challengeId: id,
      publicKey: { challenge, rpId: ctx.config.rpId, userVerification: 'required', timeout: 120_000, allowCredentials: [] },
    };
  }, { auth: 'public', rateLimit: 'auth' });

  r.post('/api/auth/passkeys/login/verify', async (ctx) => {
    const b = (await ctx.body()) as { challengeId?: unknown; credential?: AssertionResponse };
    const challenge = takeChallenge(b.challengeId, 'login');
    if (!challenge) throw badRequest('Challenge expiré ou invalide');
    const credId = b.credential?.id;
    if (typeof credId !== 'string') throw badRequest('Credential manquant');
    const cred = ctx.db.prepare('SELECT * FROM webauthn_credentials WHERE credential_id = ?').get(credId) as
      | { id: number; user_id: number; public_key: string; alg: number; sign_count: number }
      | undefined;
    if (!cred) throw unauthorized('Passkey inconnue');
    const u = getUser(ctx.db, cred.user_id)!;
    if (isLocked(u)) throw new HttpError(429, 'locked', 'Compte temporairement verrouillé.');
    try {
      const { signCount } = verifyAssertion(b.credential as AssertionResponse, challenge, rpInfo(ctx), {
        jwk: JSON.parse(cred.public_key), alg: cred.alg, signCount: cred.sign_count,
      });
      ctx.db.prepare('UPDATE webauthn_credentials SET sign_count = ?, last_used_at = ? WHERE id = ?').run(signCount, nowIso(), cred.id);
    } catch (e) {
      registerFailure(ctx, u);
      throw unauthorized(`Passkey refusée : ${(e as Error).message}`);
    }
    ctx.db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(u.id);
    startActiveSession(ctx, u.id, 'passkey');
    audit(ctx.db, { userId: u.id, action: 'login', details: { method: 'passkey' }, ip: ctx.ip });
    return { ok: true };
  }, { auth: 'public', rateLimit: 'auth' });
}

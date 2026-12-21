import type { DB } from '../db/index.ts';
import { nowIso } from '../db/index.ts';
import type { Router } from '../http/core.ts';
import { notFound } from '../http/core.ts';
import { randomToken, sha256Hex } from '../crypto/secretbox.ts';
import { audit } from '../audit.ts';
import { validate } from '../resources/validate.ts';

/**
 * Jetons d'API à portée restreinte. Usage : Raccourci iOS qui dépose une photo dans la boîte de réception.
 * Un jeton 'upload' ne permet QUE le dépôt de documents : aucune lecture de données.
 */
export type TokenScope = 'upload';

export function resolveToken(db: DB, header: string | undefined): { userId: number; tokenId: number; scope: TokenScope } | null {
  const m = /^Bearer (tdp_[A-Za-z0-9_-]{40,60})$/.exec(header ?? '');
  if (!m) return null;
  const t = db.prepare('SELECT id, user_id, scope, expires_at FROM api_tokens WHERE token_hash = ?').get(sha256Hex(m[1]!)) as
    | { id: number; user_id: number; scope: TokenScope; expires_at: string | null }
    | undefined;
  if (!t) return null;
  if (t.expires_at && Date.parse(t.expires_at) <= Date.now()) return null;
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), t.id);
  return { userId: t.user_id, tokenId: t.id, scope: t.scope };
}

export function registerTokenRoutes(r: Router): void {
  r.get('/api/auth/tokens', (ctx) =>
    ctx.db.prepare('SELECT id, name, scope, created_at, last_used_at, expires_at FROM api_tokens WHERE user_id = ? ORDER BY id')
      .all(ctx.auth!.userId));

  r.post('/api/auth/tokens', async (ctx) => {
    const b = validate({
      name: { type: 'string', max: 60, required: true },
      scope: { type: 'enum', values: ['upload'], required: true },
      expires_days: { type: 'int', min: 1, max: 3650, nullable: true },
    }, await ctx.body(), 'create');
    const token = `tdp_${randomToken(32)}`;
    const expires = b.expires_days ? new Date(Date.now() + Number(b.expires_days) * 86400_000).toISOString() : null;
    const res = ctx.db.prepare('INSERT INTO api_tokens (user_id, name, token_hash, scope, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(ctx.auth!.userId, b.name as string, sha256Hex(token), b.scope as string, expires);
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'api_token_created', entity: 'api_token', entityId: res.lastInsertRowid, details: { name: b.name, scope: b.scope }, ip: ctx.ip });
    ctx.res.statusCode = 201;
    return { id: Number(res.lastInsertRowid), token, note: 'Ce jeton ne sera plus affiché.' };
  }, { recentAuthMinutes: 10 });

  r.delete('/api/auth/tokens/:id', (ctx) => {
    const id = Number(ctx.params.id);
    const res = ctx.db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(id, ctx.auth!.userId);
    if (!Number(res.changes)) throw notFound();
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'api_token_revoked', entity: 'api_token', entityId: id, ip: ctx.ip });
    return { ok: true };
  });
}

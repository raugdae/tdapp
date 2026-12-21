import type { Router } from '../http/core.ts';
import { badRequest, HttpError } from '../http/core.ts';
import { audit } from '../audit.ts';
import { nowIso } from '../db/index.ts';
import { isAllowedEndpoint, sendPush } from './webpush.ts';

export function registerPushRoutes(r: Router): void {
  r.get('/api/push/key', (ctx) => ({ publicKey: ctx.config.vapid?.publicKey ?? null }));

  r.post('/api/push/subscribe', async (ctx) => {
    const b = (await ctx.body()) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown }; label?: unknown };
    const endpoint = typeof b.endpoint === 'string' ? b.endpoint : '';
    const p256dh = typeof b.keys?.p256dh === 'string' ? b.keys.p256dh : '';
    const auth = typeof b.keys?.auth === 'string' ? b.keys.auth : '';
    if (endpoint.length > 1000 || !isAllowedEndpoint(endpoint)) throw badRequest('Service de notification non reconnu');
    if (Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) throw badRequest('Clés invalides');
    const label = typeof b.label === 'string' ? b.label.slice(0, 60) : null;
    ctx.db.prepare(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label) VALUES (?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, failures = 0`,
    ).run(endpoint, p256dh, auth, label);
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'push_subscribed', details: { host: new URL(endpoint).hostname, label }, ip: ctx.ip });
    return { ok: true };
  });

  r.post('/api/push/unsubscribe', async (ctx) => {
    const b = (await ctx.body()) as { endpoint?: unknown };
    if (typeof b.endpoint !== 'string') throw badRequest('endpoint manquant');
    ctx.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(b.endpoint);
    return { ok: true };
  });

  r.get('/api/push/subscriptions', (ctx) =>
    (ctx.db.prepare('SELECT id, endpoint, label, created_at, failures, last_error FROM push_subscriptions ORDER BY id').all() as { endpoint: string }[])
      .map(({ endpoint, ...rest }) => ({ ...rest, service: new URL(endpoint).hostname })));

  r.delete('/api/push/subscriptions/:id', (ctx) => {
    ctx.db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(Number(ctx.params.id));
    return { ok: true };
  });

  r.post('/api/push/test', async (ctx) => {
    if (!ctx.config.vapid) throw new HttpError(503, 'push_disabled', 'Notifications push non configurées (VAPID_* dans .env)');
    const subs = ctx.db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions').all() as { endpoint: string; p256dh: string; auth: string }[];
    const results = [];
    for (const s of subs) {
      try {
        results.push(await sendPush(s, { title: 'TDApp', body: `Notification de test – ${new Date(nowIso()).toLocaleTimeString('fr-CH')}`, url: '/' }, ctx.config.vapid));
      } catch (e) {
        results.push((e as Error).message);
      }
    }
    return { devices: subs.length, results };
  }, { rateLimit: 'auth' });
}

import type { Router } from '../http/core.ts';
import { HttpError, notFound } from '../http/core.ts';
import { parseId } from '../resources/crud.ts';
import { audit } from '../audit.ts';
import { decide, deleteClient, getPending, listAuthorizedClients, OAuthError } from './service.ts';

/** Routes de la SPA : écran de consentement et gestion des applications connectées. */
export function registerOAuthRoutes(r: Router): void {
  r.get('/api/oauth/requests/:id', (ctx) => {
    const p = getPending(ctx.params.id!);
    if (!p) throw notFound('Demande expirée : relancez la connexion depuis Claude');
    return {
      client_name: p.clientName, redirect_host: new URL(p.redirectUri).host, scope: p.scope, resource: p.resource,
      expires_at: new Date(p.expiresAt).toISOString(),
      requested_seconds_ago: Math.round((Date.now() - p.createdAt) / 1000), requested_from: p.ip, same_ip: p.ip === ctx.ip,
    };
  });

  // Accorder l'accès complet aux données à une application : ré-authentification récente exigée
  r.post('/api/oauth/consent', async (ctx) => {
    const b = (await ctx.body()) as { request?: unknown; approve?: unknown };
    if (typeof b.request !== 'string' || typeof b.approve !== 'boolean') throw new HttpError(400, 'bad_request', 'request et approve requis');
    try {
      return { redirect: decide(ctx.db, ctx.config, b.request, ctx.auth!.userId, b.approve, ctx.ip) };
    } catch (e) {
      if (e instanceof OAuthError) throw new HttpError(e.status, e.error, e.message);
      throw e;
    }
  }, { recentAuthMinutes: 15 });

  r.get('/api/oauth/clients', (ctx) => listAuthorizedClients(ctx.db, ctx.auth!.userId));

  r.delete('/api/oauth/clients/:id', (ctx) => {
    const id = parseId(ctx.params.id);
    if (!deleteClient(ctx.db, id)) throw notFound();
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'oauth_revoke', entity: 'oauth_client', entityId: id, ip: ctx.ip });
    return { ok: true };
  });
}

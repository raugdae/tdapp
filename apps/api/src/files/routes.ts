import type { Router, Ctx } from '../http/core.ts';
import { badRequest } from '../http/core.ts';
import { tx, nowIso } from '../db/index.ts';
import { audit } from '../audit.ts';
import { parseId, getRow } from '../resources/crud.ts';
import { documents, receipts } from '../resources/definitions.ts';
import { coerceField } from '../resources/validate.ts';
import { readRaw, storeFile, loadFile } from './service.ts';
import { todayLocal } from '../util/dates.ts';
import { sha256Hex } from '../crypto/secretbox.ts';

const KINDS = ['invoice', 'letter', 'receipt', 'vote', 'contract', 'tax', 'other'] as const;

function fileName(ctx: Ctx): string | null {
  const n = ctx.url.searchParams.get('filename');
  return n ? n.slice(0, 200) : null;
}

export function registerFileRoutes(r: Router): void {
  /**
   * Dépôt d'une photo / d'un PDF → nouveau document dans la boîte de réception.
   * Corps = octets bruts du fichier. Accessible avec une session OU un jeton 'upload' (Raccourci iOS).
   *   POST /api/inbox?kind=invoice&title=...&filename=...
   */
  r.post('/api/inbox', async (ctx) => {
    const q = ctx.url.searchParams;
    const kind = q.get('kind') ?? 'other';
    if (!(KINDS as readonly string[]).includes(kind)) throw badRequest(`kind parmi : ${KINDS.join(', ')}`);
    // Titre : explicite, sinon nom du fichier (« Facture_Swisscom_2026-12.pdf » → « Facture Swisscom 2026-12 »)
    const fromName = fileName(ctx)?.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    const titleRaw = q.get('title')?.trim() || fromName;
    const title = titleRaw ? String(coerceField('title', { type: 'string', max: 200 }, titleRaw)) : `Document reçu le ${todayLocal()}`;
    const data = await readRaw(ctx.req);
    // Même fichier déjà déposé (import d'un dossier entier une 2e fois) : pas de doublon
    const same = ctx.db.prepare(
      'SELECT d.id, d.title, d.status FROM documents d JOIN files f ON f.id = d.file_id WHERE f.sha256 = ? ORDER BY d.id LIMIT 1',
    ).get(sha256Hex(data)) as { id: number; title: string; status: string } | undefined;
    if (same) return { ...same, duplicate: true };
    const doc = tx(ctx.db, () => {
      const f = storeFile(ctx.db, ctx.config, data, fileName(ctx));
      const res = ctx.db
        .prepare("INSERT INTO documents (kind, title, received_on, status, file_id) VALUES (?, ?, ?, 'inbox', ?)")
        .run(kind, title, todayLocal(), f.id);
      const id = Number(res.lastInsertRowid);
      ctx.db.prepare('INSERT INTO notifications (title, body, url, dedupe_key) VALUES (?, ?, ?, ?)')
        .run('Nouveau document à traiter', title, '/documents', `inbox:${id}`);
      audit(ctx.db, {
        userId: ctx.auth!.userId, action: 'upload', entity: 'document', entityId: id,
        details: { kind, title, mime: f.mime, size: data.length }, ip: ctx.ip, channel: ctx.auth!.via === 'token' ? 'shortcut' : 'web',
      });
      return getRow(ctx, documents, id);
    });
    ctx.res.statusCode = 201;
    return { id: doc.id, title: doc.title, status: doc.status };
  }, { tokenScope: 'upload', rateLimit: 'upload' });

  // Attacher / remplacer le fichier d'un document ou d'un ticket
  for (const def of [documents, receipts]) {
    r.post(`/api/${def.path}/:id/file`, async (ctx) => {
      const id = parseId(ctx.params.id);
      getRow(ctx, def, id);
      const data = await readRaw(ctx.req);
      return tx(ctx.db, () => {
        const f = storeFile(ctx.db, ctx.config, data, fileName(ctx));
        ctx.db.prepare(`UPDATE ${def.table} SET file_id = ?${def.hasUpdatedAt ? ', updated_at = ?' : ''} WHERE id = ?`)
          .run(...(def.hasUpdatedAt ? [f.id, nowIso(), id] : [f.id, id]));
        audit(ctx.db, { userId: ctx.auth!.userId, action: 'attach_file', entity: def.entity, entityId: id, details: { file_id: f.id, mime: f.mime }, ip: ctx.ip });
        return getRow(ctx, def, id);
      });
    }, { rateLimit: 'upload' });
  }

  /** Téléchargement déchiffré. Servi en « sandbox » : un PDF piégé ne peut rien exécuter dans l'origine de l'app. */
  r.get('/api/files/:id', (ctx) => {
    const id = parseId(ctx.params.id);
    const f = loadFile(ctx.db, ctx.config, id);
    const res = ctx.res;
    res.statusCode = 200;
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Content-Length', f.data.length);
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
    res.setHeader('Cache-Control', 'private, no-store');
    const ext = f.mime === 'application/pdf' ? 'pdf' : f.mime.split('/')[1];
    const safe = (f.name ?? `document-${id}.${ext}`).replace(/["\\\r\n]/g, '_');
    const disposition = ctx.url.searchParams.get('download') === '1' ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disposition}; filename="${safe.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
    res.end(f.data);
    return RAW_SENT;
  });
}

/** Marqueur : le handler a déjà écrit la réponse lui-même. */
export const RAW_SENT = Symbol('raw-sent');

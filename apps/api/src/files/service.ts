import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { DB } from '../db/index.ts';
import type { Config } from '../config.ts';
import { HttpError, badRequest, notFound } from '../http/core.ts';
import { seal, open, randomToken, sha256Hex } from '../crypto/secretbox.ts';

export const MAX_UPLOAD = 15 * 1024 * 1024; // 15 Mo

/** Identifie le type réel par les « magic bytes » (on ne fait jamais confiance au Content-Type client). */
export function sniffMime(b: Buffer): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = b.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1', 'hevc'].includes(brand)) return 'image/heic';
  }
  return null;
}

export function readRaw(req: IncomingMessage, limit = MAX_UPLOAD): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > limit) {
      reject(new HttpError(413, 'payload_too_large', `Fichier trop volumineux (max ${limit / 1024 / 1024} Mo)`));
      req.resume();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'payload_too_large', `Fichier trop volumineux (max ${limit / 1024 / 1024} Mo)`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function filePath(cfg: Config, storageName: string): string {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(storageName)) throw new Error('Nom de stockage invalide');
  return path.join(cfg.filesDir, storageName.slice(0, 2), storageName);
}

/** Chiffre et enregistre un fichier. Retourne l'id de la ligne `files`. */
export function storeFile(db: DB, cfg: Config, data: Buffer, originalName: string | null): { id: number; mime: string } {
  if (data.length === 0) throw badRequest('Fichier vide');
  const mime = sniffMime(data);
  if (!mime) {
    const head = data.subarray(0, 4096).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (head.startsWith('<') && /camt\.05[234]|BkToCstmrStmt/.test(head)) {
      throw new HttpError(415, 'bank_statement', 'C’est un relevé bancaire (camt) : importez-le dans Finances → Rapprochement → 📥 Importer.');
    }
    throw new HttpError(415, 'unsupported_media_type', 'Formats acceptés : JPEG, PNG, WebP, HEIC, PDF');
  }
  const storageName = randomToken(24);
  const target = filePath(cfg, storageName);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, seal(cfg.masterKey, 'files', data, storageName), { mode: 0o600 });
  fs.renameSync(tmp, target);
  const name = originalName ? originalName.replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 120) : null;
  try {
    const r = db
      .prepare('INSERT INTO files (sha256, mime, size, original_name, storage_name) VALUES (?, ?, ?, ?, ?)')
      .run(sha256Hex(data), mime, data.length, name, storageName);
    return { id: Number(r.lastInsertRowid), mime };
  } catch (e) {
    fs.rmSync(target, { force: true });
    throw e;
  }
}

export function loadFile(db: DB, cfg: Config, id: number): { data: Buffer; mime: string; name: string | null } {
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(id) as
    | { storage_name: string; mime: string; original_name: string | null }
    | undefined;
  if (!f) throw notFound('Fichier introuvable');
  const sealed = fs.readFileSync(filePath(cfg, f.storage_name));
  return { data: open(cfg.masterKey, 'files', sealed, f.storage_name), mime: f.mime, name: f.original_name };
}

/** Supprime les fichiers qui ne sont plus référencés (après 1 h de grâce). */
export function purgeOrphanFiles(db: DB, cfg: Config): number {
  const cutoff = new Date(Date.now() - 3600_000).toISOString();
  const rows = db
    .prepare(
      `SELECT id, storage_name FROM files WHERE created_at < ?
       AND id NOT IN (SELECT file_id FROM documents WHERE file_id IS NOT NULL)
       AND id NOT IN (SELECT file_id FROM receipts WHERE file_id IS NOT NULL)`,
    )
    .all(cutoff) as { id: number; storage_name: string }[];
  for (const r of rows) {
    fs.rmSync(filePath(cfg, r.storage_name), { force: true });
    db.prepare('DELETE FROM files WHERE id = ?').run(r.id);
  }
  return rows.length;
}

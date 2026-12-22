import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export type DB = DatabaseSync;
export type Row = Record<string, unknown>;

const MIGRATIONS_DIR = path.join(import.meta.dirname, 'migrations');

export function openDatabase(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
    PRAGMA secure_delete = ON;
  `);
  migrate(db);
  return db;
}

/**
 * Applique les migrations dans l'ordre, chacune dans une transaction.
 * Une migration qui commence par `-- migrate: foreign_keys=off` (reconstruction de table, seule façon de
 * modifier une contrainte en SQLite) s'exécute clés étrangères désactivées, pour que le DROP TABLE ne
 * déclenche pas les ON DELETE CASCADE ; l'intégrité est revérifiée (foreign_key_check) avant validation.
 * `until` (tests) : s'arrête après ce fichier.
 */
export function migrate(db: DB, until?: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  const applied = new Set(
    (db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name),
  );
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    if (until !== undefined && f > until) break;
    if (applied.has(f)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
    const fkOff = sql.startsWith('-- migrate: foreign_keys=off');
    if (fkOff) db.exec('PRAGMA foreign_keys = OFF');
    try {
      tx(db, () => {
        db.exec(sql);
        if (fkOff) {
          const broken = db.prepare('PRAGMA foreign_key_check').all();
          if (broken.length) throw new Error(`Migration ${f} : ${broken.length} référence(s) cassée(s) ${JSON.stringify(broken.slice(0, 3))}`);
        }
        db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(f);
      });
    } finally {
      if (fkOff) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

/** Exécute fn dans une transaction (IMMEDIATE), rollback sur exception. */
export function tx<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn(); // déjà dans une transaction englobante
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

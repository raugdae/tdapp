/**
 * Sauvegarde à chaud de la base SQLite (API backup de SQLite, cohérente même en cours d'utilisation).
 *   docker compose exec tdapp node src/cli/backup.ts [--keep 14]
 * Les secrets TOTP et fichiers restent chiffrés par MASTER_KEY : sauvegardez la clé SÉPARÉMENT.
 */
import fs from 'node:fs';
import path from 'node:path';
import { backup } from 'node:sqlite';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';

const config = loadConfig();
const keepIdx = process.argv.indexOf('--keep');
const keep = keepIdx > 0 ? Number(process.argv[keepIdx + 1]) || 14 : 14;
const dir = path.join(config.dataDir, 'backups');
fs.mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
const target = path.join(dir, `tdapp-${stamp}.db`);
const db = openDatabase(config.dbPath);
await backup(db, target);
db.close();
console.log(`✓ Sauvegarde : ${target}`);

const old = fs.readdirSync(dir).filter((f) => /^tdapp-\d{8}-\d{6}\.db$/.test(f)).sort().reverse().slice(keep);
for (const f of old) {
  fs.rmSync(path.join(dir, f));
  console.log(`  supprimée : ${f}`);
}

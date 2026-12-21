/** DEV UNIQUEMENT : affiche le code TOTP courant du compte (pour tester sans téléphone). */
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';
import { totpSecretOf, type UserRow } from '../auth/service.ts';
import { totpNow } from '../auth/totp.ts';

const config = loadConfig();
if (config.isProd) {
  console.error('Interdit en production.');
  process.exit(1);
}
const db = openDatabase(config.dbPath);
const u = db.prepare('SELECT * FROM users ORDER BY id LIMIT 1').get() as UserRow | undefined;
if (!u) {
  console.error('Aucun utilisateur.');
  process.exit(1);
}
const secret = totpSecretOf(config, u)!;
console.log(`${u.username} : ${totpNow(secret)}  (valable ~${30 - (Math.floor(Date.now() / 1000) % 30)} s)`);
db.close();

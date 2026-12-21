/**
 * Charge les données de démonstration.
 *   npm run seed            → base vide uniquement
 *   npm run seed -- --reset → SUPPRIME la base existante puis recharge (dev uniquement)
 */
import fs from 'node:fs';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';
import { userCount } from '../auth/service.ts';
import { seedDemo } from '../seed/demo.ts';
import { todayLocal } from '../util/dates.ts';

const config = loadConfig();
const reset = process.argv.includes('--reset');

if (config.isProd && !process.argv.includes('--allow-production')) {
  console.error('Refusé en production (ajoutez --allow-production si c’est vraiment voulu).');
  process.exit(1);
}
if (reset) {
  if (config.isProd) { console.error('--reset interdit en production.'); process.exit(1); }
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(config.dbPath + suffix, { force: true });
  console.log(`Base supprimée : ${config.dbPath}`);
}

const db = openDatabase(config.dbPath);
if (userCount(db) > 0) {
  console.error('La base contient déjà des données. Utilisez --reset (dev) pour repartir de zéro.');
  process.exit(1);
}

const password = process.env.DEMO_PASSWORD || 'demo-change-me-please';
const { totpSecret, recoveryCodes } = await seedDemo(db, config, todayLocal(), password);
db.close();

console.log('✓ Données de démo chargées.');
console.log('  Utilisateur  : demo');
console.log(`  Mot de passe : ${process.env.DEMO_PASSWORD ? '(DEMO_PASSWORD)' : password}`);
console.log(`  Clé TOTP     : ${totpSecret}  (à saisir dans une app d'authentification)`);
console.log('  Code courant : npm run totp:now');
console.log(`  Code de récupération (exemple) : ${recoveryCodes[0]}`);

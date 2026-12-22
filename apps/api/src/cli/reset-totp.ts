/**
 * Réinitialise le second facteur (TOTP) et, au choix, les codes de récupération.
 * Uniquement depuis le serveur (accès SSH) — aucune route web n'expose cette opération :
 *   docker compose exec tdapp node src/cli/reset-totp.ts
 *   npm run user:reset-totp        (local)
 * Rien n'est modifié tant qu'un code du nouveau secret n'a pas été confirmé.
 * Effets : nouveau secret, verrouillage levé, toutes les sessions web fermées.
 */
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';
import { replaceRecoveryCodes, resetTotp, totpSecretReadable, type UserRow } from '../auth/service.ts';
import { generateSecret, otpauthUri, verifyTotp } from '../auth/totp.ts';
import { audit } from '../audit.ts';
import { ask } from './prompt.ts';

const config = loadConfig();
const db = openDatabase(config.dbPath);

const users = db.prepare('SELECT * FROM users ORDER BY id').all() as unknown as UserRow[];
const u = users[0];
if (!u) {
  console.error('Aucun utilisateur : utilisez create-user.ts.');
  process.exit(1);
}

console.log(`Compte : ${u.username}`);
if (!u.totp_secret_enc) console.log('Diagnostic : aucun secret TOTP enregistré.');
else if (totpSecretReadable(config, u)) {
  console.log("Diagnostic : le secret actuel se déchiffre bien avec la MASTER_KEY → la clé n'a pas changé.");
  console.log("  (Code refusé ? Vérifiez l'entrée choisie dans l'authenticator et l'heure du serveur : timedatectl.)");
} else {
  console.log('Diagnostic : ⚠️  le secret actuel NE se déchiffre PAS avec la MASTER_KEY actuelle.');
  console.log('  La clé a changé depuis la création du compte : les pièces jointes existantes sont illisibles aussi.');
  console.log("  Si vous retrouvez l'ancienne clé, remettez-la dans .env plutôt que de continuer.");
}

const go = await ask('\nRemplacer le secret TOTP ? (o/N) : ');
if (!/^o(ui)?$/i.test(go)) {
  console.log('Rien n’a été modifié.');
  process.exit(0);
}

const secret = generateSecret();
console.log('\n=== Nouveau second facteur (TOTP) ===');
console.log("Supprimez l'ancienne entrée « TDApp » de l'authenticator, puis :");
console.log('  « Ajouter un compte » → « Autre compte » → « Entrer le code manuellement »');
console.log(`  Compte : TDApp (${u.username})`);
console.log(`  Clé    : ${secret.replace(/(.{4})/g, '$1 ').trim()}`);
console.log(`  (URI   : ${otpauthUri(secret, u.username)})\n`);

let step: number | null = null;
for (let attempt = 0; attempt < 5 && step === null; attempt++) {
  step = verifyTotp(secret, await ask('Code à 6 chiffres affiché par l’application : '), 0);
  if (step === null) console.log('  ✗ Code invalide, réessayez.');
}
if (step === null) {
  console.error('Trop d’échecs : rien n’a été modifié. Vérifiez l’heure du téléphone et du serveur.');
  process.exit(1);
}

resetTotp(db, config, u.id, secret, step);
audit(db, { userId: u.id, action: 'totp_reset', channel: 'cli' });
console.log('✓ Nouveau secret enregistré. Sessions web fermées : reconnectez-vous sur chaque appareil.');

const rc = await ask('\nRégénérer aussi les codes de récupération (les anciens seront invalidés) ? (o/N) : ');
if (/^o(ui)?$/i.test(rc)) {
  const codes = replaceRecoveryCodes(db, u.id);
  audit(db, { userId: u.id, action: 'recovery_codes_regenerated', channel: 'cli' });
  console.log('\n=== Codes de récupération (usage unique) ===');
  console.log('À conserver hors ligne (coffre de mots de passe, papier). Ils ne seront plus affichés.\n');
  for (const c of codes) console.log(`  ${c}`);
}
db.close();

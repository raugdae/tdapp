/**
 * Création du compte (instance mono-utilisateur).
 *   npm run user:create            (local)
 *   docker compose exec tdapp node src/cli/create-user.ts   (prod)
 * Le second facteur (TOTP) est obligatoire : le code doit être confirmé avant la fin.
 */
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';
import { createUser, userCount, getUser } from '../auth/service.ts';
import { otpauthUri, verifyTotp } from '../auth/totp.ts';
import { checkPasswordStrength } from '../auth/password.ts';
import { audit } from '../audit.ts';
import { installBaseChart } from '../seed/base.ts';
import { ask } from './prompt.ts';

const config = loadConfig();
const db = openDatabase(config.dbPath);

if (userCount(db) > 0) {
  console.error('Un utilisateur existe déjà. Cette instance est mono-utilisateur.');
  process.exit(1);
}

const username = await ask("Nom d'utilisateur : ");
const displayName = (await ask('Nom affiché : ')) || username;
let password = '';
for (;;) {
  password = await ask('Mot de passe (12+ caractères) : ', true);
  const weak = checkPasswordStrength(password);
  if (weak) { console.log(`  ✗ ${weak}`); continue; }
  const again = await ask('Confirmer le mot de passe : ', true);
  if (again !== password) { console.log('  ✗ Les mots de passe ne correspondent pas'); continue; }
  break;
}

const { id, totpSecret, recoveryCodes } = await createUser(db, config, { username, displayName, password });

console.log('\n=== Second facteur (TOTP) ===');
console.log("Dans Microsoft Authenticator (ou Google Authenticator, Aegis, 1Password...) :");
console.log('  « Ajouter un compte » → « Autre compte » → « Entrer le code manuellement »');
console.log(`  Compte : TDApp (${username})`);
console.log(`  Clé    : ${totpSecret.replace(/(.{4})/g, '$1 ').trim()}`);
console.log(`  (URI   : ${otpauthUri(totpSecret, username)})\n`);

for (let attempt = 0; ; attempt++) {
  const code = await ask('Code à 6 chiffres affiché par l’application : ');
  const step = verifyTotp(totpSecret, code, 0);
  if (step !== null) {
    db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, id);
    break;
  }
  if (attempt >= 4) {
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    console.error('Trop d’échecs : compte non créé. Vérifiez l’heure du téléphone et recommencez.');
    process.exit(1);
  }
  console.log('  ✗ Code invalide, réessayez.');
}

installBaseChart(db);
audit(db, { userId: id, action: 'user_created', channel: 'cli' });
console.log('✓ Plan comptable et enveloppes de base installés (modifiables dans Finances).');
console.log('\n=== Codes de récupération (usage unique) ===');
console.log('À conserver hors ligne (coffre de mots de passe, papier). Ils ne seront plus affichés.\n');
for (const c of recoveryCodes) console.log(`  ${c}`);
console.log(`\n✓ Compte « ${getUser(db, id)!.username} » créé.`);
db.close();

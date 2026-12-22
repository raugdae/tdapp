import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, Client, PASSWORD, totpNow, type TestServer } from './helpers.ts';
import { loadConfig } from '../src/config.ts';
import { getUserByName, resetTotp, totpSecretReadable, totpSecretOf } from '../src/auth/service.ts';
import { generateSecret, verifyTotp } from '../src/auth/totp.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(() => srv.close());

async function loginWithCode(code: string) {
  const c = new Client(srv.base);
  assert.equal((await c.post('/api/auth/login', { username: 'demo', password: PASSWORD })).status, 200);
  return { c, r: await c.post('/api/auth/mfa', { code }) };
}

test('Réinitialisation TOTP (CLI) : nouveau secret, ancien refusé, sessions fermées, verrou levé', async () => {
  const config = loadConfig();
  const web = await login(srv);
  assert.equal((await web.get('/api/auth/sessions')).status, 200);

  const u0 = getUserByName(srv.db, 'demo')!;
  assert.equal(totpSecretReadable(config, u0), true);
  srv.db.prepare("UPDATE users SET failed_logins = 7, locked_until = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(u0.id);

  // Confirmation avec le code du pas précédent : le code courant reste utilisable pour la connexion
  const secret = generateSecret();
  const step = verifyTotp(secret, totpNow(secret, Date.now() - 30_000), 0, Date.now() - 30_000);
  assert.ok(step !== null);
  resetTotp(srv.db, config, u0.id, secret, step);

  const u1 = getUserByName(srv.db, 'demo')!;
  assert.equal(totpSecretOf(config, u1), secret);
  assert.equal(u1.failed_logins, 0);
  assert.equal(u1.locked_until, null);
  assert.equal((await web.get('/api/auth/sessions')).status, 401, 'session existante fermée');

  assert.equal((await loginWithCode(totpNow(srv.totpSecret))).r.status, 401, 'ancien secret refusé');
  assert.equal((await loginWithCode(totpNow(secret))).r.status, 200, 'nouveau secret accepté');
});

test('Diagnostic : secret illisible si la MASTER_KEY a changé', () => {
  const config = loadConfig();
  const u = getUserByName(srv.db, 'demo')!;
  assert.equal(totpSecretReadable({ ...config, masterKey: Buffer.alloc(32, 1) }, u), false);
});

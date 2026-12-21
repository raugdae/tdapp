import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, Client, PASSWORD, totpNow, type TestServer } from './helpers.ts';

let srv: TestServer;
let c: Client;

before(async () => {
  srv = await startServer();
  c = await login(srv);
});
after(() => srv.close());

describe('Sécurité HTTP', () => {
  test('API fermée sans session', async () => {
    const anon = new Client(srv.base);
    for (const p of ['/api/tasks', '/api/journal', '/api/dashboard', '/api/audit-log', '/api/finance/envelopes']) {
      assert.equal((await anon.get(p)).status, 401, p);
    }
    assert.deepEqual((await anon.get('/api/auth/me')).json, { authenticated: false });
  });

  test('en-têtes de sécurité', async () => {
    const r = await c.get('/api/auth/me');
    assert.match(r.headers.get('content-security-policy')!, /default-src 'self'/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('cache-control'), 'no-store');
  });

  test('CSRF : en-tête obligatoire et origine contrôlée', async () => {
    const noHeader = await c.req('POST', '/api/tasks', { title: 'x' }, { 'x-tdapp-csrf': '0' });
    assert.equal(noHeader.status, 403);
    const evil = await c.req('POST', '/api/tasks', { title: 'x' }, { origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    const crossSite = await c.req('DELETE', '/api/tasks/1', undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403);
  });

  test('assignation de masse refusée et validation stricte', async () => {
    assert.equal((await c.post('/api/tasks', { title: 'x', id: 999 })).status, 400);
    assert.equal((await c.post('/api/tasks', { title: 'x', completed_at: '2026-01-01T00:00:00Z' })).status, 400);
    assert.equal((await c.post('/api/tasks', { title: 'x', priority: 9 })).status, 400);
    assert.equal((await c.get('/api/tasks?sort=password_hash')).status, 400);
    assert.equal((await c.get("/api/tasks?status=todo' OR 1=1--")).status, 400);
  });

  test('route et méthode inconnues', async () => {
    assert.equal((await c.get('/api/nope')).status, 404);
    assert.equal((await c.req('PUT', '/api/tasks')).status, 405);
  });

  test('pas de traversée de répertoire sur les fichiers statiques', async () => {
    const r = await fetch(`${srv.base}/..%2f..%2fpackage.json`);
    assert.notEqual(r.status, 200);
  });
});

describe('Authentification', () => {
  test('mauvais mot de passe → 401 générique', async () => {
    const x = new Client(srv.base);
    const r = await x.post('/api/auth/login', { username: 'demo', password: 'wrong-password-123' });
    assert.equal(r.status, 401);
    const r2 = await x.post('/api/auth/login', { username: 'inconnu', password: 'wrong-password-123' });
    assert.equal(r2.status, 401);
    assert.equal(r.json.message, r2.json.message, "pas d'énumération des comptes");
    srv.db.prepare('UPDATE users SET failed_logins = 0').run();
  });

  test('mot de passe seul ne suffit pas (MFA obligatoire)', async () => {
    const x = new Client(srv.base);
    await x.post('/api/auth/login', { username: 'demo', password: PASSWORD });
    assert.equal((await x.get('/api/tasks')).status, 401);
    assert.deepEqual((await x.get('/api/auth/me')).json, { authenticated: false, next: 'mfa' });
  });

  test('TOTP valide puis rejeu refusé ; rotation du jeton de session', async () => {
    const x = new Client(srv.base);
    await x.post('/api/auth/login', { username: 'demo', password: PASSWORD });
    const pending = x.cookie;
    const code = totpNow(srv.totpSecret);
    assert.equal((await x.post('/api/auth/mfa', { code })).status, 200);
    assert.notEqual(x.cookie, pending, 'nouveau jeton après MFA');
    assert.equal((await x.get('/api/tasks')).status, 200);

    const y = new Client(srv.base);
    await y.post('/api/auth/login', { username: 'demo', password: PASSWORD });
    assert.equal((await y.post('/api/auth/mfa', { code })).status, 401, 'code TOTP déjà utilisé');
    srv.db.prepare('UPDATE users SET failed_logins = 0').run();
  });

  test('code de récupération à usage unique', async () => {
    const code = srv.recoveryCodes.pop()!;
    const x = new Client(srv.base);
    await x.post('/api/auth/login', { username: 'demo', password: PASSWORD });
    assert.equal((await x.post('/api/auth/mfa', { code })).status, 200);
    const y = new Client(srv.base);
    await y.post('/api/auth/login', { username: 'demo', password: PASSWORD });
    assert.equal((await y.post('/api/auth/mfa', { code })).status, 401);
    srv.db.prepare('UPDATE users SET failed_logins = 0').run();
  });

  test('opération sensible : ré-authentification exigée', async () => {
    srv.db.prepare('UPDATE sessions SET reauth_at = NULL').run();
    const r = await c.post('/api/auth/passkeys/register/options');
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'reauth_required');
  });

  test('verrouillage après échecs répétés', async () => {
    const x = new Client(srv.base);
    for (let i = 0; i < 10; i++) await x.post('/api/auth/login', { username: 'demo', password: 'wrong-password-123' });
    const r = await x.post('/api/auth/login', { username: 'demo', password: PASSWORD });
    assert.equal(r.status, 429);
    srv.db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL').run();
  });

  test('déconnexion invalide la session', async () => {
    const x = await login(srv);
    assert.equal((await x.post('/api/auth/logout')).status, 200);
    assert.equal((await x.get('/api/tasks')).status, 401);
  });
});

describe('CRUD & métier', () => {
  test('tâche : créer, modifier, terminer (récurrence), supprimer + audit', async () => {
    const r = await c.post('/api/tasks', { title: 'Test récurrent', due_on: '2027-01-31', recurrence: 'monthly' });
    assert.equal(r.status, 201);
    const id = r.json.id;
    const done = await c.patch(`/api/tasks/${id}`, { status: 'done' });
    assert.ok(done.json.completed_at);
    const next = await c.get('/api/tasks?q=Test%20r%C3%A9current&status=todo');
    assert.equal(next.json.items[0].due_on, '2027-02-28');
    assert.equal((await c.del(`/api/tasks/${id}`)).status, 200);
    assert.equal((await c.get(`/api/tasks/${id}`)).status, 404);
    const audit = await c.get(`/api/audit-log?entity=task`);
    assert.ok(audit.json.items.some((a: { action: string; entity_id: number }) => a.action === 'delete' && a.entity_id === id));
  });

  test('référence inexistante → 409', async () => {
    assert.equal((await c.post('/api/tasks', { title: 'x', project_id: 99999 })).status, 409);
  });

  test('disponibilité : soit récurrente soit ponctuelle', async () => {
    assert.equal((await c.post('/api/availability', { start_time: '10:00', end_time: '11:00' })).status, 400);
    assert.equal((await c.post('/api/availability', { weekday: 2, start_time: '11:00', end_time: '10:00' })).status, 400);
    assert.equal((await c.post('/api/availability', { weekday: 2, start_time: '10:00', end_time: '11:00' })).status, 201);
  });
});

describe('Finances', () => {
  test('écriture déséquilibrée refusée', async () => {
    const accts = (await c.get('/api/accounts?limit=100')).json.items;
    const a = accts[0].id;
    const b = accts[1].id;
    const r = await c.post('/api/journal', { entry_date: '2026-12-20', description: 'x', lines: [{ account_id: a, debit_cents: 100 }, { account_id: b, credit_cents: 90 }] });
    assert.equal(r.status, 400);
  });

  test('écriture validée immuable, contre-passation', async () => {
    const accts = (await c.get('/api/accounts?limit=100')).json.items as { id: number; code: string }[];
    const cash = accts.find((x) => x.code === '1000')!.id;
    const bank = accts.find((x) => x.code === '1020')!.id;
    const before = (await c.get('/api/finance/balances')).json.find((x: { code: string }) => x.code === '1000').balance_cents;
    const e = await c.post('/api/journal', { entry_date: '2026-12-20', description: 'Retrait', status: 'posted', lines: [{ account_id: cash, debit_cents: 5000 }, { account_id: bank, credit_cents: 5000 }] });
    assert.equal(e.status, 201);
    assert.equal((await c.patch(`/api/journal/${e.json.id}`, { description: 'modif' })).status, 409);
    assert.equal((await c.del(`/api/journal/${e.json.id}`)).status, 409);
    const rev = await c.post(`/api/journal/${e.json.id}/reverse`, { date: '2026-12-21' });
    assert.equal(rev.status, 200);
    assert.equal((await c.post(`/api/journal/${e.json.id}/reverse`, {})).status, 409);
    const afterBal = (await c.get('/api/finance/balances')).json.find((x: { code: string }) => x.code === '1000').balance_cents;
    assert.equal(afterBal, before);
  });

  test('brouillon : modifiable, validable, supprimable', async () => {
    const drafts = (await c.get('/api/journal?status=draft')).json.items;
    assert.ok(drafts.length >= 1);
    const id = drafts[0].id;
    assert.equal((await c.patch(`/api/journal/${id}`, { description: 'Retrait bancomat' })).status, 200);
    assert.equal((await c.post(`/api/journal/${id}/post`)).json.status, 'posted');
  });

  test('grand livre : soldes cumulés cohérents', async () => {
    const accts = (await c.get('/api/accounts?limit=100')).json.items as { id: number; code: string }[];
    const bank = accts.find((x) => x.code === '1020')!.id;
    const l = (await c.get(`/api/finance/ledger/${bank}`)).json;
    const bal = (await c.get('/api/finance/balances')).json.find((x: { code: string }) => x.code === '1020').balance_cents;
    assert.equal(l.closing_balance_cents, bal);
  });

  test('jokers : 2 par mois maximum', async () => {
    const month = '2026-12';
    const list = (await c.get('/api/bank-transactions?limit=500&from=2026-12-01&to=2026-12-31')).json.items as { id: number; amount_cents: number; status: string }[];
    const debits = list.filter((t) => t.amount_cents < 0 && t.status !== 'joker');
    const used = Number((srv.db.prepare("SELECT COUNT(*) n FROM bank_transactions WHERE status='joker' AND joker_month=?").get(month) as { n: number }).n);
    for (let i = used; i < 2; i++) assert.equal((await c.post(`/api/bank-transactions/${debits[i]!.id}/joker`, { note: 'imprévu' })).status, 200);
    const over = await c.post(`/api/bank-transactions/${debits[2]!.id}/joker`, {});
    assert.equal(over.status, 409);
    assert.match(over.json.message, /Quota de jokers/);
    // contournement via PATCH interdit
    assert.equal((await c.patch(`/api/bank-transactions/${debits[2]!.id}`, { status: 'joker' })).status, 400);
    const all = (await c.get('/api/bank-transactions?limit=500')).json.items as { id: number; amount_cents: number }[];
    const credit = all.find((t) => t.amount_cents > 0)!;
    assert.equal((await c.post(`/api/bank-transactions/${credit.id}/joker`, {})).status, 400);
  });

  test('enveloppes et tableau de bord', async () => {
    const env = (await c.get('/api/finance/envelopes?month=2026-12')).json;
    assert.ok(env.envelopes.length > 5);
    const loyer = env.envelopes.find((e: { name: string }) => e.name === 'Loyer');
    assert.equal(loyer.spent_month_cents, 165000);
    assert.equal(env.jokers.limit, 2);
    const dash = await c.get('/api/dashboard');
    assert.equal(dash.status, 200);
    assert.ok(dash.json.questions_open.length >= 1);
  });
});

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { TOOL_INDEX } from '../src/mcp/tools.ts';
import { buildRouter } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { balanceAt } from '../src/finance/manual.ts';
import type { Caller } from '../src/mcp/dispatch.ts';

// Données FICTIVES (jamais de données réelles dans les tests)
let srv: TestServer;
let c: Client;
let caller: Caller;
let wallet: any;
let cantine: number;
let courses: number;
before(async () => {
  srv = await startServer();
  c = await login(srv);
  caller = { db: srv.db, config: loadConfig(), router: buildRouter(), userId: 1, ip: '127.0.0.1' };
  const acc6110 = (await c.post('/api/accounts', { code: '6110', name: 'Cantine (test)', type: 'expense' })).json.id;
  cantine = (await c.post('/api/envelopes', { name: 'Cantine', kind: 'spending', monthly_cents: 15000, expense_account_id: acc6110 })).json.id;
  courses = (srv.db.prepare("SELECT id FROM envelopes WHERE name = 'Courses'").get() as { id: number }).id;
  wallet = (await c.get('/api/wallets')).json.items[0];
});
after(() => srv.close());

const run = (name: string, args: Record<string, unknown> = {}) => TOOL_INDEX.get(name)!.run(caller, args) as Promise<any>;
const acc = (code: string) => (srv.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number }).id;
const bal = (code: string) => balanceAt(srv.db, acc(code), '2027-12-31');
const lines = (entryId: number) => (srv.db.prepare(
  'SELECT a.code, l.debit_cents d, l.credit_cents c, l.envelope_id env FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.id',
).all(entryId) as any[]).map((l) => ({ ...l }));
const entries = () => Number((srv.db.prepare('SELECT COUNT(*) n FROM journal_entries').get() as { n: number }).n);
const summary = async () => (await c.get(`/api/wallets/${wallet.id}`)).json;
const button = (label: string) => wallet.buttons.find((b: any) => b.label === label);

describe('Badge repas (porte-monnaie prépayé)', () => {
  test('installé avec le plan de base : compte 1050, boutons, suivi dès le 01.01.2027, pas encore ouvert', async () => {
    assert.equal(wallet.name, 'Badge Bell');
    assert.equal(wallet.account_code, '1050');
    assert.equal(wallet.start_on, '2027-01-01');
    assert.equal(wallet.opened, false);
    assert.deepEqual(wallet.buttons.map((b: any) => [b.label, b.price_cents]), [['Repas', 650], ['Café', 100], ['Petit-déj', null], ['Dessert', null]]);
    const r = await c.post(`/api/wallets/${wallet.id}/debits`, { button_id: button('Repas').id, date: '2027-01-04' });
    assert.equal(r.status, 409);
    assert.match(r.json.message, /solde d'ouverture/);
  });

  test('réglages : enveloppe d’ajustement et enveloppe des boutons (Cantine)', async () => {
    assert.equal((await c.patch(`/api/wallets-config/${wallet.id}`, { adjust_envelope_id: cantine })).status, 200);
    for (const b of wallet.buttons) assert.equal((await c.patch(`/api/wallet-buttons/${b.id}`, { envelope_id: cantine })).status, 200);
    wallet = await summary();
    assert.equal(wallet.adjust_envelope_name, 'Cantine');
    assert.ok(wallet.buttons.every((b: any) => b.envelope_name === 'Cantine'));
  });

  test('ouverture : aperçu sans écriture, puis solde d’ouverture au 01.01.2027 contre 2900', async () => {
    const n = entries();
    const p = await c.post(`/api/wallets/${wallet.id}/adjust`, { balance_cents: 3000, dry_run: true });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    assert.equal(p.json.dry_run, true);
    assert.equal(p.json.kind, 'opening');
    assert.equal(entries(), n, 'aperçu : rien n’est écrit');
    assert.equal((await summary()).opened, false);

    const r = await c.post(`/api/wallets/${wallet.id}/adjust`, { balance_cents: 3000 });
    assert.equal(r.json.dry_run, false);
    assert.equal(r.json.entry.entry_date, '2027-01-01');
    assert.deepEqual(lines(r.json.entry.id).map((l) => [l.code, l.d, l.c]), [['1050', 3000, 0], ['2900', 0, 3000]]);
    const s = await summary();
    assert.equal(s.opened, true);
    assert.equal(s.balance_cents, 3000);
  });

  test('un clic = dépense sur l’enveloppe du bouton, payée par le badge ; rien avant le début du suivi', async () => {
    const before6110 = bal('6110');
    const r = await c.post(`/api/wallets/${wallet.id}/debits`, { button_id: button('Repas').id, date: '2027-01-04' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual(lines(r.json.entry.id).map((l) => [l.code, l.d, l.c, l.env]), [['6110', 650, 0, cantine], ['1050', 0, 650, null]]);
    assert.equal(r.json.balance_after_cents, 2350);
    assert.equal(bal('6110'), before6110 + 650);

    const early = await c.post(`/api/wallets/${wallet.id}/debits`, { button_id: button('Café').id, date: '2026-12-31' });
    assert.equal(early.status, 400);
  });

  test('bouton sans prix : montant demandé ; saisie libre : montant, libellé, enveloppe', async () => {
    const noPrice = await c.post(`/api/wallets/${wallet.id}/debits`, { button_id: button('Petit-déj').id, date: '2027-01-05' });
    assert.equal(noPrice.status, 400);
    assert.match(noPrice.json.message, /prix/);
    const pd = await c.post(`/api/wallets/${wallet.id}/debits`, { button_id: button('Petit-déj').id, amount_cents: 450, date: '2027-01-05' });
    assert.equal(pd.status, 201);
    const missing = await c.post(`/api/wallets/${wallet.id}/debits`, { amount_cents: 320, label: 'Vitrine', date: '2027-01-05' });
    assert.equal(missing.status, 400, 'enveloppe requise en saisie libre');
    const free = await c.post(`/api/wallets/${wallet.id}/debits`, { amount_cents: 320, label: 'Vitrine', envelope_id: courses, date: '2027-01-05' });
    assert.equal(free.status, 201);
    assert.equal(lines(free.json.entry.id)[0].env, courses);
    assert.equal((await summary()).balance_cents, 3000 - 650 - 450 - 320);
  });

  test('annuler le dernier débit : contre-passation à sa date, jamais de suppression', async () => {
    const s0 = await summary();
    assert.equal(s0.last_debit.label, 'Vitrine');
    const n = entries();
    const p = await c.post(`/api/wallets/${wallet.id}/undo`, { dry_run: true });
    assert.equal(p.json.dry_run, true);
    assert.equal(entries(), n);
    const u = await c.post(`/api/wallets/${wallet.id}/undo`, {});
    assert.equal(u.status, 200, JSON.stringify(u.json));
    assert.equal(u.json.reversal.entry_date, '2027-01-05');
    assert.equal(entries(), n + 1, 'une contre-passation ajoutée, rien supprimé');
    const reversed = srv.db.prepare('SELECT reverses_id FROM journal_entries WHERE id = ?').get(u.json.reversal.id) as { reverses_id: number };
    assert.equal(reversed.reverses_id, u.json.undone.entry_id);
    const s1 = await summary();
    assert.equal(s1.balance_cents, s0.balance_cents + 320);
    assert.equal(s1.last_debit.label, 'Petit-déj', 'le clic précédent devient le dernier');
  });

  test('ajuster au ticket : écart négatif → Cantine, positif → rendu à Cantine', async () => {
    // Solde calculé au 06.01 : 30.00 − 6.50 − 4.50 = 19.00 ; le ticket affiche 17.50 → 1.50 non saisis
    const n = entries();
    const p = await c.post(`/api/wallets/${wallet.id}/adjust`, { balance_cents: 1750, date: '2027-01-06', dry_run: true });
    assert.equal(p.json.computed_balance_cents, 1900);
    assert.equal(p.json.difference_cents, -150);
    assert.equal(entries(), n);
    const neg = await c.post(`/api/wallets/${wallet.id}/adjust`, { balance_cents: 1750, date: '2027-01-06' });
    assert.deepEqual(lines(neg.json.entry.id).map((l) => [l.code, l.d, l.c, l.env]), [['6110', 150, 0, cantine], ['1050', 0, 150, null]]);
    assert.equal((await summary()).balance_cents, 1750);

    const pos = await c.post(`/api/wallets/${wallet.id}/adjust`, { balance_cents: 1850, date: '2027-01-07' });
    assert.deepEqual(lines(pos.json.entry.id).map((l) => [l.code, l.d, l.c, l.env]), [['1050', 100, 0, null], ['6110', 0, 100, cantine]]);
    const same = await c.post(`/api/wallets/${wallet.id}/adjust`, { balance_cents: 1850, date: '2027-01-07' });
    assert.equal(same.json.unchanged, true);
    assert.equal(entries(), n + 2);
    // L'ajustement n'est pas un « clic » : il ne s'annule pas avec « Annuler le dernier débit »
    assert.equal((await summary()).last_debit.label, 'Petit-déj');
  });

  test('recharge bancaire : virement vers le badge sans enveloppe (montant rond, dès le 01.01.2027)', async () => {
    const bank = acc('1020');
    const ins = (date: string, cents: number) => Number(srv.db.prepare(
      "INSERT INTO bank_transactions (account_id, booked_on, amount_cents, counterparty, description, payment_method, external_id) VALUES (?, ?, ?, 'Bell-5871 Cheseaux R', 'Achat Bell-5871 Cheseaux R', 'card', ?)",
    ).run(bank, date, cents, `b-${Math.random()}`).lastInsertRowid);
    const recharge = ins('2027-01-10', -5000);
    const small = ins('2027-01-11', -420);
    const old = ins('2026-12-15', -5000);
    const b0 = bal('1050');
    await c.post('/api/bank/reconcile');
    const row = (id: number) => ({ ...(srv.db.prepare('SELECT entry_id, status FROM bank_transactions WHERE id = ?').get(id) as any) });
    const r = row(recharge);
    assert.ok(r.entry_id);
    assert.deepEqual(lines(r.entry_id).map((l) => [l.code, l.d, l.c, l.env]), [['1050', 5000, 0, null], ['1020', 0, 5000, null]]);
    assert.equal(bal('1050'), b0 + 5000);
    for (const id of [small, old]) {
      const t = row(id);
      if (t.entry_id) assert.ok(!lines(t.entry_id).some((l) => l.code === '1050'), 'achat direct ou recharge antérieure : pas sur le badge');
    }
    const m = (await c.get(`/api/wallets/${wallet.id}/movements`)).json;
    assert.equal(m.items[0].kind, 'recharge');
  });

  test('MCP : solde et mouvements, débit par bouton, ajustement avec aperçu', async () => {
    const g = await run('get_badge');
    assert.equal(g.name, 'Badge Bell');
    assert.equal(g.balance_chf, 68.5);
    assert.ok(g.movements.length > 0);

    const d = await run('add_badge_debit', { button: 'café', date: '2027-01-12' });
    assert.equal(d.amount_chf, 1);
    assert.equal(d.envelope, 'Cantine');
    const entry = srv.db.prepare('SELECT source FROM journal_entries WHERE id = ?').get(d.entry.id) as { source: string };
    assert.equal(entry.source, 'mcp');
    const free = await run('add_badge_debit', { amount_chf: 2.5, label: 'Soda', envelope: 'Cantine', date: '2027-01-12' });
    assert.equal(free.balance_after_chf, 65);

    const n = entries();
    const p = await run('adjust_badge_balance', { balance_chf: 64, date: '2027-01-12' });
    assert.equal(p.dry_run, true);
    assert.match(p.note, /APERÇU/);
    assert.equal(p.difference_chf, -1);
    assert.equal(entries(), n);
    const ok = await run('adjust_badge_balance', { balance_chf: 64, date: '2027-01-12', confirmed: true });
    assert.equal(ok.dry_run, false);
    assert.equal(ok.balance_after_chf, 64);

    const u = await run('undo_badge_debit');
    assert.equal(u.dry_run, true);
    const u2 = await run('undo_badge_debit', { confirmed: true });
    assert.equal(u2.undone.label, 'Soda');
  });
});

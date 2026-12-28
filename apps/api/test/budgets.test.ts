import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { migrate, openDatabase, type DB } from '../src/db/index.ts';
import { envelopeSummary, envelopeMovements } from '../src/finance/envelopes.ts';
import { createEntry } from '../src/finance/ledger.ts';

const CHF = (n: number) => Math.round(n * 100);

function ledger() {
  const db = openDatabase(':memory:');
  const acc = (code: string, name: string, type: string, bank = 0) =>
    Number(db.prepare('INSERT INTO accounts (code, name, type, is_bank) VALUES (?, ?, ?, ?)').run(code, name, type, bank).lastInsertRowid);
  const bank = acc('1020', 'Banque', 'asset', 1);
  const food = acc('6100', 'Alimentation', 'expense');
  const tax = acc('6400', 'Impôts', 'expense');
  const env = (name: string, kind: string, monthly: number) =>
    Number(db.prepare('INSERT INTO envelopes (name, kind, monthly_cents) VALUES (?, ?, ?)').run(name, kind, CHF(monthly)).lastInsertRowid);
  const courses = env('Courses', 'spending', 600);
  const loyer = env('Loyer', 'bill', 1650);
  const impots = env('Impôts', 'reserve', 500);
  const spend = (date: string, amount: number, account: number, envelope: number, description: string, memo?: string) =>
    createEntry(db, {
      entry_date: date, description, status: 'posted',
      lines: [
        { account_id: account, debit_cents: CHF(amount), envelope_id: envelope, ...(memo ? { memo } : {}) },
        { account_id: bank, credit_cents: CHF(amount) },
      ],
    });
  // Solde d'ouverture de la banque
  createEntry(db, { entry_date: '2026-09-30', description: 'Ouverture', status: 'posted', source: 'opening', lines: [
    { account_id: bank, debit_cents: CHF(10000) }, { account_id: acc('2800', 'Capital', 'equity'), credit_cents: CHF(10000) },
  ] });
  return { db, acc, bank, food, tax, courses, loyer, impots, spend };
}

const find = (db: DB, month: string, id: number) => envelopeSummary(db, month, 2).envelopes.find((e) => e.id === id)!;

describe('Enveloppes en budget mensuel', () => {
  test('dépenses : plafond du mois, alerte à 90 %, dépassement, pas de report', () => {
    const { db, food, courses, spend } = ledger();
    spend('2026-12-03', 300, food, courses, 'Migros');
    spend('2026-12-15', 250, food, courses, 'Coop');
    let c = find(db, '2026-12', courses);
    assert.equal(c.mode, 'budget');
    assert.equal(c.budget_month_cents, CHF(600));
    assert.equal(c.spent_month_cents, CHF(550));
    assert.equal(c.available_cents, CHF(50));
    assert.equal(c.state, 'warn', '≥ 90 % consommé');

    spend('2026-12-20', 100, food, courses, 'Marché');
    c = find(db, '2026-12', courses);
    assert.equal(c.available_cents, CHF(-50));
    assert.equal(c.state, 'over');

    // Mois suivant : budget plein, le dépassement ne se reporte pas
    const jan = find(db, '2027-01', courses);
    assert.equal(jan.available_cents, CHF(600));
    assert.equal(jan.state, 'ok');

    const s = envelopeSummary(db, '2026-12', 2).totals;
    assert.equal(s.over_budget_count, 1);
    assert.equal(s.remaining_month_cents, CHF(1650), 'le dépassement de Courses ne mange pas le reste du Loyer');
    db.close();
  });

  test('factures : un paiement planifié du mois qui ferait dépasser → alerte', () => {
    const { db, loyer } = ledger();
    db.prepare("INSERT INTO planned_payments (title, envelope_id, amount_cents, due_on) VALUES ('Loyer janvier', ?, ?, '2027-01-01')").run(loyer, CHF(1650));
    db.prepare("INSERT INTO planned_payments (title, envelope_id, amount_cents, due_on) VALUES ('Charges', ?, ?, '2026-12-28')").run(loyer, CHF(1700));
    const l = find(db, '2026-12', loyer);
    assert.equal(l.upcoming_cents, CHF(1700), 'seuls les paiements du mois comptent');
    assert.equal(l.projected_month_cents, CHF(1700));
    assert.equal(l.state, 'warn');
    db.close();
  });

  test('réserve : approvisionnée à la main, solde reporté, apport prévu signalé', () => {
    const { db, tax, impots, spend } = ledger();
    const fund = (month: string, amount: number) =>
      db.prepare('INSERT INTO envelope_allocations (envelope_id, month, amount_cents) VALUES (?, ?, ?)').run(impots, month, CHF(amount));
    fund('2026-10', 2000);
    fund('2026-11', 500);
    // Décembre pas encore approvisionné : le solde est reporté, l'apport prévu est signalé
    let r = find(db, '2026-12', impots);
    assert.equal(r.mode, 'saving');
    assert.equal(r.available_cents, CHF(2500), 'rien d’automatique : seuls les apports comptent');
    assert.equal(r.budget_month_cents, 0);
    assert.equal(r.to_fund_cents, CHF(500));
    assert.equal(envelopeSummary(db, '2026-12', 2).totals.to_fund_cents, CHF(500));

    fund('2026-12', 300);
    spend('2026-12-10', 1200, tax, impots, 'Acompte impôts');
    r = find(db, '2026-12', impots);
    assert.equal(r.available_cents, CHF(2500 + 300 - 1200), 'report + apport du mois − dépenses');
    assert.equal(r.to_fund_cents, CHF(200), 'apport partiel');
    assert.equal(find(db, '2027-01', impots).available_cents, CHF(1600), 'le solde passe au mois suivant');
    assert.equal(find(db, '2026-09', impots).available_cents, 0);
    assert.equal(find(db, '2026-12', impots).state, 'ok');
    // Les budgets n'ont jamais d'apport à faire
    assert.ok(envelopeSummary(db, '2026-12', 2).envelopes.filter((e) => e.mode === 'budget').every((e) => e.to_fund_cents === 0));
    db.close();
  });

  test('patrimoine : les titres comptent dans le patrimoine, pas dans l’argent libre', () => {
    const { db, acc, bank } = ledger();
    const titres = acc('1060', 'Titres', 'asset');
    const card = acc('2000', 'Carte de crédit', 'liability');
    const opening = acc('2900', 'Soldes d’ouverture', 'equity');
    const before = envelopeSummary(db, '2026-12', 2).totals;
    createEntry(db, { entry_date: '2026-12-01', description: 'Actions Bell (bloquées)', status: 'posted', source: 'opening', lines: [
      { account_id: titres, debit_cents: CHF(3500) }, { account_id: opening, credit_cents: CHF(3500) },
    ] });
    createEntry(db, { entry_date: '2026-12-05', description: 'Achat carte', status: 'posted', lines: [
      { account_id: acc('6600', 'Loisirs', 'expense'), debit_cents: CHF(80) }, { account_id: card, credit_cents: CHF(80) },
    ] });
    const t = envelopeSummary(db, '2026-12', 2).totals;
    assert.equal(t.bank_balance_cents, before.bank_balance_cents, 'les titres ne sont pas sur le compte');
    assert.equal(t.free_cents, before.free_cents, 'ni dans l’argent libre');
    assert.equal(t.other_assets_cents, CHF(3500));
    assert.equal(t.liabilities_cents, CHF(80));
    assert.equal(t.net_worth_cents, CHF(10000 + 3500 - 80));
    // Répartition par compte : banque, autres actifs, dettes ; la somme signée redonne le patrimoine net
    const byGroup = (g: string) => t.holdings.filter((h) => h.group === g).map((h) => h.balance_cents);
    assert.deepEqual(byGroup('other'), [CHF(3500)]);
    assert.deepEqual(byGroup('liability'), [CHF(80)]);
    assert.equal(byGroup('bank').reduce((s, v) => s + v, 0), t.bank_balance_cents);
    assert.equal(t.holdings.reduce((s, h) => s + (h.group === 'liability' ? -h.balance_cents : h.balance_cents), 0), t.net_worth_cents);
    assert.ok(t.holdings.every((h) => h.balance_cents !== 0), 'comptes à zéro omis');
    void bank;
    db.close();
  });

  test('détail du mois : date, libellé (précision de la ligne d’abord), montant', () => {
    const { db, food, courses, spend } = ledger();
    spend('2026-12-03', 42.5, food, courses, 'Migros Lausanne', 'Fruits et légumes');
    spend('2026-12-15', 12, food, courses, 'Boulangerie');
    spend('2026-11-30', 99, food, courses, 'Mois précédent');
    const m = envelopeMovements(db, courses, '2026-12');
    assert.deepEqual(m.map((x) => [x.date, x.label, x.amount_cents, x.type]), [
      ['2026-12-15', 'Boulangerie', 1200, 'expense'],
      ['2026-12-03', 'Fruits et légumes — Migros Lausanne', 4250, 'expense'],
    ]);
    db.close();
  });

  test('migration 008 : comptes de titres ajoutés aux bases installées, jamais à une base vide', () => {
    const accounts = (db: DatabaseSync) => (db.prepare('SELECT code, name, type FROM accounts ORDER BY code').all() as { code: string; name: string; type: string }[]);
    const empty = new DatabaseSync(':memory:');
    migrate(empty);
    assert.equal(accounts(empty).length, 0, 'le plan de base complet sera installé à la création du compte');
    empty.close();

    const db = new DatabaseSync(':memory:');
    migrate(db, '007_roundup.sql');
    db.exec("INSERT INTO accounts (code, name, type, is_bank) VALUES ('1020', 'Compte courant', 'asset', 1), ('1060', 'Dépôt UBS', 'asset', 0)");
    migrate(db);
    const got = accounts(db);
    assert.equal(got.find((a) => a.code === '1060')!.name, 'Dépôt UBS', 'un code déjà utilisé n’est pas touché');
    assert.deepEqual(got.filter((a) => ['1176', '3800', '3810'].includes(a.code)).map((a) => a.type), ['asset', 'income', 'income']);
    db.close();
  });
});

describe('API : détail d’enveloppe et tableau de bord', () => {
  let srv: TestServer;
  let c: Client;
  before(async () => { srv = await startServer(); c = await login(srv); });
  after(() => srv.close());

  test('GET /api/finance/envelopes/:id/movements', async () => {
    const sum = (await c.get('/api/finance/envelopes?month=2026-12')).json;
    const loyer = sum.envelopes.find((e: any) => e.name === 'Loyer');
    assert.equal(loyer.mode, 'budget');
    const r = await c.get(`/api/finance/envelopes/${loyer.id}/movements?month=2026-12`);
    assert.equal(r.status, 200);
    assert.equal(r.json.total_spent_cents, loyer.spent_month_cents);
    assert.ok(r.json.items.every((i: any) => /^2026-12-\d\d$/.test(i.date) && i.label && Number.isInteger(i.amount_cents)));
    assert.equal((await c.get('/api/finance/envelopes/999999/movements')).status, 404);
    assert.equal((await c.get(`/api/finance/envelopes/${loyer.id}/movements?month=12-2026`)).status, 400);

    const created = await c.post('/api/envelopes', { name: 'Cadeaux', kind: 'savings', monthly_cents: 5000 });
    assert.equal(created.status, 201);

    const dash = (await c.get('/api/dashboard')).json;
    assert.ok(Array.isArray(dash.envelopes_watch));
    assert.ok(dash.envelopes_to_fund.some((e: any) => e.name === 'Cadeaux' && e.to_fund_cents === 5000), 'épargne à approvisionner');
    assert.equal(typeof dash.finance.net_worth_cents, 'number');
    assert.equal(typeof dash.finance.remaining_month_cents, 'number');
  });
});

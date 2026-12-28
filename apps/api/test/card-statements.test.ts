import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { TOOL_INDEX } from '../src/mcp/tools.ts';
import { buildRouter } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { balanceAt } from '../src/finance/manual.ts';
import { envelopeMovements } from '../src/finance/envelopes.ts';
import type { Caller } from '../src/mcp/dispatch.ts';

// Relevés FICTIFS (jamais de données réelles dans les tests)
let srv: TestServer;
let c: Client;
let caller: Caller;
let card: number;
before(async () => {
  srv = await startServer();
  c = await login(srv);
  caller = { db: srv.db, config: loadConfig(), router: buildRouter(), userId: 1, ip: '127.0.0.1' };
  const r = await c.post('/api/accounts', { code: '2050', name: 'Carte test', type: 'liability' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  card = r.json.id;
});
after(() => srv.close());

const run = (name: string, args: Record<string, unknown> = {}) => TOOL_INDEX.get(name)!.run(caller, args) as Promise<any>;
const fails = async (p: Promise<unknown>, status: number, re?: RegExp) =>
  assert.rejects(p, (e: any) => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });
const count = (table: string) => Number((srv.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n);
const envId = (name: string) => (srv.db.prepare('SELECT id FROM envelopes WHERE name = ?').get(name) as { id: number }).id;
const bankId = () => (srv.db.prepare("SELECT id FROM accounts WHERE code = '1020'").get() as { id: number }).id;
const bankTx = (date: string, chf: number, who: string) => Number(srv.db.prepare(
  "INSERT INTO bank_transactions (account_id, booked_on, amount_cents, counterparty, payment_method, external_id) VALUES (?, ?, ?, ?, 'transfer', ?)",
).run(bankId(), date, Math.round(chf * 100), who, `test-${date}-${chf}-${Math.random()}`).lastInsertRowid);

const january = {
  card_account_code: '2050', statement_date: '2027-01-10', previous_balance_chf: 0, total_chf: 107.9,
  lines: [
    { date: '2027-01-04', merchant: 'Librairie du Coin', amount_chf: 45.5, envelope: 'Loisirs' },
    { date: '2027-01-06', merchant: 'MIGROS LAUSANNE', amount_chf: 62.4 },
  ],
};

describe('MCP : relevé de carte de crédit', () => {
  test('ticket déjà saisi repris avec sa ventilation ; aperçu sans écriture ; contrôle du total', async () => {
    // Ticket photographié avant le relevé : payé par carte de crédit, il n'a pas de débit bancaire
    const rc = await run('add_receipt', {
      merchant: 'Migros', purchased_on: '2027-01-05', total_chf: 62.4, payment_method: 'card',
      items: [{ label: 'Alimentation', amount_chf: 50, envelope: 'Courses' }, { label: 'Produits ménagers', amount_chf: 12.4, envelope: 'Ménage' }],
    });
    const n = [count('journal_entries'), count('card_statements')];

    await fails(run('post_card_statement', { ...january, total_chf: 107.0 }), 400, /incohérent.*écart CHF -0\.90/);
    const p = await run('post_card_statement', january);
    assert.equal(p.dry_run, true);
    assert.match(p.note, /APERÇU/);
    assert.equal(p.card_balance_chf, 107.9);
    const migros = p.lines.find((l: any) => l.merchant === 'MIGROS LAUSANNE');
    assert.equal(migros.receipt_id, rc.receipt_id);
    assert.deepEqual(migros.lines.map((l: any) => [l.envelope, l.amount_chf]), [['Courses', 50], ['Ménage', 12.4]]);
    assert.deepEqual([count('journal_entries'), count('card_statements')], n, 'l’aperçu n’écrit rien');

    const r = await run('post_card_statement', { ...january, confirmed: true });
    assert.equal(r.dry_run, false);
    assert.ok(r.statement_id);
    assert.equal(balanceAt(srv.db, card, '2027-01-10'), 10790);
    // Chaque achat compte dans son enveloppe, à sa date
    const loisirs = envelopeMovements(srv.db, envId('Loisirs'), '2027-01');
    assert.ok(loisirs.some((m) => m.label === 'Librairie du Coin' && m.amount_cents === 4550 && m.date === '2027-01-04'));
    assert.ok(envelopeMovements(srv.db, envId('Courses'), '2027-01').some((m) => m.amount_cents === 5000 && m.date === '2027-01-06'));
    const receipt = srv.db.prepare('SELECT card_statement_id FROM receipts WHERE id = ?').get(rc.receipt_id) as { card_statement_id: number };
    assert.equal(receipt.card_statement_id, r.statement_id);

    // Rejouer : refusé
    await fails(run('post_card_statement', { ...january, confirmed: true }), 409, /déjà comptabilisé/);
    // Le ticket repris n'est plus rapproché avec un débit bancaire du même montant
    const tx = bankTx('2027-01-07', -62.4, 'Migros Lausanne');
    await c.post('/api/bank/reconcile', {});
    assert.equal((srv.db.prepare('SELECT entry_id FROM bank_transactions WHERE id = ?').get(tx) as { entry_id: number | null }).entry_id, null);
  });

  test('paiement : jamais inventé, pris au relevé bancaire, sans enveloppe ; puis rapproché automatiquement', async () => {
    const february = {
      card_account_code: '2050', statement_date: '2027-02-10', previous_balance_chf: 107.9, total_chf: 21.2,
      lines: [
        { kind: 'payment', date: '2027-01-28', merchant: 'Votre paiement - Merci', amount_chf: 107.9 },
        { kind: 'interest', date: '2027-02-10', merchant: 'Intérêts', amount_chf: 1.2 },
        { date: '2027-02-02', merchant: 'Cinéma Rex', amount_chf: 20, envelope: 'Loisirs' },
      ],
    };
    await fails(run('post_card_statement', february), 409, /introuvable dans les relevés bancaires/);
    const pay = bankTx('2027-01-28', -107.9, 'Viseca Test SA');
    await fails(run('post_card_statement', { ...february, lines: [...february.lines.slice(0, 2), { date: '2027-02-02', merchant: 'Cinéma Rex', amount_chf: 20 }] }), 400, /enveloppe manquante/);

    const r = await run('post_card_statement', { ...february, confirmed: true });
    assert.equal(balanceAt(srv.db, card, '2027-02-10'), 2120);
    const t = srv.db.prepare('SELECT entry_id, status FROM bank_transactions WHERE id = ?').get(pay) as { entry_id: number; status: string };
    assert.equal(t.status, 'matched');
    const lines = srv.db.prepare('SELECT a.code, l.debit_cents, l.envelope_id FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.id').all(t.entry_id) as any[];
    assert.deepEqual(lines.map((l) => [l.code, l.debit_cents, l.envelope_id]), [['2050', 10790, null], ['1020', 0, null]], 'débit carte, pas une dépense');
    const interest = r.lines.find((l: any) => l.kind === 'interest');
    assert.deepEqual(interest.lines.map((l: any) => [l.account.slice(0, 4), l.envelope]), [['6900', undefined]]);

    // Une écriture de relevé ne s'annule pas seule
    await fails(run('reverse_entry', { entry_id: interest.entry_id, confirmed: true }), 409, /relevé de carte/);

    // Le prochain paiement Viseca est rapproché tout seul sur la carte (règle apprise), jamais en dépense
    const next = bankTx('2027-02-27', -21.2, 'Viseca Test SA');
    await c.post('/api/bank/reconcile', {});
    const n = srv.db.prepare('SELECT entry_id FROM bank_transactions WHERE id = ?').get(next) as { entry_id: number };
    assert.ok(n.entry_id);
    assert.equal(balanceAt(srv.db, card, '2027-02-28'), 0);
  });

  test('contrôle comptable : solde précédent absent de la comptabilité → rien n’est écrit', async () => {
    const before = count('journal_entries');
    await fails(run('post_card_statement', {
      card_account_code: '2050', statement_date: '2027-03-10', previous_balance_chf: 500, total_chf: 530, confirmed: true,
      lines: [{ date: '2027-03-01', merchant: 'Garage', amount_chf: 30, envelope: 'Transports' }],
    }), 409, /serait à CHF 30\.00 .* au lieu de CHF 530\.00/);
    assert.equal(count('journal_entries'), before);
  });

  test('relevé repris par une écriture d’ouverture : reclassé contre 2900, dette non recomptée', async () => {
    const a = await c.post('/api/accounts', { code: '2060', name: 'Carte reprise', type: 'liability' });
    const opening = await run('post_manual_entry', {
      entry_date: '2027-03-11', description: 'Reprise carte au 11.03.2027', confirmed: true,
      lines: [{ account_code: '2900', debit_chf: 300 }, { account_code: '2060', credit_chf: 300 }],
    });
    const statement = {
      card_account_code: '2060', statement_date: '2027-03-11', previous_balance_chf: 250, total_chf: 300,
      lines: [
        { kind: 'payment', date: '2027-02-27', merchant: 'Votre paiement - Merci', amount_chf: 50 },
        { kind: 'interest', date: '2027-03-11', merchant: 'Intérêts', amount_chf: 5 },
        { date: '2027-02-20', merchant: 'Boutique jeux', amount_chf: 95, envelope: 'Loisirs' },
      ],
    };
    await fails(run('post_card_statement', statement), 409, /introuvable/);
    await fails(run('post_card_statement', { ...statement, total_chf: 290, previous_balance_chf: 240, opening_entry_id: opening.entry.id }), 409, /ne reprend pas ce relevé/);

    const r = await run('post_card_statement', { ...statement, opening_entry_id: opening.entry.id, confirmed: true });
    assert.equal(r.mode, 'reprise');
    assert.match(r.counter_account, /^2900/);
    assert.equal(balanceAt(srv.db, a.json.id, '2027-03-31'), 30000, 'la dette n’est pas recomptée');
    assert.ok(envelopeMovements(srv.db, envId('Loisirs'), '2027-02').some((m) => m.label === 'Boutique jeux' && m.amount_cents === 9500), 'l’achat compte dans son enveloppe, à sa date');
    assert.match(r.lines.find((l: any) => l.kind === 'payment').note, /écriture d’ouverture|écriture d'ouverture/);
    await fails(run('post_card_statement', { ...statement, statement_date: '2027-03-12', opening_entry_id: opening.entry.id }), 409, /déjà utilisée/);
  });

  test('annulation : contre-passe tout, libère le ticket, le relevé peut être repassé', async () => {
    const st = srv.db.prepare("SELECT id FROM card_statements WHERE statement_date = '2027-01-10'").get() as { id: number };
    const n = count('journal_entries');
    await fails(run('cancel_card_statement', { statement_id: st.id, date: '2027-01-05' }), 400, /précède/);
    const p = await run('cancel_card_statement', { statement_id: st.id });
    assert.equal(p.dry_run, true);
    assert.equal(count('journal_entries'), n);
    const r = await run('cancel_card_statement', { statement_id: st.id, confirmed: true });
    assert.equal(r.reversed.length, 2);
    assert.equal(count('journal_entries'), n + 2);
    assert.equal(Number((srv.db.prepare('SELECT COUNT(*) n FROM receipts WHERE card_statement_id = ?').get(st.id) as { n: number }).n), 0);
    await fails(run('cancel_card_statement', { statement_id: st.id, confirmed: true }), 409, /déjà annulé/);
    // Repassable : soldes revenus à l'état d'avant, ticket de nouveau proposé
    const again = await run('post_card_statement', january);
    assert.equal(again.card_balance_chf, 107.9);
    assert.ok(again.lines.find((l: any) => l.merchant === 'MIGROS LAUSANNE').receipt_id);
  });
});

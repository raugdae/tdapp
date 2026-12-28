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
before(async () => {
  srv = await startServer();
  c = await login(srv);
  caller = { db: srv.db, config: loadConfig(), router: buildRouter(), userId: 1, ip: '127.0.0.1' };
});
after(() => srv.close());

const run = (name: string, args: Record<string, unknown> = {}) => TOOL_INDEX.get(name)!.run(caller, args) as Promise<any>;
const fails = async (p: Promise<unknown>, status: number, re?: RegExp) =>
  assert.rejects(p, (e: any) => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });
const count = (table: string) => Number((srv.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n);
const accId = (code: string) => (srv.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number }).id;
const envId = (name: string) => (srv.db.prepare('SELECT id FROM envelopes WHERE name = ?').get(name) as { id: number }).id;
/** Dépensé d'une enveloppe sur un mois (lignes de charge validées), en centimes */
const spent = (env: string, month: string) => Number((srv.db.prepare(
  `SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) v FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
   JOIN accounts a ON a.id = l.account_id WHERE l.envelope_id = ? AND a.type = 'expense' AND e.status = 'posted' AND substr(e.entry_date,1,7) = ?`,
).get(envId(env), month) as { v: number }).v);
const bankTx = (date: string, chf: number, who: string) => Number(srv.db.prepare(
  "INSERT INTO bank_transactions (account_id, booked_on, amount_cents, counterparty, payment_method, external_id) VALUES (?, ?, ?, ?, 'card', ?)",
).run(accId('1020'), date, Math.round(chf * 100), who, `test-${date}-${chf}-${Math.random()}`).lastInsertRowid);
const txRow = (id: number) => srv.db.prepare('SELECT entry_id, status FROM bank_transactions WHERE id = ?').get(id) as { entry_id: number; status: string };

describe('Correction de ventilation', () => {
  test('mouvement bancaire : aperçu, confirmation, lien et montant intacts, trace, retour en arrière', async () => {
    const t = bankTx('2027-03-03', -80, 'Boutique Test');
    await run('book_transaction', { transaction_id: t, account_code: '6100', envelope: 'Courses', remember: false });
    const entry = txRow(t).entry_id;
    const bank = balanceAt(srv.db, accId('1020'), '2027-03-31');

    const cur = await run('get_entry_allocation', { bank_transaction_id: t });
    assert.equal(cur.entry_id, entry);
    assert.equal(cur.correctable, true);
    assert.equal(cur.total_chf, 80);
    assert.deepEqual(cur.allocation.map((l: any) => [l.account_code, l.envelope_name, l.amount_chf]), [['6100', 'Courses', 80]]);
    assert.deepEqual(cur.fixed_lines.map((l: any) => [l.account_code, l.credit_chf]), [['1020', 80]]);

    // Garde-fous : total différent, ventilation identique, compte hors charge/produit
    await fails(run('correct_entry_allocation', { entry_id: entry, splits: [{ envelope: 'Loisirs', amount_chf: 70 }] }), 400, /doit rester égale.*CHF 80\.00/);
    await fails(run('correct_entry_allocation', { entry_id: entry, splits: [{ envelope: 'Courses', amount_chf: 80, memo: 'autre mémo' }] }), 409, /inchangée/);
    await fails(run('correct_entry_allocation', { entry_id: entry, splits: [{ account_code: '1021', amount_chf: 80 }] }), 400, /pas un compte de charge/);

    // Aperçu : rien n'est écrit
    const n = [count('journal_entries'), count('entry_corrections')];
    const splits = [{ envelope: 'Loisirs', amount_chf: 50, memo: 'Cadeau' }, { envelope: 'Courses', amount_chf: 30 }];
    const p = await run('correct_entry_allocation', { bank_transaction_id: t, splits, reason: 'Une partie était un cadeau' });
    assert.equal(p.dry_run, true);
    assert.match(p.note, /APERÇU/);
    assert.deepEqual(p.correction_entry.lines.map((l: any) => [l.account_code, l.envelope_name, l.debit_chf ?? 0, l.credit_chf ?? 0]),
      [['6600', 'Loisirs', 50, 0], ['6100', 'Courses', 0, 50]]);
    assert.equal(p.correction_entry.id, undefined);
    assert.deepEqual([count('journal_entries'), count('entry_corrections')], n);
    assert.equal(spent('Courses', '2027-03'), 8000);

    // Confirmation
    const r = await run('correct_entry_allocation', { entry_id: entry, splits, reason: 'Une partie était un cadeau', confirmed: true });
    assert.equal(r.dry_run, false);
    const ce = r.correction_entry.id;
    assert.ok(ce);
    assert.deepEqual({ ...txRow(t) }, { entry_id: entry, status: 'matched' }, 'le mouvement reste lié à l’écriture d’origine');
    assert.equal(balanceAt(srv.db, accId('1020'), '2027-03-31'), bank, 'solde bancaire inchangé');
    assert.equal(spent('Courses', '2027-03'), 3000);
    assert.equal(spent('Loisirs', '2027-03'), 5000);
    const corr = srv.db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(ce) as any;
    assert.equal(corr.entry_date, '2027-03-03', 'à la date d’origine : le bon mois d’enveloppe');
    assert.equal(corr.source, 'mcp');
    assert.equal(corr.status, 'posted');

    // Trace : table dédiée + journal d'audit
    const now = await run('get_entry_allocation', { entry_id: entry });
    assert.deepEqual(now.allocation.map((l: any) => [l.envelope_name, l.amount_chf, l.memo ?? null]).sort(), [['Courses', 30, null], ['Loisirs', 50, 'Cadeau']]);
    assert.equal(now.corrections.length, 1);
    assert.equal(now.corrections[0].reason, 'Une partie était un cadeau');
    assert.equal(now.corrections[0].channel, 'mcp');
    assert.equal(now.corrections[0].before[0].amount_chf, 80);
    assert.ok(srv.db.prepare("SELECT 1 FROM audit_log WHERE action = 'reallocate' AND entity_id = ? AND channel = 'mcp'").get(entry));
    const list = await c.get('/api/journal?from=2027-03-01&to=2027-03-31');
    const orig = list.json.items.find((e: any) => e.id === entry);
    assert.equal(orig.correctable, true);
    assert.equal(orig.correction_count, 1);
    const listed = list.json.items.find((e: any) => e.id === ce);
    assert.equal(listed.corrects_id, entry);
    assert.equal(listed.correctable, false);

    // Une correction ne se contre-passe pas seule, et ne se corrige pas elle-même
    await fails(run('reverse_entry', { entry_id: ce, confirmed: true }), 409, /corrige à nouveau/);
    await fails(run('correct_entry_allocation', { entry_id: ce, splits: [{ envelope: 'Courses', amount_chf: 50 }] }), 409, /correction/);

    // Retour à la ventilation d'origine : nouvelle correction, l'historique garde tout
    await run('correct_entry_allocation', { entry_id: entry, splits: [{ envelope: 'Courses', amount_chf: 80 }], reason: 'Finalement non', confirmed: true });
    assert.equal(spent('Courses', '2027-03'), 8000);
    assert.equal(spent('Loisirs', '2027-03'), 0);
    const back = await run('get_entry_allocation', { entry_id: entry });
    assert.deepEqual(back.allocation.map((l: any) => [l.envelope_name, l.amount_chf]), [['Courses', 80]]);
    assert.equal(back.corrections.length, 2);
    assert.equal(balanceAt(srv.db, accId('1020'), '2027-03-31'), bank);
  });

  test('depuis l’app (HTTP) : encaissement, canal web ; contre-passer l’origine annule aussi ses corrections', async () => {
    const t = bankTx('2027-04-02', 120, 'Remboursement Test');
    const salary = balanceAt(srv.db, accId('3000'), '2027-04-30');
    const other = balanceAt(srv.db, accId('3900'), '2027-04-30');
    const b = await c.post(`/api/bank-transactions/${t}/book`, { account_id: accId('3900'), remember: false });
    assert.equal(b.status, 200, JSON.stringify(b.json));
    const entry = txRow(t).entry_id;

    const a = await c.get(`/api/journal/${entry}/allocation`);
    assert.equal(a.json.side, 'credit');
    const splits = [{ account_id: accId('3900'), amount_cents: 2000 }, { account_id: accId('3000'), amount_cents: 10000, memo: 'Prime' }];
    const p = await c.post(`/api/journal/${entry}/reallocate`, { splits, dry_run: true });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    assert.deepEqual(p.json.correction_entry.lines.map((l: any) => [l.account_code, l.debit_cents, l.credit_cents]), [['3900', 10000, 0], ['3000', 0, 10000]]);
    const r = await c.post(`/api/journal/${entry}/reallocate`, { splits, reason: 'Prime, pas un remboursement' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(balanceAt(srv.db, accId('3000'), '2027-04-30'), salary + 10000);
    assert.equal((srv.db.prepare('SELECT channel FROM entry_corrections WHERE entry_id = ?').get(entry) as any).channel, 'web');

    // Contre-passation de l'écriture d'origine (bouton du journal) : la correction suit
    const rev = await c.post(`/api/journal/${entry}/reverse`, { date: '2027-04-02' });
    assert.equal(rev.status, 200, JSON.stringify(rev.json));
    assert.equal(balanceAt(srv.db, accId('3000'), '2027-04-30'), salary);
    assert.equal(balanceAt(srv.db, accId('3900'), '2027-04-30'), other);
    const after = await c.get(`/api/journal/${entry}/allocation`);
    assert.equal(after.json.correctable, false);
    assert.match(after.json.not_correctable_reason, /contre-passée/);
    assert.equal(after.json.corrections[0].reversed_by > 0, true);
  });

  test('relevé de carte : la carte ne bouge pas ; annuler le relevé annule aussi la correction', async () => {
    const acc = await c.post('/api/accounts', { code: '2070', name: 'Carte test', type: 'liability' });
    assert.equal(acc.status, 201, JSON.stringify(acc.json));
    const st = await run('post_card_statement', {
      card_account_code: '2070', statement_date: '2027-05-10', previous_balance_chf: 0, total_chf: 40,
      lines: [{ date: '2027-05-04', merchant: 'Magasin Test', amount_chf: 40, envelope: 'Loisirs' }], confirmed: true,
    });
    const entry = st.lines[0].entry_id;
    assert.ok(entry);
    await run('correct_entry_allocation', { entry_id: entry, splits: [{ envelope: 'Ménage', amount_chf: 40 }], reason: 'Produits d’entretien', confirmed: true });
    assert.equal(spent('Loisirs', '2027-05'), 0);
    assert.equal(spent('Ménage', '2027-05'), 4000);
    assert.equal(balanceAt(srv.db, accId('2070'), '2027-05-31'), 4000, 'la dette de carte est inchangée');

    await run('cancel_card_statement', { statement_id: st.statement_id, confirmed: true });
    assert.equal(spent('Ménage', '2027-05'), 0);
    assert.equal(spent('Loisirs', '2027-05'), 0);
    assert.equal(balanceAt(srv.db, accId('2070'), '2027-05-31'), 0);
  });

  test('écritures non corrigeables', async () => {
    const m = await run('post_manual_entry', {
      entry_date: '2027-06-01', description: 'Reprise test', confirmed: true,
      lines: [{ account_code: '1060', debit_chf: 10 }, { account_code: '2900', credit_chf: 10 }],
    });
    const id = m.entry.id;
    const a = await run('get_entry_allocation', { entry_id: id });
    assert.equal(a.correctable, false);
    await fails(run('correct_entry_allocation', { entry_id: id, splits: [{ envelope: 'Courses', amount_chf: 10 }] }), 409, /non corrigeable/);
    // Mouvement pas encore comptabilisé
    const t = bankTx('2027-06-02', -15, 'Inconnu Test');
    await fails(run('get_entry_allocation', { bank_transaction_id: t }), 400, /pas encore comptabilisé/);
  });
});

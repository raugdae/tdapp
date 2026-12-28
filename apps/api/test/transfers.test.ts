import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { TOOL_INDEX } from '../src/mcp/tools.ts';
import { buildRouter } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { balanceAt } from '../src/finance/manual.ts';
import { createEntry } from '../src/finance/ledger.ts';
import type { Caller } from '../src/mcp/dispatch.ts';

// Comptes et IBAN FICTIFS : courant, épargne, paiement
const IBAN = { cur: 'CH5100000000000000051', sav: 'CH5200000000000000052', pay: 'CH5300000000000000053' };

let srv: TestServer;
let c: Client;
let caller: Caller;
const id: Record<'cur' | 'sav' | 'pay', number> = { cur: 0, sav: 0, pay: 0 };
before(async () => {
  srv = await startServer();
  c = await login(srv);
  caller = { db: srv.db, config: loadConfig(), router: buildRouter(), userId: 1, ip: '127.0.0.1' };
  id.cur = (await c.post('/api/accounts', { code: '1051', name: 'Courant (test)', type: 'asset', is_bank: true, iban: IBAN.cur })).json.id;
  id.sav = (await c.post('/api/accounts', { code: '1052', name: 'Épargne (test)', type: 'asset', is_bank: true, iban: IBAN.sav })).json.id;
  id.pay = (await c.post('/api/accounts', { code: '1053', name: 'Paiement (test)', type: 'asset', is_bank: true, iban: IBAN.pay })).json.id;
});
after(() => srv.close());

const run = (name: string, args: Record<string, unknown> = {}) => TOOL_INDEX.get(name)!.run(caller, args) as Promise<any>;
const fails = async (p: Promise<unknown>, status: number, re?: RegExp) =>
  assert.rejects(p, (e: any) => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });
/** Jambe de virement telle qu'importée du camt : montant signé, IBAN du compte en face */
const legOf = (acc: keyof typeof id, date: string, cents: number, other: keyof typeof id) => Number(srv.db.prepare(
  "INSERT INTO bank_transactions (account_id, booked_on, amount_cents, counterparty, counterparty_iban, description, payment_method, external_id) VALUES (?, ?, ?, 'Moi-même', ?, 'Virement compte propre', 'transfer', ?)",
).run(id[acc], date, cents, IBAN[other], `v-${Math.random()}`).lastInsertRowid);
const row = (x: number) => ({ ...(srv.db.prepare('SELECT entry_id, status FROM bank_transactions WHERE id = ?').get(x) as any) });
const bal = (acc: keyof typeof id) => balanceAt(srv.db, id[acc], '2027-12-31');
const entries = () => Number((srv.db.prepare('SELECT COUNT(*) n FROM journal_entries').get() as { n: number }).n);
const reconcile = async () => { const r = await c.post('/api/bank/reconcile'); assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json; };

describe('Virements internes : une seule écriture pour les deux jambes', () => {
  test('jambes importées à des moments différents (et dans les deux ordres) : une écriture', async () => {
    const b0 = { cur: bal('cur'), sav: bal('sav') };
    const n0 = entries();
    const a = legOf('cur', '2027-01-21', 40000, 'sav');
    await reconcile();
    const e = row(a).entry_id;
    assert.ok(e);
    const b = legOf('sav', '2027-01-21', -40000, 'cur'); // relevé épargne importé plus tard
    await reconcile();
    assert.deepEqual(row(b), { entry_id: e, status: 'matched' }, 'rattachée à l’écriture existante');
    assert.equal(entries(), n0 + 1);
    assert.deepEqual([bal('cur'), bal('sav')], [b0.cur + 40000, b0.sav - 40000]);

    // Ordre inverse, date de comptabilisation décalée d'un jour, et les deux jambes dans la même passe
    const x = legOf('pay', '2027-02-03', -12000, 'cur');
    const y = legOf('cur', '2027-02-04', 12000, 'pay');
    await reconcile();
    assert.ok(row(x).entry_id);
    assert.equal(row(y).entry_id, row(x).entry_id);
    assert.equal(row(y).status, 'matched');
    assert.equal(entries(), n0 + 2);
  });

  test('comptabilisation manuelle (MCP) vers l’autre compte : rattachée à l’écriture de l’autre jambe', async () => {
    const a = legOf('cur', '2027-03-10', 5000, 'sav');
    await reconcile();
    const b = Number(srv.db.prepare(
      "INSERT INTO bank_transactions (account_id, booked_on, amount_cents, counterparty, description, payment_method, external_id, status) VALUES (?, '2027-03-10', -5000, 'Virement', 'sans IBAN', 'transfer', ?, 'needs_info')",
    ).run(id.sav, `m-${Math.random()}`).lastInsertRowid);
    const n = entries();
    await run('book_transaction', { transaction_id: b, account_code: '1051', remember: false });
    assert.equal(row(b).entry_id, row(a).entry_id);
    assert.equal(entries(), n);
  });

  test('doublon existant : contrôle, aperçu, fusion (garde la plus ancienne) ; annuler une jambe libère les deux', async () => {
    const a = legOf('cur', '2027-04-21', 40000, 'sav');
    const b = legOf('sav', '2027-04-21', -40000, 'cur');
    // État d'avant le correctif : une écriture par jambe
    const mk = () => Number(createEntry(srv.db, { entry_date: '2027-04-21', description: 'Virement interne', status: 'posted', source: 'bank', lines: [
      { account_id: id.cur, debit_cents: 40000 }, { account_id: id.sav, credit_cents: 40000 },
    ] }).id);
    const e5 = mk();
    const e6 = mk();
    srv.db.prepare("UPDATE bank_transactions SET entry_id = ?, status = 'matched' WHERE id = ?").run(e5, a);
    srv.db.prepare("UPDATE bank_transactions SET entry_id = ?, status = 'matched' WHERE id = ?").run(e6, b);
    const b0 = { cur: bal('cur'), sav: bal('sav') };

    const list = await run('list_duplicate_transfers');
    const pair = list.items.find((p: any) => p.drop.transaction_id === b);
    assert.ok(pair, JSON.stringify(list));
    assert.deepEqual([pair.keep.transaction_id, pair.keep.entry_id, pair.drop.entry_id], [a, e5, e6]);

    const p = await run('merge_transfer_leg', { transaction_id: b });
    assert.equal(p.dry_run, true);
    assert.match(p.note, /APERÇU/);
    assert.deepEqual([p.reversed.entry_id, p.kept.entry_id], [e6, e5]);
    assert.equal(row(b).entry_id, e6, 'aperçu : rien d’écrit');

    const r = await run('merge_transfer_leg', { transaction_id: b, confirmed: true });
    assert.equal(r.dry_run, false);
    assert.deepEqual([row(a).entry_id, row(b).entry_id], [e5, e5]);
    assert.ok(srv.db.prepare('SELECT 1 FROM journal_entries WHERE reverses_id = ? AND entry_date = ?').get(e6, '2027-04-21'), 'contre-passée à sa date');
    assert.deepEqual([bal('cur'), bal('sav')], [b0.cur - 40000, b0.sav + 40000], 'le virement ne compte plus qu’une fois');
    assert.equal((await run('list_duplicate_transfers')).items?.some((x: any) => x.drop.transaction_id === b) ?? false, false);
    await fails(run('merge_transfer_leg', { transaction_id: b }), 409, /une seule écriture/);
    assert.ok(srv.db.prepare("SELECT 1 FROM audit_log WHERE action = 'merge_transfer' AND entity_id = ?").get(b));

    // Annuler le rapprochement d'une jambe : l'écriture partagée est contre-passée, les deux jambes repassent à traiter
    const u = await c.post(`/api/bank-transactions/${a}/unbook`, {});
    assert.equal(u.status, 200, JSON.stringify(u.json));
    assert.deepEqual([row(a), row(b)], [{ entry_id: null, status: 'unmatched' }, { entry_id: null, status: 'unmatched' }]);
    // …et un nouveau rapprochement les remet ensemble, une seule fois
    const n = entries();
    await reconcile();
    assert.equal(row(a).entry_id, row(b).entry_id);
    assert.equal(entries(), n + 1);
  });

  test('deux jambes miroirs possibles : question, aucune écriture', async () => {
    const s1 = legOf('sav', '2027-05-05', -2000, 'cur');
    const s2 = legOf('sav', '2027-05-05', -2000, 'cur');
    const t = legOf('cur', '2027-05-05', 2000, 'sav');
    await reconcile();
    const q = srv.db.prepare("SELECT question FROM questions WHERE entity = 'bank_transaction' AND status = 'open' AND question LIKE '%miroirs possibles%'").all() as { question: string }[];
    assert.ok(q.length >= 1, 'question posée');
    assert.deepEqual([row(s1).entry_id, row(s2).entry_id, row(t).entry_id], [null, null, null], 'rien n’est apparié au hasard');
  });
});

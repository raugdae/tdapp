import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { TOOL_INDEX } from '../src/mcp/tools.ts';
import { buildRouter } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { balanceAt } from '../src/finance/manual.ts';
import { createEntry } from '../src/finance/ledger.ts';
import type { Caller } from '../src/mcp/dispatch.ts';

// Données FICTIVES : compte privé (arrondis), compte paiement (jamais concerné), épargne
const PRIVATE_IBAN = 'CH1100000000000000001';
const ROUND = (who: string, when: string) =>
  `Crédit issu de l'épargne par arrondi à la charge de Compte privé CH11 0000 0000 0000 0000 1\nAchat ${who}\n${when}, No carte Debit Mastercard 5555xxxxxx0000`;
const BUY = (who: string, when: string) => `Achat ${who}\n${when}, No carte Debit Mastercard 5555xxxxxx0000`;

let srv: TestServer;
let c: Client;
let caller: Caller;
let priv: number;
let pay: number;
let sav: number;
before(async () => {
  srv = await startServer();
  c = await login(srv);
  caller = { db: srv.db, config: loadConfig(), router: buildRouter(), userId: 1, ip: '127.0.0.1' };
  priv = (await c.post('/api/accounts', { code: '1031', name: 'Compte privé (test)', type: 'asset', is_bank: true, iban: PRIVATE_IBAN })).json.id;
  pay = (await c.post('/api/accounts', { code: '1032', name: 'Compte paiement (test)', type: 'asset', is_bank: true, iban: 'CH3300000000000000033' })).json.id;
  sav = (await c.post('/api/accounts', { code: '1033', name: 'Épargne (test)', type: 'asset', is_bank: true, iban: 'CH4400000000000000044' })).json.id;
  assert.ok(priv && pay && sav);
});
after(() => srv.close());

const run = (name: string, args: Record<string, unknown> = {}) => TOOL_INDEX.get(name)!.run(caller, args) as Promise<any>;
const fails = async (p: Promise<unknown>, status: number, re?: RegExp) =>
  assert.rejects(p, (e: any) => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });
const ins = (account: number, date: string, cents: number, description: string, counterparty = 'Test') => Number(srv.db.prepare(
  "INSERT INTO bank_transactions (account_id, booked_on, amount_cents, counterparty, description, payment_method, external_id) VALUES (?, ?, ?, ?, ?, 'card', ?)",
).run(account, date, cents, counterparty, description, `t-${Math.random()}`).lastInsertRowid);
const row = (id: number) => ({ ...(srv.db.prepare('SELECT entry_id, status, roundup_of, roundup_cents FROM bank_transactions WHERE id = ?').get(id) as any) });
const acc = (code: string) => (srv.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number }).id;
const bal = (id: number) => balanceAt(srv.db, id, '2027-12-31');

/** État fautif d'avant le correctif : achat au brut, arrondi passé seul en virement depuis le compte paiement. */
async function brokenPair(day: string, who: string, when: string, grossCents: number, roundCents: number) {
  const p = ins(priv, day, -grossCents, BUY(who, when), who);
  const b = await c.post(`/api/bank-transactions/${p}/book`, { account_id: acc('6600'), remember: false });
  assert.equal(b.status, 200, JSON.stringify(b.json));
  const r = ins(sav, day, roundCents, ROUND(who, when), 'issu de l’épargne par arrondi');
  const e = createEntry(srv.db, { entry_date: day, description: 'Virement (à tort)', status: 'posted', source: 'bank', lines: [
    { account_id: sav, debit_cents: roundCents }, { account_id: pay, credit_cents: roundCents },
  ] });
  srv.db.prepare("UPDATE bank_transactions SET entry_id = ?, status = 'matched' WHERE id = ?").run(Number(e.id), r);
  return { p, r };
}

describe('Arrondis : rattachement par date et heure, annuler / refaire', () => {
  test('rattachement manuel avec aperçu : deux achats le même jour chez le même commerçant, compte paiement intact', async () => {
    const a = await brokenPair('2027-02-05', 'Plage Fictive SA', '04.02.2027, 20:59', 2500, 400);
    const b = await brokenPair('2027-02-05', 'Plage Fictive SA', '05.02.2027, 00:20', 1000, 100);
    // leurre : même commerçant, même heure, mais sur le compte paiement — jamais candidat
    ins(pay, '2027-02-05', -2500, BUY('Plage Fictive SA', '04.02.2027, 20:59'), 'Plage Fictive SA');
    const before = { pay: bal(pay), sav: bal(sav), exp: bal(acc('6600')), priv: bal(priv) };
    const n = Number((srv.db.prepare('SELECT COUNT(*) n FROM journal_entries').get() as { n: number }).n);

    await fails(run('book_transaction', { transaction_id: a.r, account_code: '1032' }), 409, /ne se comptabilise pas seul/);
    await fails(run('link_roundup', { transaction_id: a.r, purchase_id: b.p }), 400, /ne correspond pas.*2027-02-04 20:59/);

    const p = await run('link_roundup', { transaction_id: a.r });
    assert.equal(p.dry_run, true);
    assert.match(p.note, /APERÇU/);
    assert.equal(p.purchase.id, a.p, 'l’heure 20:59 désigne le bon achat');
    assert.equal(p.undone.length, 2, 'virement à tort + achat au brut contre-passés');
    assert.deepEqual(p.new_entry.lines.map((l: any) => [l.account_code, l.debit_chf ?? 0, l.credit_chf ?? 0]),
      [['6600', 21, 0], ['1033', 4, 0], ['1031', 0, 25]]);
    assert.equal(Number((srv.db.prepare('SELECT COUNT(*) n FROM journal_entries').get() as { n: number }).n), n, 'aperçu : rien d’écrit');

    for (const x of [a, b]) {
      const r = await run('link_roundup', { transaction_id: x.r, confirmed: true });
      assert.equal(r.dry_run, false);
      assert.equal(row(x.r).roundup_of, x.p);
      assert.equal(row(x.r).entry_id, row(x.p).entry_id, 'l’arrondi est rapproché avec l’écriture de l’achat');
    }
    assert.equal(bal(pay), before.pay + 500, 'compte paiement rétabli (5.00 retirés à tort)');
    assert.equal(bal(sav), before.sav, 'épargne inchangée');
    assert.equal(bal(acc('6600')), before.exp - 500, 'dépenses : le net seulement');
    assert.equal(bal(priv), before.priv, 'compte privé inchangé');
    await fails(run('link_roundup', { transaction_id: a.r }), 409, /déjà rattaché/);
  });

  test('au rapprochement (réimport) : l’état fautif est réparé automatiquement par l’heure', async () => {
    const a = await brokenPair('2027-03-21', 'Electro Fictif', '19.03.2027, 11:37', 1500, 35);
    const b = await brokenPair('2027-03-21', 'Electro Fictif', '19.03.2027, 11:38', 500, 10);
    const pay0 = bal(pay);
    const r = await c.post('/api/bank/reconcile');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(row(a.r).roundup_of, a.p);
    assert.equal(row(b.r).roundup_of, b.p);
    assert.equal(bal(pay), pay0 + 45);
  });

  test('annuler un rapprochement puis le refaire (app) ; l’arrondi suit son achat', async () => {
    const p = ins(priv, '2027-04-10', -2000, BUY('Cinema Fictif', '09.04.2027, 20:30'), 'Cinema Fictif');
    const r = ins(sav, '2027-04-10', 190, ROUND('Cinema Fictif', '09.04.2027, 20:30'));
    await c.post('/api/bank/reconcile');
    assert.equal(row(r).roundup_of, p);
    assert.equal(row(p).roundup_cents, 190);
    const b = await c.post(`/api/bank-transactions/${p}/book`, { account_id: acc('6100'), remember: false });
    assert.equal(b.status, 200, JSON.stringify(b.json));
    const entry = row(p).entry_id;
    const food = bal(acc('6100'));

    await fails(run('unbook_transaction', { transaction_id: r, confirmed: true }), 409, /annule le rapprochement de l’achat/);
    const prev = await c.post(`/api/bank-transactions/${p}/unbook`, { dry_run: true });
    assert.equal(prev.status, 200, JSON.stringify(prev.json));
    assert.equal(prev.json.undone.entry_id, entry);
    assert.equal(row(p).entry_id, entry, 'aperçu : rien d’écrit');

    const u = await c.post(`/api/bank-transactions/${p}/unbook`, {});
    assert.equal(u.status, 200, JSON.stringify(u.json));
    assert.deepEqual([row(p).entry_id, row(p).status], [null, 'unmatched']);
    assert.deepEqual([row(r).entry_id, row(r).status, row(r).roundup_of], [null, 'ignored', p], 'le lien d’arrondi est conservé');
    assert.equal(bal(acc('6100')), food - 1810);
    const rev = srv.db.prepare('SELECT entry_date FROM journal_entries WHERE reverses_id = ?').get(entry) as { entry_date: string };
    assert.equal(rev.entry_date, '2027-04-10', 'contre-passation à la date de l’écriture');

    // Refaire : recomptabilisé au net, l'arrondi repart en épargne avec lui
    const again = await run('book_transaction', { transaction_id: p, account_code: '6600', remember: false });
    assert.equal(again.ok, true);
    assert.equal(row(r).entry_id, row(p).entry_id);
    assert.equal(row(r).status, 'matched');
    assert.ok(srv.db.prepare("SELECT 1 FROM audit_log WHERE action = 'unbook' AND entity_id = ?").get(p));
  });

  test('IBAN du compte débité inconnu : question, jamais un autre compte', async () => {
    ins(pay, '2027-05-03', -1000, BUY('Kiosque Fictif', '02.05.2027, 08:00'), 'Kiosque Fictif');
    const r = ins(sav, '2027-05-03', 120, ROUND('Kiosque Fictif', '02.05.2027, 08:00').replace('CH11 0000 0000 0000 0000 1', 'CH99 0000 0000 0000 0000 9'));
    await c.post('/api/bank/reconcile');
    assert.equal(row(r).roundup_of, null);
    const q = srv.db.prepare("SELECT question FROM questions WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'").get(r) as { question: string };
    assert.match(q.question, /CH9900000000000000009 n’est lié à aucun compte/);
    await fails(run('link_roundup', { transaction_id: r }), 409, /lié à aucun compte/);
  });
});

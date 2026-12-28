import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { balanceAt } from '../src/finance/manual.ts';

// Données FICTIVES : compte privé (achats carte arrondis) + épargne qui reçoit les arrondis
const PRIVATE_IBAN = 'CH1100000000000000001';
const ROUND = (who: string, when: string) =>
  `Crédit issu de l'épargne par arrondi à la charge de Compte privé CH11 0000 0000 0000 0000 1\nAchat ${who}\n${when}, No carte Debit Mastercard 5555xxxxxx0000`;
const BUY = (who: string, when: string) => `Achat ${who}\n${when}, No carte Debit Mastercard 5555xxxxxx0000`;

let srv: TestServer;
let c: Client;
let priv: number;
let sav: number;
before(async () => {
  srv = await startServer();
  c = await login(srv);
  priv = (await c.post('/api/accounts', { code: '1041', name: 'Compte privé (test)', type: 'asset', is_bank: true, iban: PRIVATE_IBAN })).json.id;
  sav = (await c.post('/api/accounts', { code: '1042', name: 'Épargne (test)', type: 'asset', is_bank: true, iban: 'CH4400000000000000044' })).json.id;
});
after(() => srv.close());

const ins = (account: number, date: string, cents: number, description: string, who = 'Test') => Number(srv.db.prepare(
  "INSERT INTO bank_transactions (account_id, booked_on, amount_cents, counterparty, description, payment_method, external_id) VALUES (?, ?, ?, ?, ?, 'card', ?)",
).run(account, date, cents, who, description, `j-${Math.random()}`).lastInsertRowid);
const row = (id: number) => ({ ...(srv.db.prepare('SELECT entry_id, status, roundup_of FROM bank_transactions WHERE id = ?').get(id) as any) });
const acc = (code: string) => (srv.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number }).id;
const bal = (id: number) => balanceAt(srv.db, id, '2027-12-31');
const entryLines = (id: number) => (srv.db.prepare(
  `SELECT a.code, l.debit_cents d, l.credit_cents c, l.envelope_id env, l.memo FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.id`,
).all(id) as any[]).map((l) => ({ ...l }));

/** Achat carte de 15.00 dont 0.90 d'arrondi épargné, relié à son crédit d'arrondi par le rapprochement. */
async function purchaseWithRoundup(day: string, when: string) {
  const p = ins(priv, day, -1500, BUY('Station Fictive', when), 'Station Fictive');
  const r = ins(sav, day, 90, ROUND('Station Fictive', when));
  await c.post('/api/bank/reconcile');
  assert.equal(row(r).roundup_of, p);
  return { p, r };
}

describe('Joker : écriture bancaire passée', () => {
  test('le joker comptabilise la dépense sans enveloppe et l’arrondi ; le retirer contre-passe', async () => {
    const { p, r } = await purchaseWithRoundup('2027-07-02', '30.06.2027, 16:58');
    const b0 = { priv: bal(priv), sav: bal(sav), div: bal(acc('6800')) };

    const j = await c.post(`/api/bank-transactions/${p}/joker`, { note: 'impossible de savoir' });
    assert.equal(j.status, 200, JSON.stringify(j.json));
    const t = row(p);
    assert.equal(t.status, 'joker');
    assert.ok(t.entry_id, 'une écriture est passée');
    const ls = entryLines(t.entry_id);
    assert.deepEqual(ls.map((l) => [l.code, l.d, l.c]), [['6800', 1410, 0], ['1042', 90, 0], ['1041', 0, 1500]]);
    assert.equal(ls[0].env, null, 'dépense sans enveloppe');
    assert.match(ls[0].memo, /Joker/);
    assert.deepEqual([row(r).entry_id, row(r).status], [t.entry_id, 'matched'], 'l’arrondi est rapproché avec la même écriture');
    assert.equal(bal(priv), b0.priv - 1500);
    assert.equal(bal(sav), b0.sav + 90);
    assert.equal(bal(acc('6800')), b0.div + 1410);
    const month = (await c.get('/api/finance/envelopes?month=2027-07')).json;
    assert.equal(month.jokers.used, 1);
    assert.equal(month.totals.unassigned_spent_month_cents, 1410, 'compté comme dépense sans enveloppe');

    // Retirer le joker : écriture contre-passée, à préciser ; l'arrondi reste lié à son achat
    const d = await c.del(`/api/bank-transactions/${p}/joker`);
    assert.equal(d.status, 200, JSON.stringify(d.json));
    assert.deepEqual([row(p).entry_id, row(p).status], [null, 'needs_info']);
    assert.deepEqual([row(r).entry_id, row(r).status, row(r).roundup_of], [null, 'ignored', p]);
    assert.deepEqual([bal(priv), bal(sav), bal(acc('6800'))], [b0.priv, b0.sav, b0.div]);
  });

  test('rattrapage : un joker d’avant le correctif (sans écriture) est comptabilisé au rapprochement', async () => {
    const { p, r } = await purchaseWithRoundup('2027-08-02', '31.07.2027, 10:00');
    srv.db.prepare("UPDATE bank_transactions SET status = 'joker', joker_month = '2027-08' WHERE id = ?").run(p);
    const b0 = bal(priv);
    const res = await c.post('/api/bank/reconcile');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.booked.jokers, 1);
    assert.ok(row(p).entry_id);
    assert.equal(row(p).status, 'joker', 'reste un joker');
    assert.equal(row(r).entry_id, row(p).entry_id);
    assert.equal(bal(priv), b0 - 1500);
    assert.equal((await c.post('/api/bank/reconcile')).json.booked.jokers, 0, 'une seule fois');
  });

  test('joker sur un mouvement déjà comptabilisé par l’utilisateur : son écriture est gardée', async () => {
    const p = ins(priv, '2027-09-03', -4200, 'Achat Magasin Fictif', 'Magasin Fictif');
    const b = await c.post(`/api/bank-transactions/${p}/book`, { account_id: acc('6600'), remember: false });
    assert.equal(b.status, 200, JSON.stringify(b.json));
    const entry = row(p).entry_id;
    assert.equal((await c.post(`/api/bank-transactions/${p}/joker`, {})).status, 200);
    assert.deepEqual([row(p).entry_id, row(p).status], [entry, 'joker']);
    assert.equal((await c.del(`/api/bank-transactions/${p}/joker`)).status, 200);
    assert.deepEqual([row(p).entry_id, row(p).status], [entry, 'matched'], 'pas contre-passée : c’était la comptabilisation de l’utilisateur');
  });
});

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, ORIGIN, type Client, type TestServer } from './helpers.ts';
import { camtXml, type E } from './fixtures/camt.ts';
import { interpretInfo } from '../src/bank/camt.ts';

// Relevés FICTIFS : compte courant + compte épargne alimenté par l'« épargne par arrondi »
const CURRENT_IBAN = 'CH1100000000000000001';
const SAVINGS_IBAN = 'CH2200000000000000002';
const CARD = ['PMNT', 'CCRD', 'POSD'] as [string, string, string];
const CRDT = ['PMNT', 'RCDT', 'BOOK'] as [string, string, string];
const ROUND = "Crédit issu de l'épargne par arrondi";

const current: E[] = [
  // historique (avant reconcile_from) : achat 24.70 arrondi à 25.00
  { amt: '25.00', dir: 'DBIT', date: '2026-11-20', ref: 'C0', code: CARD, info: 'Achat Kiosque Fictif\n20.11.2026, 07:55, No carte Debit Mastercard 5555xxxxxx0000' },
  // P1 : 47.35 arrondi à 50.00, ticket de 47.35 enregistré
  { amt: '50.00', dir: 'DBIT', date: '2026-12-13', ref: 'C1', code: CARD, info: 'Achat Coop-1234 Lausanne\n12.12.2026, 18:42, No carte Debit Mastercard 5555xxxxxx0000' },
  // P2 : TWINT sans heure, 12.50 arrondi à 15.00
  { amt: '15.00', dir: 'DBIT', date: '2026-12-14', ref: 'C2', code: CARD, info: 'Achat TWINT, BOULANGERIE DU COIN\nNo TWINT 90000000' },
  // P3/P4 : deux achats TWINT identiques le même jour → ambigu
  { amt: '10.00', dir: 'DBIT', date: '2026-12-15', ref: 'C3', code: CARD, info: 'Achat TWINT, KIOSQUE DE LA GARE\nNo TWINT 90000001' },
  { amt: '10.00', dir: 'DBIT', date: '2026-12-15', ref: 'C4', code: CARD, info: 'Achat TWINT, KIOSQUE DE LA GARE\nNo TWINT 90000002' },
  // P5 : 18.10 arrondi à 20.00, comptabilisé au brut AVANT l'import de l'épargne → rattrapage
  { amt: '20.00', dir: 'DBIT', date: '2026-12-16', ref: 'C5', code: CARD, info: 'Achat Cinema Fictif\n16.12.2026, 20:30, No carte Debit Mastercard 5555xxxxxx0000' },
];
const savings: E[] = [
  { amt: '0.30', dir: 'CRDT', date: '2026-11-20', ref: 'S0', code: CRDT, info: `${ROUND}\nAchat Kiosque Fictif\n20.11.2026, 07:55, No carte Debit Mastercard 5555xxxxxx0000` },
  { amt: '2.65', dir: 'CRDT', date: '2026-12-13', ref: 'S1', code: CRDT, info: `${ROUND}\nAchat Coop-1234 Lausanne\n12.12.2026, 18:42, No carte Debit Mastercard 5555xxxxxx0000` },
  { amt: '2.50', dir: 'CRDT', date: '2026-12-14', ref: 'S2', code: CRDT, info: `${ROUND}\nAchat TWINT, BOULANGERIE DU COIN` },
  { amt: '1.20', dir: 'CRDT', date: '2026-12-15', ref: 'S3', code: CRDT, info: `${ROUND}\nAchat TWINT, KIOSQUE DE LA GARE` },
  { amt: '1.90', dir: 'CRDT', date: '2026-12-16', ref: 'S4', code: CRDT, info: `${ROUND}\nAchat Cinema Fictif\n16.12.2026, 20:30, No carte Debit Mastercard 5555xxxxxx0000` },
  // arrondi orphelin : aucun achat correspondant
  { amt: '0.80', dir: 'CRDT', date: '2026-12-17', ref: 'S5', code: CRDT, info: `${ROUND}\nAchat Magasin Inconnu\n17.12.2026, 11:11, No carte Debit Mastercard 5555xxxxxx0000` },
];

let srv: TestServer;
let c: Client;
let curId: number;
let savId: number;
const acc: Record<string, number> = {};
let envs: { id: number; name: string }[];

const byRef = (ref: string) => srv.db.prepare('SELECT * FROM bank_transactions WHERE external_id = ?').get(ref) as Record<string, any>;
const lines = (entryId: number) => srv.db.prepare('SELECT account_id, debit_cents, credit_cents, envelope_id, memo FROM journal_lines WHERE entry_id = ? ORDER BY id').all(entryId) as Record<string, any>[];
const openQuestion = (txId: number) => srv.db.prepare("SELECT question FROM questions WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'").get(txId) as { question: string } | undefined;

async function importXml(xml: string, accountId: number) {
  const res = await fetch(`${srv.base}/api/bank/import?reconcile_from=2026-12-01&account_id=${accountId}`, {
    method: 'POST', body: xml, headers: { cookie: c.cookie, origin: ORIGIN, 'x-tdapp-csrf': '1', 'content-type': 'application/xml' },
  });
  return { status: res.status, json: (await res.json()) as any };
}

before(async () => {
  srv = await startServer();
  c = await login(srv);
  for (const a of (await c.get('/api/accounts?limit=500')).json.items) acc[a.code] = a.id;
  envs = (await c.get('/api/envelopes?limit=500')).json.items;
  curId = (await c.post('/api/accounts', { code: '1025', name: 'Compte privé (test)', type: 'asset', is_bank: true, iban: CURRENT_IBAN })).json.id;
  savId = (await c.post('/api/accounts', { code: '1026', name: 'Épargne (test)', type: 'asset', is_bank: true, iban: SAVINGS_IBAN })).json.id;
  assert.ok(curId && savId);
});
after(() => srv.close());

describe('Épargne par arrondi', () => {
  test('lecture : le crédit d’arrondi garde la date/heure et le commerçant de l’achat', () => {
    const r = interpretInfo(savings[1]!.info, 'PMNT/RCDT/BOOK', 265);
    assert.equal(r.counterparty, 'Arrondi – Coop-1234 Lausanne');
    assert.equal(r.purchased_at, '2026-12-12 18:42');
  });

  test('compte courant d’abord : achat au brut sans arrondi connu → ticket réclamé', async () => {
    const courses = envs.find((e) => e.name === 'Courses')!.id;
    const rc = await c.post('/api/receipts', { merchant: 'Coop Lausanne', purchased_on: '2026-12-12', total_cents: 4735 });
    await c.post('/api/receipt-items', { receipt_id: rc.json.id, label: 'Courses', total_cents: 4735, envelope_id: courses });
    const imp = await importXml(camtXml(current, '1000.00', undefined, CURRENT_IBAN), curId);
    assert.equal(imp.status, 200, JSON.stringify(imp.json));
    assert.equal(byRef('C1').status, 'needs_receipt', 'ticket 47.35 ≠ débit 50.00 tant que l’arrondi est inconnu');
    // P5 comptabilisé au brut par l'utilisateur
    const loisirs = envs.find((e) => e.name === 'Loisirs')!.id;
    const b = await c.post(`/api/bank-transactions/${byRef('C5').id}/book`, { account_id: acc['6600'], envelope_id: loisirs, remember: false });
    assert.equal(b.status, 200, JSON.stringify(b.json));
  });

  test('import de l’épargne : liaison, écriture au net, contrepartie rapprochée, rattrapage', async () => {
    const imp = await importXml(camtXml(savings, '200.00', undefined, SAVINGS_IBAN), savId);
    assert.equal(imp.status, 200, JSON.stringify(imp.json));
    const ru = imp.json.reconcile.roundups;
    assert.equal(ru.linked, 4, JSON.stringify(ru)); // S0 (historique), S1, S2, S4
    assert.equal(ru.rebooked, 1);

    // P1 : ticket 47.35 retrouvé grâce au montant net
    const p1 = byRef('C1');
    const s1 = byRef('S1');
    assert.equal(p1.roundup_cents, 265);
    assert.equal(s1.roundup_of, p1.id);
    assert.equal(p1.status, 'matched');
    assert.equal(s1.status, 'matched');
    assert.equal(s1.entry_id, p1.entry_id, 'la ligne d’arrondi est la contrepartie de la même écriture');
    const l1 = lines(p1.entry_id);
    const env = (await c.get('/api/envelopes?limit=500')).json.items.find((e: any) => /arrondi/i.test(e.name));
    assert.ok(env, 'enveloppe d’épargne « arrondi » créée');
    assert.equal(env.kind, 'savings');
    assert.deepEqual(l1.map((l) => [l.account_id, l.debit_cents, l.credit_cents]), [[acc['6100'], 4735, 0], [savId, 265, 0], [curId, 0, 5000]]);
    assert.equal(l1[0]!.envelope_id, envs.find((e) => e.name === 'Courses')!.id, 'l’enveloppe de l’achat ne baisse que du net');
    assert.equal(l1[1]!.envelope_id, env.id, 'l’arrondi part dans l’enveloppe d’épargne');

    // P5 : rattrapage (contre-passation de l'écriture au brut + nouvelle écriture au net)
    const p5 = byRef('C5');
    const s4 = byRef('S4');
    const rev = srv.db.prepare('SELECT COUNT(*) n FROM journal_entries WHERE reverses_id IS NOT NULL AND description LIKE ?').get('%Cinema%') as { n: number };
    assert.equal(rev.n, 1);
    assert.deepEqual(lines(p5.entry_id).map((l) => [l.account_id, l.debit_cents, l.credit_cents]), [[acc['6600'], 1810, 0], [savId, 190, 0], [curId, 0, 2000]]);
    assert.equal(s4.entry_id, p5.entry_id);
    assert.equal(s4.status, 'matched');

    // P2 : lié, en attente de ticket, question précisée avec le net
    const p2 = byRef('C2');
    assert.equal(p2.roundup_cents, 250);
    assert.equal(byRef('S2').status, 'ignored', 'contrepartie en attente : pas de 2e question ni de double comptage');
    assert.match(openQuestion(p2.id)!.question, /12\.50/);
    assert.equal(openQuestion(byRef('S2').id), undefined);

    // Ambigu : pas de lien, question
    assert.equal(byRef('C3').roundup_cents, null);
    assert.equal(byRef('C4').roundup_cents, null);
    assert.equal(byRef('S3').status, 'needs_info');
    assert.match(openQuestion(byRef('S3').id)!.question, /2 achats/);
    // Orphelin
    assert.match(openQuestion(byRef('S5').id)!.question, /introuvable/);

    // Historique : lié silencieusement, sans écriture ni question
    const p0 = byRef('C0');
    assert.equal(p0.roundup_cents, 30);
    assert.equal(byRef('S0').roundup_of, p0.id);
    assert.equal(p0.entry_id, null);
    assert.equal(openQuestion(byRef('S0').id), undefined);
  });

  test('comptabilisation manuelle d’un achat avec arrondi : net imposé, arrondi en épargne', async () => {
    const p2 = byRef('C2');
    const courses = envs.find((e) => e.name === 'Courses')!.id;
    const gross = await c.post(`/api/bank-transactions/${p2.id}/book`, { splits: [{ account_id: acc['6100'], envelope_id: courses, amount_cents: 1500 }] });
    assert.equal(gross.status, 400);
    assert.match(gross.json.message, /montant net/);
    const ok = await c.post(`/api/bank-transactions/${p2.id}/book`, { account_id: acc['6100'], envelope_id: courses, remember: false });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual(lines(ok.json.entry_id).map((l) => [l.account_id, l.debit_cents, l.credit_cents]), [[acc['6100'], 1250, 0], [savId, 250, 0], [curId, 0, 1500]]);
    assert.equal(byRef('S2').status, 'matched');
    assert.equal(byRef('S2').entry_id, ok.json.entry_id);
    // La ligne d'arrondi ne se comptabilise jamais seule
    const solo = await c.post(`/api/bank-transactions/${byRef('S1').id}/book`, { account_id: acc['3900'] });
    assert.equal(solo.status, 409);
  });

  test('enveloppes : l’épargne reçoit les arrondis, le grand livre épargne colle à la banque', async () => {
    const sum = (await c.get('/api/finance/envelopes?month=2026-12')).json;
    const env = sum.envelopes.find((e: any) => /arrondi/i.test(e.name));
    assert.equal(env.mode, 'saving');
    assert.equal(env.budget_month_cents, 265 + 190 + 250, 'versements réels du mois (aucun mensuel automatique)');
    assert.equal(env.available_cents, 265 + 190 + 250);
    assert.equal(env.spent_month_cents, 0);
    // Solde comptable de l'épargne = ouverture + arrondis rapprochés via les achats (S3, S5 en attente ; S0 historique)
    const bal = (await c.get('/api/finance/balances')).json.find((a: any) => a.id === savId);
    assert.equal(bal.balance_cents, 20000 + 265 + 190 + 250);
  });

  test('rapprochement relancé : idempotent', async () => {
    const r = await c.post('/api/bank/reconcile');
    assert.equal(r.json.roundups.linked, 0);
    assert.equal(r.json.roundups.rebooked, 0);
  });
});

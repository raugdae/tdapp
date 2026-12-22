import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, ORIGIN, type Client, type TestServer } from './helpers.ts';
import { parseXml } from '../src/util/xml.ts';
import { parseCamt053, toCents, normalizeCounterparty } from '../src/bank/camt.ts';
import { camtXml, ENTRIES, FIXTURE_IBAN, QRR } from './fixtures/camt.ts';

let srv: TestServer;
let c: Client;
before(async () => {
  srv = await startServer();
  c = await login(srv);
});
after(() => srv.close());

async function importXml(xml: string, params = '') {
  const res = await fetch(`${srv.base}/api/bank/import${params}`, {
    method: 'POST', body: xml,
    headers: { cookie: c.cookie, origin: ORIGIN, 'x-tdapp-csrf': '1', 'content-type': 'application/xml' },
  });
  return { status: res.status, json: (await res.json()) as any };
}

const txByRef = (ref: string) => srv.db.prepare('SELECT * FROM bank_transactions WHERE external_id = ?').get(ref) as Record<string, any>;

describe('XML & camt.053', () => {
  test('XML : entités, CDATA, et refus des DTD (XXE)', () => {
    const n = parseXml('<a x="1 &amp; 2"><b>&lt;ok&gt; &#233;</b><![CDATA[<raw>]]></a>');
    assert.equal(n.attrs.x, '1 & 2');
    assert.equal(n.children[0]!.text, '<ok> é');
    assert.equal(n.text, '<raw>');
    assert.throws(() => parseXml('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'), /DOCTYPE/);
    assert.throws(() => parseXml('<a><b></a>'), /fermeture/);
    assert.throws(() => parseXml('<a></a><b></b>'), /racine/);
  });

  test('montants exacts sans flottants', () => {
    assert.equal(toCents('19.5'), 1950);
    assert.equal(toCents('0.10'), 10);
    assert.equal(toCents('11129.75'), 1112975);
    assert.throws(() => toCents('-5'));
  });

  test('lecture du relevé : soldes, carte, TWINT, QR, lot', () => {
    const doc = parseCamt053(camtXml());
    assert.equal(doc.format, 'camt.053.001.08');
    const st = doc.statements[0]!;
    assert.equal(st.iban, FIXTURE_IBAN);
    assert.equal(st.entries.length, ENTRIES.length);
    assert.equal(st.opening!.cents + st.entries.reduce((s, e) => s + e.amount_cents, 0), st.closing!.cents);
    const [card, twint, qr, credit, cash, fee, , batch] = st.entries;
    assert.deepEqual([card!.payment_method, card!.counterparty, card!.purchased_at, card!.amount_cents], ['card', 'Coop-1234 Lausanne', '2026-12-01 18:42', -4735]);
    assert.deepEqual([twint!.payment_method, twint!.counterparty], ['twint', 'BOULANGERIE DU COIN']);
    assert.deepEqual([qr!.counterparty, qr!.reference, qr!.counterparty_iban], ['Opérateur Télécom SA', QRR, 'CH4431999123000889012']);
    assert.deepEqual([credit!.amount_cents, credit!.counterparty], [620000, 'Employeur Fictif SA']);
    assert.equal(cash!.payment_method, 'cash');
    assert.equal(fee!.payment_method, 'fee');
    assert.equal(batch!.details.length, 2);
    assert.equal(batch!.details[1]!.reference, 'Facture 2026-12 & frais');
  });

  test('normalisation des contreparties', () => {
    assert.equal(normalizeCounterparty('Denner Satellit 5234'), 'denner satellit');
    assert.equal(normalizeCounterparty('Coop-1234 Lausanne'), 'coop lausanne');
    assert.equal(normalizeCounterparty('Mutuel Assurance Maladie SA'), 'mutuel assurance');
  });
});

describe('Import & rapprochement', () => {
  let savingsId = 0;
  test('IBAN inconnu → 409, puis association à un compte', async () => {
    const r = await importXml(camtXml(), '?reconcile_from=2026-12-01');
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'unknown_iban');
    assert.equal(r.json.details.iban, FIXTURE_IBAN);

    // Préparation : une facture avec référence QR + paiement planifié ; un ticket de caisse Migros
    const accts = (await c.get('/api/accounts?limit=100')).json.items as { id: number; code: string }[];
    void accts;
    savingsId = (await c.post('/api/accounts', { code: '1022', name: 'Compte Raiffeisen', type: 'asset', is_bank: true })).json.id;
    const doc = (await c.post('/api/documents', { kind: 'invoice', title: 'Facture télécom décembre', reference: '21 00000 00003 13947 14300 09017', amount_cents: 7990, due_on: '2026-12-05' })).json;
    await c.post('/api/planned-payments', { title: 'Télécom décembre', amount_cents: 7990, due_on: '2026-12-05', document_id: doc.id, recurrence: 'monthly', envelope_id: 6 });
    const rec = (await c.post('/api/receipts', { merchant: 'Migros MM Exemple', purchased_on: '2026-12-10', total_cents: 2380, payment_method: 'card' })).json;
    await c.post('/api/receipt-items', { receipt_id: rec.id, label: 'Légumes', total_cents: 1500, envelope_id: 2 });
    await c.post('/api/receipt-items', { receipt_id: rec.id, label: 'Lessive', total_cents: 880, envelope_id: 9 });

    const ok = await importXml(camtXml(), `?reconcile_from=2026-12-01&account_id=${savingsId}`);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const s = ok.json.statements[0];
    assert.equal(s.inserted, ENTRIES.length);
    assert.equal(s.balance_ok, true);
    assert.ok(s.opening_entry_id, 'solde d’ouverture passé au journal');
  });

  test('certitudes comptabilisées automatiquement', () => {
    // QR → facture + paiement planifié payé (+ occurrence suivante)
    const qr = txByRef('90000003');
    assert.equal(qr.status, 'matched');
    assert.ok(qr.entry_id);
    const pp = srv.db.prepare("SELECT status FROM planned_payments WHERE title = 'Télécom décembre' ORDER BY id").all() as { status: string }[];
    assert.deepEqual(pp.map((p) => p.status), ['paid', 'planned']);
    // Ticket au montant exact → ventilé par enveloppe
    const migros = txByRef('90000009');
    assert.equal(migros.status, 'matched');
    const lines = srv.db.prepare('SELECT envelope_id, debit_cents FROM journal_lines WHERE entry_id = ? AND debit_cents > 0 ORDER BY envelope_id').all(migros.entry_id) as { envelope_id: number; debit_cents: number }[];
    assert.deepEqual(lines.map((l) => [l.envelope_id, l.debit_cents]), [[2, 1500], [9, 880]]);
    // Retrait → caisse ; frais → frais bancaires ; virement vers son propre compte → virement interne
    for (const ref of ['90000005', '90000006', '90000007']) assert.equal(txByRef(ref).status, 'matched', ref);
  });

  test('doute → ticket réclamé ou question, jamais de supposition', () => {
    const coop = txByRef('90000001');
    assert.equal(coop.status, 'needs_receipt');
    assert.equal(coop.entry_id, null);
    assert.equal(txByRef('90000002').status, 'needs_receipt'); // TWINT
    assert.equal(txByRef('90000004').status, 'needs_info'); // crédit
    assert.equal(txByRef('90000008').status, 'needs_info'); // ordre groupé
    const q = srv.db.prepare("SELECT question FROM questions WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'").get(coop.id) as { question: string };
    assert.match(q.question, /Ticket manquant : Coop-1234 Lausanne, CHF 47.35 le 01.12.2026 à 18:42/);
  });

  test('réimport : aucun doublon', async () => {
    const r = await importXml(camtXml(), '?reconcile_from=2026-12-01');
    assert.equal(r.status, 200);
    assert.equal(r.json.statements[0].inserted, 0);
    assert.equal(r.json.statements[0].duplicates, ENTRIES.length);
    assert.equal(r.json.statements[0].opening_entry_id, null, 'pas de second solde d’ouverture');
  });

  test('précision de l’utilisateur → écriture, question close, règle apprise → suggestion', async () => {
    const coop = txByRef('90000001');
    const r = await c.post(`/api/bank-transactions/${coop.id}/book`, { account_id: srv.db.prepare("SELECT id FROM accounts WHERE code='6100'").get()!.id, envelope_id: 2 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(txByRef('90000001').status, 'matched');
    assert.equal((srv.db.prepare("SELECT status FROM questions WHERE entity_id = ? AND entity='bank_transaction'").get(coop.id) as { status: string }).status, 'answered');
    assert.equal((await c.post(`/api/bank-transactions/${coop.id}/book`, { account_id: 1 })).status, 409, 'pas de double comptabilisation');

    // Nouveau passage chez le même commerçant → suggestion issue de la règle (mais toujours pas de comptabilisation)
    const next = [{ ...ENTRIES[0]!, ref: '90000099', date: '2026-12-15', amt: '31.20', info: 'Achat Coop-1234 Lausanne\n15.12.2026, 12:00, No carte' }];
    const imp = await importXml(camtXml(next, '1000.00'), '?reconcile_from=2026-12-01');
    assert.equal(imp.status, 200);
    const t = (await c.get(`/api/bank-transactions/${txByRef('90000099').id}`)).json;
    assert.equal(t.status, 'needs_receipt');
    assert.equal(t.suggestion.envelope_id, 2);
    assert.equal(t.suggestion.source, 'rule');
  });

  test('ventilation multiple et contrôle du total', async () => {
    const batch = txByRef('90000008');
    const acc = (code: string) => (srv.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number }).id;
    const bad = await c.post(`/api/bank-transactions/${batch.id}/book`, { splits: [{ account_id: acc('6600'), amount_cents: 10000 }] });
    assert.equal(bad.status, 400);
    const ok = await c.post(`/api/bank-transactions/${batch.id}/book`, { splits: [{ account_id: acc('6600'), amount_cents: 10000, envelope_id: 7 }, { account_id: acc('6200'), amount_cents: 5000, envelope_id: 3 }] });
    assert.equal(ok.status, 200);
  });

  test('relevé incohérent signalé ; fichier non XML refusé', async () => {
    const r = await importXml(camtXml([{ ...ENTRIES[0]!, ref: '90000500' }], '1000.00', '1.00'), '?reconcile_from=2026-12-01');
    assert.equal(r.status, 200);
    assert.equal(r.json.statements[0].balance_ok, false);
    assert.equal((await importXml('pas du xml')).status, 400);
    assert.equal((await importXml('<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09"/>')).status, 400);
  });
});

describe('Relevé déposé au mauvais endroit', () => {
  test('Documents : un camt.053 est refusé avec un message qui renvoie vers Rapprochement', async () => {
    const doc = await c.post('/api/documents', { kind: 'other', title: 'Relevé' });
    const res = await fetch(`${srv.base}/api/documents/${doc.json.id}/file`, {
      method: 'POST', body: camtXml(),
      headers: { cookie: c.cookie, origin: ORIGIN, 'x-tdapp-csrf': '1', 'content-type': 'application/xml' },
    });
    const j = (await res.json()) as any;
    assert.equal(res.status, 415);
    assert.equal(j.error, 'bank_statement');
    assert.match(j.message, /Rapprochement/);
  });
});

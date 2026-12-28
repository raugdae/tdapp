import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { TOOL_INDEX } from '../src/mcp/tools.ts';
import { buildRouter } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { envelopeSummary } from '../src/finance/envelopes.ts';
import { balanceAt } from '../src/finance/manual.ts';
import type { Caller } from '../src/mcp/dispatch.ts';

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
const accountId = (code: string) => (srv.db.prepare('SELECT id FROM accounts WHERE code = ?').get(code) as { id: number }).id;
const entries = () => Number((srv.db.prepare('SELECT COUNT(*) n FROM journal_entries').get() as { n: number }).n);
const totals = () => envelopeSummary(srv.db, '2026-12', 2).totals;

describe('MCP : valorisation des titres (cas des actions Bell)', () => {
  test('reprise initiale contre 2900 : aperçu, confirmation, solde fixé, rejouer ne change rien', async () => {
    const t0 = totals();
    const n0 = entries();
    const led = await run('get_account_ledger', { account_code: '1060' });
    assert.equal(led.account, '1060 Titres (actions, fonds)');
    assert.equal(led.closing_balance_chf, 0);

    const args = {
      as_of: '2026-12-28', value_chf: 4192, counter_account_code: '2900', reference: 'Doc 189',
      description: 'Actions Bell : 16 × 262.00 (3 disponibles, 13 bloquées jusqu’en 2027/2029/2030)',
    };
    // Sans confirmed : aperçu uniquement
    const p = await run('set_securities_value', args);
    assert.equal(p.dry_run, true);
    assert.match(p.note, /APERÇU/);
    assert.equal(p.difference_chf, 4192);
    assert.deepEqual(p.entry.lines.map((l: any) => [l.account_code, l.debit_chf ?? 0, l.credit_chf ?? 0]), [['1060', 4192, 0], ['2900', 0, 4192]]);
    assert.equal(entries(), n0, 'rien n’est écrit sans confirmation');

    const r = await run('set_securities_value', { ...args, confirmed: true });
    assert.equal(r.dry_run, false);
    assert.equal(r.entry.source, 'opening', 'reprise de solde, pas un revenu de 2026');
    assert.equal(r.entry.reference, 'Doc 189');
    assert.equal(balanceAt(srv.db, accountId('1060'), '2026-12-28'), 419200);

    // Même appel rejoué : le solde est déjà fixé, aucune écriture
    const again = await run('set_securities_value', { ...args, confirmed: true });
    assert.equal(again.unchanged, true);
    assert.equal(entries(), n0 + 1);

    // Patrimoine : les titres comptent, sans toucher la banque, le budget ni l'argent libre
    const t1 = totals();
    assert.equal(t1.bank_balance_cents, t0.bank_balance_cents);
    assert.equal(t1.free_cents, t0.free_cents);
    assert.equal(t1.remaining_month_cents, t0.remaining_month_cents);
    assert.equal(t1.other_assets_cents, t0.other_assets_cents + 419200);
    assert.equal(t1.net_worth_cents, t0.net_worth_cents + 419200);
  });

  test('variation de valeur contre 3810 : la valeur remplace le solde (baisse → crédit 1060)', async () => {
    const r = await run('set_securities_value', { as_of: '2026-12-31', value_chf: '4000.00', confirmed: true });
    assert.equal(r.balance_before_chf, 4192);
    assert.equal(r.difference_chf, -192);
    assert.deepEqual(r.entry.lines.map((l: any) => [l.account_code, l.debit_chf, l.credit_chf]), [['3810', 192, 0], ['1060', 0, 192]]);
    assert.equal(balanceAt(srv.db, accountId('1060'), '2026-12-31'), 400000);
    assert.equal(balanceAt(srv.db, accountId('1060'), '2026-12-28'), 419200, 'la valeur du 28 reste celle du 28');

    // Une valorisation antérieure à des écritures existantes le signale
    const p = await run('set_securities_value', { as_of: '2026-12-29', value_chf: 4100 });
    assert.equal(p.later_entries, 1);
  });

  test('valorisation : compte et contrepartie contrôlés', async () => {
    await fails(run('set_securities_value', { as_of: '2026-12-28', value_chf: 10, account_code: '1020' }), 400, /pas un compte de titres/);
    await fails(run('set_securities_value', { as_of: '2026-12-28', value_chf: 10, counter_account_code: '6100' }), 400, /Contrepartie/);
    await fails(run('set_securities_value', { as_of: '2026-12-28', value_chf: -5 }), 400);
  });
});

describe('MCP : écriture manuelle hors banque', () => {
  const dividend = {
    entry_date: '2026-12-20', description: 'Impôt anticipé sur dividende Bell', reference: 'Test',
    lines: [{ account_code: '1176', debit_chf: 35 }, { account_code: '3800', credit_chf: 35, memo: '35 % retenus' }],
  };

  test('aperçu puis écriture ; doublon refusé sauf accord explicite', async () => {
    const n0 = entries();
    const p = await run('post_manual_entry', dividend);
    assert.equal(p.dry_run, true);
    assert.equal(p.entry.source, 'mcp');
    assert.equal(entries(), n0);

    const r = await run('post_manual_entry', { ...dividend, confirmed: true });
    assert.equal(r.entry.status, 'posted');
    assert.equal(r.entry.lines[1].memo, '35 % retenus');
    assert.equal(entries(), n0 + 1);

    await fails(run('post_manual_entry', { ...dividend, confirmed: true }), 409, /identique déjà passée/);
    await fails(run('post_manual_entry', dividend), 409, /identique/);
    const dup = await run('post_manual_entry', { ...dividend, confirmed: true, allow_duplicate: true });
    assert.equal(dup.dry_run, false);
    assert.equal(entries(), n0 + 2);
  });

  test('refus : déséquilibre, compte bancaire, compte de charge, enveloppe, ligne ambiguë', async () => {
    const base = { entry_date: '2026-12-20', description: 'Essai', confirmed: true };
    await fails(run('post_manual_entry', { ...base, lines: [{ account_code: '1060', debit_chf: 10 }, { account_code: '2900', credit_chf: 9 }] }), 400, /déséquilibrée/);
    await fails(run('post_manual_entry', { ...base, lines: [{ account_code: '1020', debit_chf: 10 }, { account_code: '2900', credit_chf: 10 }] }), 400, /compte bancaire/);
    await fails(run('post_manual_entry', { ...base, lines: [{ account_code: '6100', debit_chf: 10 }, { account_code: '2900', credit_chf: 10 }] }), 400, /compte de charge/);
    await fails(run('post_manual_entry', { ...base, lines: [{ account_code: '1060', debit_chf: 10, credit_chf: 10 }, { account_code: '2900', credit_chf: 10 }] }), 400, /soit debit_chf, soit credit_chf/);
    await fails(run('post_manual_entry', { ...base, lines: [{ account_code: '9999', debit_chf: 10 }, { account_code: '2900', credit_chf: 10 }] }), 400, /Compte inconnu/);
    // Enveloppe refusée côté API (le schéma MCP n'en propose pas)
    const env = (srv.db.prepare('SELECT id FROM envelopes LIMIT 1').get() as { id: number }).id;
    const r = await c.post('/api/finance/manual-entries', { entry_date: '2026-12-20', description: 'Essai', lines: [
      { account_id: accountId('1060'), debit_cents: 1000, envelope_id: env }, { account_id: accountId('2900'), credit_cents: 1000 },
    ] });
    assert.equal(r.status, 400);
    assert.match(r.json.message ?? r.json.error?.message ?? JSON.stringify(r.json), /enveloppe/);
  });
});

describe('MCP : contre-passation', () => {
  test('annule par écriture inverse (aperçu, puis une seule fois) ; jamais une écriture bancaire', async () => {
    const r = await run('post_manual_entry', {
      entry_date: '2026-12-22', description: 'Saisie erronée', confirmed: true,
      lines: [{ account_code: '1060', debit_chf: 50 }, { account_code: '2900', credit_chf: 50 }],
    });
    const id = r.entry.id as number;
    const before = balanceAt(srv.db, accountId('1060'), '2026-12-31');
    const n0 = entries();

    const p = await run('reverse_entry', { entry_id: id, date: '2026-12-23' });
    assert.equal(p.dry_run, true);
    assert.equal(entries(), n0);

    const done = await run('reverse_entry', { entry_id: id, date: '2026-12-23', confirmed: true });
    assert.equal(done.entry.source, 'reversal');
    assert.equal(done.entry.reverses_id, id);
    assert.equal(balanceAt(srv.db, accountId('1060'), '2026-12-31'), before - 5000);
    assert.ok(srv.db.prepare('SELECT 1 FROM journal_entries WHERE id = ?').get(id), 'l’écriture d’origine est conservée');
    await fails(run('reverse_entry', { entry_id: id, confirmed: true }), 409, /déjà contre-passée/);
    await fails(run('reverse_entry', { entry_id: done.entry.id, confirmed: true }), 409, /ne se contre-passe pas/);

    // Après annulation, la même écriture peut être repassée (le doublon ne compte plus)
    const again = await run('post_manual_entry', {
      entry_date: '2026-12-22', description: 'Saisie erronée',
      lines: [{ account_code: '1060', debit_chf: 50 }, { account_code: '2900', credit_chf: 50 }],
    });
    assert.equal(again.dry_run, true);

    // Écriture issue du rapprochement bancaire : refusée
    const bank = srv.db.prepare(
      "SELECT e.id FROM journal_entries e WHERE e.status = 'posted' AND (e.source IN ('bank','receipt') OR e.id IN (SELECT entry_id FROM bank_transactions WHERE entry_id IS NOT NULL)) LIMIT 1",
    ).get() as { id: number } | undefined;
    assert.ok(bank, 'la démo contient une écriture rapprochée');
    await fails(run('reverse_entry', { entry_id: bank.id, confirmed: true }), 409, /rapprochement/);
  });

  test('grand livre : numéros d’écriture et soldes courants', async () => {
    const led = await run('get_account_ledger', { account_code: '1060', from: '2026-12-01', to: '2026-12-31' });
    assert.ok(led.entries.length >= 4);
    assert.ok(led.entries.every((e: any) => Number.isInteger(e.entry_id) && typeof e.balance_chf === 'number'));
    assert.equal(led.closing_balance_chf, led.entries.at(-1).balance_chf);
    await fails(run('get_account_ledger', { account_code: '0000' }), 400);
  });
});

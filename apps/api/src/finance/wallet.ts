import type { DB, Row } from '../db/index.ts';
import { tx, nowIso } from '../db/index.ts';
import { badRequest, conflict, notFound } from '../http/core.ts';
import { validate } from '../resources/validate.ts';
import { auditChannel } from '../audit.ts';
import { todayLocal } from '../util/dates.ts';
import { normalizeCounterparty } from '../bank/camt.ts';
import { createEntry, reverseEntry, type LineInput } from './ledger.ts';
import { balanceAt } from './manual.ts';

/**
 * Porte-monnaie prépayé (badge repas Bell) : un compte d'actif hors banque.
 * - Recharge (débit bancaire « Bell-5871 Cheseaux R », montant rond) : virement banque → badge, sans enveloppe (rapprochement).
 * - Débit (bouton à prix fixe ou saisie libre) : dépense sur l'enveloppe, payée par le badge.
 * - Ajustement : solde du ticket − solde calculé → Cantine (écart négatif) ou correction de Cantine (écart positif).
 * - Ouverture : solde au premier jour du suivi, contrepartie 2900. Les recharges antérieures restent des dépenses.
 * Une écriture validée ne se supprime pas : « annuler le dernier débit » la contre-passe.
 */

export interface Wallet {
  id: number; name: string; account_id: number; account_code: string; start_on: string;
  adjust_envelope_id: number | null; adjust_envelope_name: string | null; recharge_pattern: string | null;
  recharge_step_cents: number; opened_at: string | null; opening_entry_id: number | null; archived: number;
}

const FAR = '9999-12-31';
const chf = (c: number) => `CHF ${(c / 100).toFixed(2)}`;
const fmtDate = (d: string) => d.split('-').reverse().join('.');
const source = () => (auditChannel.getStore() === 'mcp' ? 'mcp' : 'manual');

class DryRun extends Error {
  result: unknown;
  constructor(result: unknown) { super('dry-run'); this.result = result; }
}

/** Exécute les écritures réelles dans une transaction ; en aperçu, tout est annulé et le résultat renvoyé. */
function run<T>(db: DB, dryRun: boolean | undefined, fn: () => T): T {
  try {
    return tx(db, () => {
      const r = fn();
      if (dryRun) throw new DryRun(r);
      return r;
    });
  } catch (e) {
    if (e instanceof DryRun) return e.result as T;
    throw e;
  }
}

export function getWallet(db: DB, id: number): Wallet {
  const w = db.prepare(
    `SELECT w.*, a.code account_code, e.name adjust_envelope_name FROM wallets w JOIN accounts a ON a.id = w.account_id
     LEFT JOIN envelopes e ON e.id = w.adjust_envelope_id WHERE w.id = ?`,
  ).get(id) as Wallet | undefined;
  if (!w) throw notFound(`Porte-monnaie #${id} introuvable`);
  return { ...w };
}

/** Dernier débit (clic) encore actif : c'est lui qu'« Annuler » contre-passe. */
function lastDebit(db: DB, walletId: number): Row | undefined {
  return db.prepare(
    `SELECT m.*, e.entry_date, e.description FROM wallet_movements m JOIN journal_entries e ON e.id = m.entry_id
     WHERE m.wallet_id = ? AND m.kind = 'debit' AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = m.entry_id)
     ORDER BY m.id DESC LIMIT 1`,
  ).get(walletId) as Row | undefined;
}

function buttons(db: DB, walletId: number): Row[] {
  return (db.prepare(
    `SELECT b.id, b.label, b.price_cents, b.envelope_id, e.name envelope_name, b.position FROM wallet_buttons b
     LEFT JOIN envelopes e ON e.id = b.envelope_id WHERE b.wallet_id = ? AND b.archived = 0 ORDER BY b.position, b.id`,
  ).all(walletId) as Row[]).map((b) => ({ ...b }));
}

export function walletSummary(db: DB, id: number): Row {
  const w = getWallet(db, id);
  const last = lastDebit(db, id);
  return {
    ...w,
    opened: !!w.opened_at,
    balance_cents: balanceAt(db, w.account_id, FAR),
    today: todayLocal(),
    buttons: buttons(db, id),
    last_debit: last ? { entry_id: last.entry_id, entry_date: last.entry_date, label: last.label, description: last.description } : null,
  };
}

export function listWallets(db: DB): Row[] {
  return (db.prepare('SELECT id FROM wallets WHERE archived = 0 ORDER BY id').all() as { id: number }[]).map((w) => walletSummary(db, Number(w.id)));
}

/** Mouvements du compte du badge (recharges, débits, ajustements, ouverture), du plus récent au plus ancien. */
export function walletMovements(db: DB, id: number, limit = 100): Row {
  const w = getWallet(db, id);
  const rows = db.prepare(
    `SELECT e.id entry_id, e.entry_date, e.description, e.source, e.reverses_id,
            SUM(l.debit_cents) - SUM(l.credit_cents) amount_cents,
            m.kind, m.label, (SELECT bt.id FROM bank_transactions bt WHERE bt.entry_id = e.id ORDER BY bt.id LIMIT 1) bank_transaction_id,
            (SELECT env.name FROM journal_lines x JOIN envelopes env ON env.id = x.envelope_id WHERE x.entry_id = e.id LIMIT 1) envelope_name,
            (SELECT r.id FROM journal_entries r WHERE r.reverses_id = e.id) reversed_by
     FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id LEFT JOIN wallet_movements m ON m.entry_id = e.id
     WHERE l.account_id = ? AND e.status = 'posted' GROUP BY e.id ORDER BY e.entry_date DESC, e.id DESC LIMIT ?`,
  ).all(w.account_id, Math.min(Math.max(limit, 1), 1000)) as Row[];
  const items = rows.map((r) => ({
    ...r,
    kind: r.kind ?? (r.reverses_id ? 'reversal' : r.bank_transaction_id ? 'recharge' : 'other'),
  }));
  return { wallet_id: id, name: w.name, balance_cents: balanceAt(db, w.account_id, FAR), items };
}

interface EnvelopeRow { id: number; name: string; expense_account_id: number | null; archived: number }

function envelope(db: DB, id: number | null | undefined): EnvelopeRow {
  if (!id) throw badRequest('Enveloppe requise');
  const e = db.prepare('SELECT id, name, expense_account_id, archived FROM envelopes WHERE id = ?').get(id) as EnvelopeRow | undefined;
  if (!e) throw badRequest(`Enveloppe #${id} inconnue`);
  if (e.archived) throw badRequest(`L'enveloppe « ${e.name} » est archivée`);
  return e;
}

/** Compte de charge de l'enveloppe (à défaut 6100 Alimentation). */
function expenseAccount(db: DB, e: EnvelopeRow): number {
  if (e.expense_account_id) return e.expense_account_id;
  const r = db.prepare("SELECT id FROM accounts WHERE code = '6100' AND archived = 0").get() as { id: number } | undefined
    ?? db.prepare("SELECT id FROM accounts WHERE type = 'expense' AND archived = 0 ORDER BY code LIMIT 1").get() as { id: number } | undefined;
  if (!r) throw conflict('Aucun compte de charge dans le plan comptable');
  return Number(r.id);
}

function checkDate(w: Wallet, date: string): void {
  if (date < w.start_on) throw badRequest(`Le suivi du badge commence le ${fmtDate(w.start_on)} : rien ne peut être daté avant`);
}

function record(db: DB, w: Wallet, entryId: number, kind: string, label: string | null, buttonId: number | null): void {
  db.prepare('INSERT INTO wallet_movements (wallet_id, entry_id, kind, label, button_id, channel) VALUES (?, ?, ?, ?, ?, ?)')
    .run(w.id, entryId, kind, label, buttonId, auditChannel.getStore() ?? 'web');
}

const entryView = (e: Row & { lines: Row[] }, dryRun: boolean) => ({
  ...(dryRun ? {} : { id: e.id }), entry_date: e.entry_date, description: e.description,
  lines: e.lines.map((l) => ({
    account_code: l.account_code, account_name: l.account_name, debit_cents: l.debit_cents, credit_cents: l.credit_cents,
    envelope_name: l.envelope_name ?? null, memo: l.memo ?? null,
  })),
});

/** Débit du badge : un clic sur un bouton (prix fixe) ou une saisie libre (montant, libellé, enveloppe). */
export function walletDebit(db: DB, id: number, raw: unknown, opt: { dryRun?: boolean } = {}): Row {
  const b = validate({
    button_id: { type: 'ref', table: 'wallet_buttons', nullable: true },
    amount_cents: { type: 'cents', min: 1, max: 100_000, nullable: true },
    label: { type: 'string', max: 80, nullable: true },
    envelope_id: { type: 'ref', table: 'envelopes', nullable: true },
    date: { type: 'date', nullable: true },
  }, raw ?? {}, 'create');
  return run(db, opt.dryRun, () => {
    const w = getWallet(db, id);
    if (w.archived) throw conflict(`${w.name} est archivé`);
    if (!w.opened_at) throw conflict(`Saisissez d'abord le solde d'ouverture du ${fmtDate(w.start_on)} (« Ajuster le solde »)`);
    const date = (b.date as string | null) ?? todayLocal();
    checkDate(w, date);
    let label = (b.label as string | null)?.trim() || null;
    let amount = (b.amount_cents as number | null) ?? null;
    let envId = (b.envelope_id as number | null) ?? null;
    let buttonId: number | null = null;
    if (b.button_id) {
      const btn = db.prepare('SELECT * FROM wallet_buttons WHERE id = ?').get(b.button_id as number) as Row | undefined;
      if (!btn || Number(btn.wallet_id) !== w.id) throw badRequest('Ce bouton n’appartient pas à ce badge');
      if (btn.archived) throw badRequest(`Le bouton « ${String(btn.label)} » est archivé`);
      buttonId = Number(btn.id);
      label ??= String(btn.label);
      envId ??= (btn.envelope_id as number | null) ?? w.adjust_envelope_id;
      amount ??= (btn.price_cents as number | null) ?? null;
      if (amount === null) throw badRequest(`Le bouton « ${String(btn.label)} » n'a pas encore de prix : indiquez le montant (ou fixez son prix)`);
    } else {
      if (amount === null) throw badRequest('Montant requis');
      if (!label) throw badRequest('Libellé requis');
      if (!envId) throw badRequest('Enveloppe requise');
    }
    const env = envelope(db, envId);
    const lines: LineInput[] = [
      { account_id: expenseAccount(db, env), debit_cents: amount, envelope_id: env.id, memo: label },
      { account_id: w.account_id, credit_cents: amount, memo: label },
    ];
    const e = createEntry(db, { entry_date: date, description: `${w.name} – ${label}`, status: 'posted', source: source(), lines });
    record(db, w, Number(e.id), 'debit', label, buttonId);
    return {
      dry_run: !!opt.dryRun, wallet_id: w.id, label, amount_cents: amount, envelope: env.name, entry_date: date,
      entry: entryView(e, !!opt.dryRun), balance_after_cents: balanceAt(db, w.account_id, FAR),
    };
  });
}

/** Annule le dernier débit encore actif (contre-passation à sa date : le mois de l'enveloppe est corrigé). */
export function walletUndo(db: DB, id: number, opt: { dryRun?: boolean } = {}): Row {
  return run(db, opt.dryRun, () => {
    const w = getWallet(db, id);
    const last = lastDebit(db, id);
    if (!last) throw conflict('Aucun débit à annuler');
    const r = reverseEntry(db, Number(last.entry_id), String(last.entry_date));
    db.prepare('UPDATE wallet_movements SET reversal_id = ? WHERE id = ?').run(Number(r.id), Number(last.id));
    return {
      dry_run: !!opt.dryRun, wallet_id: w.id, undone: { entry_id: last.entry_id, entry_date: last.entry_date, label: last.label, description: last.description },
      reversal: entryView(r, !!opt.dryRun), balance_after_cents: balanceAt(db, w.account_id, FAR),
    };
  });
}

/**
 * « Ajuster le solde » : solde lu sur le ticket.
 * - Badge pas encore ouvert : solde d'ouverture au premier jour du suivi (contrepartie 2900).
 * - Ensuite : écart = ticket − solde calculé à la date ; négatif → dépense Cantine, positif → correction (crédit) de Cantine.
 */
export function walletAdjust(db: DB, id: number, raw: unknown, opt: { dryRun?: boolean } = {}): Row {
  const b = validate({
    balance_cents: { type: 'cents', min: 0, max: 10_000_000, required: true },
    date: { type: 'date', nullable: true },
  }, raw ?? {}, 'create');
  const ticket = b.balance_cents as number;
  return run(db, opt.dryRun, () => {
    const w = getWallet(db, id);
    if (w.archived) throw conflict(`${w.name} est archivé`);
    if (!w.opened_at) {
      const date = w.start_on;
      let entry: Row | null = null;
      if (ticket > 0) {
        const equity = db.prepare("SELECT id FROM accounts WHERE code = '2900' AND archived = 0").get() as { id: number } | undefined
          ?? db.prepare("SELECT id FROM accounts WHERE type = 'equity' AND archived = 0 ORDER BY code LIMIT 1").get() as { id: number } | undefined;
        if (!equity) throw conflict('Aucun compte de fonds propres (2900) pour le solde d\'ouverture');
        const e = createEntry(db, {
          entry_date: date, description: `Solde d'ouverture ${w.name}`, status: 'posted', source: 'opening',
          lines: [{ account_id: w.account_id, debit_cents: ticket }, { account_id: Number(equity.id), credit_cents: ticket }],
        });
        record(db, w, Number(e.id), 'opening', 'Solde d\'ouverture', null);
        entry = entryView(e, !!opt.dryRun);
      }
      db.prepare('UPDATE wallets SET opened_at = ?, opening_entry_id = ? WHERE id = ?')
        .run(nowIso(), entry && !opt.dryRun ? Number((entry as { id: number }).id) : null, w.id);
      return {
        dry_run: !!opt.dryRun, wallet_id: w.id, kind: 'opening', date, ticket_balance_cents: ticket,
        computed_balance_cents: 0, difference_cents: ticket, entry, balance_after_cents: balanceAt(db, w.account_id, FAR),
        message: `Solde d'ouverture de ${w.name} au ${fmtDate(date)} : ${chf(ticket)} (contrepartie 2900)`,
      };
    }
    const date = (b.date as string | null) ?? todayLocal();
    checkDate(w, date);
    const computed = balanceAt(db, w.account_id, date);
    const diff = ticket - computed;
    const later = Number((db.prepare(
      `SELECT COUNT(DISTINCT e.id) n FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.account_id = ? AND e.status = 'posted' AND e.entry_date > ?`,
    ).get(w.account_id, date) as { n: number }).n);
    const base = { dry_run: !!opt.dryRun, wallet_id: w.id, kind: 'adjust', date, ticket_balance_cents: ticket, computed_balance_cents: computed, difference_cents: diff, later_entries: later };
    if (diff === 0) return { ...base, unchanged: true, entry: null, balance_after_cents: balanceAt(db, w.account_id, FAR), message: 'Le solde calculé correspond déjà au ticket' };
    const env = envelope(db, w.adjust_envelope_id);
    const account = expenseAccount(db, env);
    const amount = Math.abs(diff);
    const memo = diff < 0 ? 'Écart de solde (ticket)' : 'Correction de solde (ticket)';
    const lines: LineInput[] = diff < 0
      ? [{ account_id: account, debit_cents: amount, envelope_id: env.id, memo }, { account_id: w.account_id, credit_cents: amount, memo }]
      : [{ account_id: w.account_id, debit_cents: amount, memo }, { account_id: account, credit_cents: amount, envelope_id: env.id, memo }];
    const e = createEntry(db, { entry_date: date, description: `${w.name} – ajustement du solde (ticket ${chf(ticket)})`, status: 'posted', source: source(), lines });
    record(db, w, Number(e.id), 'adjust', memo, null);
    return {
      ...base, unchanged: false, envelope: env.name, entry: entryView(e, !!opt.dryRun), balance_after_cents: balanceAt(db, w.account_id, FAR),
      message: diff < 0
        ? `${chf(amount)} de dépenses non saisies passées en ${env.name}`
        : `${chf(amount)} rendus à ${env.name} (débits saisis en trop)`,
    };
  });
}

/**
 * Recharge du badge : débit bancaire de la contrepartie du badge, montant rond, à partir du début du suivi.
 * Retourne le porte-monnaie concerné, sinon null (le mouvement suit le rapprochement normal).
 */
export function rechargeWallet(db: DB, t: { booked_on: string; counterparty: string | null; amount_cents: number }, net: number): Wallet | null {
  if (t.amount_cents >= 0 || net <= 0) return null;
  const who = normalizeCounterparty(t.counterparty);
  if (!who) return null;
  const ws = db.prepare(
    "SELECT id, recharge_pattern, recharge_step_cents, start_on FROM wallets WHERE archived = 0 AND recharge_pattern IS NOT NULL",
  ).all() as { id: number; recharge_pattern: string; recharge_step_cents: number; start_on: string }[];
  for (const w of ws) {
    if (t.booked_on < w.start_on) continue;
    if (normalizeCounterparty(w.recharge_pattern) !== who) continue;
    if (net % Number(w.recharge_step_cents || 1000) !== 0) continue;
    return getWallet(db, Number(w.id));
  }
  return null;
}

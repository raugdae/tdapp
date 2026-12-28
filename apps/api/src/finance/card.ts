import type { DB, Row } from '../db/index.ts';
import { tx, nowIso } from '../db/index.ts';
import { badRequest, conflict, notFound } from '../http/core.ts';
import { validate } from '../resources/validate.ts';
import { addDays } from '../util/dates.ts';
import { createEntry, getEntry, reverseEntry, type LineInput } from './ledger.ts';
import { balanceAt } from './manual.ts';
import { bookTransaction, learnRule, receiptSplits, type Split } from '../bank/reconcile.ts';

/**
 * Relevé de carte de crédit (compte de dettes, ex. 2000 Viseca) :
 * - achat : débit du compte de charge avec son enveloppe, crédit de la carte, à la date de l'achat ;
 * - remboursement du commerçant : l'inverse ;
 * - intérêts / frais : débit 6900 (sans enveloppe), crédit de la carte ;
 * - paiement de la carte : jamais inventé — c'est le débit du relevé bancaire, passé en débit de la carte (sans enveloppe) ;
 * - contrôle : solde précédent − paiements + intérêts + frais + achats − remboursements = total du relevé, et solde de
 *   la carte à la date du relevé = total ; sinon rien n'est écrit ;
 * - un relevé déjà repris par une écriture d'ouverture (opening_entry_id) : achats et intérêts sont reclassés contre la
 *   contrepartie de cette écriture (2900) pour alimenter les enveloppes sans recompter la dette.
 */

const KINDS = ['purchase', 'refund', 'interest', 'fee', 'payment'] as const;
type Kind = (typeof KINDS)[number];

interface LineIn {
  kind: Kind; date: string; merchant: string; amount_cents: number;
  account_id?: number; envelope_id?: number | null; receipt_id?: number; bank_transaction_id?: number; memo?: string;
}

export interface StatementOptions { dryRun?: boolean }

const chf = (c: number) => `CHF ${(c / 100).toFixed(2)}`;
const fmt = (d: string) => d.split('-').reverse().join('.');

/** Annule une transaction en cours en rapportant son résultat : l'aperçu passe par exactement le même chemin que l'écriture. */
class DryRun extends Error {
  result: unknown;
  constructor(result: unknown) { super('dry-run'); this.result = result; }
}

function accountRow(db: DB, id: number): Row {
  const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined;
  if (!a) throw badRequest(`Compte #${id} inconnu`);
  return a;
}

function expenseAccountOf(db: DB, line: LineIn, i: number): number {
  if (line.account_id) {
    const a = accountRow(db, line.account_id);
    if (a.type !== 'expense') throw badRequest(`Ligne ${i + 1} (${line.merchant}) : ${a.code} n'est pas un compte de charge`);
    return Number(a.id);
  }
  if (line.kind === 'interest' || line.kind === 'fee') {
    const fees = db.prepare("SELECT id FROM accounts WHERE code = '6900' AND archived = 0").get() as { id: number } | undefined;
    if (!fees) throw badRequest(`Ligne ${i + 1} : compte 6900 (frais bancaires) introuvable, indiquez le compte`);
    return fees.id;
  }
  const env = line.envelope_id
    ? db.prepare('SELECT expense_account_id FROM envelopes WHERE id = ?').get(line.envelope_id) as { expense_account_id: number | null } | undefined
    : undefined;
  if (!env?.expense_account_id) throw badRequest(`Ligne ${i + 1} (${line.merchant}) : indiquez le compte de charge (l'enveloppe n'en a pas par défaut)`);
  return env.expense_account_id;
}

function parseLines(raw: unknown): LineIn[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 300) throw badRequest('Un relevé comporte entre 1 et 300 lignes');
  return raw.map((l, i) => {
    try {
      return validate({
        kind: { type: 'enum', values: [...KINDS], required: true },
        date: { type: 'date', required: true },
        merchant: { type: 'string', max: 200, required: true },
        amount_cents: { type: 'cents', min: 1, max: 1_000_000_000, required: true },
        account_id: { type: 'ref', table: 'accounts' },
        envelope_id: { type: 'ref', table: 'envelopes', nullable: true },
        receipt_id: { type: 'ref', table: 'receipts' },
        bank_transaction_id: { type: 'ref', table: 'bank_transactions' },
        memo: { type: 'string', max: 200 },
      }, l, 'create') as unknown as LineIn;
    } catch (e) {
      throw badRequest(`Ligne ${i + 1} : ${(e as Error).message}`);
    }
  });
}

/** Ticket déjà saisi pour cet achat : même montant, date à ±3 jours, pas encore repris. */
function findReceipt(db: DB, line: LineIn, i: number, used: Set<number>): Row | null {
  if (line.receipt_id) {
    const r = db.prepare('SELECT * FROM receipts WHERE id = ?').get(line.receipt_id) as Row;
    if (r.card_statement_id) throw conflict(`Ligne ${i + 1} : le ticket #${line.receipt_id} est déjà repris par le relevé #${String(r.card_statement_id)}`);
    if (r.bank_tx_id) throw conflict(`Ligne ${i + 1} : le ticket #${line.receipt_id} est déjà rapproché avec le débit bancaire #${String(r.bank_tx_id)}`);
    if (Number(r.total_cents) !== line.amount_cents) throw badRequest(`Ligne ${i + 1} : le ticket #${line.receipt_id} (${chf(Number(r.total_cents))}) n'a pas le montant de l'achat (${chf(line.amount_cents)})`);
    return r;
  }
  const all = (db.prepare(
    `SELECT * FROM receipts WHERE card_statement_id IS NULL AND total_cents = ? AND purchased_on BETWEEN ? AND ? ORDER BY purchased_on`,
  ).all(line.amount_cents, addDays(line.date, -3), addDays(line.date, 3)) as Row[]).filter((r) => !used.has(Number(r.id)));
  if (!all.length) return null;
  const free = all.filter((r) => !r.bank_tx_id);
  if (!free.length) {
    const r = all[0]!;
    throw conflict(`Ligne ${i + 1} (${line.merchant}, ${chf(line.amount_cents)}) : un ticket identique (#${String(r.id)}, ${String(r.merchant)} du ${fmt(String(r.purchased_on))}) est déjà rapproché avec un débit bancaire — payé par carte de débit ? Demande à l'utilisateur.`);
  }
  if (free.length > 1) {
    throw conflict(`Ligne ${i + 1} (${line.merchant}, ${chf(line.amount_cents)}) : plusieurs tickets possibles (${free.map((r) => `#${String(r.id)} ${String(r.merchant)} ${fmt(String(r.purchased_on))}`).join(', ')}). Indique receipt_id.`);
  }
  return free[0]!;
}

/** Débit bancaire correspondant au paiement de la carte. */
function payBankTx(db: DB, cardId: number, line: LineIn, i: number): { tx: Row; booked: 'now' | 'already' } {
  const amount = line.amount_cents;
  const candidates = line.bank_transaction_id
    ? [db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(line.bank_transaction_id) as Row]
    : db.prepare('SELECT * FROM bank_transactions WHERE amount_cents = ? AND booked_on BETWEEN ? AND ? ORDER BY booked_on')
      .all(-amount, addDays(line.date, -5), addDays(line.date, 5)) as Row[];
  if (line.bank_transaction_id && Number(candidates[0]!.amount_cents) !== -amount) {
    throw badRequest(`Ligne ${i + 1} : le mouvement #${line.bank_transaction_id} n'est pas un débit de ${chf(amount)}`);
  }
  const onCard = candidates.find((t) => t.entry_id && db.prepare('SELECT 1 FROM journal_lines WHERE entry_id = ? AND account_id = ?').get(Number(t.entry_id), cardId));
  if (onCard) return { tx: onCard, booked: 'already' };
  const open = candidates.filter((t) => !t.entry_id && ['unmatched', 'needs_receipt', 'needs_info'].includes(String(t.status)));
  if (open.length === 1) return { tx: open[0]!, booked: 'now' };
  if (open.length > 1) throw conflict(`Ligne ${i + 1} : plusieurs débits bancaires de ${chf(amount)} autour du ${fmt(line.date)} (${open.map((t) => `#${String(t.id)}`).join(', ')}). Indique bank_transaction_id.`);
  const ignored = candidates.find((t) => t.status === 'ignored');
  if (ignored) throw conflict(`Ligne ${i + 1} : le débit bancaire #${String(ignored.id)} (${chf(amount)}, ${fmt(String(ignored.booked_on))}) est antérieur au début du rapprochement : son effet est dans les soldes d'ouverture. Si ce relevé est repris par une écriture d'ouverture, indique opening_entry_id.`);
  const other = candidates.find((t) => t.entry_id);
  if (other) throw conflict(`Ligne ${i + 1} : le débit bancaire #${String(other.id)} de ${chf(amount)} est déjà comptabilisé sur un autre compte (écriture #${String(other.entry_id)}) — à corriger d'abord (ce n'est pas une dépense).`);
  throw conflict(`Ligne ${i + 1} : paiement de ${chf(amount)} du ${fmt(line.date)} introuvable dans les relevés bancaires importés. Importe d'abord le relevé bancaire : un paiement n'est jamais inventé.`);
}

export function postCardStatement(db: DB, raw: unknown, opt: StatementOptions = {}): Record<string, unknown> {
  const { lines: rawLines, ...rest } = (raw ?? {}) as Record<string, unknown>;
  const h = validate({
    account_id: { type: 'ref', table: 'accounts', required: true },
    statement_date: { type: 'date', required: true },
    document_id: { type: 'ref', table: 'documents', nullable: true },
    previous_balance_cents: { type: 'int', min: -1_000_000_000, max: 1_000_000_000, required: true },
    total_cents: { type: 'int', min: -1_000_000_000, max: 1_000_000_000, required: true },
    opening_entry_id: { type: 'ref', table: 'journal_entries' },
  }, rest, 'create') as { account_id: number; statement_date: string; document_id?: number | null; previous_balance_cents: number; total_cents: number; opening_entry_id?: number };
  const lines = parseLines(rawLines);

  try {
    return tx(db, () => {
      const card = accountRow(db, h.account_id);
      if (card.type !== 'liability' || card.archived) throw badRequest(`${String(card.code)} n'est pas un compte de carte de crédit (dettes)`);
      const cardId = Number(card.id);
      const label = `Relevé ${String(card.name)} du ${fmt(h.statement_date)}`;

      const dup = db.prepare("SELECT id FROM card_statements WHERE account_id = ? AND statement_date = ? AND status = 'posted'").get(cardId, h.statement_date) as { id: number } | undefined;
      if (dup) throw conflict(`Relevé du ${fmt(h.statement_date)} déjà comptabilisé (relevé #${dup.id}). Pour le corriger : cancel_card_statement puis le repasser.`);
      for (const l of lines) if (l.date > h.statement_date) throw badRequest(`${l.merchant} (${fmt(l.date)}) : date postérieure au relevé`);

      // 1) Contrôle arithmétique du relevé
      const sum = (k: Kind) => lines.filter((l) => l.kind === k).reduce((s, l) => s + l.amount_cents, 0);
      const control = {
        previous_balance_cents: h.previous_balance_cents, payments_cents: sum('payment'), interest_cents: sum('interest'),
        fees_cents: sum('fee'), purchases_cents: sum('purchase'), refunds_cents: sum('refund'),
        computed_total_cents: h.previous_balance_cents - sum('payment') + sum('interest') + sum('fee') + sum('purchase') - sum('refund'),
        total_cents: h.total_cents,
      };
      if (control.computed_total_cents !== h.total_cents) {
        throw badRequest(`Relevé incohérent : ${chf(h.previous_balance_cents)} − paiements ${chf(control.payments_cents)} + intérêts ${chf(control.interest_cents)} + frais ${chf(control.fees_cents)} + achats ${chf(control.purchases_cents)} − remboursements ${chf(control.refunds_cents)} = ${chf(control.computed_total_cents)} ≠ total ${chf(h.total_cents)} (écart ${chf(h.total_cents - control.computed_total_cents)}). Une ligne manque ou est fausse : rien n'est écrit.`);
      }

      // 2) Contrepartie : la carte, ou la contrepartie de l'écriture d'ouverture qui reprend déjà ce relevé
      let counterId = cardId;
      if (h.opening_entry_id) {
        const o = getEntry(db, h.opening_entry_id);
        if (o.status !== 'posted') throw conflict(`Écriture d'ouverture #${h.opening_entry_id} non validée`);
        if (db.prepare('SELECT 1 FROM journal_entries WHERE reverses_id = ?').get(h.opening_entry_id)) throw conflict(`Écriture #${h.opening_entry_id} contre-passée`);
        const onCard = o.lines.filter((l) => Number(l.account_id) === cardId).reduce((s, l) => s + Number(l.credit_cents) - Number(l.debit_cents), 0);
        if (onCard !== h.total_cents) throw conflict(`L'écriture #${h.opening_entry_id} crédite ${String(card.code)} de ${chf(onCard)}, pas du total du relevé (${chf(h.total_cents)}) : elle ne reprend pas ce relevé.`);
        const others = [...new Set(o.lines.filter((l) => Number(l.account_id) !== cardId).map((l) => Number(l.account_id)))];
        if (others.length !== 1) throw conflict(`L'écriture #${h.opening_entry_id} doit avoir une seule contrepartie (ex. 2900)`);
        counterId = others[0]!;
        const used = db.prepare("SELECT id FROM card_statements WHERE opening_entry_id = ? AND status = 'posted'").get(h.opening_entry_id) as { id: number } | undefined;
        if (used) throw conflict(`L'écriture #${h.opening_entry_id} est déjà utilisée par le relevé #${used.id}`);
      }

      const st = db.prepare(
        'INSERT INTO card_statements (account_id, statement_date, document_id, previous_balance_cents, total_cents, opening_entry_id) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(cardId, h.statement_date, h.document_id ?? null, h.previous_balance_cents, h.total_cents, h.opening_entry_id ?? null);
      const stId = Number(st.lastInsertRowid);
      const insLine = db.prepare(
        `INSERT INTO card_statement_lines (statement_id, kind, line_date, merchant, amount_cents, account_id, envelope_id, entry_id, receipt_id, bank_tx_id, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const usedReceipts = new Set<number>();
      const out: Row[] = [];

      lines.forEach((l, i) => {
        // 3a) Paiement de la carte
        if (l.kind === 'payment') {
          if (h.opening_entry_id) {
            const note = `Déjà dans l'écriture d'ouverture #${h.opening_entry_id}`;
            insLine.run(stId, l.kind, l.date, l.merchant, l.amount_cents, null, null, null, null, l.bank_transaction_id ?? null, note);
            out.push({ kind: l.kind, date: l.date, merchant: l.merchant, amount_cents: l.amount_cents, note });
            return;
          }
          const p = payBankTx(db, cardId, l, i);
          let entryId = p.tx.entry_id as number | null;
          if (p.booked === 'now') {
            entryId = bookTransaction(db, Number(p.tx.id), [{ account_id: cardId, amount_cents: l.amount_cents, memo: label }], `Paiement ${String(card.name)} – ${String(p.tx.counterparty ?? l.merchant)}`);
            learnRule(db, p.tx.counterparty as string | null, cardId, null, false);
          }
          const note = p.booked === 'now' ? `Débit bancaire #${String(p.tx.id)} comptabilisé sur ${String(card.code)}` : `Débit bancaire #${String(p.tx.id)} déjà sur ${String(card.code)}`;
          insLine.run(stId, l.kind, l.date, l.merchant, l.amount_cents, cardId, null, entryId, null, Number(p.tx.id), note);
          out.push({ kind: l.kind, date: l.date, merchant: l.merchant, amount_cents: l.amount_cents, entry_id: entryId, bank_tx_id: Number(p.tx.id), note });
          return;
        }

        // 3b) Achat (avec ticket éventuel), remboursement, intérêts, frais
        const receipt = l.kind === 'purchase' ? findReceipt(db, l, i, usedReceipts) : null;
        let splits: Split[];
        if (receipt) {
          usedReceipts.add(Number(receipt.id));
          splits = receiptSplits(db, receipt, l.amount_cents);
        } else {
          if ((l.kind === 'purchase' || l.kind === 'refund') && !l.envelope_id) {
            throw badRequest(`Ligne ${i + 1} (${l.merchant}, ${chf(l.amount_cents)}) : enveloppe manquante — demande-la à l'utilisateur`);
          }
          const envelope = l.kind === 'interest' || l.kind === 'fee' ? null : l.envelope_id ?? null;
          splits = [{ account_id: expenseAccountOf(db, l, i), envelope_id: envelope, amount_cents: l.amount_cents, memo: l.memo ?? null }];
        }
        const out_ = l.kind !== 'refund';
        const entryLines: LineInput[] = [
          ...splits.map((s) => ({ account_id: s.account_id, envelope_id: s.envelope_id ?? null, memo: s.memo ?? null, [out_ ? 'debit_cents' : 'credit_cents']: s.amount_cents })),
          { account_id: counterId, [out_ ? 'credit_cents' : 'debit_cents']: l.amount_cents, memo: label },
        ];
        const desc = l.kind === 'interest' ? `Intérêts ${String(card.name)}` : l.kind === 'fee' ? `Frais ${String(card.name)} – ${l.merchant}` : l.kind === 'refund' ? `Remboursement ${l.merchant}` : l.merchant;
        const e = createEntry(db, { entry_date: l.date, description: desc.slice(0, 300), reference: `Carte ${fmt(h.statement_date)}`, status: 'posted', source: 'mcp', lines: entryLines });
        const entryId = Number(e.id);
        if (receipt) db.prepare('UPDATE receipts SET card_statement_id = ? WHERE id = ?').run(stId, Number(receipt.id));
        const note = receipt ? `Ticket #${String(receipt.id)} repris avec sa ventilation` : null;
        insLine.run(stId, l.kind, l.date, l.merchant, l.amount_cents, splits[0]!.account_id, splits[0]!.envelope_id ?? null, entryId, receipt ? Number(receipt.id) : null, null, note);
        out.push({
          kind: l.kind, date: l.date, merchant: l.merchant, amount_cents: l.amount_cents, entry_id: entryId,
          lines: e.lines.filter((x) => Number(x.account_id) !== counterId).map((x) => ({ account: `${String(x.account_code)} ${String(x.account_name)}`, envelope: x.envelope_name, amount_cents: Number(x.debit_cents) || -Number(x.credit_cents) })),
          ...(receipt ? { receipt_id: Number(receipt.id) } : {}), note,
        });
      });

      // 4) Contrôle comptable : solde de la carte à la date du relevé = total (hors reprise par une ouverture)
      const balance = balanceAt(db, cardId, h.statement_date);
      if (!h.opening_entry_id && balance !== h.total_cents) {
        throw conflict(`Après comptabilisation, ${String(card.code)} serait à ${chf(balance)} au ${fmt(h.statement_date)} au lieu de ${chf(h.total_cents)} (écart ${chf(h.total_cents - balance)}) : solde précédent absent ou différent dans la comptabilité, ou mouvement manquant. Rien n'est écrit.`);
      }
      const result = {
        dry_run: !!opt.dryRun, statement_id: opt.dryRun ? null : stId, account: `${String(card.code)} ${String(card.name)}`,
        statement_date: h.statement_date, mode: h.opening_entry_id ? 'reprise' : 'normal',
        counter_account: h.opening_entry_id ? (() => { const a = accountRow(db, counterId); return `${String(a.code)} ${String(a.name)}`; })() : null,
        control, card_balance_cents: balance, lines: out,
      };
      if (opt.dryRun) throw new DryRun(result);
      return result;
    });
  } catch (e) {
    if (e instanceof DryRun) return e.result as Record<string, unknown>;
    throw e;
  }
}

/**
 * Annule un relevé : contre-passe ses achats, intérêts et frais, libère les tickets. Les paiements (rapprochement bancaire)
 * restent. Sans date, chaque contre-passation prend la date de son écriture : les soldes reviennent exactement à l'état
 * d'avant, et le relevé corrigé peut être repassé.
 */
export function cancelCardStatement(db: DB, id: number, date: string | undefined, opt: StatementOptions = {}): Record<string, unknown> {
  try {
    return tx(db, () => {
      const st = db.prepare('SELECT * FROM card_statements WHERE id = ?').get(id) as Row | undefined;
      if (!st) throw notFound(`Relevé #${id} introuvable`);
      if (st.status !== 'posted') throw conflict(`Relevé #${id} déjà annulé`);
      const ls = db.prepare("SELECT * FROM card_statement_lines WHERE statement_id = ? AND kind != 'payment' AND entry_id IS NOT NULL").all(id) as Row[];
      const reversed = ls.map((l) => {
        const e = getEntry(db, Number(l.entry_id));
        const on = date ?? String(e.entry_date);
        if (on < String(e.entry_date)) throw badRequest(`La date d'annulation (${fmt(on)}) précède l'achat ${String(l.merchant)} du ${fmt(String(e.entry_date))}`);
        return { merchant: l.merchant, entry_id: Number(l.entry_id), reversal_id: Number(reverseEntry(db, Number(l.entry_id), on).id) };
      });
      db.prepare('UPDATE receipts SET card_statement_id = NULL WHERE card_statement_id = ?').run(id);
      db.prepare("UPDATE card_statements SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(nowIso(), id);
      const result = { dry_run: !!opt.dryRun, statement_id: id, statement_date: st.statement_date, reversed, note: 'Les paiements de la carte (débits bancaires) restent comptabilisés.' };
      if (opt.dryRun) throw new DryRun(result);
      return result;
    });
  } catch (e) {
    if (e instanceof DryRun) return e.result as Record<string, unknown>;
    throw e;
  }
}

/** Écriture appartenant à un relevé de carte (à annuler avec le relevé entier). */
export function cardStatementOf(db: DB, entryId: number): number | null {
  const r = db.prepare("SELECT l.statement_id FROM card_statement_lines l JOIN card_statements s ON s.id = l.statement_id WHERE l.entry_id = ? AND s.status = 'posted' AND l.kind != 'payment'").get(entryId) as { statement_id: number } | undefined;
  return r?.statement_id ?? null;
}

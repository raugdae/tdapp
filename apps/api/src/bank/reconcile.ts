import type { DB, Row } from '../db/index.ts';
import { tx as transaction, nowIso } from '../db/index.ts';
import { badRequest, conflict, notFound, HttpError } from '../http/core.ts';
import { createEntry } from '../finance/ledger.ts';
import { addDays, nextOccurrence } from '../util/dates.ts';
import { normalizeCounterparty } from './camt.ts';
import { isRoundupCredit, linkRoundups, roundupEnvelope, type RoundupResult } from './roundup.ts';
import { planTransfer, reuseMirrorEntry, attachMirror, type Leg } from './transfers.ts';
import { rechargeWallet } from '../finance/wallet.ts';

/**
 * Rapprochement débits/crédits bancaires ↔ factures, paiements planifiés, tickets.
 * Principe : on ne comptabilise AUTOMATIQUEMENT que ce qui est certain
 *   (référence QR, paiement planifié unique, ticket au montant exact, retrait, frais, virement interne).
 * Sinon : ticket réclamé (achats) ou question posée (autres), avec une suggestion issue des règles apprises.
 */

interface BankTx {
  id: number; account_id: number; booked_on: string; amount_cents: number; counterparty: string | null;
  counterparty_iban: string | null; reference: string | null; payment_method: string | null; purchased_at: string | null;
  status: string; entry_id: number | null; description: string | null;
  roundup_of: number | null; roundup_cents: number | null;
}

export interface Split { account_id: number; envelope_id?: number | null; amount_cents: number; memo?: string | null }

const chf = (c: number) => `CHF ${(Math.abs(c) / 100).toFixed(2)}`;
const fmtDate = (d: string) => d.split('-').reverse().join('.');
const cleanRef = (r: string | null | undefined) => (r ?? '').replace(/\s/g, '');

function accountByCode(db: DB, code: string): number | null {
  const r = db.prepare('SELECT id FROM accounts WHERE code = ? AND archived = 0').get(code) as { id: number } | undefined;
  return r?.id ?? null;
}

function fallbackAccount(db: DB, type: 'expense' | 'income'): number {
  const preferred = accountByCode(db, type === 'expense' ? '6800' : '3900');
  if (preferred) return preferred;
  const r = db.prepare('SELECT id FROM accounts WHERE type = ? AND archived = 0 ORDER BY code LIMIT 1').get(type) as { id: number } | undefined;
  if (!r) throw conflict(`Aucun compte de type ${type} dans le plan comptable`);
  return r.id;
}

function envelopeAccount(db: DB, envelopeId: number | null | undefined): number | null {
  if (!envelopeId) return null;
  const r = db.prepare('SELECT expense_account_id FROM envelopes WHERE id = ?').get(envelopeId) as { expense_account_id: number | null } | undefined;
  return r?.expense_account_id ?? null;
}

/** Comptabilise un mouvement bancaire (écriture validée) et le marque rapproché. */
export function bookTransaction(db: DB, txId: number, splits: Split[], description: string, opts: { source?: string; keepStatus?: boolean } = {}): number {
  return transaction(db, () => {
    const t = db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(txId) as BankTx | undefined;
    if (!t) throw notFound('Mouvement introuvable');
    // Un arrondi n'est jamais un virement à part : il se rattache à son achat (même date/heure, compte débité cité par la banque)
    if (isRoundupCredit(t)) throw conflict(`Crédit d’épargne par arrondi (#${txId}) : il ne se comptabilise pas seul — rattache-le à son achat (« Rattacher à l’achat » / link_roundup)`);
    if (t.entry_id) throw conflict('Mouvement déjà comptabilisé');
    if (t.roundup_of) throw conflict(`Ligne d’épargne par arrondi : elle est comptabilisée avec l’achat #${t.roundup_of}`);
    const debit = t.amount_cents < 0;
    // Épargne par arrondi : la dépense est le montant NET, l'arrondi part sur le compte épargne
    const roundup = debit && t.roundup_cents
      ? db.prepare('SELECT id, account_id, amount_cents FROM bank_transactions WHERE roundup_of = ?').get(txId) as { id: number; account_id: number; amount_cents: number } | undefined
      : undefined;
    const expected = Math.abs(t.amount_cents) - (roundup?.amount_cents ?? 0);
    const total = splits.reduce((s, x) => s + x.amount_cents, 0);
    if (!splits.length || splits.some((s) => s.amount_cents <= 0) || total !== expected) {
      throw badRequest(roundup
        ? `La ventilation (${chf(total)}) doit égaler le montant net de l’achat (${chf(expected)} = débit ${chf(t.amount_cents)} − arrondi épargné ${chf(roundup.amount_cents)})`
        : `La ventilation (${chf(total)}) doit égaler le montant du mouvement (${chf(t.amount_cents)})`);
    }
    // Virement entre ses propres comptes : une seule écriture pour les deux jambes (la jambe miroir de l'autre relevé)
    const plan = splits.length === 1 && !roundup ? planTransfer(db, t as unknown as Leg, splits[0]!.account_id) : { kind: 'none' as const };
    if (plan.kind === 'reuse') return reuseMirrorEntry(db, t as unknown as Leg, plan);
    const lines = [
      ...splits.map((s) => ({
        account_id: s.account_id,
        [debit ? 'debit_cents' : 'credit_cents']: s.amount_cents,
        envelope_id: s.envelope_id ?? null,
        memo: s.memo ?? null,
      })),
      ...(roundup ? [{ account_id: roundup.account_id, debit_cents: roundup.amount_cents, envelope_id: roundupEnvelope(db), memo: 'Épargne par arrondi' }] : []),
      { account_id: t.account_id, [debit ? 'credit_cents' : 'debit_cents']: Math.abs(t.amount_cents) },
    ];
    const e = createEntry(db, {
      entry_date: t.booked_on, description: description.slice(0, 300), status: 'posted',
      source: opts.source ?? 'bank', reference: t.reference ? t.reference.slice(0, 100) : null, lines,
    });
    const entryId = Number(e.id);
    if (plan.kind === 'pair') attachMirror(db, plan, entryId, txId);
    db.prepare(`UPDATE bank_transactions SET entry_id = ?, status = CASE WHEN status = 'joker' THEN 'joker' ELSE 'matched' END, suggestion = NULL WHERE id = ?`)
      .run(entryId, txId);
    db.prepare(`UPDATE questions SET status = 'answered', answer = COALESCE(answer, ?), answered_at = ? WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'`)
      .run(`Comptabilisé (écriture #${entryId})`, nowIso(), txId);
    if (roundup) {
      // La ligne d'arrondi est la contrepartie du virement vers l'épargne : rapprochée avec la même écriture
      db.prepare("UPDATE bank_transactions SET entry_id = ?, status = 'matched', note = ? WHERE id = ?")
        .run(entryId, `Arrondi de l’achat #${txId} (écriture #${entryId})`, roundup.id);
      db.prepare(`UPDATE questions SET status = 'answered', answer = COALESCE(answer, ?), answered_at = ? WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'`)
        .run(`Comptabilisé avec l’achat #${txId}`, nowIso(), roundup.id);
    }
    return entryId;
  });
}

/** Mémorise « contrepartie → compte/enveloppe » pour les suggestions futures. */
export function learnRule(db: DB, counterparty: string | null, accountId: number, envelopeId: number | null, needsReceipt?: boolean): void {
  const pattern = normalizeCounterparty(counterparty);
  if (!pattern) return;
  db.prepare(
    `INSERT INTO counterparty_rules (pattern, account_id, envelope_id, needs_receipt, uses) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(pattern) DO UPDATE SET account_id = excluded.account_id, envelope_id = excluded.envelope_id,
       needs_receipt = COALESCE(?, needs_receipt), uses = uses + 1, updated_at = ?`,
  ).run(pattern, accountId, envelopeId, needsReceipt === false ? 0 : 1, needsReceipt === undefined ? null : needsReceipt ? 1 : 0, nowIso());
}

function ask(db: DB, txId: number, question: string): boolean {
  const exists = db.prepare("SELECT 1 FROM questions WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'").get(txId);
  if (exists) return false;
  db.prepare("INSERT INTO questions (entity, entity_id, question) VALUES ('bank_transaction', ?, ?)").run(txId, question.slice(0, 500));
  return true;
}

function markPlannedPaid(db: DB, p: Row): void {
  db.prepare("UPDATE planned_payments SET status = 'paid' WHERE id = ?").run(p.id as number);
  if (p.recurrence) {
    db.prepare('INSERT INTO planned_payments (title, envelope_id, account_id, amount_cents, due_on, recurrence) VALUES (?, ?, ?, ?, ?, ?)')
      .run(p.title as string, p.envelope_id as number | null, p.account_id as number | null, p.amount_cents as number,
        nextOccurrence(String(p.due_on), String(p.recurrence)), p.recurrence as string);
  }
  if (p.document_id) db.prepare("UPDATE documents SET status = 'done', updated_at = ? WHERE id = ?").run(nowIso(), p.document_id as number);
}

/** Ventilation d'un ticket par enveloppe (compte de charge de l'enveloppe), complétée ou ramenée au montant payé. */
export function receiptSplits(db: DB, r: Row, amount: number): Split[] {
  const items = db.prepare('SELECT envelope_id, SUM(total_cents) AS total FROM receipt_items WHERE receipt_id = ? GROUP BY envelope_id').all(r.id as number) as { envelope_id: number | null; total: number }[];
  const fallback = fallbackAccount(db, 'expense');
  let splits: Split[] = items.filter((i) => i.total > 0).map((i) => ({ account_id: envelopeAccount(db, i.envelope_id) ?? fallback, envelope_id: i.envelope_id, amount_cents: Number(i.total) }));
  const diff = amount - splits.reduce((s, x) => s + x.amount_cents, 0);
  if (diff > 0) {
    const rule = db.prepare('SELECT * FROM counterparty_rules WHERE pattern = ?').get(normalizeCounterparty(r.merchant as string) ?? '') as Row | undefined;
    splits.push({ account_id: (rule?.account_id as number) ?? splits[0]?.account_id ?? fallback, envelope_id: (rule?.envelope_id as number | null) ?? splits[0]?.envelope_id ?? null, amount_cents: diff, memo: 'Solde du ticket' });
  } else if (diff < 0) {
    splits = [{ account_id: splits[0]?.account_id ?? fallback, envelope_id: splits[0]?.envelope_id ?? null, amount_cents: amount, memo: 'Ticket (détail ≠ total)' }];
  }
  return splits;
}

export interface ReconcileResult {
  examined: number;
  booked: { payments: number; receipts: number; transfers: number; cash: number; fees: number; jokers: number };
  needs_receipt: number;
  needs_info: number;
  questions_created: number;
  /** Épargne par arrondi : crédits reliés à leur achat, achats recomptabilisés au net */
  roundups: RoundupResult;
}

export function autoReconcile(db: DB, opts: { accountId?: number } = {}): ReconcileResult {
  const res: ReconcileResult = { examined: 0, booked: { payments: 0, receipts: 0, transfers: 0, cash: 0, fees: 0, jokers: 0 }, needs_receipt: 0, needs_info: 0, questions_created: 0, roundups: { linked: 0, rebooked: 0, questions: 0 } };
  const ownAccounts = new Map(
    (db.prepare("SELECT id, iban FROM accounts WHERE iban IS NOT NULL AND archived = 0").all() as { id: number; iban: string }[])
      .map((a) => [a.iban.replace(/\s/g, ''), a.id]),
  );
  const rules = db.prepare('SELECT * FROM counterparty_rules WHERE pattern = ?');
  const cash = accountByCode(db, '1000');
  const fees = accountByCode(db, '6900');

  return transaction(db, () => {
    res.roundups = linkRoundups(db);
    res.questions_created += res.roundups.questions;
    // Jokers sans écriture (ancien comportement : le joker ne faisait que changer le statut) : la dépense est certaine
    const jokers = db.prepare("SELECT id FROM bank_transactions WHERE status = 'joker' AND entry_id IS NULL AND amount_cents < 0 ORDER BY booked_on, id").all() as { id: number }[];
    for (const j of jokers) if (bookJoker(db, Number(j.id)) !== null) res.booked.jokers++;
    const txs = db.prepare(
      `SELECT * FROM bank_transactions WHERE entry_id IS NULL AND status IN ('unmatched','needs_receipt','needs_info')
       ${opts.accountId ? 'AND account_id = ?' : ''} ORDER BY booked_on, id`,
    ).all(...(opts.accountId ? [opts.accountId] : [])) as unknown as BankTx[];

    const stillOpen = db.prepare('SELECT entry_id FROM bank_transactions WHERE id = ?');
    for (const t of txs) {
      // Déjà rapproché pendant cette passe (autre jambe d'un virement interne, arrondi…)
      if ((stillOpen.get(t.id) as { entry_id: number | null }).entry_id) continue;
      res.examined++;
      // Crédit d'arrondi non relié : question déjà posée par linkRoundups
      if (isRoundupCredit(t)) { res.needs_info++; continue; }
      const debit = t.amount_cents < 0;
      // Montant NET de l'achat (hors arrondi épargné) : c'est lui qu'on compare aux tickets/factures
      const gross = Math.abs(t.amount_cents);
      const amount = gross - (debit ? t.roundup_cents ?? 0 : 0);
      const who = t.counterparty ?? t.description ?? 'contrepartie inconnue';

      // 1) Virement entre ses propres comptes
      const other = t.counterparty_iban ? ownAccounts.get(t.counterparty_iban.replace(/\s/g, '')) : undefined;
      if (other && other !== t.account_id) {
        try {
          bookTransaction(db, t.id, [{ account_id: other, amount_cents: amount }], `Virement interne – ${who}`);
          res.booked.transfers++;
        } catch (e) {
          // Jambe miroir ambiguë ou comptabilisée autrement : on demande plutôt que de compter le virement deux fois
          if (!(e instanceof HttpError) || e.status !== 409) throw e;
          db.prepare("UPDATE bank_transactions SET status = 'needs_info' WHERE id = ?").run(t.id);
          res.needs_info++;
          if (ask(db, t.id, e.message)) res.questions_created++;
        }
        continue;
      }

      if (debit) {
        // 1b) Paiement d'une carte de crédit (règle apprise vers un compte de dettes, ex. Viseca → 2000) : jamais une dépense
        const debtRule = db.prepare(
          "SELECT r.account_id FROM counterparty_rules r JOIN accounts a ON a.id = r.account_id WHERE r.pattern = ? AND a.type = 'liability' AND a.archived = 0",
        ).get(normalizeCounterparty(t.counterparty) ?? '') as { account_id: number } | undefined;
        if (debtRule) {
          bookTransaction(db, t.id, [{ account_id: debtRule.account_id, amount_cents: amount }], `Paiement carte de crédit – ${who}`);
          res.booked.transfers++;
          continue;
        }

        // 1c) Recharge du badge repas (contrepartie du badge, montant rond, dès le début du suivi) : virement vers le badge, pas une dépense
        const wallet = rechargeWallet(db, t, amount);
        if (wallet) {
          bookTransaction(db, t.id, [{ account_id: wallet.account_id, amount_cents: amount, memo: `Recharge ${wallet.name}` }], `Recharge ${wallet.name}`);
          res.booked.transfers++;
          continue;
        }

        // 2) Référence QR identique à une facture enregistrée → certitude
        const ref = cleanRef(t.reference);
        if (ref.length >= 10) {
          const doc = db.prepare(
            "SELECT * FROM documents WHERE REPLACE(reference, ' ', '') = ? AND status != 'archived' ORDER BY id DESC LIMIT 1",
          ).get(ref) as Row | undefined;
          if (doc) {
            const pp = db.prepare("SELECT * FROM planned_payments WHERE document_id = ? AND status = 'planned' ORDER BY due_on LIMIT 1").get(doc.id as number) as Row | undefined;
            const envelopeId = (pp?.envelope_id as number | null) ?? null;
            const account = envelopeAccount(db, envelopeId) ?? fallbackAccount(db, 'expense');
            bookTransaction(db, t.id, [{ account_id: account, envelope_id: envelopeId, amount_cents: amount }], `${doc.title} – ${who}`);
            if (pp) markPlannedPaid(db, pp);
            else db.prepare("UPDATE documents SET status = 'done', updated_at = ? WHERE id = ?").run(nowIso(), doc.id as number);
            res.booked.payments++;
            continue;
          }
        }

        // 3) Paiement planifié : même montant, échéance proche, candidat UNIQUE
        const pps = db.prepare(
          "SELECT * FROM planned_payments WHERE status = 'planned' AND amount_cents = ? AND due_on BETWEEN ? AND ?",
        ).all(amount, addDays(t.booked_on, -5), addDays(t.booked_on, 10)) as Row[];
        if (pps.length === 1) {
          const pp = pps[0]!;
          const envelopeId = (pp.envelope_id as number | null) ?? null;
          const account = envelopeAccount(db, envelopeId) ?? fallbackAccount(db, 'expense');
          bookTransaction(db, t.id, [{ account_id: account, envelope_id: envelopeId, amount_cents: amount }], `${pp.title} – ${who}`);
          markPlannedPaid(db, pp);
          res.booked.payments++;
          continue;
        }

        // 4) Ticket de caisse au montant exact, acheté le jour même ou peu avant
        const day = t.purchased_at?.slice(0, 10);
        const receipts = db.prepare(
          `SELECT * FROM receipts WHERE bank_tx_id IS NULL AND card_statement_id IS NULL AND total_cents = ? AND purchased_on BETWEEN ? AND ?
           ORDER BY ABS(julianday(purchased_on) - julianday(?))`,
        ).all(amount, day ?? addDays(t.booked_on, -5), day ?? t.booked_on, day ?? t.booked_on) as Row[];
        if (receipts.length === 1 || (receipts.length > 1 && day && receipts.filter((r) => r.purchased_on === day).length === 1)) {
          const r = receipts.length === 1 ? receipts[0]! : receipts.find((x) => x.purchased_on === day)!;
          const splits = receiptSplits(db, r, amount);
          db.prepare('UPDATE receipts SET bank_tx_id = ? WHERE id = ?').run(t.id, r.id as number);
          bookTransaction(db, t.id, splits, `${r.merchant} – ticket du ${fmtDate(String(r.purchased_on))}`, { source: 'receipt' });
          res.booked.receipts++;
          continue;
        }

        // 5) Retrait d'espèces → caisse ; frais bancaires → charges bancaires
        if (t.payment_method === 'cash' && cash) {
          bookTransaction(db, t.id, [{ account_id: cash, amount_cents: amount }], `Retrait d'espèces – ${who}`);
          res.booked.cash++;
          continue;
        }
        if (t.payment_method === 'fee' && fees) {
          bookTransaction(db, t.id, [{ account_id: fees, amount_cents: amount }], `Frais bancaires – ${who}`);
          res.booked.fees++;
          continue;
        }
      }

      // 6) Doute → suggestion (règle apprise) + ticket réclamé ou question
      const rule = rules.get(normalizeCounterparty(t.counterparty) ?? '') as Row | undefined;
      const suggestion = rule ? JSON.stringify({ account_id: rule.account_id, envelope_id: rule.envelope_id, source: 'rule', uses: rule.uses }) : null;
      const purchase = debit && (t.payment_method === 'card' || t.payment_method === 'twint');
      const wantsReceipt = purchase && (!rule || rule.needs_receipt === 1);
      const status = wantsReceipt ? 'needs_receipt' : 'needs_info';
      db.prepare('UPDATE bank_transactions SET status = ?, suggestion = ? WHERE id = ?').run(status, suggestion, t.id);
      if (wantsReceipt) res.needs_receipt++;
      else res.needs_info++;
      const when = t.purchased_at ? `le ${fmtDate(t.purchased_at.slice(0, 10))} à ${t.purchased_at.slice(11)}` : `le ${fmtDate(t.booked_on)}`;
      const roundupNote = amount !== gross ? ` (débit ${chf(gross)} dont ${chf(gross - amount)} d’arrondi épargné)` : '';
      const q = wantsReceipt
        ? `Ticket manquant : ${who}, ${chf(amount)}${roundupNote} ${when}. Peux-tu photographier le ticket (ou préciser l’achat) ?`
        : debit
          ? `Débit de ${chf(amount)}${roundupNote} – ${who} (${fmtDate(t.booked_on)}) : de quoi s’agit-il ?`
          : `Crédit de ${chf(amount)} – ${who} (${fmtDate(t.booked_on)}) : salaire, remboursement, autre ?`;
      if (ask(db, t.id, q)) res.questions_created++;
    }
    return res;
  });
}

export const JOKER_MEMO = 'Joker : dépense imprévue, sans enveloppe';

/**
 * Écriture d'un joker (dépense imprévue sans justificatif) : charge sans enveloppe (6800 Divers par défaut) au montant
 * net, l'épargne par arrondi éventuelle passe avec lui (bookTransaction). Le statut « joker » est conservé.
 * Sans effet si le mouvement est déjà comptabilisé.
 */
export function bookJoker(db: DB, txId: number, accountId?: number): number | null {
  return transaction(db, () => {
    const t = db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(txId) as BankTx | undefined;
    if (!t) throw notFound('Mouvement introuvable');
    if (t.entry_id) return null;
    if (t.amount_cents >= 0) throw badRequest('Un joker ne s’applique qu’à une dépense (débit)');
    const roundup = db.prepare('SELECT amount_cents FROM bank_transactions WHERE roundup_of = ?').get(txId) as { amount_cents: number } | undefined;
    const net = Math.abs(t.amount_cents) - (roundup?.amount_cents ?? 0);
    const who = t.counterparty ?? t.description ?? 'dépense imprévue';
    return bookTransaction(db, txId, [{ account_id: accountId ?? fallbackAccount(db, 'expense'), envelope_id: null, amount_cents: net, memo: JOKER_MEMO }], `Joker – ${who}`);
  });
}

/** Écriture passée par le joker lui-même (à retirer avec le joker), par opposition à une comptabilisation de l'utilisateur. */
export function isJokerEntry(db: DB, entryId: number): boolean {
  return !!db.prepare("SELECT 1 FROM journal_lines WHERE entry_id = ? AND memo = ?").get(entryId, JOKER_MEMO);
}

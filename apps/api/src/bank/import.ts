import type { DB } from '../db/index.ts';
import { tx } from '../db/index.ts';
import { HttpError, badRequest } from '../http/core.ts';
import { createEntry } from '../finance/ledger.ts';
import { sha256Hex } from '../crypto/secretbox.ts';
import { addDays } from '../util/dates.ts';
import { parseCamt053, type CamtStatement } from './camt.ts';
import { autoReconcile, type ReconcileResult } from './reconcile.ts';

export interface ImportOptions {
  /** Compte bancaire à associer si l'IBAN du relevé n'est encore lié à aucun compte */
  accountId?: number;
  /** Les mouvements antérieurs sont importés comme historique (sans rapprochement ni question) */
  reconcileFrom: string;
}

export interface StatementResult {
  iban: string | null;
  account_id: number;
  account_name: string;
  period_from: string | null;
  period_to: string | null;
  entries: number;
  inserted: number;
  duplicates: number;
  history: number;
  pending_skipped: number;
  balance_ok: boolean;
  opening: { cents: number; on: string } | null;
  closing: { cents: number; on: string } | null;
  opening_entry_id: number | null;
  batch_id: number;
}

function resolveAccount(db: DB, st: CamtStatement, accountId?: number): { id: number; name: string } {
  if (!st.iban) throw badRequest('Relevé sans IBAN');
  const byIban = db.prepare("SELECT id, name FROM accounts WHERE REPLACE(iban, ' ', '') = ?").get(st.iban) as { id: number; name: string } | undefined;
  if (byIban) return byIban;
  if (!accountId) {
    throw new HttpError(409, 'unknown_iban', `Aucun compte n’est associé à l’IBAN ${st.iban}. Choisissez le compte bancaire correspondant.`, { iban: st.iban, owner: st.owner, currency: st.currency });
  }
  const acc = db.prepare('SELECT id, name, type, is_bank, iban FROM accounts WHERE id = ?').get(accountId) as
    | { id: number; name: string; type: string; is_bank: number; iban: string | null } | undefined;
  if (!acc || acc.type !== 'asset' || !acc.is_bank) throw badRequest('Le compte choisi doit être un compte bancaire (actif)');
  if (acc.iban && acc.iban.replace(/\s/g, '') !== st.iban) throw badRequest(`Ce compte est déjà lié à l’IBAN ${acc.iban}`);
  db.prepare('UPDATE accounts SET iban = ? WHERE id = ?').run(st.iban, acc.id);
  return { id: acc.id, name: acc.name };
}

/** Solde du compte au début du jour `date`, d'après le relevé (solde d'ouverture + mouvements antérieurs). */
function balanceBefore(st: CamtStatement, date: string): number | null {
  if (!st.opening) return null;
  if (date <= st.opening.on) return st.opening.cents;
  return st.opening.cents + st.entries.filter((e) => e.booked_on >= st.opening!.on && e.booked_on < date).reduce((s, e) => s + e.amount_cents, 0);
}

export function importCamt(db: DB, xml: string, opts: ImportOptions): { format: string; statements: StatementResult[]; reconcile: ReconcileResult } {
  let doc;
  try {
    doc = parseCamt053(xml);
  } catch (e) {
    throw badRequest(`Relevé illisible : ${(e as Error).message}`);
  }
  const sha = sha256Hex(xml);
  const results: StatementResult[] = [];

  tx(db, () => {
    for (const st of doc.statements) {
      const acc = resolveAccount(db, st, opts.accountId);
      const sum = st.entries.reduce((s, e) => s + e.amount_cents, 0);
      const balanceOk = !!st.opening && !!st.closing && st.opening.cents + sum === st.closing.cents;

      // Solde d'ouverture au journal : uniquement si ce compte n'a encore aucune écriture
      let openingEntryId: number | null = null;
      const hasLines = db.prepare('SELECT 1 FROM journal_lines WHERE account_id = ? LIMIT 1').get(acc.id);
      const equity = db.prepare("SELECT id FROM accounts WHERE type = 'equity' AND archived = 0 ORDER BY code LIMIT 1").get() as { id: number } | undefined;
      const openingBalance = balanceBefore(st, opts.reconcileFrom);
      if (!hasLines && equity && openingBalance !== null && openingBalance !== 0) {
        const pos = openingBalance > 0;
        const e = createEntry(db, {
          entry_date: addDays(opts.reconcileFrom, -1), description: `Solde d'ouverture – ${acc.name}`, status: 'posted', source: 'opening',
          lines: [
            { account_id: acc.id, [pos ? 'debit_cents' : 'credit_cents']: Math.abs(openingBalance) },
            { account_id: equity.id, [pos ? 'credit_cents' : 'debit_cents']: Math.abs(openingBalance) },
          ],
        });
        openingEntryId = Number(e.id);
      }

      const batch = db.prepare(
        `INSERT INTO import_batches (account_id, format, file_sha256, statement_id, period_from, period_to, opening_cents, opening_on,
           closing_cents, closing_on, entries, inserted, duplicates, balance_ok, reconcile_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      ).run(acc.id, doc.format, sha, st.id, st.period_from, st.period_to, st.opening?.cents ?? null, st.opening?.on ?? null,
        st.closing?.cents ?? null, st.closing?.on ?? null, st.entries.length, balanceOk ? 1 : 0, opts.reconcileFrom);
      const batchId = Number(batch.lastInsertRowid);

      const ins = db.prepare(
        `INSERT OR IGNORE INTO bank_transactions
           (account_id, booked_on, value_on, amount_cents, counterparty, counterparty_iban, description, reference, external_id,
            bank_code, payment_method, purchased_at, details, status, note, import_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let inserted = 0;
      let duplicates = 0;
      let history = 0;
      let pending = 0;
      for (const e of st.entries) {
        if (e.status !== 'BOOK') { pending++; continue; }
        const old = e.booked_on < opts.reconcileFrom;
        const r = ins.run(
          acc.id, e.booked_on, e.value_on, e.amount_cents, e.counterparty, e.counterparty_iban, e.info?.slice(0, 500) ?? null,
          e.reference, e.ref, e.bank_code, e.payment_method, e.purchased_at, e.details.length ? JSON.stringify(e.details) : null,
          old ? 'ignored' : 'unmatched', old ? `Historique (avant le ${opts.reconcileFrom})` : null, batchId,
        );
        if (Number(r.changes)) { inserted++; if (old) history++; } else duplicates++;
      }
      db.prepare('UPDATE import_batches SET inserted = ?, duplicates = ? WHERE id = ?').run(inserted, duplicates, batchId);
      results.push({
        iban: st.iban, account_id: acc.id, account_name: acc.name, period_from: st.period_from, period_to: st.period_to,
        entries: st.entries.length, inserted, duplicates, history, pending_skipped: pending, balance_ok: balanceOk,
        opening: st.opening, closing: st.closing, opening_entry_id: openingEntryId, batch_id: batchId,
      });
    }
  });

  const reconcile = autoReconcile(db);
  return { format: doc.format, statements: results, reconcile };
}

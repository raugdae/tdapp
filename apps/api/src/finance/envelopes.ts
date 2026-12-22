import type { DB, Row } from '../db/index.ts';
import { addMonths, monthBounds } from '../util/dates.ts';
import { balances } from './ledger.ts';

export interface EnvelopeStatus {
  id: number;
  name: string;
  kind: string;
  color: string | null;
  monthly_cents: number;
  target_cents: number | null;
  allocated_month_cents: number;
  spent_month_cents: number;
  available_cents: number;
  upcoming_cents: number;
  upcoming: Row[];
  funding_needed_cents: number;
  progress: number | null;
}

/**
 * Vue « enveloppes » pour un mois :
 * - disponible = apports cumulés jusqu'au mois − dépenses cumulées jusqu'à la fin du mois
 * - à venir   = paiements planifiés (non payés) échéant d'ici la fin du mois suivant
 * - épargne/réserve : les versements comptabilisés sur un compte d'actif avec l'enveloppe (ex. épargne par arrondi)
 *   comptent comme des apports
 * - apport nécessaire = max(0, à venir − disponible) ; pour les enveloppes 'spending' : max(0, mensuel − apporté ce mois)
 */
export function envelopeSummary(db: DB, month: string, jokerLimit: number) {
  const { first, last } = monthBounds(month);
  const horizon = monthBounds(addMonths(first, 1).slice(0, 7)).last;

  const envs = db.prepare('SELECT * FROM envelopes WHERE archived = 0 ORDER BY position, name').all() as Row[];
  const allocCum = db.prepare('SELECT COALESCE(SUM(amount_cents),0) v FROM envelope_allocations WHERE envelope_id = ? AND month <= ?');
  const allocMonth = db.prepare('SELECT COALESCE(SUM(amount_cents),0) v FROM envelope_allocations WHERE envelope_id = ? AND month = ?');
  const spent = db.prepare(
    `SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) v FROM journal_lines l
     JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
     WHERE l.envelope_id = ? AND e.status = 'posted' AND a.type = 'expense' AND e.entry_date >= ? AND e.entry_date <= ?`,
  );
  // Versements vers l'épargne étiquetés avec l'enveloppe (ligne au débit d'un compte d'actif)
  const contributed = db.prepare(
    `SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) v FROM journal_lines l
     JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
     WHERE l.envelope_id = ? AND e.status = 'posted' AND a.type = 'asset' AND e.entry_date >= ? AND e.entry_date <= ?`,
  );
  const upcomingQ = db.prepare(
    `SELECT id, title, amount_cents, due_on, recurrence FROM planned_payments
     WHERE envelope_id = ? AND status = 'planned' AND due_on <= ? ORDER BY due_on`,
  );

  const list: EnvelopeStatus[] = envs.map((e) => {
    const id = Number(e.id);
    const saves = e.kind === 'savings' || e.kind === 'reserve';
    const contribTotal = saves ? Number((contributed.get(id, '0000-01-01', last) as { v: number }).v) : 0;
    const contribMonth = saves ? Number((contributed.get(id, first, last) as { v: number }).v) : 0;
    const allocatedTotal = Number((allocCum.get(id, month) as { v: number }).v) + contribTotal;
    const allocatedMonth = Number((allocMonth.get(id, month) as { v: number }).v) + contribMonth;
    const spentTotal = Number((spent.get(id, '0000-01-01', last) as { v: number }).v);
    const spentMonth = Number((spent.get(id, first, last) as { v: number }).v);
    const available = allocatedTotal - spentTotal;
    const upcoming = upcomingQ.all(id, horizon) as Row[];
    const upcomingSum = upcoming.reduce((a, p) => a + Number(p.amount_cents), 0);
    const monthly = Number(e.monthly_cents);
    let need = Math.max(0, upcomingSum - available);
    if (e.kind === 'spending' || e.kind === 'savings' || e.kind === 'reserve') {
      need = Math.max(need, Math.max(0, monthly - allocatedMonth));
    }
    if (e.target_cents !== null && (e.kind === 'savings' || e.kind === 'reserve')) {
      need = Math.min(need, Math.max(0, Number(e.target_cents) - available));
    }
    return {
      id,
      name: String(e.name),
      kind: String(e.kind),
      color: (e.color as string | null) ?? null,
      monthly_cents: monthly,
      target_cents: e.target_cents === null ? null : Number(e.target_cents),
      allocated_month_cents: allocatedMonth,
      spent_month_cents: spentMonth,
      available_cents: available,
      upcoming_cents: upcomingSum,
      upcoming,
      funding_needed_cents: need,
      progress: e.target_cents ? Math.min(1, Math.max(0, available / Number(e.target_cents))) : null,
    };
  });

  // Dépenses du mois comptabilisées sans enveloppe (pour voir tout ce qui part)
  const unassignedSpent = Number((db.prepare(
    `SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) v FROM journal_lines l
     JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
     WHERE l.envelope_id IS NULL AND e.status = 'posted' AND a.type = 'expense' AND e.entry_date >= ? AND e.entry_date <= ?`,
  ).get(first, last) as { v: number }).v);

  const bankBalance = balances(db, last)
    .filter((a) => a.is_bank === 1 && a.type === 'asset')
    .reduce((s, a) => s + Number(a.balance_cents), 0);
  const totalAvailable = list.reduce((s, e) => s + e.available_cents, 0);
  const jokersUsed = Number(
    (db.prepare("SELECT COUNT(*) n FROM bank_transactions WHERE status = 'joker' AND joker_month = ?").get(month) as { n: number }).n,
  );

  return {
    month,
    envelopes: list,
    totals: {
      bank_balance_cents: bankBalance,
      envelopes_available_cents: totalAvailable,
      to_assign_cents: bankBalance - totalAvailable, // « À répartir »
      funding_needed_cents: list.reduce((s, e) => s + e.funding_needed_cents, 0),
      spent_month_cents: list.reduce((s, e) => s + e.spent_month_cents, 0) + unassignedSpent,
      unassigned_spent_month_cents: unassignedSpent,
    },
    jokers: { used: jokersUsed, limit: jokerLimit },
  };
}

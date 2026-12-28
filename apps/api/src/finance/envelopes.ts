import type { DB, Row } from '../db/index.ts';
import { addMonths, monthBounds } from '../util/dates.ts';
import { balances } from './ledger.ts';

export type EnvelopeMode = 'budget' | 'saving';
export type EnvelopeState = 'ok' | 'warn' | 'over';

export interface EnvelopeStatus {
  id: number;
  name: string;
  kind: string;
  color: string | null;
  /** budget : plafond mensuel sans report (dépenses, factures) ; saving : approvisionnement manuel avec report (épargne, réserve) */
  mode: EnvelopeMode;
  monthly_cents: number;
  target_cents: number | null;
  /** budget : plafond du mois ; saving : approvisionné ce mois (apports + versements réels) */
  budget_month_cents: number;
  spent_month_cents: number;
  /** budget : reste du mois (négatif = dépassement) ; saving : solde reporté de mois en mois */
  available_cents: number;
  /** Paiements planifiés non payés : jusqu'à la fin du mois suivant (réserves), du mois (budgets) */
  upcoming_cents: number;
  upcoming: Row[];
  /** Dépensé + paiements planifiés du mois (budgets) */
  projected_month_cents: number;
  /** Part du budget consommée (budgets), null pour l'épargne */
  usage: number | null;
  state: EnvelopeState;
  progress: number | null;
  /** saving : reste à approvisionner ce mois pour atteindre le montant mensuel prévu (0 pour les budgets) */
  to_fund_cents: number;
}

const SAVING_KINDS = new Set(['savings', 'reserve']);
/** Seuil d'alerte : 90 % du budget consommé (ou dépassement prévu avec les paiements planifiés) */
const WARN_AT = 0.9;

/**
 * Vue « enveloppes » d'un mois, en budget mensuel (choix du propriétaire : plafond à ne pas dépasser,
 * plus d'approvisionnement pour les dépenses) :
 * - dépenses / factures (budget) : plafond = montant mensuel, remis à zéro chaque mois, sans report ;
 *   reste = plafond − dépensé du mois ; alerte à 90 % ou si les paiements planifiés du mois le feraient dépasser.
 * - épargne / réserve (saving) : approvisionnement manuel (pas d'ordre permanent), solde reporté de mois en mois ;
 *   entrées = apports (envelope_allocations) + versements réels sur un compte d'actif étiqueté avec l'enveloppe
 *   (épargne par arrondi) ; solde = entrées cumulées − dépenses cumulées. Le montant mensuel est l'apport prévu :
 *   ce qui manque ce mois est signalé (to_fund_cents).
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
    const monthly = Number(e.monthly_cents);
    const target = e.target_cents === null ? null : Number(e.target_cents);
    const spentMonth = Number((spent.get(id, first, last) as { v: number }).v);
    const base = { id, name: String(e.name), kind: String(e.kind), color: (e.color as string | null) ?? null, monthly_cents: monthly, target_cents: target, spent_month_cents: spentMonth };

    if (!SAVING_KINDS.has(String(e.kind))) {
      const upcoming = upcomingQ.all(id, last) as Row[];
      const upcomingSum = upcoming.reduce((a, p) => a + Number(p.amount_cents), 0);
      const projected = spentMonth + upcomingSum;
      const usage = monthly > 0 ? spentMonth / monthly : spentMonth > 0 ? Infinity : 0;
      const state: EnvelopeState = spentMonth > monthly ? 'over'
        : (monthly > 0 && (usage >= WARN_AT || projected > monthly)) ? 'warn' : 'ok';
      return {
        ...base, mode: 'budget', budget_month_cents: monthly, available_cents: monthly - spentMonth,
        upcoming_cents: upcomingSum, upcoming, projected_month_cents: projected,
        usage: Number.isFinite(usage) ? usage : null, state, progress: null, to_fund_cents: 0,
      };
    }

    // Épargne / réserve : apports manuels et versements réels, solde reporté
    const contribTotal = Number((contributed.get(id, '0000-01-01', last) as { v: number }).v);
    const contribMonth = Number((contributed.get(id, first, last) as { v: number }).v);
    const inTotal = Number((allocCum.get(id, month) as { v: number }).v) + contribTotal;
    const inMonth = Number((allocMonth.get(id, month) as { v: number }).v) + contribMonth;
    const spentTotal = Number((spent.get(id, '0000-01-01', last) as { v: number }).v);
    const available = inTotal - spentTotal;
    const upcoming = upcomingQ.all(id, horizon) as Row[];
    const upcomingSum = upcoming.reduce((a, p) => a + Number(p.amount_cents), 0);
    return {
      ...base, mode: 'saving', budget_month_cents: inMonth, available_cents: available,
      upcoming_cents: upcomingSum, upcoming, projected_month_cents: spentMonth,
      usage: null, state: upcomingSum > available ? 'warn' : 'ok',
      progress: target ? Math.min(1, Math.max(0, available / target)) : null,
      to_fund_cents: Math.max(0, monthly - inMonth),
    };
  });

  // Dépenses du mois comptabilisées sans enveloppe (pour voir tout ce qui part)
  const unassignedSpent = Number((db.prepare(
    `SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) v FROM journal_lines l
     JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
     WHERE l.envelope_id IS NULL AND e.status = 'posted' AND a.type = 'expense' AND e.entry_date >= ? AND e.entry_date <= ?`,
  ).get(first, last) as { v: number }).v);

  const bal = balances(db, last);
  const sumOf = (keep: (a: Row) => boolean) => bal.filter(keep).reduce((s, a) => s + Number(a.balance_cents), 0);
  const bankBalance = sumOf((a) => a.is_bank === 1 && a.type === 'asset');
  // Patrimoine : tous les actifs (banque, titres, créances…) moins les dettes. Les actifs hors banque
  // (actions bloquées, impôt anticipé à récupérer…) comptent dans le patrimoine, jamais dans l'argent libre.
  const assets = sumOf((a) => a.type === 'asset');
  const liabilities = sumOf((a) => a.type === 'liability');
  const budgets = list.filter((e) => e.mode === 'budget');
  const savings = list.filter((e) => e.mode === 'saving');
  const remaining = budgets.reduce((s, e) => s + Math.max(0, e.available_cents), 0);
  const reserves = savings.reduce((s, e) => s + e.available_cents, 0);
  const jokersUsed = Number(
    (db.prepare("SELECT COUNT(*) n FROM bank_transactions WHERE status = 'joker' AND joker_month = ?").get(month) as { n: number }).n,
  );

  return {
    month,
    envelopes: list,
    totals: {
      bank_balance_cents: bankBalance,
      budget_month_cents: budgets.reduce((s, e) => s + e.budget_month_cents, 0),
      budget_spent_month_cents: budgets.reduce((s, e) => s + e.spent_month_cents, 0),
      /** Reste à dépenser ce mois dans les budgets (les dépassements ne se compensent pas) */
      remaining_month_cents: remaining,
      reserves_cents: reserves,
      /** Argent libre : solde bancaire − réserves − reste des budgets du mois */
      free_cents: bankBalance - reserves - remaining,
      /** Actifs hors comptes bancaires : titres, impôt anticipé à récupérer, caisse… (non disponibles via la banque) */
      other_assets_cents: assets - bankBalance,
      liabilities_cents: liabilities,
      /** Patrimoine net : actifs − dettes */
      net_worth_cents: assets - liabilities,
      /** Avoirs et dettes par compte (soldes non nuls) : banque, autres actifs, dettes — leur somme donne le patrimoine net */
      holdings: bal
        .filter((a) => (a.type === 'asset' || a.type === 'liability') && Number(a.balance_cents) !== 0)
        .map((a) => ({
          account_id: Number(a.id), code: String(a.code), name: String(a.name),
          group: a.type === 'liability' ? 'liability' : a.is_bank === 1 ? 'bank' : 'other',
          balance_cents: Number(a.balance_cents),
        })),
      /** Apports prévus ce mois encore à faire vers l'épargne et les réserves */
      to_fund_cents: savings.reduce((s, e) => s + e.to_fund_cents, 0),
      over_budget_count: budgets.filter((e) => e.state === 'over').length,
      spent_month_cents: list.reduce((s, e) => s + e.spent_month_cents, 0) + unassignedSpent,
      unassigned_spent_month_cents: unassignedSpent,
    },
    jokers: { used: jokersUsed, limit: jokerLimit },
  };
}

export interface EnvelopeMovement {
  entry_id: number;
  date: string;
  label: string;
  account: string;
  /** expense : dépense (négatif = remboursement) ; contribution : versement vers l'épargne */
  type: 'expense' | 'contribution';
  amount_cents: number;
}

/** Détail d'une enveloppe pour un mois : dépenses (et versements pour l'épargne), du plus récent au plus ancien. */
export function envelopeMovements(db: DB, envelopeId: number, month: string): EnvelopeMovement[] {
  const { first, last } = monthBounds(month);
  const rows = db.prepare(
    `SELECT e.id entry_id, e.entry_date date, e.description, l.memo, a.code, a.name account_name, a.type,
            l.debit_cents - l.credit_cents amount_cents
     FROM journal_lines l
     JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
     WHERE l.envelope_id = ? AND e.status = 'posted' AND a.type IN ('expense','asset')
       AND e.entry_date >= ? AND e.entry_date <= ?
     ORDER BY e.entry_date DESC, e.id DESC, l.id`,
  ).all(envelopeId, first, last) as { entry_id: number; date: string; description: string | null; memo: string | null; code: string; account_name: string; type: string; amount_cents: number }[];
  return rows.map((r) => ({
    entry_id: Number(r.entry_id),
    date: r.date,
    // Libellé de l'achat : la précision de la ligne (ticket ventilé) prime sur le libellé de l'écriture
    label: [r.memo, r.description].filter((s) => s && s.trim()).filter((s, i, a) => a.indexOf(s) === i).join(' — ') || '(sans libellé)',
    account: `${r.code} ${r.account_name}`,
    type: r.type === 'asset' ? 'contribution' : 'expense',
    amount_cents: Number(r.amount_cents),
  }));
}

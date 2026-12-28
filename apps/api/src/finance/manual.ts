import type { DB, Row } from '../db/index.ts';
import { tx } from '../db/index.ts';
import { badRequest, conflict } from '../http/core.ts';
import { validate, type Shape } from '../resources/validate.ts';
import { createEntry, getEntry, reverseEntry, signedBalance, validateLines, type LineInput } from './ledger.ts';

/**
 * Écritures hors mouvement bancaire (titres, reprises de solde…), pensées pour le MCP.
 * Règles du propriétaire : elles ne touchent ni les enveloppes, ni le solde bancaire, ni l'argent libre
 * (comptes bancaires, comptes de charge et enveloppes refusés) ; un même appel répété ne crée pas de doublon ;
 * une écriture validée ne se supprime pas, elle se contre-passe.
 */

const HEAD_SHAPE: Shape = {
  entry_date: { type: 'date', required: true },
  description: { type: 'string', max: 300, required: true },
  reference: { type: 'string', max: 100, nullable: true },
};

interface AccountRow { id: number; code: string; name: string; type: string; is_bank: number; archived: number }

function account(db: DB, id: number): AccountRow {
  const a = db.prepare('SELECT id, code, name, type, is_bank, archived FROM accounts WHERE id = ?').get(id) as AccountRow | undefined;
  if (!a) throw badRequest(`Compte #${id} inconnu`);
  return a;
}

/** Lignes admises hors banque : pas de compte bancaire, pas de charge, pas d'enveloppe. */
function checkLines(db: DB, lines: LineInput[]): AccountRow[] {
  return lines.map((l, i) => {
    const a = account(db, l.account_id);
    if (a.archived) throw badRequest(`Ligne ${i + 1} : le compte ${a.code} est archivé`);
    if (a.is_bank) throw badRequest(`Ligne ${i + 1} : ${a.code} est un compte bancaire — ses mouvements passent par le rapprochement`);
    if (a.type === 'expense') throw badRequest(`Ligne ${i + 1} : ${a.code} est un compte de charge — une dépense passe par le rapprochement (enveloppe)`);
    if (l.envelope_id) throw badRequest(`Ligne ${i + 1} : pas d'enveloppe sur une écriture hors banque`);
    return a;
  });
}

const lineKey = (l: { account_id: number; debit_cents?: number; credit_cents?: number }) =>
  `${l.account_id}:${l.debit_cents ?? 0}:${l.credit_cents ?? 0}`;

/** Écriture validée, non contre-passée, de même date, même libellé et mêmes lignes. */
function findDuplicate(db: DB, date: string, description: string, lines: LineInput[]): number | null {
  const want = lines.map(lineKey).sort().join('|');
  const candidates = db.prepare(
    `SELECT id FROM journal_entries e WHERE entry_date = ? AND description = ? AND status = 'posted'
       AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = e.id)`,
  ).all(date, description) as { id: number }[];
  for (const c of candidates) {
    const got = (db.prepare('SELECT account_id, debit_cents, credit_cents FROM journal_lines WHERE entry_id = ?').all(c.id) as Row[])
      .map((l) => lineKey({ account_id: Number(l.account_id), debit_cents: Number(l.debit_cents), credit_cents: Number(l.credit_cents) }))
      .sort().join('|');
    if (got === want) return Number(c.id);
  }
  return null;
}

/** Solde (écritures validées) d'un compte à une date incluse. */
export function balanceAt(db: DB, accountId: number, date: string): number {
  const a = account(db, accountId);
  const r = db.prepare(
    `SELECT COALESCE(SUM(l.debit_cents),0) d, COALESCE(SUM(l.credit_cents),0) c FROM journal_lines l
     JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = ? AND e.status = 'posted' AND e.entry_date <= ?`,
  ).get(accountId, date) as { d: number; c: number };
  return signedBalance(a.type, Number(r.d), Number(r.c));
}

function preview(head: Record<string, unknown>, source: string, lines: LineInput[], accts: AccountRow[]) {
  return {
    entry_date: head.entry_date, description: head.description, reference: head.reference ?? null, source,
    lines: lines.map((l, i) => ({
      account_code: accts[i]!.code, account_name: accts[i]!.name,
      debit_cents: l.debit_cents ?? 0, credit_cents: l.credit_cents ?? 0, memo: l.memo ?? null,
    })),
  };
}

export interface WriteOptions { dryRun?: boolean; allowDuplicate?: boolean }

/** Écriture manuelle équilibrée. Une contrepartie en fonds propres (2900) en fait une reprise de solde (source opening). */
export function manualEntry(db: DB, input: unknown, opt: WriteOptions = {}) {
  const { lines: rawLines, ...rest } = (input ?? {}) as Record<string, unknown>;
  const head = validate(HEAD_SHAPE, rest, 'create');
  const lines = validateLines(rawLines);
  return tx(db, () => {
    const accts = checkLines(db, lines);
    const source = accts.some((a) => a.type === 'equity') ? 'opening' : 'mcp';
    const dup = findDuplicate(db, String(head.entry_date), String(head.description), lines);
    if (dup !== null && !opt.allowDuplicate) {
      throw conflict(`Écriture identique déjà passée (#${dup}, même date, libellé et lignes). Si c'est voulu, confirmez avec allow_duplicate.`);
    }
    const p = preview(head, source, lines, accts);
    if (opt.dryRun) return { dry_run: true, entry: p, duplicate_of: dup };
    const e = createEntry(db, { ...head, status: 'posted', source, lines });
    return { dry_run: false, entry: e };
  });
}

export interface ValuationInput {
  account_id: number;
  as_of: string;
  value_cents: number;
  counter_account_id: number;
  description?: string;
  reference?: string | null;
}

/**
 * Fixe la valeur d'un compte de titres à une date : passe l'écart entre la valeur donnée et le solde à cette date
 * contre la contrepartie (3810 variations de valeur ; 2900 pour une reprise initiale). Rejouer le même appel ne
 * change rien (écart nul → aucune écriture).
 */
export function valuation(db: DB, raw: unknown, opt: WriteOptions = {}) {
  const v = validate({
    account_id: { type: 'ref', table: 'accounts', required: true },
    as_of: { type: 'date', required: true },
    value_cents: { type: 'cents', min: 0, max: 1_000_000_000, required: true },
    counter_account_id: { type: 'ref', table: 'accounts', required: true },
    description: { type: 'string', max: 300 },
    reference: { type: 'string', max: 100, nullable: true },
  }, raw, 'create') as unknown as ValuationInput;
  return tx(db, () => {
    const a = account(db, v.account_id);
    const counter = account(db, v.counter_account_id);
    if (a.type !== 'asset' || a.is_bank) throw badRequest(`${a.code} n'est pas un compte de titres (actif hors banque)`);
    if (!['income', 'equity'].includes(counter.type)) throw badRequest(`Contrepartie ${counter.code} : un compte de produit (3810) ou de fonds propres (2900 pour une reprise) est attendu`);
    const before = balanceAt(db, a.id, v.as_of);
    const diff = v.value_cents - before;
    const later = Number((db.prepare(
      `SELECT COUNT(DISTINCT e.id) n FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.account_id = ? AND e.status = 'posted' AND e.entry_date > ?`,
    ).get(a.id, v.as_of) as { n: number }).n);
    const base = {
      account: `${a.code} ${a.name}`, as_of: v.as_of, balance_before_cents: before, value_cents: v.value_cents,
      difference_cents: diff, later_entries: later,
    };
    if (diff === 0) return { ...base, dry_run: !!opt.dryRun, unchanged: true, entry: null };
    const amount = Math.abs(diff);
    const lines: LineInput[] = diff > 0
      ? [{ account_id: a.id, debit_cents: amount }, { account_id: counter.id, credit_cents: amount }]
      : [{ account_id: counter.id, debit_cents: amount }, { account_id: a.id, credit_cents: amount }];
    const head = {
      entry_date: v.as_of,
      description: v.description ?? (counter.type === 'equity' ? `Reprise de solde ${a.code} ${a.name}` : `Valorisation ${a.code} ${a.name}`),
      reference: v.reference ?? null,
    };
    const r = manualEntry(db, { ...head, lines }, { dryRun: opt.dryRun, allowDuplicate: true });
    return { ...base, dry_run: r.dry_run, unchanged: false, entry: r.entry };
  });
}

/** Contre-passation d'une écriture hors banque (jamais d'une écriture rapprochée : elle se corrige au rapprochement). */
export function reverseManual(db: DB, id: number, date: string, opt: WriteOptions = {}) {
  return tx(db, () => {
    const e = getEntry(db, id);
    if (e.status !== 'posted') throw conflict('Seule une écriture validée peut être contre-passée');
    if (['bank', 'receipt', 'reversal'].includes(String(e.source))) {
      throw conflict(e.source === 'reversal' ? 'Une contre-passation ne se contre-passe pas : repassez l\'écriture d\'origine' : 'Écriture issue du rapprochement bancaire : à corriger depuis le rapprochement');
    }
    if (db.prepare('SELECT 1 FROM bank_transactions WHERE entry_id = ?').get(id)) throw conflict('Écriture liée à un mouvement bancaire : à corriger depuis le rapprochement');
    const card = db.prepare("SELECT l.statement_id FROM card_statement_lines l JOIN card_statements s ON s.id = l.statement_id WHERE l.entry_id = ? AND s.status = 'posted'").get(id) as { statement_id: number } | undefined;
    if (card) throw conflict(`Écriture du relevé de carte #${card.statement_id} : annulez le relevé entier (cancel_card_statement), puis repassez-le corrigé`);
    const corrected = db.prepare('SELECT entry_id FROM entry_corrections WHERE correction_entry_id = ?').get(id) as { entry_id: number } | undefined;
    if (corrected) throw conflict(`Correction de ventilation de l'écriture n° ${corrected.entry_id} : pour revenir en arrière, corrige à nouveau sa ventilation (correct_entry_allocation)`);
    const done = db.prepare('SELECT id FROM journal_entries WHERE reverses_id = ?').get(id) as { id: number } | undefined;
    if (done) throw conflict(`Écriture déjà contre-passée (#${done.id})`);
    if (date < String(e.entry_date)) throw badRequest('La contre-passation ne peut pas précéder l\'écriture d\'origine');
    if (opt.dryRun) return { dry_run: true, reverses: e, date };
    return { dry_run: false, entry: reverseEntry(db, id, date) };
  });
}

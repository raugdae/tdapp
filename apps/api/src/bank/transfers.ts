import type { DB, Row } from '../db/index.ts';
import { nowIso, tx } from '../db/index.ts';
import { badRequest, conflict, notFound } from '../http/core.ts';
import { getEntry, reverseEntry } from '../finance/ledger.ts';
import { addDays } from '../util/dates.ts';

/**
 * Virements entre ses propres comptes (courant, épargne, paiement…) : les deux relevés camt contiennent chacun une
 * jambe (+400 sur l'un, −400 sur l'autre). Les deux jambes se rapprochent avec UNE seule écriture
 * (débit du compte crédité, crédit du compte débité), quel que soit l'ordre ou le moment des imports.
 * Jambe miroir certaine : sur l'autre compte, montant opposé, à ±3 jours (même date en priorité), unique.
 */

interface Leg {
  id: number; account_id: number; booked_on: string; amount_cents: number; counterparty_iban: string | null;
  entry_id: number | null; status: string; roundup_of: number | null; roundup_cents: number | null; description: string | null; counterparty: string | null;
}

const WINDOW_DAYS = 3;
const chf = (c: number) => `CHF ${(Math.abs(c) / 100).toFixed(2)}`;
const fmtDate = (d: string) => d.split('-').reverse().join('.');
const isRoundup = (t: Leg) => t.amount_cents > 0 && /^Crédit issu de l['’]épargne par arrondi/i.test(t.description ?? '');

function leg(db: DB, id: number): Leg | undefined {
  return db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(id) as unknown as Leg | undefined;
}

/** Compte bancaire propre désigné par un IBAN (null si inconnu). */
function ownAccountByIban(db: DB, iban: string | null): number | null {
  if (!iban) return null;
  const r = db.prepare("SELECT id FROM accounts WHERE REPLACE(UPPER(iban), ' ', '') = ? AND archived = 0").get(iban.replace(/\s/g, '').toUpperCase()) as { id: number } | undefined;
  return r?.id ?? null;
}

function isOwnBank(db: DB, accountId: number): boolean {
  return !!db.prepare("SELECT 1 FROM accounts WHERE id = ? AND is_bank = 1 AND type = 'asset'").get(accountId);
}

/** Jambes miroirs possibles de t sur le compte `other` (les plus proches d'abord, la même date seule si elle existe). */
export function mirrorLegs(db: DB, t: Leg, other: number): Leg[] {
  const list = (db.prepare(
    `SELECT * FROM bank_transactions WHERE account_id = ? AND amount_cents = ? AND id != ? AND roundup_of IS NULL AND roundup_cents IS NULL
       AND booked_on BETWEEN ? AND ? ORDER BY ABS(julianday(booked_on) - julianday(?)), id`,
  ).all(other, -t.amount_cents, t.id, addDays(t.booked_on, -WINDOW_DAYS), addDays(t.booked_on, WINDOW_DAYS), t.booked_on) as unknown as Leg[])
    .filter((m) => !isRoundup(m))
    // Jambe déjà appariée (son écriture porte un autre mouvement) : plus disponible
    .filter((m) => !m.entry_id || otherLegsOf(db, m.entry_id, [m.id]) === 0)
    // La jambe miroir, si elle cite un IBAN propre, doit citer le compte de t
    .filter((m) => { const back = ownAccountByIban(db, m.counterparty_iban); return back === null || back === t.account_id; });
  const sameDay = list.filter((m) => m.booked_on === t.booked_on);
  return sameDay.length ? sameDay : list;
}

/** Écriture de virement entre les comptes de t et `other`, au montant de t, dans le bon sens, validée et non annulée. */
export function isTransferEntry(db: DB, entryId: number, t: Leg, other: number): boolean {
  const e = getEntry(db, entryId);
  if (e.status !== 'posted' || e.reverses_id) return false;
  if (db.prepare('SELECT 1 FROM journal_entries WHERE reverses_id = ?').get(entryId)) return false;
  if (e.lines.length !== 2) return false;
  const amount = Math.abs(t.amount_cents);
  const mine = e.lines.find((l) => Number(l.account_id) === t.account_id);
  const theirs = e.lines.find((l) => Number(l.account_id) === other);
  if (!mine || !theirs) return false;
  // t crédité (+) : son compte est au débit de l'écriture ; t débité (−) : au crédit
  const inbound = t.amount_cents > 0;
  return Number(inbound ? mine.debit_cents : mine.credit_cents) === amount && Number(inbound ? theirs.credit_cents : theirs.debit_cents) === amount;
}

const otherLegsOf = (db: DB, entryId: number, except: number[]) =>
  (db.prepare(`SELECT id FROM bank_transactions WHERE entry_id = ? AND id NOT IN (${except.map(() => '?').join(',')})`).all(entryId, ...except) as { id: number }[]).length;

function attach(db: DB, legId: number, entryId: number, note: string): void {
  db.prepare(`UPDATE bank_transactions SET entry_id = ?, status = CASE WHEN status = 'joker' THEN 'joker' ELSE 'matched' END, suggestion = NULL WHERE id = ?`).run(entryId, legId);
  db.prepare(`UPDATE questions SET status = 'answered', answer = COALESCE(answer, ?), answered_at = ? WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'`)
    .run(note, nowIso(), legId);
}

export type MirrorPlan =
  | { kind: 'none' }
  | { kind: 'reuse'; mirror: Leg; entryId: number }   // jambe miroir déjà comptabilisée en virement : on s'y rattache
  | { kind: 'pair'; mirror: Leg };                    // jambe miroir pas encore comptabilisée : une écriture pour les deux

/**
 * Plan pour comptabiliser t en virement vers `other` sans doublon. Refus (409) si incertain :
 * plusieurs jambes miroirs, ou jambe miroir déjà comptabilisée autrement.
 */
export function planTransfer(db: DB, t: Leg, other: number): MirrorPlan {
  if (!isOwnBank(db, other) || other === t.account_id) return { kind: 'none' };
  const ms = mirrorLegs(db, t, other);
  if (!ms.length) return { kind: 'none' };
  if (ms.length > 1) throw conflict(`Virement interne ${chf(t.amount_cents)} du ${fmtDate(t.booked_on)} : ${ms.length} mouvements miroirs possibles (${ms.map((m) => `#${m.id}`).join(', ')}). Lequel est l’autre jambe ?`);
  const m = ms[0]!;
  // Certitude dans les deux sens : vue depuis m, t doit être la seule jambe possible
  const back = mirrorLegs(db, m, t.account_id);
  if (back.length !== 1 || back[0]!.id !== t.id) throw conflict(`Virement interne ${chf(t.amount_cents)} du ${fmtDate(t.booked_on)} : plusieurs mouvements miroirs possibles (${[t, ...back].filter((x, i, a) => a.findIndex((y) => y.id === x.id) === i).map((x) => `#${x.id}`).join(', ')}). Lequel est l’autre jambe ?`);
  if (!m.entry_id) return { kind: 'pair', mirror: m };
  if (isTransferEntry(db, m.entry_id, t, other) && otherLegsOf(db, m.entry_id, [m.id]) === 0) return { kind: 'reuse', mirror: m, entryId: m.entry_id };
  throw conflict(`Virement interne ${chf(t.amount_cents)} du ${fmtDate(t.booked_on)} : l’autre jambe (#${m.id}) est déjà comptabilisée autrement (écriture #${m.entry_id}). Annule d’abord son rapprochement.`);
}

/** Rattache t à l'écriture de sa jambe miroir (plan « reuse »). */
export function reuseMirrorEntry(db: DB, t: Leg, plan: { mirror: Leg; entryId: number }): number {
  attach(db, t.id, plan.entryId, `Virement interne : même écriture que le mouvement #${plan.mirror.id} (écriture #${plan.entryId})`);
  return plan.entryId;
}

/** Après création de l'écriture de t (plan « pair ») : la jambe miroir est rapprochée avec elle. */
export function attachMirror(db: DB, plan: { mirror: Leg }, entryId: number, txId: number): void {
  attach(db, plan.mirror.id, entryId, `Virement interne : même écriture que le mouvement #${txId} (écriture #${entryId})`);
}

// ------------------------------------------------------------------ doublons existants (contrôle + fusion avec aperçu)

/** Compte « en face » de t : IBAN de la contrepartie, sinon l'autre ligne de son écriture de virement. */
function counterAccount(db: DB, t: Leg): number | null {
  const byIban = ownAccountByIban(db, t.counterparty_iban);
  if (byIban && byIban !== t.account_id) return byIban;
  if (!t.entry_id) return null;
  const ls = getEntry(db, t.entry_id).lines.filter((l) => Number(l.account_id) !== t.account_id);
  return ls.length === 1 && isOwnBank(db, Number(ls[0]!.account_id)) ? Number(ls[0]!.account_id) : null;
}

export interface DuplicatePair {
  keep: { transaction_id: number; account: string; booked_on: string; amount_cents: number; entry_id: number };
  drop: { transaction_id: number; account: string; booked_on: string; amount_cents: number; entry_id: number };
}

/** Virements internes comptabilisés deux fois : chaque jambe a sa propre écriture de virement. On garde la plus ancienne. */
export function duplicateTransfers(db: DB): DuplicatePair[] {
  const code = db.prepare('SELECT code || \' \' || name AS n FROM accounts WHERE id = ?');
  const name = (id: number) => (code.get(id) as { n: string }).n;
  const legs = db.prepare(
    `SELECT b.* FROM bank_transactions b JOIN accounts a ON a.id = b.account_id
     WHERE b.entry_id IS NOT NULL AND b.roundup_of IS NULL AND a.is_bank = 1 ORDER BY b.booked_on, b.id`,
  ).all() as unknown as Leg[];
  const seen = new Set<string>();
  const out: DuplicatePair[] = [];
  for (const t of legs) {
    const other = counterAccount(db, t);
    if (!other || !isTransferEntry(db, t.entry_id!, t, other)) continue;
    const ms = mirrorLegs(db, t, other).filter((m) => m.entry_id && m.entry_id !== t.entry_id && isTransferEntry(db, m.entry_id, m, t.account_id));
    if (ms.length !== 1) continue;
    const m = ms[0]!;
    const k = [t.id, m.id].sort((a, b) => a - b).join('-');
    if (seen.has(k)) continue;
    seen.add(k);
    const [keep, drop] = t.entry_id! < m.entry_id! ? [t, m] : [m, t];
    const view = (x: Leg) => ({ transaction_id: x.id, account: name(x.account_id), booked_on: x.booked_on, amount_cents: x.amount_cents, entry_id: x.entry_id! });
    out.push({ keep: view(keep), drop: view(drop) });
  }
  return out;
}

class DryRun extends Error {
  result: unknown;
  constructor(result: unknown) { super('dry-run'); this.result = result; }
}

const entryView = (db: DB, id: number) => {
  const e = getEntry(db, id);
  return {
    entry_id: id, entry_date: e.entry_date, description: e.description,
    lines: e.lines.map((l) => ({ account_code: l.account_code, account_name: l.account_name, debit_cents: l.debit_cents, credit_cents: l.credit_cents })),
  };
};

/**
 * Fusionne un virement comptabilisé deux fois : l'écriture propre à cette jambe est contre-passée (à sa date) et la
 * jambe est rattachée à l'écriture de sa jambe miroir. Aperçu avec dry_run.
 */
export function mergeTransferLeg(db: DB, id: number, opt: { dryRun?: boolean } = {}): Record<string, unknown> {
  try {
    return tx(db, () => {
      const t = leg(db, id);
      if (!t) throw notFound(`Mouvement #${id} introuvable`);
      if (!t.entry_id) throw conflict(`Mouvement #${id} pas comptabilisé : comptabilise-le en virement, il sera rattaché à l’autre jambe`);
      const partner = db.prepare('SELECT id FROM bank_transactions WHERE entry_id = ? AND id != ?').get(t.entry_id, id) as { id: number } | undefined;
      if (partner) throw conflict(`Déjà une seule écriture (#${t.entry_id}) pour les deux jambes (avec le mouvement #${partner.id})`);
      const other = counterAccount(db, t);
      if (!other) throw badRequest(`Le mouvement #${id} n’est pas un virement entre tes comptes`);
      if (!isTransferEntry(db, t.entry_id, t, other)) throw conflict(`L’écriture #${t.entry_id} du mouvement #${id} n’est pas une simple écriture de virement : annule son rapprochement à la place`);
      const ms = mirrorLegs(db, t, other);
      if (!ms.length) throw conflict('Aucune autre jambe trouvée : pas de doublon');
      if (ms.length > 1) throw conflict(`${ms.length} jambes miroirs possibles (${ms.map((m) => `#${m.id}`).join(', ')})`);
      const m = ms[0]!;
      if (!m.entry_id) throw conflict(`L’autre jambe (#${m.id}) n’est pas comptabilisée : pas de doublon (relance le rapprochement pour la rattacher)`);
      if (m.entry_id === t.entry_id) throw conflict(`Déjà une seule écriture (#${t.entry_id}) pour les deux jambes`);
      if (!isTransferEntry(db, m.entry_id, m, t.account_id)) throw conflict(`L’autre jambe (#${m.id}) est comptabilisée autrement (écriture #${m.entry_id})`);
      if (otherLegsOf(db, t.entry_id, [t.id]) > 0) throw conflict(`L’écriture #${t.entry_id} porte d’autres mouvements`);

      const dropped = entryView(db, t.entry_id);
      const kept = entryView(db, m.entry_id);
      const e = getEntry(db, t.entry_id);
      reverseEntry(db, t.entry_id, String(e.entry_date));
      attach(db, t.id, m.entry_id, `Virement interne : doublon de l’écriture #${dropped.entry_id} contre-passé, rattaché à l’écriture #${m.entry_id}`);
      db.prepare('UPDATE bank_transactions SET note = ? WHERE id = ?').run(`Virement interne : même écriture que le mouvement #${m.id}`, t.id);
      const result = {
        dry_run: !!opt.dryRun, transaction_id: id, mirror_transaction_id: m.id,
        reversed: dropped, kept, reversal_date: e.entry_date,
        note: 'L’écriture en double est contre-passée à sa date (rien n’est supprimé) ; les deux jambes partagent l’écriture conservée.',
      };
      if (opt.dryRun) throw new DryRun(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRun) return err.result as Record<string, unknown>;
    throw err;
  }
}

export type { Leg, Row };

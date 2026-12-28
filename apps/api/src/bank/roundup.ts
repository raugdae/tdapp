import type { DB } from '../db/index.ts';
import { nowIso } from '../db/index.ts';
import { getEntry, reverseEntry, deleteDraft } from '../finance/ledger.ts';
import { addDays } from '../util/dates.ts';
import { ROUNDUP_RE } from './camt.ts';
import { bookTransaction } from './reconcile.ts';

/**
 * Épargne par arrondi (Raiffeisen) : un achat carte de 47.35 est débité 50.00 sur le compte privé et
 * 2.65 sont crédités sur l'épargne (« Crédit issu de l'épargne par arrondi » + ligne de l'achat d'origine).
 *
 * Comptabilisation de l'achat : crédit compte privé 50.00 = charge 47.35 (enveloppe de l'achat)
 *                                                         + compte épargne 2.65 (enveloppe d'épargne « arrondi »).
 * La ligne d'arrondi est la contrepartie de ce virement : rapprochée avec la même écriture, jamais comptée deux fois.
 * Lien uniquement s'il est certain (un seul achat candidat, 0 < arrondi < 5 CHF, débit multiple de 5 CHF) ; sinon question.
 */

export const MAX_ROUNDUP_CENTS = 500;
export const ROUNDUP_ENVELOPE = 'Épargne arrondi';

interface Tx {
  id: number; account_id: number; booked_on: string; amount_cents: number; description: string | null; counterparty: string | null;
  status: string; entry_id: number | null; roundup_of: number | null; roundup_cents: number | null; purchased_at: string | null;
}

const chf = (c: number) => `CHF ${(Math.abs(c) / 100).toFixed(2)}`;
const fmtDate = (d: string) => d.split('-').reverse().join('.');
const lines = (s: string | null) => (s ?? '').split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean);
const norm = (s: string) => s.normalize('NFC').toLowerCase();
const DATE_LINE = /^\d{2}\.\d{2}\.\d{4},\s*\d{2}:\d{2}$/;

export function isRoundupCredit(t: { amount_cents: number; description: string | null }): boolean {
  return t.amount_cents > 0 && ROUNDUP_RE.test(lines(t.description)[0] ?? '');
}

/** Enveloppe d'épargne qui reçoit les arrondis : la première enveloppe « savings » dont le nom contient « arrondi », créée au besoin. */
export function roundupEnvelope(db: DB): number {
  const find = () => db.prepare(
    "SELECT id FROM envelopes WHERE kind = 'savings' AND archived = 0 AND name LIKE '%arrondi%' ORDER BY id LIMIT 1",
  ).get() as { id: number } | undefined;
  const found = find();
  if (found) return found.id;
  db.prepare("INSERT OR IGNORE INTO envelopes (name, kind, color, position) VALUES (?, 'savings', '#0ea5e9', 100)").run(ROUNDUP_ENVELOPE);
  const again = find();
  if (again) return again.id;
  // Nom déjà pris par une enveloppe d'un autre type : on en crée une distincte
  return Number(db.prepare("INSERT INTO envelopes (name, kind, color, position) VALUES (?, 'savings', '#0ea5e9', 100)").run(`${ROUNDUP_ENVELOPE} (épargne)`).lastInsertRowid);
}

function ask(db: DB, txId: number, question: string): boolean {
  if (db.prepare("SELECT 1 FROM questions WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'").get(txId)) return false;
  db.prepare("INSERT INTO questions (entity, entity_id, question) VALUES ('bank_transaction', ?, ?)").run(txId, question.slice(0, 500));
  return true;
}

function closeQuestions(db: DB, txId: number, answer: string): void {
  db.prepare(`UPDATE questions SET status = 'answered', answer = COALESCE(answer, ?), answered_at = ? WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open'`)
    .run(answer, nowIso(), txId);
}

/** Achats candidats : même ligne « Achat … » et même date/heure ; sans heure (TWINT) : même date de comptabilisation. */
function candidates(db: DB, r: Tx): Tx[] {
  const rl = lines(r.description);
  const achat = rl.find((l, i) => i > 0 && /^Achat\b/i.test(l));
  if (!achat) return [];
  const when = rl.find((l, i) => i > rl.indexOf(achat) && DATE_LINE.test(l)) ?? null;
  const near = db.prepare(
    `SELECT * FROM bank_transactions WHERE amount_cents < 0 AND account_id != ? AND roundup_cents IS NULL
       AND booked_on BETWEEN ? AND ? AND description LIKE ?`,
  ).all(r.account_id, addDays(r.booked_on, -10), addDays(r.booked_on, 3), 'Achat%') as unknown as Tx[];
  return near.filter((p) => {
    const pl = lines(p.description);
    if (norm(pl[0] ?? '') !== norm(achat)) return false;
    if (when) return pl.some((l) => l === when);
    return p.booked_on === r.booked_on;
  });
}

export interface RoundupResult { linked: number; rebooked: number; questions: number }

/**
 * Relie les crédits d'arrondi à leur achat (nouveaux imports ET historique déjà importé) et rattrape
 * les achats déjà comptabilisés au montant brut (contre-passation + nouvelle écriture au net).
 */
export function linkRoundups(db: DB): RoundupResult {
  const res: RoundupResult = { linked: 0, rebooked: 0, questions: 0 };
  const rows = db.prepare(
    "SELECT * FROM bank_transactions WHERE roundup_of IS NULL AND amount_cents > 0 AND description LIKE 'Cr%arrondi%' ORDER BY booked_on, id",
  ).all() as unknown as Tx[];

  for (const r of rows.filter(isRoundupCredit)) {
    const history = r.status === 'ignored' && !r.entry_id;
    const doubt = (q: string) => {
      if (history) return; // historique : pas de question sur le passé, on laisse tel quel
      if (!r.entry_id) db.prepare("UPDATE bank_transactions SET status = 'needs_info' WHERE id = ?").run(r.id);
      if (ask(db, r.id, q)) res.questions++;
    };
    const what = `Arrondi de ${chf(r.amount_cents)} du ${fmtDate(r.booked_on)} (${r.counterparty ?? 'épargne'})`;

    if (r.amount_cents >= MAX_ROUNDUP_CENTS) { doubt(`${what} : montant inhabituel (≥ CHF 5) pour un arrondi. De quoi s’agit-il ?`); continue; }
    const cands = candidates(db, r);
    if (cands.length === 0) { doubt(`${what} : achat d’origine introuvable. Le relevé du compte débité est-il importé ?`); continue; }
    if (cands.length > 1) { doubt(`${what} : ${cands.length} achats correspondent (${cands.map((p) => `#${p.id}`).join(', ')}). Lequel ?`); continue; }
    const p = cands[0]!;
    const gross = Math.abs(p.amount_cents);
    if (gross % 500 !== 0 || gross <= r.amount_cents) {
      doubt(`${what} : l’achat #${p.id} (${chf(gross)}) n’est pas un débit arrondi aux 5 CHF. À vérifier.`);
      continue;
    }
    link(db, r, p, res);
  }
  return res;
}

function link(db: DB, r: Tx, p: Tx, res: RoundupResult): void {
  const net = Math.abs(p.amount_cents) - r.amount_cents;
  db.prepare('UPDATE bank_transactions SET roundup_cents = ? WHERE id = ?').run(r.amount_cents, p.id);
  db.prepare('UPDATE bank_transactions SET roundup_of = ? WHERE id = ?').run(p.id, r.id);
  res.linked++;

  // L'arrondi avait été comptabilisé seul (ex. réponse à une question) : il le sera avec l'achat → on annule
  if (r.entry_id && r.entry_id !== p.entry_id) {
    const e = getEntry(db, r.entry_id);
    if (e.status === 'posted') reverseEntry(db, r.entry_id, r.booked_on);
    else deleteDraft(db, r.entry_id);
    db.prepare('UPDATE bank_transactions SET entry_id = NULL WHERE id = ?').run(r.id);
  }

  // Rattrapage : achat déjà comptabilisé au brut
  if (p.entry_id) {
    const e = getEntry(db, p.entry_id);
    const others = e.lines.filter((l) => Number(l.account_id) !== p.account_id);
    if (others.some((l) => Number(l.account_id) === r.account_id)) {
      // déjà ventilé avec l'épargne (saisie manuelle) : on rapproche simplement
      db.prepare("UPDATE bank_transactions SET entry_id = ?, status = 'matched' WHERE id = ?").run(p.entry_id, r.id);
    } else if (e.status === 'posted' && others.length === 1 && !Number(e.correction_count)) {
      const l = others[0]!;
      reverseEntry(db, p.entry_id, p.booked_on);
      db.prepare('UPDATE bank_transactions SET entry_id = NULL WHERE id = ?').run(p.id);
      bookTransaction(db, p.id, [{
        account_id: Number(l.account_id), envelope_id: (l.envelope_id as number | null) ?? null, amount_cents: net, memo: (l.memo as string | null) ?? null,
      }], String(e.description), { source: e.source === 'receipt' ? 'receipt' : 'bank' });
      res.rebooked++;
      return; // bookTransaction a rapproché la ligne d'arrondi
    } else {
      if (ask(db, p.id, `Achat #${p.id} (${chf(p.amount_cents)}) déjà comptabilisé avec une ventilation, mais ${chf(r.amount_cents)} sont partis en épargne par arrondi : `
        + `contre-passe l’écriture #${p.entry_id} et recomptabilise ${chf(net)} pour ne pas compter l’arrondi comme une dépense.`)) res.questions++;
    }
  }

  if (!p.entry_id || db.prepare("SELECT 1 FROM bank_transactions WHERE id = ? AND status != 'matched'").get(r.id)) {
    db.prepare("UPDATE bank_transactions SET status = 'ignored', note = ? WHERE id = ?")
      .run(`Arrondi de l’achat #${p.id} : comptabilisé avec lui`, r.id);
  }
  closeQuestions(db, r.id, `Lié à l’achat #${p.id}`);
  // Question déjà posée sur l'achat (ticket manquant au montant brut) : préciser le montant net
  db.prepare(`UPDATE questions SET question = substr(question || ?, 1, 500) WHERE entity = 'bank_transaction' AND entity_id = ? AND status = 'open' AND question NOT LIKE '%arrondi%'`)
    .run(` (dont ${chf(r.amount_cents)} d’arrondi épargné : achat de ${chf(net)})`, p.id);
}

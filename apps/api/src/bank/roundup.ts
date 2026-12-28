import type { DB, Row } from '../db/index.ts';
import { nowIso, tx } from '../db/index.ts';
import { badRequest, conflict, notFound } from '../http/core.ts';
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

const WHEN_RE = /^(\d{2})\.(\d{2})\.(\d{4}),\s*(\d{2}:\d{2})\b/;
const IBAN_RE = /\bCH\d{2}(?:\s?[0-9A-Z]){17}\b/i;

/** Date/heure d'achat 'YYYY-MM-DD HH:MM' : champ importé, sinon ligne « JJ.MM.AAAA, HH:MM, No carte … » du libellé. */
function timeOf(t: Tx, skipFirst: boolean): string | null {
  if (t.purchased_at) return t.purchased_at;
  for (const l of lines(t.description).slice(skipFirst ? 1 : 0)) {
    const m = WHEN_RE.exec(l);
    if (m) return `${m[3]}-${m[2]}-${m[1]} ${m[4]}`;
  }
  return null;
}

/**
 * Compte débité par l'achat : l'IBAN cité dans « … à la charge de Compte privé CHxx … ».
 * number = compte connu ; null = pas d'IBAN dans le libellé ; { iban } = IBAN cité mais lié à aucun compte.
 */
export function debitedAccount(db: DB, r: Tx): number | null | { iban: string } {
  const m = IBAN_RE.exec(lines(r.description)[0] ?? '');
  if (!m) return null;
  const iban = m[0].replace(/\s/g, '').toUpperCase();
  const a = db.prepare("SELECT id FROM accounts WHERE REPLACE(UPPER(iban), ' ', '') = ? AND type = 'asset' AND archived = 0").get(iban) as { id: number } | undefined;
  return a ? a.id : { iban };
}

/**
 * Achats candidats d'un crédit d'arrondi — certitude seulement :
 * même ligne « Achat … », même date ET heure d'achat (sans heure, TWINT : même date de comptabilisation),
 * débit arrondi aux 5 CHF supérieur à l'arrondi, sur le compte débité cité par la banque (jamais un autre compte).
 */
function candidates(db: DB, r: Tx, opts: { includeLinked?: boolean } = {}): Tx[] {
  const rl = lines(r.description);
  const achat = rl.find((l, i) => i > 0 && /^Achat\b/i.test(l));
  if (!achat) return [];
  const debited = debitedAccount(db, r);
  if (debited !== null && typeof debited === 'object') return [];
  const when = timeOf(r, true);
  const near = db.prepare(
    `SELECT b.* FROM bank_transactions b JOIN accounts a ON a.id = b.account_id
     WHERE b.amount_cents < 0 AND b.account_id != ? AND a.is_bank = 1 AND a.type = 'asset' ${opts.includeLinked ? '' : 'AND b.roundup_cents IS NULL'}
       AND b.booked_on BETWEEN ? AND ? AND b.description LIKE ? ${typeof debited === 'number' ? 'AND b.account_id = ?' : ''}`,
  ).all(r.account_id, addDays(r.booked_on, -10), addDays(r.booked_on, 3), 'Achat%', ...(typeof debited === 'number' ? [debited] : [])) as unknown as Tx[];
  return near.filter((p) => {
    const gross = Math.abs(p.amount_cents);
    if (gross % 500 !== 0 || gross <= r.amount_cents) return false;
    if (norm(lines(p.description)[0] ?? '') !== norm(achat)) return false;
    if (when) return timeOf(p, false) === when;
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
    const debited = debitedAccount(db, r);
    if (debited !== null && typeof debited === 'object') { doubt(`${what} : le compte débité ${debited.iban} n’est lié à aucun compte. Renseigne son IBAN dans Finances → Comptes, puis relance le rapprochement.`); continue; }
    const cands = candidates(db, r);
    if (cands.length === 0) { doubt(`${what} : achat d’origine introuvable. Le relevé du compte débité est-il importé ?`); continue; }
    if (cands.length > 1) { doubt(`${what} : ${cands.length} achats correspondent (${cands.map((p) => `#${p.id}`).join(', ')}). Lequel ? Rattache-le à son achat (link_roundup) : un arrondi ne se comptabilise jamais seul.`); continue; }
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

// ------------------------------------------------------------------ rattachement manuel (app + MCP)

class DryRun extends Error {
  result: unknown;
  constructor(result: unknown) { super('dry-run'); this.result = result; }
}

const entryView = (db: DB, id: number) => {
  const e = getEntry(db, id);
  return {
    entry_id: id, entry_date: e.entry_date, description: e.description,
    lines: e.lines.map((l) => ({ account_code: l.account_code, account_name: l.account_name, envelope_name: l.envelope_name, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo })),
  };
};
const txView = (t: Tx) => ({ id: t.id, booked_on: t.booked_on, amount_cents: t.amount_cents, counterparty: t.counterparty, purchased_at: timeOf(t, t.amount_cents > 0), entry_id: t.entry_id, status: t.status });

/**
 * Rattache un crédit d'arrondi à son achat (débit arrondi aux 5 CHF), avec aperçu :
 * l'écriture séparée de l'arrondi (virement comptabilisé à tort) est contre-passée, l'achat comptabilisé au brut est
 * recomptabilisé au net + épargne. Sans purchase_id, l'achat doit être unique (même date/heure, même commerçant,
 * compte débité cité par la banque) ; avec purchase_id, il doit satisfaire les mêmes critères.
 */
export function linkRoundupTo(db: DB, id: number, purchaseId: number | undefined, opt: { dryRun?: boolean } = {}): Record<string, unknown> {
  try {
    return tx(db, () => {
      const get = (x: number) => db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(x) as unknown as Tx | undefined;
      const r = get(id);
      if (!r) throw notFound(`Mouvement #${id} introuvable`);
      if (!isRoundupCredit(r)) throw badRequest(`Le mouvement #${id} n’est pas un crédit d’épargne par arrondi`);
      if (r.roundup_of) throw conflict(`Arrondi déjà rattaché à l’achat #${r.roundup_of}`);
      if (r.amount_cents >= MAX_ROUNDUP_CENTS) throw badRequest(`Montant inhabituel pour un arrondi (${chf(r.amount_cents)})`);
      const debited = debitedAccount(db, r);
      if (debited !== null && typeof debited === 'object') throw conflict(`Le compte débité ${debited.iban} n’est lié à aucun compte : renseigne son IBAN dans Finances → Comptes`);
      const cands = candidates(db, r);
      let p: Tx | undefined;
      if (purchaseId !== undefined) {
        p = cands.find((x) => x.id === purchaseId);
        if (!p) {
          const other = candidates(db, r, { includeLinked: true }).find((x) => x.id === purchaseId);
          throw other
            ? conflict(`L’achat #${purchaseId} porte déjà un autre arrondi`)
            : badRequest(`L’achat #${purchaseId} ne correspond pas à cet arrondi (commerçant, date et heure ${timeOf(r, true) ?? r.booked_on}, compte débité, débit arrondi aux 5 CHF)${cands.length ? ` — candidat(s) : ${cands.map((x) => `#${x.id}`).join(', ')}` : ''}`);
        }
      } else {
        if (!cands.length) throw conflict('Achat d’origine introuvable (le relevé du compte débité est-il importé ?)');
        if (cands.length > 1) throw conflict(`${cands.length} achats correspondent (${cands.map((x) => `#${x.id}`).join(', ')}) : indique purchase_id`);
        p = cands[0]!;
      }
      // Achat ventilé sur plusieurs lignes ou corrigé : on ne devine pas sur quelle ligne retirer l'arrondi
      if (p.entry_id) {
        const e = getEntry(db, p.entry_id);
        const others = e.lines.filter((l) => Number(l.account_id) !== p.account_id);
        if (e.status === 'posted' && !others.some((l) => Number(l.account_id) === r.account_id) && (others.length !== 1 || Number(e.correction_count))) {
          throw conflict(`L’achat #${p.id} est ventilé sur plusieurs lignes : annule d’abord son rapprochement (unbook_transaction #${p.id}), rattache l’arrondi, puis recomptabilise l’achat au net`);
        }
      }

      const before = { roundup: txView(r), purchase: txView(p) };
      const undone = [r.entry_id, p.entry_id].filter((x, i, a): x is number => !!x && a.indexOf(x) === i).map((x) => entryView(db, x));
      link(db, r, p, { linked: 0, rebooked: 0, questions: 0 });
      const pa = get(p.id)!;
      const ra = get(r.id)!;
      const result = {
        dry_run: !!opt.dryRun, ...before,
        net_purchase_cents: Math.abs(p.amount_cents) - r.amount_cents,
        undone: undone.filter((u) => db.prepare('SELECT 1 FROM journal_entries WHERE reverses_id = ?').get(u.entry_id)),
        new_entry: pa.entry_id && pa.entry_id !== p.entry_id ? entryView(db, pa.entry_id) : null,
        after: { roundup_status: ra.status, roundup_entry_id: ra.entry_id, purchase_entry_id: pa.entry_id },
        note: pa.entry_id
          ? 'Les écritures annulées le sont par contre-passation à leur date ; l’arrondi va sur le compte épargne avec l’achat, sans autre compte.'
          : 'L’achat n’est pas encore comptabilisé : il le sera au montant net, l’arrondi partira automatiquement en épargne.',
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
 * Annule le rapprochement d'un mouvement bancaire, avec aperçu : l'écriture est contre-passée à sa date (ses corrections
 * de ventilation avec elle), le mouvement repasse « à traiter », les tickets repris sont libérés. Les liens d'arrondi
 * sont conservés (la ligne d'arrondi d'un achat suit l'achat). À refaire ensuite : book_transaction, link_roundup ou
 * relancer le rapprochement.
 */
export function unbookTransaction(db: DB, id: number, opt: { dryRun?: boolean } = {}): Record<string, unknown> {
  try {
    return tx(db, () => {
      const t = db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(id) as unknown as Tx | undefined;
      if (!t) throw notFound(`Mouvement #${id} introuvable`);
      if (!t.entry_id) throw conflict(`Mouvement #${id} pas comptabilisé : rien à annuler`);
      if (t.roundup_of) throw conflict(`Arrondi comptabilisé avec l’achat #${t.roundup_of} : annule le rapprochement de l’achat`);
      const card = db.prepare(
        "SELECT l.statement_id FROM card_statement_lines l JOIN card_statements s ON s.id = l.statement_id WHERE l.bank_tx_id = ? AND s.status = 'posted'",
      ).get(id) as { statement_id: number } | undefined;
      if (card) throw conflict(`Paiement du relevé de carte #${card.statement_id} : annule le relevé (cancel_card_statement)`);
      const entryId = t.entry_id;
      const e = getEntry(db, entryId);
      const undone = entryView(db, entryId);
      const shared = (db.prepare('SELECT id FROM bank_transactions WHERE entry_id = ? AND id != ?').all(entryId, id) as { id: number }[]).map((x) => Number(x.id));
      const receipts = (db.prepare('SELECT id, merchant FROM receipts WHERE bank_tx_id = ?').all(id) as Row[]);
      if (e.status === 'posted') {
        if (db.prepare('SELECT 1 FROM journal_entries WHERE reverses_id = ?').get(entryId)) throw conflict(`Écriture #${entryId} déjà contre-passée`);
        reverseEntry(db, entryId, String(e.entry_date));
      } else deleteDraft(db, entryId);
      db.prepare("UPDATE bank_transactions SET entry_id = NULL, suggestion = NULL, status = CASE WHEN status = 'joker' THEN 'joker' ELSE 'unmatched' END WHERE id = ?").run(id);
      for (const s of shared) {
        const isRoundupLine = db.prepare('SELECT 1 FROM bank_transactions WHERE id = ? AND roundup_of = ?').get(s, id);
        if (isRoundupLine) db.prepare("UPDATE bank_transactions SET entry_id = NULL, status = 'ignored', note = ? WHERE id = ?").run(`Arrondi de l’achat #${id} : comptabilisé avec lui`, s);
        // Autre jambe d'un virement interne : elle aussi repasse « à traiter »
        else db.prepare("UPDATE bank_transactions SET entry_id = NULL, status = CASE WHEN status = 'joker' THEN 'joker' ELSE 'unmatched' END WHERE id = ?").run(s);
      }
      db.prepare('UPDATE receipts SET bank_tx_id = NULL WHERE bank_tx_id = ?').run(id);
      const result = {
        dry_run: !!opt.dryRun, transaction: txView(t), undone, reversal_date: e.entry_date,
        also_released: shared, released_receipts: receipts.map((r) => ({ id: r.id, merchant: r.merchant })),
        note: isRoundupCredit(t)
          ? 'Crédit d’arrondi : rattache-le ensuite à son achat (link_roundup) — il ne se comptabilise jamais seul.'
          : 'Le mouvement repasse « à traiter » : recomptabilise-le (book_transaction) ou relance le rapprochement.',
      };
      if (opt.dryRun) throw new DryRun(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRun) return err.result as Record<string, unknown>;
    throw err;
  }
}

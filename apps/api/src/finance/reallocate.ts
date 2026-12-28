import type { DB, Row } from '../db/index.ts';
import { tx } from '../db/index.ts';
import { badRequest, conflict } from '../http/core.ts';
import { validate } from '../resources/validate.ts';
import { auditChannel } from '../audit.ts';
import { createEntry, getEntry, type LineInput } from './ledger.ts';

/**
 * Correction de la ventilation (compte de charge/produit + enveloppe) d'une écriture issue du rapprochement bancaire,
 * d'un ticket ou d'un relevé de carte, sans toucher au montant total ni au lien avec le mouvement :
 * - l'écriture d'origine reste telle quelle (immuable) et reste rattachée à son mouvement bancaire / sa ligne de relevé ;
 * - la correction est une écriture de reclassement à la même date (le bon mois d'enveloppe) qui ne porte que les écarts
 *   sur les lignes de charge/produit : le compte bancaire (ou la carte, l'épargne par arrondi) n'est jamais touché ;
 * - chaque correction est tracée (avant / après / motif / canal) dans entry_corrections ;
 * - la ventilation effective = écriture d'origine + corrections non contre-passées ; corriger à nouveau repart d'elle.
 */

export interface AllocLine { account_id: number; account_code: string; account_name: string; account_type: string; envelope_id: number | null; envelope_name: string | null; amount_cents: number; memo: string | null }
interface SplitIn { account_id: number; envelope_id: number | null; amount_cents: number; memo: string | null }

const VENT_TYPES = new Set(['expense', 'income']);
const chf = (c: number) => `CHF ${(c / 100).toFixed(2)}`;
const key = (a: number, e: number | null) => `${a}|${e ?? ''}`;

class DryRun extends Error {
  result: unknown;
  constructor(result: unknown) { super('dry-run'); this.result = result; }
}

/** Écriture de correction (et donc pas une écriture d'origine). */
export function correctionOf(db: DB, entryId: number): number | null {
  const r = db.prepare('SELECT entry_id FROM entry_corrections WHERE correction_entry_id = ?').get(entryId) as { entry_id: number } | undefined;
  return r ? Number(r.entry_id) : null;
}

/** Corrections encore actives (non contre-passées) d'une écriture, de la plus ancienne à la plus récente. */
export function activeCorrections(db: DB, entryId: number): number[] {
  return (db.prepare(
    `SELECT c.correction_entry_id id FROM entry_corrections c
     WHERE c.entry_id = ? AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = c.correction_entry_id)
     ORDER BY c.id`,
  ).all(entryId) as { id: number }[]).map((r) => Number(r.id));
}

/** Pourquoi l'écriture ne peut pas être corrigée (null = elle peut l'être). */
function ineligible(db: DB, e: Row & { lines: Row[] }): string | null {
  const id = Number(e.id);
  if (e.status !== 'posted') return 'Brouillon : modifiez-le directement';
  if (e.reverses_id) return 'Contre-passation : elle ne se corrige pas';
  if (correctionOf(db, id)) return `Écriture de correction : corrigez l'écriture d'origine n° ${correctionOf(db, id)}`;
  if (db.prepare('SELECT 1 FROM journal_entries WHERE reverses_id = ?').get(id)) return 'Écriture contre-passée';
  const bank = db.prepare('SELECT 1 FROM bank_transactions WHERE entry_id = ?').get(id);
  const card = db.prepare(
    "SELECT 1 FROM card_statement_lines l JOIN card_statements s ON s.id = l.statement_id WHERE l.entry_id = ? AND s.status = 'posted' AND l.kind != 'payment'",
  ).get(id);
  if (!bank && !card && e.source !== 'receipt') return 'Seules les écritures du rapprochement bancaire, d’un ticket ou d’un relevé de carte se corrigent ainsi';
  if (!e.lines.some((l) => VENT_TYPES.has(String(l.account_type)))) return 'Aucune ligne de charge ou de produit à ventiler (virement, paiement de carte…)';
  return null;
}

export function canReallocate(db: DB, e: Row & { lines: Row[] }): boolean {
  return ineligible(db, e) === null;
}

function lineInfo(db: DB) {
  const acc = db.prepare('SELECT code, name, type FROM accounts WHERE id = ?');
  const env = db.prepare('SELECT name FROM envelopes WHERE id = ?');
  return (accountId: number, envelopeId: number | null) => {
    const a = acc.get(accountId) as { code: string; name: string; type: string };
    const n = envelopeId ? (env.get(envelopeId) as { name: string } | undefined)?.name ?? null : null;
    return { account_code: a.code, account_name: a.name, account_type: a.type, envelope_name: n };
  };
}

/**
 * Ventilation effective (origine + corrections actives) et sens naturel :
 * +1 = la ventilation est au débit (dépense payée), −1 = au crédit (encaissement).
 */
function effective(db: DB, e: Row & { lines: Row[] }): { sign: 1 | -1; lines: AllocLine[]; fixed: Row[] } {
  const vent = e.lines.filter((l) => VENT_TYPES.has(String(l.account_type)));
  const net = vent.reduce((s, l) => s + Number(l.debit_cents) - Number(l.credit_cents), 0);
  const sign: 1 | -1 = net >= 0 ? 1 : -1;
  const all = [...vent];
  for (const cid of activeCorrections(db, Number(e.id))) all.push(...getEntry(db, cid).lines.filter((l) => VENT_TYPES.has(String(l.account_type))));
  const map = new Map<string, { account_id: number; envelope_id: number | null; amount_cents: number; memo: string | null }>();
  for (const l of all) {
    const k = key(Number(l.account_id), (l.envelope_id as number | null) ?? null);
    const cur = map.get(k) ?? { account_id: Number(l.account_id), envelope_id: (l.envelope_id as number | null) ?? null, amount_cents: 0, memo: null };
    const amt = sign * (Number(l.debit_cents) - Number(l.credit_cents));
    cur.amount_cents += amt;
    if (amt > 0 && l.memo) cur.memo = String(l.memo);
    map.set(k, cur);
  }
  const info = lineInfo(db);
  const lines = [...map.values()].filter((x) => x.amount_cents !== 0)
    .map((x) => ({ ...x, ...info(x.account_id, x.envelope_id) }));
  const fixed = e.lines.filter((l) => !VENT_TYPES.has(String(l.account_type)));
  return { sign, lines, fixed };
}

function history(db: DB, entryId: number): Row[] {
  return (db.prepare(
    `SELECT c.id, c.correction_entry_id, c.reason, c.before_json, c.after_json, c.channel, c.created_at,
            (SELECT r.id FROM journal_entries r WHERE r.reverses_id = c.correction_entry_id) AS reversed_by
     FROM entry_corrections c WHERE c.entry_id = ? ORDER BY c.id`,
  ).all(entryId) as Row[]).map((r) => {
    const { before_json, after_json, ...rest } = r;
    return { ...rest, before: JSON.parse(String(before_json)), after: JSON.parse(String(after_json)) };
  });
}

function bankTxOf(db: DB, entryId: number): Row | null {
  return (db.prepare('SELECT id, booked_on, amount_cents, counterparty FROM bank_transactions WHERE entry_id = ? ORDER BY id LIMIT 1').get(entryId) as Row | undefined) ?? null;
}

/** Vue de la ventilation d'une écriture : lignes fixes (banque/carte), ventilation effective, historique. */
export function allocationOf(db: DB, id: number): Record<string, unknown> {
  const e = getEntry(db, id);
  const why = ineligible(db, e);
  const eff = why && !e.lines.some((l) => VENT_TYPES.has(String(l.account_type))) ? null : effective(db, e);
  return {
    entry_id: id, entry_date: e.entry_date, description: e.description, reference: e.reference, source: e.source,
    correctable: why === null, ...(why ? { not_correctable_reason: why } : {}),
    bank_transaction: bankTxOf(db, id),
    side: eff ? (eff.sign === 1 ? 'debit' : 'credit') : null,
    fixed_lines: (eff?.fixed ?? []).map((l) => ({ account_code: l.account_code, account_name: l.account_name, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo })),
    allocation: eff?.lines ?? [],
    total_cents: (eff?.lines ?? []).reduce((s, l) => s + l.amount_cents, 0),
    corrections: history(db, id),
  };
}

function parseSplits(db: DB, raw: unknown): SplitIn[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) throw badRequest('splits : 1 à 20 lignes');
  const acc = db.prepare('SELECT code, type, is_bank, archived FROM accounts WHERE id = ?');
  const env = db.prepare('SELECT name, archived FROM envelopes WHERE id = ?');
  const merged = new Map<string, SplitIn>();
  raw.forEach((s, i) => {
    let v: Record<string, unknown>;
    try {
      v = validate({
        account_id: { type: 'ref', table: 'accounts', required: true },
        envelope_id: { type: 'ref', table: 'envelopes', nullable: true },
        amount_cents: { type: 'cents', min: 1, max: 1_000_000_000, required: true },
        memo: { type: 'string', max: 200, nullable: true },
      }, s, 'create');
    } catch (err) {
      throw badRequest(`Ligne ${i + 1} : ${(err as Error).message}`);
    }
    const a = acc.get(v.account_id as number) as { code: string; type: string; is_bank: number; archived: number };
    if (a.archived) throw badRequest(`Ligne ${i + 1} : le compte ${a.code} est archivé`);
    if (!VENT_TYPES.has(a.type) || a.is_bank) throw badRequest(`Ligne ${i + 1} : ${a.code} n’est pas un compte de charge ou de produit — seule la ventilation se corrige ici`);
    const envelopeId = (v.envelope_id as number | null | undefined) ?? null;
    if (envelopeId) {
      const n = env.get(envelopeId) as { name: string; archived: number };
      if (n.archived) throw badRequest(`Ligne ${i + 1} : l’enveloppe « ${n.name} » est archivée`);
    }
    const k = key(v.account_id as number, envelopeId);
    const memo = (v.memo as string | null | undefined)?.trim() || null;
    const cur = merged.get(k);
    if (cur) {
      cur.amount_cents += v.amount_cents as number;
      if (memo) cur.memo = cur.memo ? `${cur.memo} ; ${memo}`.slice(0, 200) : memo;
    } else merged.set(k, { account_id: v.account_id as number, envelope_id: envelopeId, amount_cents: v.amount_cents as number, memo });
  });
  return [...merged.values()];
}

/**
 * Corrige la ventilation. body : { splits: [{account_id, envelope_id?, amount_cents, memo?}], reason? }.
 * La somme doit égaler la ventilation actuelle ; seule la différence est passée (écriture de reclassement).
 */
export function reallocate(db: DB, id: number, body: Record<string, unknown>, opt: { dryRun?: boolean } = {}): Record<string, unknown> {
  const reason = body.reason === undefined || body.reason === null || String(body.reason).trim() === '' ? null : String(body.reason).trim();
  if (reason && reason.length > 500) throw badRequest('reason : 500 caractères au plus');
  try {
    return tx(db, () => {
      const e = getEntry(db, id);
      const why = ineligible(db, e);
      if (why) throw conflict(`Écriture n° ${id} non corrigeable : ${why}`);
      const { sign, lines: before } = effective(db, e);
      const splits = parseSplits(db, body.splits);
      const total = before.reduce((s, l) => s + l.amount_cents, 0);
      const asked = splits.reduce((s, l) => s + l.amount_cents, 0);
      if (asked !== total) throw badRequest(`La nouvelle ventilation (${chf(asked)}) doit rester égale au montant de l’écriture (${chf(total)}) : écart ${chf(asked - total)}`);

      const old = new Map(before.map((l) => [key(l.account_id, l.envelope_id), l]));
      const neu = new Map(splits.map((s) => [key(s.account_id, s.envelope_id), s]));
      const out: LineInput[] = [];
      for (const k of new Set([...old.keys(), ...neu.keys()])) {
        const o = old.get(k);
        const n = neu.get(k);
        const delta = (n?.amount_cents ?? 0) - (o?.amount_cents ?? 0);
        if (!delta) continue;
        const src = (n ?? o)!;
        const debit = delta * sign > 0;
        out.push({
          account_id: src.account_id, envelope_id: src.envelope_id,
          [debit ? 'debit_cents' : 'credit_cents']: Math.abs(delta),
          memo: (delta > 0 ? n?.memo : 'Ancienne ventilation') ?? null,
        } as LineInput);
      }
      if (!out.length) throw conflict('Ventilation inchangée : rien à corriger (seuls le compte, l’enveloppe et les montants comptent)');
      // Débits avant crédits : lecture plus naturelle au journal
      out.sort((a, b) => (b.debit_cents ?? 0) - (a.debit_cents ?? 0));

      const channel = auditChannel.getStore() ?? 'web';
      const ce = createEntry(db, {
        entry_date: e.entry_date, description: `Correction de ventilation n° ${id} : ${String(e.description)}`.slice(0, 300),
        reference: (e.reference as string | null) ?? null, status: 'posted', source: channel === 'mcp' ? 'mcp' : 'manual', lines: out,
      });
      const info = lineInfo(db);
      const after = splits.map((s) => ({ ...s, ...info(s.account_id, s.envelope_id) }));
      db.prepare('INSERT INTO entry_corrections (entry_id, correction_entry_id, reason, before_json, after_json, channel) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, Number(ce.id), reason, JSON.stringify(before), JSON.stringify(after), channel);

      const result = {
        dry_run: !!opt.dryRun, entry_id: id, entry_date: e.entry_date, description: e.description,
        bank_transaction: bankTxOf(db, id), total_cents: total, reason,
        before, after,
        correction_entry: {
          ...(opt.dryRun ? {} : { id: ce.id }), entry_date: ce.entry_date, description: ce.description,
          lines: ce.lines.map((l) => ({ account_code: l.account_code, account_name: l.account_name, envelope_name: l.envelope_name, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo })),
        },
        note: 'L’écriture d’origine et son lien au mouvement bancaire restent inchangés ; seule la différence est passée, à la date d’origine.',
      };
      if (opt.dryRun) throw new DryRun(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRun) return err.result as Record<string, unknown>;
    throw err;
  }
}

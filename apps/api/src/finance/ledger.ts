import type { DB, Row } from '../db/index.ts';
import { tx, nowIso } from '../db/index.ts';
import { badRequest, conflict, notFound } from '../http/core.ts';
import { validate, type Shape } from '../resources/validate.ts';

export interface LineInput {
  account_id: number;
  debit_cents?: number;
  credit_cents?: number;
  envelope_id?: number | null;
  memo?: string | null;
}

const ENTRY_SHAPE: Shape = {
  entry_date: { type: 'date', required: true },
  description: { type: 'string', max: 300, required: true },
  reference: { type: 'string', max: 100, nullable: true },
  status: { type: 'enum', values: ['draft', 'posted'] },
  source: { type: 'enum', values: ['manual', 'bank', 'receipt', 'mcp', 'opening'] },
};

const LINE_SHAPE: Shape = {
  account_id: { type: 'ref', table: 'accounts', required: true },
  debit_cents: { type: 'cents', min: 0, max: 1_000_000_000 },
  credit_cents: { type: 'cents', min: 0, max: 1_000_000_000 },
  envelope_id: { type: 'ref', table: 'envelopes', nullable: true },
  memo: { type: 'string', max: 200, nullable: true },
};

export function validateLines(raw: unknown): LineInput[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 100) throw badRequest('Une écriture doit comporter entre 2 et 100 lignes');
  const lines = raw.map((l, i) => {
    let v: Record<string, unknown>;
    try {
      v = validate(LINE_SHAPE, l, 'create');
    } catch (e) {
      throw badRequest(`Ligne ${i + 1} : ${(e as Error).message}`);
    }
    const debit = (v.debit_cents as number | undefined) ?? 0;
    const credit = (v.credit_cents as number | undefined) ?? 0;
    if ((debit === 0) === (credit === 0)) throw badRequest(`Ligne ${i + 1} : renseignez soit un débit, soit un crédit (non nul)`);
    return { ...v, debit_cents: debit, credit_cents: credit } as LineInput;
  });
  const d = lines.reduce((a, l) => a + (l.debit_cents ?? 0), 0);
  const c = lines.reduce((a, l) => a + (l.credit_cents ?? 0), 0);
  if (d !== c) throw badRequest(`Écriture déséquilibrée : débit ${d / 100} ≠ crédit ${c / 100}`);
  return lines;
}

export function getEntry(db: DB, id: number): Row & { lines: Row[] } {
  const e = db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(id) as Row | undefined;
  if (!e) throw notFound(`Écriture #${id} introuvable`);
  const lines = db
    .prepare(
      `SELECT l.*, a.code AS account_code, a.name AS account_name, a.type AS account_type, env.name AS envelope_name
       FROM journal_lines l JOIN accounts a ON a.id = l.account_id LEFT JOIN envelopes env ON env.id = l.envelope_id
       WHERE l.entry_id = ? ORDER BY l.id`,
    )
    .all(id) as Row[];
  const corr = db.prepare(
    `SELECT (SELECT entry_id FROM entry_corrections WHERE correction_entry_id = ?) AS corrects_id,
            (SELECT COUNT(*) FROM entry_corrections WHERE entry_id = ?) AS correction_count`,
  ).get(id, id) as { corrects_id: number | null; correction_count: number };
  return { ...e, corrects_id: corr.corrects_id ?? null, correction_count: Number(corr.correction_count), lines };
}

function insertLines(db: DB, entryId: number, lines: LineInput[]): void {
  const ins = db.prepare(
    'INSERT INTO journal_lines (entry_id, account_id, debit_cents, credit_cents, envelope_id, memo) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const l of lines) ins.run(entryId, l.account_id, l.debit_cents ?? 0, l.credit_cents ?? 0, l.envelope_id ?? null, l.memo ?? null);
}

export function createEntry(db: DB, input: unknown): Row & { lines: Row[] } {
  const body = (input ?? {}) as Record<string, unknown>;
  const { lines: rawLines, ...head } = body;
  const h = validate(ENTRY_SHAPE, head, 'create');
  const lines = validateLines(rawLines);
  return tx(db, () => {
    const status = (h.status as string | undefined) ?? 'draft';
    const r = db
      .prepare('INSERT INTO journal_entries (entry_date, description, reference, status, source, posted_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(h.entry_date as string, h.description as string, (h.reference as string | null) ?? null, status,
        (h.source as string | undefined) ?? 'manual', status === 'posted' ? nowIso() : null);
    const id = Number(r.lastInsertRowid);
    insertLines(db, id, lines);
    return getEntry(db, id);
  });
}

export function updateDraft(db: DB, id: number, input: unknown): Row & { lines: Row[] } {
  const body = (input ?? {}) as Record<string, unknown>;
  const { lines: rawLines, ...head } = body;
  const h = validate({ ...ENTRY_SHAPE, status: { type: 'enum', values: ['draft'] } }, head, 'update');
  const lines = rawLines === undefined ? undefined : validateLines(rawLines);
  return tx(db, () => {
    const e = getEntry(db, id);
    if (e.status !== 'draft') throw conflict('Écriture validée : immuable. Utilisez une contre-passation.');
    const cols = Object.keys(h);
    if (cols.length) {
      db.prepare(`UPDATE journal_entries SET ${cols.map((c) => `"${c}" = ?`).join(', ')} WHERE id = ?`)
        .run(...(Object.values(h) as (string | number | null)[]), id);
    }
    if (lines) {
      db.prepare('DELETE FROM journal_lines WHERE entry_id = ?').run(id);
      insertLines(db, id, lines);
    }
    return getEntry(db, id);
  });
}

export function postEntry(db: DB, id: number): Row & { lines: Row[] } {
  return tx(db, () => {
    const e = getEntry(db, id);
    if (e.status === 'posted') throw conflict('Écriture déjà validée');
    validateLines(e.lines.map((l) => ({ account_id: l.account_id, debit_cents: l.debit_cents, credit_cents: l.credit_cents })));
    db.prepare("UPDATE journal_entries SET status = 'posted', posted_at = ? WHERE id = ?").run(nowIso(), id);
    return getEntry(db, id);
  });
}

export function reverseEntry(db: DB, id: number, date: string): Row & { lines: Row[] } {
  return tx(db, () => {
    const e = getEntry(db, id);
    if (e.status !== 'posted') throw conflict('Seule une écriture validée peut être contre-passée (supprimez le brouillon)');
    const already = db.prepare('SELECT id FROM journal_entries WHERE reverses_id = ?').get(id);
    if (already) throw conflict('Écriture déjà contre-passée');
    // Corrections de ventilation encore actives : annulées avec l'écriture d'origine (sinon le reclassement resterait seul)
    const corrections = db.prepare(
      `SELECT c.correction_entry_id id FROM entry_corrections c
       WHERE c.entry_id = ? AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = c.correction_entry_id) ORDER BY c.id DESC`,
    ).all(id) as { id: number }[];
    for (const c of corrections) reverseEntry(db, Number(c.id), date);
    const r = db
      .prepare(
        "INSERT INTO journal_entries (entry_date, description, reference, status, source, reverses_id, posted_at) VALUES (?, ?, ?, 'posted', 'reversal', ?, ?)",
      )
      .run(date, `Contre-passation : ${String(e.description)}`.slice(0, 300), (e.reference as string | null) ?? null, id, nowIso());
    const nid = Number(r.lastInsertRowid);
    insertLines(db, nid, e.lines.map((l) => ({
      account_id: l.account_id as number,
      debit_cents: l.credit_cents as number,
      credit_cents: l.debit_cents as number,
      envelope_id: (l.envelope_id as number | null) ?? null,
      memo: (l.memo as string | null) ?? null,
    })));
    return getEntry(db, nid);
  });
}

export function deleteDraft(db: DB, id: number): Row {
  return tx(db, () => {
    const e = getEntry(db, id);
    if (e.status !== 'draft') throw conflict('Écriture validée : suppression interdite. Utilisez une contre-passation.');
    db.prepare('UPDATE bank_transactions SET entry_id = NULL WHERE entry_id = ?').run(id);
    db.prepare('DELETE FROM journal_entries WHERE id = ?').run(id);
    return e;
  });
}

/** Solde signé selon la nature du compte (actif/charge: D-C ; autres: C-D). */
export function signedBalance(type: string, debit: number, credit: number): number {
  return type === 'asset' || type === 'expense' ? debit - credit : credit - debit;
}

export function balances(db: DB, to?: string, includeDrafts = false): Row[] {
  const rows = db
    .prepare(
      `SELECT a.id, a.code, a.name, a.type, a.is_bank, a.archived, a.currency,
              COALESCE(SUM(l.debit_cents),0) AS debit_cents, COALESCE(SUM(l.credit_cents),0) AS credit_cents
       FROM accounts a
       LEFT JOIN journal_lines l ON l.account_id = a.id
         AND l.entry_id IN (SELECT id FROM journal_entries WHERE (? IS NULL OR entry_date <= ?) AND (? = 1 OR status = 'posted'))
       GROUP BY a.id ORDER BY a.code`,
    )
    .all(to ?? null, to ?? null, includeDrafts ? 1 : 0) as Row[];
  return rows.map((r) => ({
    ...r,
    balance_cents: signedBalance(String(r.type), Number(r.debit_cents), Number(r.credit_cents)),
  }));
}

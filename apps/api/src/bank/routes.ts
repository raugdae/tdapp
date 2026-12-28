import type { Router } from '../http/core.ts';
import { badRequest, notFound } from '../http/core.ts';
import { audit } from '../audit.ts';
import { tx } from '../db/index.ts';
import { readRaw } from '../files/service.ts';
import { parseId } from '../resources/crud.ts';
import { validate, coerceField } from '../resources/validate.ts';
import { todayLocal } from '../util/dates.ts';
import { importCamt } from './import.ts';
import { autoReconcile, bookTransaction, learnRule, type Split } from './reconcile.ts';
import { linkRoundupTo, unbookTransaction } from './roundup.ts';
import { duplicateTransfers, mergeTransferLeg } from './transfers.ts';

const MAX_STATEMENT = 30 * 1024 * 1024;

export function registerBankRoutes(r: Router): void {
  /**
   * Import d'un relevé camt.053 (corps = XML brut).
   *   POST /api/bank/import?reconcile_from=YYYY-MM-DD&account_id=N
   */
  r.post('/api/bank/import', async (ctx) => {
    const q = ctx.url.searchParams;
    const reconcileFrom = String(coerceField('reconcile_from', { type: 'date' }, q.get('reconcile_from') ?? `${todayLocal().slice(0, 7)}-01`));
    const accountId = q.get('account_id') ? parseId(q.get('account_id')!) : undefined;
    const raw = await readRaw(ctx.req, MAX_STATEMENT);
    let xml: string;
    try {
      xml = new TextDecoder('utf-8', { fatal: true }).decode(raw).replace(/^\uFEFF/, '');
    } catch {
      throw badRequest('Le relevé doit être un fichier XML encodé en UTF-8');
    }
    if (!xml.trimStart().startsWith('<')) throw badRequest('Fichier XML attendu (export camt.053)');
    const result = importCamt(ctx.db, xml, { reconcileFrom, accountId });
    audit(ctx.db, {
      userId: ctx.auth!.userId, action: 'bank_import', entity: 'import_batch', entityId: result.statements[0]?.batch_id,
      details: { format: result.format, reconcile_from: reconcileFrom, statements: result.statements.map((s) => ({ inserted: s.inserted, duplicates: s.duplicates, balance_ok: s.balance_ok })), reconcile: result.reconcile },
      ip: ctx.ip,
    });
    return result;
  }, { rateLimit: 'upload' });

  r.get('/api/bank/imports', (ctx) =>
    ctx.db.prepare(
      `SELECT b.*, a.name AS account_name FROM import_batches b JOIN accounts a ON a.id = b.account_id ORDER BY b.id DESC LIMIT 50`,
    ).all());

  r.post('/api/bank/reconcile', (ctx) => {
    const res = autoReconcile(ctx.db);
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'reconcile', details: res, ip: ctx.ip });
    return res;
  });

  /**
   * Comptabilise un mouvement après précision de l'utilisateur.
   * { account_id, envelope_id?, memo?, remember?, needs_receipt? }  ou  { splits: [{account_id, envelope_id?, amount_cents, memo?}], ... }
   */
  r.post('/api/bank-transactions/:id/book', async (ctx) => {
    const id = parseId(ctx.params.id);
    const body = (await ctx.body()) as Record<string, unknown>;
    const { splits: rawSplits, ...rest } = body;
    const b = validate({
      account_id: { type: 'ref', table: 'accounts' },
      envelope_id: { type: 'ref', table: 'envelopes', nullable: true },
      memo: { type: 'string', max: 200, nullable: true },
      description: { type: 'string', max: 300 },
      remember: { type: 'bool' },
      needs_receipt: { type: 'bool' },
    }, rest, 'update');
    const t = ctx.db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(id) as
      { amount_cents: number; roundup_cents: number | null; counterparty: string | null; description: string | null } | undefined;
    if (!t) throw notFound('Mouvement introuvable');

    let splits: Split[];
    if (rawSplits !== undefined) {
      if (!Array.isArray(rawSplits) || !rawSplits.length || rawSplits.length > 20) throw badRequest('splits : 1 à 20 lignes');
      splits = rawSplits.map((s, i) => {
        const v = validate({
          account_id: { type: 'ref', table: 'accounts', required: true },
          envelope_id: { type: 'ref', table: 'envelopes', nullable: true },
          amount_cents: { type: 'cents', min: 1, max: 1_000_000_000, required: true },
          memo: { type: 'string', max: 200, nullable: true },
        }, s, 'create');
        if (!v) throw badRequest(`Ligne ${i + 1} invalide`);
        return v as unknown as Split;
      });
    } else {
      if (!b.account_id) throw badRequest('account_id (ou splits) obligatoire');
      splits = [{ account_id: b.account_id as number, envelope_id: (b.envelope_id as number | null) ?? null, amount_cents: Math.abs(t.amount_cents) - (t.amount_cents < 0 ? t.roundup_cents ?? 0 : 0), memo: (b.memo as string | null) ?? null }];
    }
    const types = ctx.db.prepare(`SELECT id, type FROM accounts WHERE id IN (${splits.map(() => '?').join(',')})`).all(...splits.map((s) => s.account_id)) as { id: number; type: string }[];
    if (types.length !== new Set(splits.map((s) => s.account_id)).size) throw badRequest('Compte inconnu');

    const desc = (b.description as string | undefined) ?? (t.counterparty ?? t.description ?? 'Mouvement bancaire');
    const entryId = tx(ctx.db, () => {
      const eid = bookTransaction(ctx.db, id, splits, desc, { source: 'bank' });
      if (b.remember !== 0 && splits.length === 1) {
        learnRule(ctx.db, t.counterparty, splits[0]!.account_id, splits[0]!.envelope_id ?? null, b.needs_receipt === undefined ? undefined : b.needs_receipt === 1);
      }
      return eid;
    });
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'book', entity: 'bank_transaction', entityId: id, details: { entry_id: entryId, splits }, ip: ctx.ip });
    return { ok: true, entry_id: entryId };
  });

  /** Annule le rapprochement d'un mouvement (contre-passation à la date de l'écriture). { dry_run? } */
  r.post('/api/bank-transactions/:id/unbook', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = unbookTransaction(ctx.db, id, { dryRun: b.dry_run === true });
    if (!res.dry_run) audit(ctx.db, { userId: ctx.auth!.userId, action: 'unbook', entity: 'bank_transaction', entityId: id, details: { reversed_entry_id: (res.undone as { entry_id: number }).entry_id }, ip: ctx.ip });
    return res;
  });

  /** Virements internes comptabilisés deux fois (une écriture par jambe). */
  r.get('/api/bank/transfer-duplicates', (ctx) => ({ items: duplicateTransfers(ctx.db) }));

  /** Fusionne un virement en double : écriture de cette jambe contre-passée, jambe rattachée à l'écriture de l'autre. { dry_run? } */
  r.post('/api/bank-transactions/:id/merge-transfer', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = mergeTransferLeg(ctx.db, id, { dryRun: b.dry_run === true });
    if (!res.dry_run) audit(ctx.db, { userId: ctx.auth!.userId, action: 'merge_transfer', entity: 'bank_transaction', entityId: id, details: { reversed_entry_id: (res.reversed as { entry_id: number }).entry_id, kept_entry_id: (res.kept as { entry_id: number }).entry_id, mirror: res.mirror_transaction_id }, ip: ctx.ip });
    return res;
  });

  /** Rattache un crédit d'arrondi à son achat. { purchase_id?, dry_run? } */
  r.post('/api/bank-transactions/:id/link-roundup', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const purchaseId = b.purchase_id === undefined || b.purchase_id === null ? undefined : parseId(String(b.purchase_id));
    const res = linkRoundupTo(ctx.db, id, purchaseId, { dryRun: b.dry_run === true });
    if (!res.dry_run) audit(ctx.db, { userId: ctx.auth!.userId, action: 'link_roundup', entity: 'bank_transaction', entityId: id, details: { purchase_id: (res.purchase as { id: number }).id, after: res.after }, ip: ctx.ip });
    return res;
  });

  r.get('/api/bank/rules', (ctx) =>
    ctx.db.prepare(
      `SELECT r.*, a.code AS account_code, a.name AS account_name, e.name AS envelope_name
       FROM counterparty_rules r JOIN accounts a ON a.id = r.account_id LEFT JOIN envelopes e ON e.id = r.envelope_id
       ORDER BY r.uses DESC, r.pattern`,
    ).all());

  r.patch('/api/bank/rules/:id', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = validate({
      account_id: { type: 'ref', table: 'accounts' },
      envelope_id: { type: 'ref', table: 'envelopes', nullable: true },
      needs_receipt: { type: 'bool' },
    }, await ctx.body(), 'update');
    const cols = Object.keys(b);
    if (!cols.length) throw badRequest('Rien à modifier');
    const res = ctx.db.prepare(`UPDATE counterparty_rules SET ${cols.map((c) => `"${c}" = ?`).join(', ')} WHERE id = ?`)
      .run(...(Object.values(b) as (number | null)[]), id);
    if (!Number(res.changes)) throw notFound();
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'update', entity: 'counterparty_rule', entityId: id, details: b, ip: ctx.ip });
    return { ok: true };
  });

  r.delete('/api/bank/rules/:id', (ctx) => {
    const id = parseId(ctx.params.id);
    const res = ctx.db.prepare('DELETE FROM counterparty_rules WHERE id = ?').run(id);
    if (!Number(res.changes)) throw notFound();
    audit(ctx.db, { userId: ctx.auth!.userId, action: 'delete', entity: 'counterparty_rule', entityId: id, ip: ctx.ip });
    return { ok: true };
  });
}

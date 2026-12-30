import type { Router, Ctx } from '../http/core.ts';
import { badRequest, conflict, notFound } from '../http/core.ts';
import { tx, type Row } from '../db/index.ts';
import { audit } from '../audit.ts';
import { parseId, getRow } from '../resources/crud.ts';
import { bankTransactions } from '../resources/definitions.ts';
import { coerceField } from '../resources/validate.ts';
import { createEntry, updateDraft, postEntry, reverseEntry, deleteDraft, getEntry, balances, signedBalance } from './ledger.ts';
import { envelopeSummary, envelopeMovements } from './envelopes.ts';
import { manualEntry, valuation, reverseManual } from './manual.ts';
import { postCardStatement, cancelCardStatement } from './card.ts';
import { allocationOf, reallocate, canReallocate } from './reallocate.ts';
import { listWallets, walletSummary, walletMovements, walletDebit, walletUndo, walletAdjust } from './wallet.ts';
import { todayLocal, monthOf, addDays } from '../util/dates.ts';
import { bookJoker, isJokerEntry } from '../bank/reconcile.ts';
import { unbookTransaction } from '../bank/roundup.ts';

function optDate(ctx: Ctx, name: string): string | undefined {
  const v = ctx.url.searchParams.get(name);
  return v ? String(coerceField(name, { type: 'date' }, v)) : undefined;
}

function log(ctx: Ctx, action: string, entity: string, id: number | bigint, details?: unknown) {
  audit(ctx.db, { userId: ctx.auth?.userId, action, entity, entityId: id, details, ip: ctx.ip });
}

export function registerFinanceRoutes(r: Router): void {
  // ------------------------- Grand journal -------------------------
  r.get('/api/journal', (ctx) => {
    const from = optDate(ctx, 'from');
    const to = optDate(ctx, 'to');
    const status = ctx.url.searchParams.get('status');
    if (status && !['draft', 'posted'].includes(status)) throw badRequest('status invalide');
    const accountId = ctx.url.searchParams.get('account_id');
    const limit = Math.min(Number(ctx.url.searchParams.get('limit') ?? 200) || 200, 1000);
    const offset = Math.max(Number(ctx.url.searchParams.get('offset') ?? 0) || 0, 0);
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (from) { where.push('entry_date >= ?'); args.push(from); }
    if (to) { where.push('entry_date <= ?'); args.push(to); }
    if (status) { where.push('status = ?'); args.push(status); }
    if (accountId) { where.push('id IN (SELECT entry_id FROM journal_lines WHERE account_id = ?)'); args.push(parseId(accountId)); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((ctx.db.prepare(`SELECT COUNT(*) n FROM journal_entries ${w}`).get(...args) as { n: number }).n);
    const ids = ctx.db
      .prepare(`SELECT id FROM journal_entries ${w} ORDER BY entry_date DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as { id: number }[];
    return { items: ids.map((x) => { const e = getEntry(ctx.db, Number(x.id)); return { ...e, correctable: canReallocate(ctx.db, e) }; }), total };
  });

  r.get('/api/journal/:id', (ctx) => getEntry(ctx.db, parseId(ctx.params.id)));

  r.post('/api/journal', async (ctx) => {
    const e = createEntry(ctx.db, await ctx.body());
    log(ctx, 'create', 'journal_entry', e.id as number, { description: e.description, status: e.status });
    ctx.res.statusCode = 201;
    return e;
  });

  r.patch('/api/journal/:id', async (ctx) => {
    const id = parseId(ctx.params.id);
    const e = updateDraft(ctx.db, id, await ctx.body());
    log(ctx, 'update', 'journal_entry', id);
    return e;
  });

  r.post('/api/journal/:id/post', (ctx) => {
    const id = parseId(ctx.params.id);
    const e = postEntry(ctx.db, id);
    log(ctx, 'post', 'journal_entry', id);
    return e;
  });

  r.post('/api/journal/:id/reverse', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = (await ctx.body()) as Record<string, unknown>;
    const date = b.date === undefined ? todayLocal() : String(coerceField('date', { type: 'date' }, b.date));
    const e = reverseEntry(ctx.db, id, date);
    log(ctx, 'reverse', 'journal_entry', id, { reversal_id: e.id });
    return e;
  });

  // ---------------- Correction de ventilation (rapprochement, ticket, relevé de carte) ----------------
  r.get('/api/journal/:id/allocation', (ctx) => allocationOf(ctx.db, parseId(ctx.params.id)));

  r.post('/api/journal/:id/reallocate', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = reallocate(ctx.db, id, b, { dryRun: b.dry_run === true });
    if (!res.dry_run) {
      ctx.res.statusCode = 201;
      log(ctx, 'reallocate', 'journal_entry', id, {
        correction_entry_id: (res.correction_entry as { id: number }).id, reason: res.reason, before: res.before, after: res.after,
      });
    }
    return res;
  });

  r.delete('/api/journal/:id', (ctx) => {
    const id = parseId(ctx.params.id);
    const e = deleteDraft(ctx.db, id);
    log(ctx, 'delete', 'journal_entry', id, e);
    return { ok: true };
  });

  // ---------------- Porte-monnaie prépayé (badge repas) ----------------
  r.get('/api/wallets', (ctx) => ({ items: listWallets(ctx.db) }));
  r.get('/api/wallets/:id', (ctx) => walletSummary(ctx.db, parseId(ctx.params.id)));
  r.get('/api/wallets/:id/movements', (ctx) =>
    walletMovements(ctx.db, parseId(ctx.params.id), Number(ctx.url.searchParams.get('limit') ?? 100) || 100));

  r.post('/api/wallets/:id/debits', async (ctx) => {
    const id = parseId(ctx.params.id);
    const { dry_run, ...b } = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = walletDebit(ctx.db, id, b, { dryRun: dry_run === true });
    if (!res.dry_run) {
      ctx.res.statusCode = 201;
      log(ctx, 'wallet_debit', 'wallet', id, { entry_id: (res.entry as { id: number }).id, label: res.label, amount_cents: res.amount_cents });
    }
    return res;
  });

  r.post('/api/wallets/:id/undo', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = walletUndo(ctx.db, id, { dryRun: b.dry_run === true });
    if (!res.dry_run) log(ctx, 'wallet_undo', 'wallet', id, { undone: res.undone, reversal_id: (res.reversal as { id: number }).id });
    return res;
  });

  r.post('/api/wallets/:id/adjust', async (ctx) => {
    const id = parseId(ctx.params.id);
    const { dry_run, ...b } = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = walletAdjust(ctx.db, id, b, { dryRun: dry_run === true });
    if (!res.dry_run && !res.unchanged) {
      log(ctx, res.kind === 'opening' ? 'wallet_open' : 'wallet_adjust', 'wallet', id, {
        ticket_balance_cents: res.ticket_balance_cents, difference_cents: res.difference_cents, entry_id: (res.entry as { id?: number } | null)?.id ?? null,
      });
    }
    return res;
  });

  // ---------------- Écritures hors banque (titres, reprises) : utilisées par le MCP ----------------
  // dry_run : aperçu sans écriture (le MCP le montre à l'utilisateur avant de confirmer)
  const flags = (b: Record<string, unknown>) => ({ dryRun: b.dry_run === true, allowDuplicate: b.allow_duplicate === true });
  const strip = (b: Record<string, unknown>) => { const { dry_run: _d, allow_duplicate: _a, ...rest } = b; return rest; };

  r.post('/api/finance/manual-entries', async (ctx) => {
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = manualEntry(ctx.db, strip(b), flags(b));
    if (!res.dry_run) {
      const e = res.entry as unknown as { id: number; description: string };
      log(ctx, 'create', 'journal_entry', e.id, { description: e.description, manual: true });
      ctx.res.statusCode = 201;
    }
    return res;
  });

  r.post('/api/finance/valuations', async (ctx) => {
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = valuation(ctx.db, strip(b), flags(b));
    if (!res.dry_run && res.entry) {
      const e = res.entry as unknown as { id: number };
      log(ctx, 'valuation', 'journal_entry', e.id, { account: res.account, as_of: res.as_of, value_cents: res.value_cents, difference_cents: res.difference_cents });
      ctx.res.statusCode = 201;
    }
    return res;
  });

  r.post('/api/finance/manual-entries/:id/reverse', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const date = b.date === undefined ? todayLocal() : String(coerceField('date', { type: 'date' }, b.date));
    const res = reverseManual(ctx.db, id, date, flags(b));
    if (!res.dry_run) log(ctx, 'reverse', 'journal_entry', id, { reversal_id: (res.entry as unknown as { id: number }).id });
    return res;
  });

  // ---------------- Relevés de carte de crédit ----------------
  r.post('/api/finance/card-statements', async (ctx) => {
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const res = postCardStatement(ctx.db, strip(b), flags(b));
    if (!res.dry_run) {
      log(ctx, 'create', 'card_statement', Number(res.statement_id), { statement_date: res.statement_date, mode: res.mode, total_cents: (res.control as { total_cents: number }).total_cents });
      ctx.res.statusCode = 201;
    }
    return res;
  });

  r.post('/api/finance/card-statements/:id/cancel', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = ((await ctx.body()) ?? {}) as Record<string, unknown>;
    const date = b.date === undefined ? undefined : String(coerceField('date', { type: 'date' }, b.date));
    const res = cancelCardStatement(ctx.db, id, date, flags(b));
    if (!res.dry_run) log(ctx, 'cancel', 'card_statement', id, { date });
    return res;
  });

  // ------------------------- Soldes & grand livre -------------------------
  r.get('/api/finance/balances', (ctx) => balances(ctx.db, optDate(ctx, 'to')));

  r.get('/api/finance/ledger/:accountId', (ctx) => {
    const accountId = parseId(ctx.params.accountId);
    const account = ctx.db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as Row | undefined;
    if (!account) throw badRequest('Compte inconnu');
    const from = optDate(ctx, 'from') ?? '0000-01-01';
    const to = optDate(ctx, 'to') ?? '9999-12-31';
    const opening = ctx.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_cents),0) d, COALESCE(SUM(l.credit_cents),0) c FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = ? AND e.status = 'posted' AND e.entry_date < ?`,
      )
      .get(accountId, from) as { d: number; c: number };
    let running = signedBalance(String(account.type), Number(opening.d), Number(opening.c));
    const openingBalance = running;
    const lines = (ctx.db
      .prepare(
        `SELECT l.id, l.entry_id, e.entry_date, e.description, e.reference, l.debit_cents, l.credit_cents, l.memo
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
         WHERE l.account_id = ? AND e.status = 'posted' AND e.entry_date >= ? AND e.entry_date <= ?
         ORDER BY e.entry_date, e.id, l.id`,
      )
      .all(accountId, from, to) as Row[]).map((l) => {
      running += signedBalance(String(account.type), Number(l.debit_cents), Number(l.credit_cents));
      return { ...l, balance_cents: running };
    });
    return { account, opening_balance_cents: openingBalance, closing_balance_cents: running, lines };
  });

  // ------------------------- Enveloppes -------------------------
  r.get('/api/finance/envelopes', (ctx) => {
    const m = ctx.url.searchParams.get('month') ?? monthOf(todayLocal());
    return envelopeSummary(ctx.db, String(coerceField('month', { type: 'month' }, m)), ctx.config.jokersPerMonth);
  });

  /** Détail d'une enveloppe : dépenses du mois (date, libellé, montant) et versements pour l'épargne. */
  r.get('/api/finance/envelopes/:id/movements', (ctx) => {
    const id = parseId(ctx.params.id);
    const env = ctx.db.prepare('SELECT id, name, kind FROM envelopes WHERE id = ?').get(id) as { id: number; name: string; kind: string } | undefined;
    if (!env) throw notFound('Enveloppe introuvable');
    const month = String(coerceField('month', { type: 'month' }, ctx.url.searchParams.get('month') ?? monthOf(todayLocal())));
    const items = envelopeMovements(ctx.db, id, month);
    return {
      envelope: env, month, items,
      total_spent_cents: items.filter((i) => i.type === 'expense').reduce((s, i) => s + i.amount_cents, 0),
      total_contributed_cents: items.filter((i) => i.type === 'contribution').reduce((s, i) => s + i.amount_cents, 0),
    };
  });

  // ------------------------- Jokers (max N / mois) -------------------------
  r.post('/api/bank-transactions/:id/joker', async (ctx) => {
    const id = parseId(ctx.params.id);
    const b = (await ctx.body()) as Record<string, unknown>;
    const note = b.note === undefined ? null : String(coerceField('note', { type: 'string', max: 500 }, b.note));
    return tx(ctx.db, () => {
      const t = getRow(ctx, bankTransactions, id);
      if (Number(t.amount_cents) >= 0) throw badRequest('Un joker ne s’applique qu’à une dépense (débit)');
      if (t.status === 'joker') throw conflict('Déjà en joker');
      const month = monthOf(String(t.booked_on));
      const used = Number(
        (ctx.db.prepare("SELECT COUNT(*) n FROM bank_transactions WHERE status = 'joker' AND joker_month = ?").get(month) as { n: number }).n,
      );
      if (used >= ctx.config.jokersPerMonth) {
        throw conflict(`Quota de jokers atteint pour ${month} (${used}/${ctx.config.jokersPerMonth}). Justifiez la dépense.`);
      }
      ctx.db.prepare("UPDATE bank_transactions SET status = 'joker', joker_month = ?, note = COALESCE(?, note) WHERE id = ?").run(month, note, id);
      // Le joker passe l'écriture bancaire : dépense sans enveloppe, arrondi épargné compris (sinon la banque serait surévaluée)
      const entryId = bookJoker(ctx.db, id);
      log(ctx, 'joker', 'bank_transaction', id, { month, used: used + 1, entry_id: entryId ?? t.entry_id });
      return { ...getRow(ctx, bankTransactions, id), jokers: { used: used + 1, limit: ctx.config.jokersPerMonth } };
    });
  });

  r.delete('/api/bank-transactions/:id/joker', (ctx) => {
    const id = parseId(ctx.params.id);
    return tx(ctx.db, () => {
      const t = getRow(ctx, bankTransactions, id);
      if (t.status !== 'joker') throw conflict('Cette transaction n’est pas en joker');
      // L'écriture passée par le joker est contre-passée (à sa date) : la dépense redevient à préciser.
      // Une comptabilisation faite par l'utilisateur avant le joker est conservée.
      const own = t.entry_id ? isJokerEntry(ctx.db, Number(t.entry_id)) : false;
      if (own) unbookTransaction(ctx.db, id);
      ctx.db.prepare("UPDATE bank_transactions SET status = ?, joker_month = NULL WHERE id = ?").run(t.entry_id && !own ? 'matched' : 'needs_info', id);
      log(ctx, 'joker_removed', 'bank_transaction', id);
      return getRow(ctx, bankTransactions, id);
    });
  });

  // ------------------------- Tableau de bord -------------------------
  r.get('/api/dashboard', (ctx) => {
    const today = todayLocal();
    const in7 = addDays(today, 7);
    const in30 = addDays(today, 30);
    const db = ctx.db;
    const count = (sql: string, ...a: (string | number)[]) => Number((db.prepare(sql).get(...a) as { n: number }).n);
    const env = envelopeSummary(db, monthOf(today), ctx.config.jokersPerMonth);
    return {
      today,
      tasks: {
        overdue: db.prepare("SELECT * FROM tasks WHERE status IN ('todo','in_progress') AND due_on < ? ORDER BY due_on LIMIT 20").all(today),
        upcoming: db.prepare("SELECT * FROM tasks WHERE status IN ('todo','in_progress') AND due_on >= ? AND due_on <= ? ORDER BY due_on, priority LIMIT 20").all(today, in7),
        open_count: count("SELECT COUNT(*) n FROM tasks WHERE status IN ('todo','in_progress')"),
      },
      documents_inbox: count("SELECT COUNT(*) n FROM documents WHERE status = 'inbox'"),
      questions_open: db.prepare("SELECT * FROM questions WHERE status = 'open' ORDER BY created_at LIMIT 20").all(),
      bank: {
        to_process: count("SELECT COUNT(*) n FROM bank_transactions WHERE status IN ('unmatched','needs_receipt','needs_info')"),
        needs_receipt: count("SELECT COUNT(*) n FROM bank_transactions WHERE status = 'needs_receipt'"),
        needs_info: count("SELECT COUNT(*) n FROM bank_transactions WHERE status = 'needs_info'"),
      },
      payments_next_30d: db.prepare("SELECT * FROM planned_payments WHERE status = 'planned' AND due_on <= ? ORDER BY due_on").all(in30),
      jokers: env.jokers,
      finance: env.totals,
      // Budgets dépassés ou proches du plafond (≥ 90 %, ou dépassement prévu avec les paiements planifiés)
      envelopes_watch: env.envelopes.filter((e) => e.mode === 'budget' && e.state !== 'ok')
        .sort((a, b) => (b.state === 'over' ? 1 : 0) - (a.state === 'over' ? 1 : 0) || (b.usage ?? 0) - (a.usage ?? 0))
        .map((e) => ({ id: e.id, name: e.name, state: e.state, budget_cents: e.budget_month_cents, spent_cents: e.spent_month_cents, projected_cents: e.projected_month_cents })),
      // Épargne et réserves approvisionnées à la main : apport prévu du mois pas encore fait
      envelopes_to_fund: env.envelopes.filter((e) => e.to_fund_cents > 0).map((e) => ({ id: e.id, name: e.name, to_fund_cents: e.to_fund_cents })),
    };
  });
}

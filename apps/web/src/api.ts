// Client API + types. fetch natif, cookies same-origin, en-tête anti-CSRF sur les écritures.

export class ApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

type Handlers = {
  onUnauthorized: () => void;
  reauth: () => Promise<boolean>;
};
const handlers: Handlers = { onUnauthorized: () => {}, reauth: async () => false };
export function setApiHandlers(h: Partial<Handlers>): void {
  Object.assign(handlers, h);
}

// Ces routes gèrent elles-mêmes leurs 401 (écran de connexion)
const SELF_HANDLED = ['/api/auth/login', '/api/auth/mfa', '/api/auth/passkeys/login/', '/api/auth/me', '/api/auth/logout'];

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

async function request<T>(method: Method, path: string, body?: unknown, retried = false): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const init: RequestInit = { method, credentials: 'same-origin', headers };
  if (method !== 'GET') {
    headers['X-TDApp-CSRF'] = '1';
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, 'network', 'Serveur injoignable. Vérifiez votre connexion.');
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (res.ok) return data as T;

  const err = (data ?? {}) as { error?: string; message?: string; details?: unknown };
  const apiErr = new ApiError(res.status, err.error ?? 'error', err.message ?? `Erreur ${res.status}`, err.details);

  if (res.status === 401 && !SELF_HANDLED.some((p) => path.startsWith(p))) handlers.onUnauthorized();
  if (res.status === 403 && apiErr.code === 'reauth_required' && !retried) {
    if (await handlers.reauth()) return request<T>(method, path, body, true);
  }
  throw apiErr;
}

/** Envoi d'un fichier brut (photo, PDF). Le serveur vérifie le type réel. */
async function uploadFile<T>(path: string, file: Blob, params: Params = {}, retried = false): Promise<T> {
  const name = file instanceof File ? file.name : undefined;
  const url = path + qs({ ...params, filename: name });
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST', credentials: 'same-origin', body: file,
      headers: { 'X-TDApp-CSRF': '1', 'Content-Type': 'application/octet-stream', Accept: 'application/json' },
    });
  } catch {
    throw new ApiError(0, 'network', 'Serveur injoignable. Vérifiez votre connexion.');
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string; details?: unknown };
  if (res.ok) return data as T;
  if (res.status === 401) handlers.onUnauthorized();
  if (res.status === 403 && data.error === 'reauth_required' && !retried && (await handlers.reauth())) return uploadFile<T>(path, file, params, true);
  throw new ApiError(res.status, data.error ?? 'error', data.message ?? `Erreur ${res.status}`, data.details);
}

export const api = {
  upload: uploadFile,
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
};

export type Params = Record<string, string | number | boolean | null | undefined>;
export function qs(params: Params = {}): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    u.set(k, String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}

// ---------------------------------------------------------------- Types
export interface Me {
  authenticated: boolean;
  next?: string;
  user?: { id: number; username: string; displayName: string | null };
  authMethod?: string;
  recoveryCodesRemaining?: number;
  settings?: { currency: string; jokersPerMonth: number };
}
export interface Page<T> { items: T[]; total: number }

export interface Task {
  id: number; title: string; description: string | null;
  category: string;
  status: 'todo' | 'in_progress' | 'done' | 'cancelled';
  priority: number; due_on: string | null; remind_at: string | null; estimate_minutes: number | null;
  project_id: number | null; parent_id: number | null; document_id: number | null;
  position: number; recurrence: string | null; completed_at: string | null;
}
export interface TaskCategory {
  id: number; key: string; label: string; color: string | null; position: number; builtin: number; archived: number;
}
export interface Project {
  id: number; title: string; kind: 'rangement' | 'admin' | 'autre'; area: string | null;
  description: string | null; status: 'active' | 'paused' | 'done' | 'archived';
}
export interface Doc {
  id: number; kind: string; title: string; issuer: string | null; received_on: string | null;
  due_on: string | null; amount_cents: number | null; currency: string; reference: string | null;
  status: 'inbox' | 'todo' | 'done' | 'archived'; notes: string | null; file_id: number | null;
}
export interface Availability {
  id: number; label: string | null; weekday: number | null; on_date: string | null; until_on: string | null;
  start_time: string; end_time: string; kind: 'available' | 'unavailable';
}
export interface Account {
  id: number; code: string; name: string; type: AccountType; is_bank: number; iban: string | null;
  currency: string; archived: number;
}
export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export interface Balance extends Account { debit_cents: number; credit_cents: number; balance_cents: number }
export interface Envelope {
  id: number; name: string; kind: 'spending' | 'bill' | 'reserve' | 'savings'; monthly_cents: number;
  target_cents: number | null; expense_account_id: number | null; color: string | null; position: number; archived: number;
}
export interface PlannedPayment {
  id: number; title: string; envelope_id: number | null; account_id: number | null; amount_cents: number;
  due_on: string; recurrence: string | null; document_id: number | null; status: 'planned' | 'paid' | 'cancelled';
}
export interface EnvelopeStatus {
  id: number; name: string; kind: Envelope['kind']; color: string | null;
  /** budget : plafond mensuel sans report ; saving : approvisionnée à la main, solde reporté */
  mode: 'budget' | 'saving'; monthly_cents: number; target_cents: number | null;
  budget_month_cents: number; spent_month_cents: number; available_cents: number;
  upcoming_cents: number; upcoming: { id: number; title: string; amount_cents: number; due_on: string; recurrence: string | null }[];
  projected_month_cents: number; usage: number | null; state: 'ok' | 'warn' | 'over'; progress: number | null;
  /** saving : apport prévu du mois encore à faire */
  to_fund_cents: number;
}
export interface EnvelopeMovement {
  entry_id: number; date: string; label: string; account: string; type: 'expense' | 'contribution'; amount_cents: number;
}
export interface EnvelopeMovements {
  envelope: { id: number; name: string; kind: string }; month: string; items: EnvelopeMovement[];
  total_spent_cents: number; total_contributed_cents: number;
}
export interface Holding { account_id: number; code: string; name: string; group: 'bank' | 'other' | 'liability'; balance_cents: number }
export interface Jokers { used: number; limit: number }
export interface EnvelopeSummary {
  month: string; envelopes: EnvelopeStatus[]; jokers: Jokers;
  totals: {
    bank_balance_cents: number; budget_month_cents: number; budget_spent_month_cents: number; remaining_month_cents: number;
    reserves_cents: number; free_cents: number; over_budget_count: number; to_fund_cents: number;
    /** Actifs hors banque (titres, impôt anticipé…), dettes, patrimoine net = actifs − dettes */
    other_assets_cents: number; liabilities_cents: number; net_worth_cents: number;
    /** Avoirs et dettes par compte (soldes non nuls) */
    holdings: Holding[];
    spent_month_cents: number; unassigned_spent_month_cents: number;
  };
}
export interface JournalLine {
  id: number; entry_id: number; account_id: number; debit_cents: number; credit_cents: number;
  envelope_id: number | null; memo: string | null; account_code: string; account_name: string; envelope_name: string | null;
}
export interface JournalEntry {
  id: number; entry_date: string; description: string; reference: string | null; status: 'draft' | 'posted';
  source: string; reverses_id: number | null; lines: JournalLine[];
  /** Correction de ventilation : écriture d'origine corrigée ; nombre de corrections ; corrigeable (rapprochement, ticket, carte) */
  corrects_id?: number | null; correction_count?: number; correctable?: boolean;
}
export interface AllocationLine {
  account_id: number; account_code: string; account_name: string; account_type: string;
  envelope_id: number | null; envelope_name: string | null; amount_cents: number; memo: string | null;
}
export interface EntryCorrection {
  id: number; correction_entry_id: number; reason: string | null; channel: string; created_at: string;
  reversed_by: number | null; before: AllocationLine[]; after: AllocationLine[];
}
export interface EntryAllocation {
  entry_id: number; entry_date: string; description: string; reference: string | null; source: string;
  correctable: boolean; not_correctable_reason?: string;
  bank_transaction: { id: number; booked_on: string; amount_cents: number; counterparty: string | null } | null;
  side: 'debit' | 'credit' | null;
  fixed_lines: { account_code: string; account_name: string; debit_cents: number; credit_cents: number; memo: string | null }[];
  allocation: AllocationLine[]; total_cents: number; corrections: EntryCorrection[];
}
export interface ReallocationResult {
  dry_run: boolean; entry_id: number; total_cents: number; reason: string | null; note: string;
  correction_entry: { id?: number; entry_date: string; description: string; lines: { account_code: string; account_name: string; envelope_name: string | null; debit_cents: number; credit_cents: number; memo: string | null }[] };
}
export type BtxStatus = 'unmatched' | 'matched' | 'needs_receipt' | 'needs_info' | 'joker' | 'ignored';
export interface BankTx {
  id: number; account_id: number; booked_on: string; amount_cents: number; counterparty: string | null;
  description: string | null; status: BtxStatus; note: string | null; joker_month: string | null; entry_id: number | null;
  value_on?: string | null; payment_method?: string | null; counterparty_iban?: string | null; reference?: string | null;
  purchased_at?: string | null; details?: { amount_cents: number; counterparty: string | null; reference: string | null }[] | null;
  suggestion?: { account_id: number; envelope_id: number | null; source: string; uses?: number } | null;
  /** Épargne par arrondi : sur l'achat, montant parti en épargne ; sur la ligne d'arrondi, l'achat d'origine */
  roundup_cents?: number | null; roundup_of?: number | null;
}
export interface ImportResult {
  format: string;
  statements: { iban: string | null; account_name: string; period_from: string | null; period_to: string | null; entries: number; inserted: number;
    duplicates: number; history: number; balance_ok: boolean; opening: { cents: number; on: string } | null; closing: { cents: number; on: string } | null;
    opening_entry_id: number | null }[];
  reconcile: ReconcileResult;
}
export interface ReconcileResult {
  examined: number; booked: { payments: number; receipts: number; transfers: number; cash: number; fees: number; jokers?: number };
  needs_receipt: number; needs_info: number; questions_created: number;
  roundups?: { linked: number; rebooked: number; questions: number };
}
export interface Receipt {
  id: number; merchant: string; purchased_on: string; total_cents: number; currency: string;
  payment_method: string | null; bank_tx_id: number | null; document_id: number | null; notes: string | null;
}
export interface ReceiptItem {
  id: number; receipt_id: number; label: string; quantity: number; total_cents: number; envelope_id: number | null; category: string | null;
}
export interface Question {
  id: number; entity: string; entity_id: number; question: string; answer: string | null;
  status: 'open' | 'answered' | 'dismissed'; created_at: string;
}
export interface Dashboard {
  today: string;
  tasks: { overdue: Task[]; upcoming: Task[]; open_count: number };
  documents_inbox: number;
  questions_open: Question[];
  bank: { to_process: number; needs_receipt: number; needs_info: number };
  payments_next_30d: PlannedPayment[];
  jokers: Jokers;
  finance: EnvelopeSummary['totals'];
  envelopes_watch: { id: number; name: string; state: 'warn' | 'over'; budget_cents: number; spent_cents: number; projected_cents: number }[];
  envelopes_to_fund: { id: number; name: string; to_fund_cents: number }[];
}
export interface SessionInfo {
  id: number; auth_method: string; created_at: string; last_seen_at: string; ip: string | null; user_agent: string | null; current: boolean;
}
export interface Passkey { id: number; name: string; created_at: string; last_used_at: string | null }
export interface AuditRow {
  id: number; ts: string; action: string; entity: string | null; entity_id: number | null; details: unknown; ip: string | null; channel: string;
}

export interface ScheduleBlock {
  id: number; task_id: number; start_at: string; end_at: string; locked: number; title: string; status: Task['status'];
  category: Task['category']; estimate_minutes: number | null; project_id: number | null; project_title: string | null; area: string | null;
}
export interface PlanResult {
  blocks: { task_id: number; title: string; start_at: string; end_at: string; part: number; parts: number }[];
  unscheduled: { task_id: number; title: string; remaining_minutes: number; reason: string }[];
  free_minutes_left: number;
}
export interface Notification { id: number; title: string; body: string | null; url: string | null; created_at: string; read_at: string | null }
export interface ApiToken { id: number; name: string; scope: string; created_at: string; last_used_at: string | null; expires_at: string | null }
export interface PushSub { id: number; label: string | null; service: string; created_at: string; failures: number; last_error: string | null }

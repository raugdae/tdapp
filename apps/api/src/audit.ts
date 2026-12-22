import { AsyncLocalStorage } from 'node:async_hooks';
import type { DB } from './db/index.ts';

/** Canal courant (ex. 'mcp' quand Claude agit via le connecteur) : propagé sans modifier chaque appel d'audit. */
export const auditChannel = new AsyncLocalStorage<AuditEvent['channel']>();

export interface AuditEvent {
  userId?: number | null;
  action: string;
  entity?: string;
  entityId?: number | bigint | null;
  details?: unknown;
  ip?: string;
  channel?: 'web' | 'mcp' | 'cli' | 'shortcut';
}

const SENSITIVE = /password|secret|token|code_hash|public_key/i;

function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = SENSITIVE.test(k) ? '[redacted]' : redact(val);
    return out;
  }
  return v;
}

export function audit(db: DB, e: AuditEvent): void {
  db.prepare(
    'INSERT INTO audit_log (user_id, action, entity, entity_id, details, ip, channel) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    e.userId ?? null,
    e.action,
    e.entity ?? null,
    e.entityId === undefined || e.entityId === null ? null : Number(e.entityId),
    e.details === undefined ? null : JSON.stringify(redact(e.details)),
    e.ip ?? null,
    e.channel ?? auditChannel.getStore() ?? 'web',
  );
}

import type { Router, Ctx } from '../http/core.ts';
import { badRequest, notFound } from '../http/core.ts';
import type { Row } from '../db/index.ts';
import { nowIso, tx } from '../db/index.ts';
import { audit } from '../audit.ts';
import { validate, coerceField, type Shape, type FieldSpec } from './validate.ts';

export interface ResourceDef {
  /** Segment d'URL : /api/<path> */
  path: string;
  table: string;
  /** Nom d'entité pour l'audit */
  entity: string;
  /** Champs modifiables (liste blanche) */
  shape: Shape;
  /** Filtres d'égalité autorisés en query string */
  filters?: Record<string, FieldSpec>;
  /** Colonnes recherchées par ?q= */
  search?: string[];
  /** Colonne date pour ?from= / ?to= */
  dateField?: string;
  /** Colonnes triables */
  sortable: string[];
  defaultSort: string;
  hasUpdatedAt?: boolean;
  /** Opérations autorisées */
  ops?: { list?: boolean; get?: boolean; create?: boolean; update?: boolean; delete?: boolean };
  /** Contrôles / enrichissements métier avant écriture. Peut modifier data. */
  beforeWrite?: (ctx: Ctx, data: Record<string, unknown>, mode: 'create' | 'update', existing?: Row) => void;
  /** Après écriture (dans la même transaction) */
  afterWrite?: (ctx: Ctx, row: Row, mode: 'create' | 'update', existing?: Row) => void;
  beforeDelete?: (ctx: Ctx, existing: Row) => void;
  /** Transformation d'une ligne pour la sortie (ex: JSON parse) */
  present?: (row: Row) => Row;
}

const MAX_LIMIT = 500;

function ident(name: string): string {
  // Défense en profondeur : seuls des identifiants simples, issus des définitions, atteignent le SQL
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Identifiant SQL invalide: ${name}`);
  return `"${name}"`;
}

export function parseId(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('Identifiant invalide');
  return id;
}

export function getRow(ctx: Ctx, def: ResourceDef, id: number): Row {
  const row = ctx.db.prepare(`SELECT * FROM ${ident(def.table)} WHERE id = ?`).get(id) as Row | undefined;
  if (!row) throw notFound(`${def.entity} #${id} introuvable`);
  return row;
}

function coerceQuery(field: string, spec: FieldSpec, raw: string): unknown {
  let v: unknown = raw;
  if (spec.type === 'int' || spec.type === 'ref' || spec.type === 'cents') v = Number(raw);
  if (spec.type === 'bool') v = raw === 'true' || raw === '1';
  if (raw === 'null' && 'nullable' in spec && spec.nullable) return null;
  return coerceField(field, spec, v);
}

export function listRows(ctx: Ctx, def: ResourceDef): { items: Row[]; total: number } {
  const q = ctx.url.searchParams;
  const where: string[] = [];
  const args: (string | number | null)[] = [];

  for (const [field, spec] of Object.entries(def.filters ?? {})) {
    const raw = q.get(field);
    if (raw === null) continue;
    const values = raw.split(',').slice(0, 20).map((r) => coerceQuery(field, spec, r));
    if (values.length === 1 && values[0] === null) {
      where.push(`${ident(field)} IS NULL`);
    } else {
      where.push(`${ident(field)} IN (${values.map(() => '?').join(',')})`);
      args.push(...(values as (string | number)[]));
    }
  }
  const search = q.get('q');
  if (search && def.search?.length) {
    if (search.length > 100) throw badRequest('Recherche trop longue');
    const like = `%${search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    where.push(`(${def.search.map((c) => `${ident(c)} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    args.push(...def.search.map(() => like));
  }
  if (def.dateField) {
    const from = q.get('from');
    const to = q.get('to');
    if (from) { where.push(`${ident(def.dateField)} >= ?`); args.push(String(coerceField('from', { type: 'date' }, from))); }
    if (to) { where.push(`${ident(def.dateField)} <= ?`); args.push(String(coerceField('to', { type: 'date' }, to))); }
  }

  let sort = q.get('sort') ?? def.defaultSort;
  const desc = sort.startsWith('-');
  if (desc) sort = sort.slice(1);
  if (!def.sortable.includes(sort)) throw badRequest(`Tri impossible sur « ${sort} »`);
  const limit = Math.min(Math.max(Number(q.get('limit') ?? 100) || 100, 1), MAX_LIMIT);
  const offset = Math.max(Number(q.get('offset') ?? 0) || 0, 0);

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(
    (ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${ident(def.table)} ${whereSql}`).get(...args) as { n: number }).n,
  );
  const items = ctx.db
    .prepare(
      `SELECT * FROM ${ident(def.table)} ${whereSql}
       ORDER BY ${ident(sort)} IS NULL, ${ident(sort)} ${desc ? 'DESC' : 'ASC'}, id ${desc ? 'DESC' : 'ASC'}
       LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset) as Row[];
  return { items: def.present ? items.map(def.present) : items, total };
}

export function insertRow(ctx: Ctx, def: ResourceDef, data: Record<string, unknown>): Row {
  const cols = Object.keys(data);
  const sql = cols.length
    ? `INSERT INTO ${ident(def.table)} (${cols.map(ident).join(',')}) VALUES (${cols.map(() => '?').join(',')})`
    : `INSERT INTO ${ident(def.table)} DEFAULT VALUES`;
  const r = ctx.db.prepare(sql).run(...(Object.values(data) as (string | number | null)[]));
  return getRow(ctx, def, Number(r.lastInsertRowid));
}

export function updateRow(ctx: Ctx, def: ResourceDef, id: number, data: Record<string, unknown>): Row {
  const d = { ...data };
  if (def.hasUpdatedAt) d.updated_at = nowIso();
  const cols = Object.keys(d);
  if (cols.length) {
    ctx.db
      .prepare(`UPDATE ${ident(def.table)} SET ${cols.map((c) => `${ident(c)} = ?`).join(', ')} WHERE id = ?`)
      .run(...(Object.values(d) as (string | number | null)[]), id);
  }
  return getRow(ctx, def, id);
}

function diff(before: Row, after: Row): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const k of Object.keys(after)) {
    if (k === 'updated_at') continue;
    if (before[k] !== after[k]) out[k] = [before[k], after[k]];
  }
  return out;
}

export function registerResource(r: Router, def: ResourceDef): void {
  const ops = { list: true, get: true, create: true, update: true, delete: true, ...def.ops };
  const base = `/api/${def.path}`;
  const present = (row: Row) => (def.present ? def.present(row) : row);

  if (ops.list) r.get(base, (ctx) => listRows(ctx, def));

  if (ops.get) r.get(`${base}/:id`, (ctx) => present(getRow(ctx, def, parseId(ctx.params.id))));

  if (ops.create) {
    r.post(base, async (ctx) => {
      const data = validate(def.shape, await ctx.body(), 'create');
      return tx(ctx.db, () => {
        def.beforeWrite?.(ctx, data, 'create');
        const row = insertRow(ctx, def, data);
        def.afterWrite?.(ctx, row, 'create');
        audit(ctx.db, { userId: ctx.auth?.userId, action: 'create', entity: def.entity, entityId: row.id as number, details: data, ip: ctx.ip });
        ctx.res.statusCode = 201;
        return present(getRow(ctx, def, row.id as number));
      });
    });
  }

  if (ops.update) {
    r.patch(`${base}/:id`, async (ctx) => {
      const id = parseId(ctx.params.id);
      const data = validate(def.shape, await ctx.body(), 'update');
      return tx(ctx.db, () => {
        const existing = getRow(ctx, def, id);
        def.beforeWrite?.(ctx, data, 'update', existing);
        const row = updateRow(ctx, def, id, data);
        def.afterWrite?.(ctx, row, 'update', existing);
        audit(ctx.db, { userId: ctx.auth?.userId, action: 'update', entity: def.entity, entityId: id, details: diff(existing, row), ip: ctx.ip });
        return present(getRow(ctx, def, id));
      });
    });
  }

  if (ops.delete) {
    r.delete(`${base}/:id`, (ctx) => {
      const id = parseId(ctx.params.id);
      return tx(ctx.db, () => {
        const existing = getRow(ctx, def, id);
        def.beforeDelete?.(ctx, existing);
        ctx.db.prepare(`DELETE FROM ${ident(def.table)} WHERE id = ?`).run(id);
        audit(ctx.db, { userId: ctx.auth?.userId, action: 'delete', entity: def.entity, entityId: id, details: existing, ip: ctx.ip });
        return { ok: true };
      });
    });
  }
}

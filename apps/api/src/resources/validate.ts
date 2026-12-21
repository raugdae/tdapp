import { badRequest } from '../http/core.ts';

/** Description d'un champ – sert à la validation ET à la liste blanche des colonnes SQL. */
export type FieldSpec =
  | { type: 'string'; max?: number; min?: number; required?: boolean; pattern?: RegExp; nullable?: boolean }
  | { type: 'text'; max?: number; required?: boolean; nullable?: boolean }
  | { type: 'int'; min?: number; max?: number; required?: boolean; nullable?: boolean }
  | { type: 'cents'; min?: number; max?: number; required?: boolean; nullable?: boolean }
  | { type: 'number'; min?: number; max?: number; required?: boolean; nullable?: boolean }
  | { type: 'bool'; required?: boolean }
  | { type: 'date'; required?: boolean; nullable?: boolean }
  | { type: 'datetime'; required?: boolean; nullable?: boolean }
  | { type: 'time'; required?: boolean; nullable?: boolean }
  | { type: 'month'; required?: boolean; nullable?: boolean }
  | { type: 'enum'; values: readonly string[]; required?: boolean; nullable?: boolean }
  | { type: 'ref'; table: string; required?: boolean; nullable?: boolean }
  | { type: 'json'; required?: boolean; nullable?: boolean; maxBytes?: number };

export type Shape = Record<string, FieldSpec>;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export function isValidDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function fail(field: string, msg: string): never {
  throw badRequest(`Champ « ${field} » : ${msg}`, { field });
}

export function coerceField(field: string, spec: FieldSpec, v: unknown): unknown {
  if (v === null) {
    if ('nullable' in spec && spec.nullable) return null;
    fail(field, 'ne peut pas être vide');
  }
  switch (spec.type) {
    case 'string':
    case 'text': {
      if (typeof v !== 'string') fail(field, 'texte attendu');
      const s = spec.type === 'string' ? v.trim() : v;
      const max = spec.max ?? (spec.type === 'string' ? 200 : 10_000);
      if (s.length > max) fail(field, `${max} caractères maximum`);
      if (spec.type === 'string') {
        if (spec.min !== undefined && s.length < spec.min) fail(field, `${spec.min} caractères minimum`);
        if (spec.required && s.length === 0) fail(field, 'obligatoire');
        if (spec.pattern && s.length > 0 && !spec.pattern.test(s)) fail(field, 'format invalide');
      }
      // Rejette les caractères de contrôle (hors \n \t)
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s)) fail(field, 'caractères interdits');
      return s;
    }
    case 'int':
    case 'cents':
    case 'ref': {
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) fail(field, 'entier attendu');
      if (spec.type === 'ref' && v <= 0) fail(field, 'identifiant invalide');
      if (spec.type !== 'ref') {
        if (spec.min !== undefined && v < spec.min) fail(field, `minimum ${spec.min}`);
        if (spec.max !== undefined && v > spec.max) fail(field, `maximum ${spec.max}`);
      }
      return v;
    }
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(field, 'nombre attendu');
      if (spec.min !== undefined && v < spec.min) fail(field, `minimum ${spec.min}`);
      if (spec.max !== undefined && v > spec.max) fail(field, `maximum ${spec.max}`);
      return v;
    }
    case 'bool':
      if (typeof v !== 'boolean') fail(field, 'booléen attendu');
      return v ? 1 : 0;
    case 'date':
      if (typeof v !== 'string' || !isValidDate(v)) fail(field, 'date AAAA-MM-JJ attendue');
      return v;
    case 'month':
      if (typeof v !== 'string' || !MONTH_RE.test(v)) fail(field, 'mois AAAA-MM attendu');
      return v;
    case 'time':
      if (typeof v !== 'string' || !TIME_RE.test(v)) fail(field, 'heure HH:MM attendue');
      return v;
    case 'datetime': {
      if (typeof v !== 'string' || !DATETIME_RE.test(v) || Number.isNaN(Date.parse(v))) fail(field, 'date-heure ISO attendue');
      return new Date(v).toISOString();
    }
    case 'enum':
      if (typeof v !== 'string' || !spec.values.includes(v)) fail(field, `valeur parmi: ${spec.values.join(', ')}`);
      return v;
    case 'json': {
      const s = JSON.stringify(v);
      if (s.length > (spec.maxBytes ?? 64_000)) fail(field, 'JSON trop volumineux');
      return s;
    }
  }
}

/**
 * Valide un objet d'entrée.
 * - mode 'create': champs requis obligatoires
 * - mode 'update': champs partiels
 * Rejette tout champ inconnu (protection contre l'assignation de masse).
 */
export function validate(shape: Shape, input: unknown, mode: 'create' | 'update'): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Objet JSON attendu');
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(shape, key)) throw badRequest(`Champ inconnu : « ${key} »`, { field: key });
  }
  for (const [key, spec] of Object.entries(shape)) {
    const has = Object.hasOwn(input, key);
    const v = (input as Record<string, unknown>)[key];
    if (!has || v === undefined) {
      if (mode === 'create' && spec.required) fail(key, 'obligatoire');
      continue;
    }
    out[key] = coerceField(key, spec, v);
  }
  return out;
}

export function str(v: unknown, field: string, max = 200): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw badRequest(`Champ « ${field} » invalide`, { field });
  return v;
}

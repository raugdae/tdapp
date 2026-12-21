import { useState, type FormEvent, type ReactNode } from 'react';
import { centsToInput, isoToLocalInput, parseMoney } from '../format';
import { errMsg } from '../hooks';
import { Modal } from './Modal';
import { ErrorBox } from './ui';

export interface Option { value: string; label: string }
export type FieldType = 'text' | 'textarea' | 'int' | 'number' | 'money' | 'date' | 'time' | 'datetime' | 'month' | 'select' | 'checkbox' | 'color';
export interface FieldDef {
  name: string;
  label: string;
  type: FieldType;
  options?: Option[];
  required?: boolean;
  /** Vide → null à la modification (sinon le champ est omis) */
  nullable?: boolean;
  /** select : convertit en nombre */
  numeric?: boolean;
  hint?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  maxLength?: number;
}
export type FormState = Record<string, string | boolean>;
type Row = Record<string, unknown>;

export function toFormState(fields: FieldDef[], row?: Row | null, defaults?: Row): FormState {
  const src: Row = { ...defaults, ...row };
  const st: FormState = {};
  for (const f of fields) {
    const v = src[f.name];
    if (f.type === 'checkbox') st[f.name] = !!v;
    else if (f.type === 'money') st[f.name] = centsToInput(v as number | null | undefined);
    else if (f.type === 'datetime') st[f.name] = isoToLocalInput(v as string | null);
    else st[f.name] = v === null || v === undefined ? '' : String(v);
  }
  return st;
}

/** Construit le corps JSON (ne contient que des champs de la shape de l'API). Lève une Error lisible si invalide. */
export function buildPayload(fields: FieldDef[], st: FormState, mode: 'create' | 'update'): Row {
  const out: Row = {};
  for (const f of fields) {
    const raw = st[f.name];
    if (f.type === 'checkbox') { out[f.name] = !!raw; continue; }
    const s = String(raw ?? '').trim();
    if (s === '') {
      if (f.required) throw new Error(`« ${f.label} » est obligatoire`);
      if (mode === 'update' && f.nullable) out[f.name] = null;
      continue;
    }
    switch (f.type) {
      case 'money': {
        const c = parseMoney(s);
        if (c === null) throw new Error(`« ${f.label} » : montant invalide (ex. 12.50)`);
        out[f.name] = c;
        break;
      }
      case 'int': case 'number': {
        const n = Number(s.replace(',', '.'));
        if (!Number.isFinite(n) || (f.type === 'int' && !Number.isInteger(n))) throw new Error(`« ${f.label} » : nombre invalide`);
        out[f.name] = n;
        break;
      }
      case 'datetime': {
        const d = new Date(s);
        if (Number.isNaN(d.getTime())) throw new Error(`« ${f.label} » : date invalide`);
        out[f.name] = d.toISOString();
        break;
      }
      case 'select': out[f.name] = f.numeric ? Number(s) : s; break;
      default: out[f.name] = s;
    }
  }
  return out;
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: string; children: ReactNode; htmlFor: string }) {
  return (
    <div className="field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint && <small className="muted">{hint}</small>}
    </div>
  );
}

let uid = 0;
export function FieldInput({ f, value, onChange }: { f: FieldDef; value: string | boolean; onChange: (v: string | boolean) => void }) {
  const [id] = useState(() => `f${++uid}`);
  if (f.type === 'checkbox') {
    return (
      <div className="field check">
        <label htmlFor={id}><input id={id} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} /> {f.label}</label>
      </div>
    );
  }
  const v = String(value ?? '');
  let control: ReactNode;
  switch (f.type) {
    case 'textarea':
      control = <textarea id={id} rows={3} value={v} maxLength={f.maxLength} onChange={(e) => onChange(e.target.value)} required={f.required} />;
      break;
    case 'select':
      control = (
        <select id={id} value={v} onChange={(e) => onChange(e.target.value)} required={f.required}>
          {!f.required && <option value="">—</option>}
          {f.required && v === '' && <option value="">Choisir…</option>}
          {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      );
      break;
    case 'money':
      control = <input id={id} type="text" inputMode="decimal" placeholder={f.placeholder ?? '0.00'} value={v} onChange={(e) => onChange(e.target.value)} required={f.required} />;
      break;
    case 'int': case 'number':
      control = <input id={id} type="number" inputMode="numeric" min={f.min} max={f.max} step={f.type === 'int' ? 1 : 'any'} value={v} onChange={(e) => onChange(e.target.value)} required={f.required} />;
      break;
    case 'datetime':
      control = <input id={id} type="datetime-local" value={v} onChange={(e) => onChange(e.target.value)} required={f.required} />;
      break;
    case 'color':
      control = <input id={id} type="color" value={v || '#888888'} onChange={(e) => onChange(e.target.value)} />;
      break;
    default:
      control = <input id={id} type={f.type} value={v} maxLength={f.maxLength} placeholder={f.placeholder} onChange={(e) => onChange(e.target.value)} required={f.required} />;
  }
  return <Field label={f.label} hint={f.hint} htmlFor={id}>{control}</Field>;
}

export interface FormModalProps {
  title: string;
  fields: FieldDef[];
  row?: Row | null;
  defaults?: Row;
  onSave: (payload: Row, mode: 'create' | 'update') => Promise<unknown>;
  onClose: () => void;
  onDelete?: () => Promise<unknown>;
  submitLabel?: string;
  intro?: ReactNode;
}

/** Modale de formulaire générique pilotée par une liste de champs. */
export function FormModal({ title, fields, row, defaults, onSave, onClose, onDelete, submitLabel, intro }: FormModalProps) {
  const mode = row ? 'update' : 'create';
  const [st, setSt] = useState<FormState>(() => toFormState(fields, row, defaults));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await onSave(buildPayload(fields, st, mode), mode);
      onClose();
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!onDelete || !window.confirm('Supprimer définitivement cet élément ?')) return;
    setBusy(true);
    try { await onDelete(); onClose(); } catch (err) { setError(errMsg(err)); setBusy(false); }
  };

  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={submit} className="form">
        {intro}
        <div className="form-grid">
          {fields.map((f) => (
            <div key={f.name} className={f.type === 'textarea' ? 'span2' : ''}>
              <FieldInput f={f} value={st[f.name] ?? ''} onChange={(v) => setSt((s) => ({ ...s, [f.name]: v }))} />
            </div>
          ))}
        </div>
        <ErrorBox error={error} />
        <div className="form-actions">
          {onDelete && row && <button type="button" className="danger" onClick={remove} disabled={busy}>Supprimer</button>}
          <span className="spacer" />
          <button type="button" onClick={onClose} disabled={busy}>Annuler</button>
          <button type="submit" className="primary" disabled={busy}>{submitLabel ?? (mode === 'create' ? 'Créer' : 'Enregistrer')}</button>
        </div>
      </form>
    </Modal>
  );
}

export const opts = (pairs: [string, string][]): Option[] => pairs.map(([value, label]) => ({ value, label }));

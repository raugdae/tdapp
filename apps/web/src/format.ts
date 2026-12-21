// Formatage / parsing : montants (centimes entiers), dates (AAAA-MM-JJ → jj.MM.aaaa)

let currency = 'CHF';
let formatter = new Intl.NumberFormat('fr-CH', { style: 'currency', currency });
export function setCurrency(c: string): void {
  currency = c;
  formatter = new Intl.NumberFormat('fr-CH', { style: 'currency', currency: c });
}
export const getCurrency = () => currency;
export const fmtMoney = (cents: number | null | undefined): string => (cents === null || cents === undefined ? '—' : formatter.format(cents / 100));

/** "12.50" / "12,50" / "1'234,5" → 1250 ; null si invalide ou vide. */
export function parseMoney(input: string): number | null {
  const s = input.trim().replace(/[\s'’\u00a0]/g, '').replace(',', '.');
  if (!s) return null;
  if (!/^[-+]?\d*\.?\d{0,2}$/.test(s) || s === '.' || s === '-' || s === '+') return null;
  return Math.round(Number(s) * 100);
}
export const centsToInput = (c: number | null | undefined): string => (c === null || c === undefined ? '' : (c / 100).toFixed(2));

export function fmtDate(d: string | null | undefined): string {
  if (!d) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : d;
}
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return `${fmtDate(isoDate(dt))} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}
function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export const today = (): string => isoDate(new Date());
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return isoDate(new Date(y, m - 1, d + n));
}
export const thisMonth = (): string => today().slice(0, 7);
export function fmtMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return new Date(y, mo - 1, 1).toLocaleDateString('fr-CH', { month: 'long', year: 'numeric' });
}
export function shiftMonth(m: string, delta: number): string {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  const d = new Date(y, mo - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export const fmtMinutes = (min: number): string => {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h} h${m ? ` ${String(m).padStart(2, '0')}` : ''}` : `${m} min`;
};
/** ISO UTC → valeur pour <input type="datetime-local"> */
export function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${isoDate(d)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export const WEEKDAYS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];

// ---- WebAuthn : base64url <-> ArrayBuffer
export function b64uToBuf(s: string): ArrayBuffer {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}
export function bufToB64u(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

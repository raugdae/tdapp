import type { ReactNode } from 'react';
import { fmtMoney } from '../format';
import { Link, usePath, isActive } from '../router';

export function Money({ cents, signed, className = '' }: { cents: number | null | undefined; signed?: boolean; className?: string }) {
  const neg = (cents ?? 0) < 0;
  const txt = fmtMoney(cents);
  return <span className={`money ${neg ? 'neg' : signed && (cents ?? 0) > 0 ? 'pos' : ''} ${className}`}>{signed && (cents ?? 0) > 0 ? `+${txt}` : txt}</span>;
}

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info';
export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: Tone }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export const Loading = ({ text = 'Chargement…' }: { text?: string }) => <p className="muted" role="status">{text}</p>;
export const ErrorBox = ({ error }: { error: string | null }) => (error ? <p className="error-box" role="alert">{error}</p> : null);
export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="page-head">
      <h1>{title}</h1>
      <div className="actions">{children}</div>
    </div>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`card ${className}`}>{children}</section>;
}

export function Stat({ label, children, tone }: { label: string; children: ReactNode; tone?: Tone }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{children}</div>
    </div>
  );
}

export function SubTabs({ items }: { items: { to: string; label: string; exact?: boolean }[] }) {
  const path = usePath();
  return (
    <nav className="subtabs" aria-label="Sous-sections">
      {items.map((i) => (
        <Link key={i.to} to={i.to} className={isActive(path, i.to, i.exact) ? 'active' : ''} aria-current={isActive(path, i.to, i.exact) ? 'page' : undefined}>
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

export function Progress({ value, label, tone }: { value: number; label: string; tone?: 'warn' | 'bad' }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div className={`progress${tone ? ` ${tone}` : ''}`} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <div className="progress-bar" data-pct={pct} ref={(el) => { if (el) el.style.width = `${pct}%`; }} />
    </div>
  );
}

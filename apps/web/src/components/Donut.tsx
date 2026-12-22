import { useId, useState } from 'react';
import { fmtMoney } from '../format';

export interface DonutItem {
  key: string;
  label: string;
  cents: number;
  /** Couleur d'identité (celle de l'enveloppe) ; null → neutre */
  color: string | null;
  /** Hachures : part « sans enveloppe », distincte des parts colorées sans dépendre de la couleur */
  hatched?: boolean;
}

const R = 80;        // rayon extérieur (viewBox 200×200)
const THICK = 22;    // épaisseur de l'anneau
const NEUTRAL = '#8f9a95';
const pctFmt = new Intl.NumberFormat('fr-CH', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const pct = (v: number, total: number) => `${pctFmt.format((v / total) * 100)} %`;

/** Point sur le cercle ; angle 0 = midi, sens horaire. */
function at(r: number, a: number): [number, number] {
  return [100 + r * Math.sin(a), 100 - r * Math.cos(a)];
}

function arc(a0: number, a1: number): string {
  // Un arc SVG de 360° est dégénéré : une part unique est tracée en deux moitiés
  if (a1 - a0 >= Math.PI * 2 - 1e-6) return `${arc(0, Math.PI)} ${arc(Math.PI, Math.PI * 2)}`;
  const r2 = R - THICK;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x0, y0] = at(R, a0); const [x1, y1] = at(R, a1);
  const [x2, y2] = at(r2, a1); const [x3, y3] = at(r2, a0);
  return `M${x0},${y0} A${R},${R} 0 ${large} 1 ${x1},${y1} L${x2},${y2} A${r2},${r2} 0 ${large} 0 ${x3},${y3} Z`;
}

/**
 * Anneau de répartition + légende chiffrée (nom, montant, part).
 * La légende est la vue tableau : l'identification ne repose jamais sur la couleur seule.
 * Survol ou focus d'une part ou d'une ligne → mise en avant et détail au centre.
 */
export function Donut({ items, centerLabel, ariaLabel }: { items: DonutItem[]; centerLabel: string; ariaLabel: string }) {
  const [active, setActive] = useState<string | null>(null);
  const hatchId = `hatch-${useId().replace(/:/g, '')}`;
  const total = items.reduce((s, i) => s + i.cents, 0);
  if (total <= 0) return null;

  let a = 0;
  const slices = items.map((i) => {
    const a0 = a;
    a += (i.cents / total) * Math.PI * 2;
    return { ...i, d: arc(a0, a) };
  });
  const cur = items.find((i) => i.key === active) ?? null;
  const fill = (i: DonutItem) => (i.hatched ? `url(#${hatchId})` : i.color ?? NEUTRAL);

  return (
    <div className="donut">
      <svg viewBox="0 0 200 200" className="donut-chart" role="img" aria-label={ariaLabel}>
        <defs>
          <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill={NEUTRAL} opacity="0.35" />
            <line x1="0" y1="0" x2="0" y2="6" stroke={NEUTRAL} strokeWidth="3" />
          </pattern>
        </defs>
        {slices.map((s) => (
          <path key={s.key} d={s.d} fill={fill(s)}
            className={`donut-slice${active && active !== s.key ? ' dim' : ''}${active === s.key ? ' on' : ''}`}
            onMouseEnter={() => setActive(s.key)} onMouseLeave={() => setActive(null)}>
            <title>{`${s.label} : ${fmtMoney(s.cents)} (${pct(s.cents, total)})`}</title>
          </path>
        ))}
        <text x="100" y="94" textAnchor="middle" className="donut-value">{fmtMoney(cur ? cur.cents : total)}</text>
        <text x="100" y="114" textAnchor="middle" className="donut-caption">{cur ? pct(cur.cents, total) : centerLabel}</text>
      </svg>
      <ul className="donut-legend">
        {items.map((i) => (
          <li key={i.key} className={active === i.key ? 'on' : ''} tabIndex={0}
            onMouseEnter={() => setActive(i.key)} onMouseLeave={() => setActive(null)}
            onFocus={() => setActive(i.key)} onBlur={() => setActive(null)}>
            <svg className="swatch" viewBox="0 0 12 12" aria-hidden="true"><rect width="12" height="12" rx="3" fill={fill(i)} /></svg>
            <span className="name">{i.label}</span>
            <span className="num">{fmtMoney(i.cents)}</span>
            <span className="num muted share">{pct(i.cents, total)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

import type { Holding } from '../api';
import { Money } from './ui';

const GROUPS: { key: Holding['group']; label: string }[] = [
  { key: 'bank', label: 'Banque' },
  { key: 'other', label: 'Autres actifs (titres, créances…)' },
  { key: 'liability', label: 'Dettes' },
];

/** Avoirs répartis par compte : banque, autres actifs, dettes (en négatif), puis le patrimoine net. */
export function Holdings({ items, netWorth }: { items: Holding[]; netWorth: number }) {
  return (
    <dl className="figures holdings">
      {GROUPS.map((g) => {
        const rows = items.filter((h) => h.group === g.key);
        if (!rows.length) return null;
        const sign = g.key === 'liability' ? -1 : 1;
        const total = rows.reduce((s, h) => s + h.balance_cents, 0) * sign;
        return [
          <dt key={`${g.key}-h`} className="group">{g.label}</dt>,
          <dd key={`${g.key}-t`} className={`group ${total < 0 ? 'neg' : ''}`}><Money cents={total} /></dd>,
          ...rows.flatMap((h) => [
            <dt key={`${h.account_id}-n`} className="sub">{h.code} {h.name}</dt>,
            <dd key={`${h.account_id}-v`} className={`sub ${h.balance_cents * sign < 0 ? 'neg' : ''}`}><Money cents={h.balance_cents * sign} /></dd>,
          ]),
        ];
      })}
      <dt className="group total">Patrimoine net</dt>
      <dd className={`group total ${netWorth < 0 ? 'neg' : ''}`}><Money cents={netWorth} /></dd>
    </dl>
  );
}

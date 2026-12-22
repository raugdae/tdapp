import { useState } from 'react';
import { api, type Account, type Envelope, type EnvelopeStatus, type EnvelopeSummary } from '../../api';
import { useFetch, useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money, Progress, Stat } from '../../components/ui';
import { FormModal, opts, type FieldDef } from '../../components/Form';
import { Donut, type DonutItem } from '../../components/Donut';
import { fmtDate, fmtMoney, fmtMonth, shiftMonth, thisMonth } from '../../format';

export const ENVELOPE_KINDS: [string, string][] = [['spending', 'Dépenses courantes'], ['bill', 'Factures'], ['reserve', 'Réserve'], ['savings', 'Épargne']];
const kindLabel = (k: string) => ENVELOPE_KINDS.find(([v]) => v === k)?.[1] ?? k;

export function EnvelopesTab() {
  const [month, setMonth] = useState(thisMonth());
  const sum = useFetch<EnvelopeSummary>(`/api/finance/envelopes?month=${month}`);
  const all = useList<Envelope>('envelopes');
  const accounts = useList<Account>('accounts', { type: 'expense', archived: 'false' });
  const [funding, setFunding] = useState<EnvelopeStatus | null>(null);
  const [editing, setEditing] = useState<Envelope | 'new' | null>(null);

  const reloadAll = () => { sum.reload(); all.reload(); };
  const t = sum.data?.totals;
  const archived = all.items.filter((e) => e.archived);

  const fields: FieldDef[] = [
    { name: 'name', label: 'Nom', type: 'text', required: true, maxLength: 80 },
    { name: 'kind', label: 'Type', type: 'select', required: true, options: opts(ENVELOPE_KINDS) },
    { name: 'monthly_cents', label: 'Montant mensuel', type: 'money' },
    { name: 'target_cents', label: 'Objectif', type: 'money', nullable: true },
    { name: 'expense_account_id', label: 'Compte de charge', type: 'select', numeric: true, nullable: true, options: accounts.items.map((a) => ({ value: String(a.id), label: `${a.code} ${a.name}` })) },
    { name: 'color', label: 'Couleur', type: 'color', nullable: true },
    { name: 'position', label: 'Ordre', type: 'int', min: 0, max: 10000 },
    { name: 'archived', label: 'Archivée', type: 'checkbox' },
  ];

  return (
    <>
      <div className="toolbar">
        <button type="button" onClick={() => setMonth(shiftMonth(month, -1))} aria-label="Mois précédent">‹</button>
        <div className="field inline"><label htmlFor="env-month" className="sr-only">Mois</label>
          <input id="env-month" type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></div>
        <button type="button" onClick={() => setMonth(shiftMonth(month, 1))} aria-label="Mois suivant">›</button>
        <strong className="cap">{fmtMonth(month)}</strong>
        <span className="spacer" />
        <button type="button" className="primary" onClick={() => setEditing('new')}>＋ Enveloppe</button>
      </div>

      <ErrorBox error={sum.error} />
      {sum.loading && !sum.data && <Loading />}
      {sum.data && t && (
        <>
          <div className="stats">
            <Stat label="Solde bancaire"><Money cents={t.bank_balance_cents} /></Stat>
            <Stat label="Réparti (enveloppes)"><Money cents={t.envelopes_available_cents} /></Stat>
            <Stat label="À répartir" tone={t.to_assign_cents < 0 ? 'bad' : 'ok'}><Money cents={t.to_assign_cents} /></Stat>
            <Stat label="Apports nécessaires" tone={t.funding_needed_cents > 0 ? 'warn' : undefined}><Money cents={t.funding_needed_cents} /></Stat>
            <Stat label="Jokers" tone={sum.data.jokers.used >= sum.data.jokers.limit ? 'bad' : undefined}>{sum.data.jokers.used} / {sum.data.jokers.limit}</Stat>
          </div>
          <SpendingCard sum={sum.data} month={month} />
          {!sum.data.envelopes.length && <Empty>Aucune enveloppe. Créez-en une pour commencer.</Empty>}
          <div className="grid cards">
            {sum.data.envelopes.map((e) => (
              <Card key={e.id} className={`envelope${e.funding_needed_cents > 0 ? ' needs' : ''}`}>
                <div className="card-head">
                  <div>
                    <h2><span className="dot" ref={(el) => { if (el && e.color) el.style.background = e.color; }} aria-hidden="true" /> {e.name}</h2>
                    <Badge>{kindLabel(e.kind)}</Badge>
                  </div>
                  <button type="button" className="small" onClick={() => { const row = all.items.find((x) => x.id === e.id); if (row) setEditing(row); }}>Modifier</button>
                </div>
                <dl className="defs">
                  <dt>Disponible</dt><dd><Money cents={e.available_cents} /></dd>
                  <dt>Dépensé ce mois</dt><dd><Money cents={e.spent_month_cents} /></dd>
                  <dt>Apporté ce mois</dt><dd><Money cents={e.allocated_month_cents} /> <span className="muted">/ {<Money cents={e.monthly_cents} />}</span></dd>
                  <dt>À venir</dt><dd><Money cents={e.upcoming_cents} /></dd>
                </dl>
                {e.upcoming.length > 0 && (
                  <ul className="plain-list small-text">
                    {e.upcoming.map((p) => (
                      <li key={p.id} className="row"><span>{fmtDate(p.due_on)} · {p.title}</span><span className="spacer" /><Money cents={p.amount_cents} /></li>
                    ))}
                  </ul>
                )}
                {e.progress !== null && (
                  <div>
                    <Progress value={e.progress} label={`Objectif ${e.name}`} />
                    <small className="muted">{Math.round(e.progress * 100)} % de <Money cents={e.target_cents} /></small>
                  </div>
                )}
                {e.funding_needed_cents > 0 && (
                  <p className="callout">Apport nécessaire : <strong><Money cents={e.funding_needed_cents} /></strong></p>
                )}
                <div className="card-foot"><button type="button" className="small primary" onClick={() => setFunding(e)}>Apporter des fonds</button></div>
              </Card>
            ))}
          </div>
        </>
      )}

      {archived.length > 0 && (
        <details className="section">
          <summary>Enveloppes archivées ({archived.length})</summary>
          <ul className="plain-list">
            {archived.map((e) => (
              <li key={e.id} className="row"><span>{e.name}</span><span className="spacer" /><button type="button" className="small" onClick={() => setEditing(e)}>Modifier</button></li>
            ))}
          </ul>
        </details>
      )}

      {funding && (
        <FormModal
          title={`Apporter des fonds — ${funding.name}`}
          fields={[
            { name: 'amount_cents', label: 'Montant', type: 'money', required: true, hint: 'Négatif pour retirer des fonds' },
            { name: 'note', label: 'Note', type: 'text', maxLength: 200 },
          ]}
          defaults={{ amount_cents: funding.funding_needed_cents || undefined }}
          submitLabel="Apporter"
          onSave={async (p) => {
            await api.post('/api/envelope-allocations', { envelope_id: funding.id, month, ...p });
            sum.reload();
          }}
          onClose={() => setFunding(null)}
        />
      )}
      {editing && (
        <FormModal
          title={editing === 'new' ? 'Nouvelle enveloppe' : 'Modifier l’enveloppe'}
          fields={fields}
          row={editing === 'new' ? null : (editing as never)}
          defaults={{ kind: 'bill', monthly_cents: 0, position: all.items.length }}
          onSave={async (p, mode) => {
            if (mode === 'update') await api.patch(`/api/envelopes/${(editing as Envelope).id}`, p);
            else await api.post('/api/envelopes', p);
            reloadAll();
          }}
          onDelete={editing === 'new' ? undefined : async () => { await api.del(`/api/envelopes/${(editing as Envelope).id}`); reloadAll(); }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

/** Plus de 7 parts : les 6 plus grosses + « Autres » (au-delà, l'anneau devient illisible). */
const MAX_SLICES = 7;

function SpendingCard({ sum, month }: { sum: EnvelopeSummary; month: string }) {
  const spent = sum.envelopes.filter((e) => e.spent_month_cents > 0).sort((a, b) => b.spent_month_cents - a.spent_month_cents);
  let items: DonutItem[] = spent.map((e) => ({ key: String(e.id), label: e.name, cents: e.spent_month_cents, color: e.color }));
  if (items.length > MAX_SLICES) {
    const rest = items.slice(MAX_SLICES - 1);
    items = [...items.slice(0, MAX_SLICES - 1), { key: 'other', label: `Autres (${rest.length})`, cents: rest.reduce((t, i) => t + i.cents, 0), color: null }];
  }
  const unassigned = sum.totals.unassigned_spent_month_cents;
  if (unassigned > 0) items.push({ key: 'none', label: 'Sans enveloppe', cents: unassigned, color: null, hatched: true });
  return (
    <Card>
      <h2>Où part l’argent — {fmtMonth(month)}</h2>
      {items.length
        ? <Donut items={items} centerLabel="dépensé" ariaLabel={`Dépenses de ${fmtMonth(month)} par enveloppe : ${items.map((i) => `${i.label} ${fmtMoney(i.cents)}`).join(', ')}`} />
        : <Empty>Aucune dépense comptabilisée ce mois-ci.</Empty>}
    </Card>
  );
}

import { useState } from 'react';
import { api, type Account, type Envelope, type EnvelopeMovements, type EnvelopeStatus, type EnvelopeSummary } from '../../api';
import { useFetch, useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money, Progress, Stat } from '../../components/ui';
import { FormModal, opts, type FieldDef } from '../../components/Form';
import { Modal } from '../../components/Modal';
import { Donut, type DonutItem } from '../../components/Donut';
import { Holdings } from '../../components/Holdings';
import { fmtDate, fmtMoney, fmtMonth, shiftMonth, thisMonth } from '../../format';

export const ENVELOPE_KINDS: [string, string][] = [['spending', 'Dépenses courantes'], ['bill', 'Factures'], ['reserve', 'Réserve'], ['savings', 'Épargne']];
const kindLabel = (k: string) => ENVELOPE_KINDS.find(([v]) => v === k)?.[1] ?? k;
/** Onglets des enveloppes : « Tout » puis un onglet par type (pluriel), seulement s'il contient des enveloppes */
const TABS: [string, string][] = [['all', 'Tout'], ['spending', 'Dépenses courantes'], ['bill', 'Factures'], ['reserve', 'Réserves'], ['savings', 'Épargne']];
const TAB_KEY = 'tdapp.envelopes.tab';

export function EnvelopesTab() {
  const [month, setMonth] = useState(thisMonth());
  const sum = useFetch<EnvelopeSummary>(`/api/finance/envelopes?month=${month}`);
  const all = useList<Envelope>('envelopes');
  const accounts = useList<Account>('accounts', { type: 'expense', archived: 'false' });
  const [funding, setFunding] = useState<EnvelopeStatus | null>(null);
  const [editing, setEditing] = useState<Envelope | 'new' | null>(null);
  const [detail, setDetail] = useState<EnvelopeStatus | null>(null);
  const [tab, setTabState] = useState(() => localStorage.getItem(TAB_KEY) ?? 'all');
  const setTab = (t: string) => { setTabState(t); localStorage.setItem(TAB_KEY, t); };

  const reloadAll = () => { sum.reload(); all.reload(); };
  const t = sum.data?.totals;
  const archived = all.items.filter((e) => e.archived);

  const fields: FieldDef[] = [
    { name: 'name', label: 'Nom', type: 'text', required: true, maxLength: 80 },
    { name: 'kind', label: 'Type', type: 'select', required: true, options: opts(ENVELOPE_KINDS) },
    { name: 'monthly_cents', label: 'Montant mensuel', type: 'money', hint: 'Dépenses et factures : budget à ne pas dépasser chaque mois. Épargne et réserve : apport prévu chaque mois (à faire à la main, le solde est reporté).' },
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
          <div className="stats grid-3">
            <Stat label="Solde bancaire"><Money cents={t.bank_balance_cents} /></Stat>
            <Stat label="Dépensé / budget" tone={t.over_budget_count ? 'bad' : undefined}>
              <Money cents={t.budget_spent_month_cents} /> <span className="stat-sub">/ <Money cents={t.budget_month_cents} /></span>
            </Stat>
            <Stat label="Reste à dépenser"><Money cents={t.remaining_month_cents} /></Stat>
            <Stat label="Réserves et épargne"><Money cents={t.reserves_cents} /></Stat>
            <Stat label="Libre" tone={t.free_cents < 0 ? 'bad' : 'ok'}><Money cents={t.free_cents} /></Stat>
            <Stat label="Jokers" tone={sum.data.jokers.used >= sum.data.jokers.limit ? 'bad' : undefined}>{sum.data.jokers.used} / {sum.data.jokers.limit}</Stat>
          </div>
          <SpendingCard sum={sum.data} month={month} />
          <Card>
            <h2>Avoirs par compte <span className="muted small-text">à fin {fmtMonth(month)}</span></h2>
            <Holdings items={t.holdings ?? []} netWorth={t.net_worth_cents} />
          </Card>
          {!sum.data.envelopes.length && <Empty>Aucune enveloppe. Créez-en une pour commencer.</Empty>}
          {sum.data.envelopes.length > 0 && (() => {
            const counts = new Map<string, number>();
            for (const e of sum.data.envelopes) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
            const tabs = TABS.filter(([k]) => k === 'all' || counts.has(k));
            const cur = tabs.some(([k]) => k === tab) ? tab : 'all'; // onglet mémorisé devenu vide → Tout
            return (
              <div className="subtabs" role="tablist" aria-label="Types d’enveloppes">
                {tabs.map(([k, label]) => (
                  <button key={k} type="button" role="tab" aria-selected={cur === k} className={cur === k ? 'active' : ''} onClick={() => setTab(k)}>
                    {label} <span className="tab-count">{k === 'all' ? sum.data!.envelopes.length : counts.get(k)}</span>
                  </button>
                ))}
              </div>
            );
          })()}
          <div className="grid cards envelopes">
            {sum.data.envelopes.filter((e) => tab === 'all' || e.kind === tab || !sum.data!.envelopes.some((x) => x.kind === tab)).map((e) => (
              <EnvelopeCard key={e.id} e={e}
                onOpen={() => setDetail(e)}
                onEdit={() => { const row = all.items.find((x) => x.id === e.id); if (row) setEditing(row); }}
                onDeposit={() => setFunding(e)} />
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

      {detail && <MovementsModal envelope={detail} month={month} onClose={() => setDetail(null)} />}
      {funding && (
        <FormModal
          title={`Approvisionner — ${funding.name}`}
          intro={`Apport de ${fmtMonth(month)} vers cette enveloppe. Le solde est reporté d’un mois à l’autre.`}
          fields={[
            { name: 'amount_cents', label: 'Montant', type: 'money', required: true, hint: 'Négatif pour un retrait' },
            { name: 'note', label: 'Note', type: 'text', maxLength: 200 },
          ]}
          defaults={{ amount_cents: funding.to_fund_cents || funding.monthly_cents }}
          submitLabel="Enregistrer"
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

function EnvelopeCard({ e, onOpen, onEdit, onDeposit }: { e: EnvelopeStatus; onOpen: () => void; onEdit: () => void; onDeposit: () => void }) {
  const budget = e.mode === 'budget';
  return (
    <Card className={`envelope ${e.state}`}>
      <div className="card-head">
        <div>
          <h2>
            <button type="button" className="link envelope-title" onClick={onOpen} title="Voir les dépenses du mois">
              <span className="dot" ref={(el) => { if (el && e.color) el.style.background = e.color; }} aria-hidden="true" /> {e.name}
            </button>
          </h2>
          <Badge>{kindLabel(e.kind)}</Badge>
          {e.state === 'over' && <> <Badge tone="bad">Dépassé</Badge></>}
          {e.state === 'warn' && <> <Badge tone="warn">{budget ? 'Proche du plafond' : 'Paiements > solde'}</Badge></>}
          {e.to_fund_cents > 0 && <> <Badge tone="info">À approvisionner</Badge></>}
        </div>
        <button type="button" className="small" onClick={onEdit}>Modifier</button>
      </div>
      <div className="envelope-body">
      {budget ? (
        <>
          <dl className="defs">
            <dt>Budget du mois</dt><dd><Money cents={e.budget_month_cents} /></dd>
            <dt>Dépensé</dt><dd><Money cents={e.spent_month_cents} /></dd>
            <dt>{e.available_cents < 0 ? 'Dépassement' : 'Reste'}</dt>
            <dd className={e.available_cents < 0 ? 'neg' : ''}><Money cents={Math.abs(e.available_cents)} /></dd>
            {e.upcoming_cents > 0 && <><dt>Prévu ce mois</dt><dd><Money cents={e.upcoming_cents} /></dd></>}
          </dl>
          {e.budget_month_cents > 0 && (
            <Progress value={e.spent_month_cents / e.budget_month_cents} label={`Budget ${e.name}`}
              tone={e.state === 'over' ? 'bad' : e.state === 'warn' ? 'warn' : undefined} />
          )}
        </>
      ) : (
        <>
          <dl className="defs">
            <dt>Solde (report compris)</dt><dd><Money cents={e.available_cents} /></dd>
            <dt>Approvisionné ce mois</dt><dd><Money cents={e.budget_month_cents} /></dd>
            {e.to_fund_cents > 0 && <><dt>Reste à approvisionner</dt><dd><Money cents={e.to_fund_cents} /></dd></>}
            <dt>Dépensé ce mois</dt><dd><Money cents={e.spent_month_cents} /></dd>
            {e.upcoming_cents > 0 && <><dt>À venir</dt><dd><Money cents={e.upcoming_cents} /></dd></>}
          </dl>
          {e.progress !== null && (
            <div>
              <Progress value={e.progress} label={`Objectif ${e.name}`} />
              <small className="muted">{Math.round(e.progress * 100)} % de <Money cents={e.target_cents} /></small>
            </div>
          )}
        </>
      )}
      {e.upcoming.length > 0 && (
        <ul className="plain-list small-text">
          {e.upcoming.map((p) => (
            <li key={p.id} className="row"><span>{fmtDate(p.due_on)} · {p.title}</span><span className="spacer" /><Money cents={p.amount_cents} /></li>
          ))}
        </ul>
      )}
      </div>
      <div className="card-foot">
        <button type="button" className="small" onClick={onOpen}>Détail des dépenses</button>
        {!budget && <button type="button" className={e.to_fund_cents > 0 ? 'small primary' : 'small'} onClick={onDeposit}>Approvisionner</button>}
      </div>
    </Card>
  );
}

/** Dépenses du mois d'une enveloppe : date, libellé de l'achat, montant (+ versements pour l'épargne). */
function MovementsModal({ envelope, month, onClose }: { envelope: EnvelopeStatus; month: string; onClose: () => void }) {
  const r = useFetch<EnvelopeMovements>(`/api/finance/envelopes/${envelope.id}/movements?month=${month}`);
  const items = r.data?.items ?? [];
  const hasContrib = items.some((i) => i.type === 'contribution');
  return (
    <Modal title={`${envelope.name} — ${fmtMonth(month)}`} onClose={onClose} wide>
      <ErrorBox error={r.error} />
      {r.loading && !r.data && <Loading />}
      {r.data && !items.length && <Empty>Aucune dépense ce mois-ci.</Empty>}
      {items.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Date</th><th>Libellé</th>{hasContrib && <th>Type</th>}<th className="num">Montant</th></tr></thead>
            <tbody>
              {items.map((i, k) => (
                <tr key={`${i.entry_id}-${k}`}>
                  <td className="nowrap">{fmtDate(i.date)}</td>
                  <td>{i.label}<div className="muted small-text">{i.account}</div></td>
                  {hasContrib && <td>{i.type === 'contribution' ? 'Versement' : 'Dépense'}</td>}
                  <td className="num"><Money cents={i.amount_cents} /></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th colSpan={hasContrib ? 3 : 2}>Total dépensé{envelope.mode === 'budget' ? <> sur <Money cents={envelope.budget_month_cents} /></> : null}</th>
                <th className="num"><Money cents={r.data!.total_spent_cents} /></th>
              </tr>
              {hasContrib && <tr><th colSpan={3}>Total versé</th><th className="num"><Money cents={r.data!.total_contributed_cents} /></th></tr>}
            </tfoot>
          </table>
        </div>
      )}
    </Modal>
  );
}

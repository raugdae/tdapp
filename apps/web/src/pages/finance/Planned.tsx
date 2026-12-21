import { useState } from 'react';
import { api, type Account, type Envelope, type PlannedPayment } from '../../api';
import { attempt, useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money, type Tone } from '../../components/ui';
import { FormModal, opts, type FieldDef } from '../../components/Form';
import { fmtDate, today } from '../../format';

const STATUS: [string, string][] = [['planned', 'Planifié'], ['paid', 'Payé'], ['cancelled', 'Annulé']];
const TONE: Record<string, Tone> = { planned: 'info', paid: 'ok', cancelled: 'neutral' };
const REC: [string, string][] = [['monthly', 'Mensuel'], ['quarterly', 'Trimestriel'], ['yearly', 'Annuel']];

export function PlannedTab() {
  const [status, setStatus] = useState('planned');
  const list = useList<PlannedPayment>('planned-payments', { status, sort: 'due_on' });
  const envs = useList<Envelope>('envelopes', { archived: 'false' });
  const accs = useList<Account>('accounts', { archived: 'false' });
  const [editing, setEditing] = useState<PlannedPayment | 'new' | null>(null);
  const envName = new Map(envs.items.map((e) => [e.id, e.name]));

  const fields: FieldDef[] = [
    { name: 'title', label: 'Libellé', type: 'text', required: true, maxLength: 200 },
    { name: 'amount_cents', label: 'Montant', type: 'money', required: true },
    { name: 'due_on', label: 'Échéance', type: 'date', required: true },
    { name: 'recurrence', label: 'Récurrence', type: 'select', nullable: true, options: opts(REC) },
    { name: 'envelope_id', label: 'Enveloppe', type: 'select', numeric: true, nullable: true, options: envs.items.map((e) => ({ value: String(e.id), label: e.name })) },
    { name: 'account_id', label: 'Compte', type: 'select', numeric: true, nullable: true, options: accs.items.map((a) => ({ value: String(a.id), label: `${a.code} ${a.name}` })) },
    { name: 'status', label: 'Statut', type: 'select', required: true, options: opts(STATUS) },
  ];

  const pay = async (p: PlannedPayment) => {
    await attempt(() => api.patch(`/api/planned-payments/${p.id}`, { status: 'paid' }), p.recurrence ? 'Payé — prochaine échéance créée' : 'Marqué payé');
    list.reload();
  };

  return (
    <>
      <div className="filters">
        <div className="field"><label htmlFor="pp-st">Statut</label>
          <select id="pp-st" value={status} onChange={(e) => setStatus(e.target.value)}>
            {STATUS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}<option value="">Tous</option>
          </select></div>
        <span className="spacer" />
        <button type="button" className="primary" onClick={() => setEditing('new')}>＋ Paiement</button>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.loaded && <Loading />}
      {list.loaded && !list.items.length && <Empty>Aucun paiement.</Empty>}
      <div className="stack">
        {list.items.map((p) => (
          <Card key={p.id}>
            <div className="card-head">
              <div>
                <h2>{p.title}</h2>
                <div className="muted">
                  <Badge tone={p.status === 'planned' && p.due_on < today() ? 'bad' : TONE[p.status]}>{p.status === 'planned' && p.due_on < today() ? 'En retard' : STATUS.find(([k]) => k === p.status)?.[1]}</Badge>
                  {' '}{fmtDate(p.due_on)}{p.recurrence ? ` · ${REC.find(([k]) => k === p.recurrence)?.[1]}` : ''}
                  {p.envelope_id && envName.get(p.envelope_id) ? ` · ✉ ${envName.get(p.envelope_id)}` : ''}
                </div>
              </div>
              <Money cents={p.amount_cents} className="big" />
            </div>
            <div className="card-foot">
              {p.status === 'planned' && <button type="button" className="small primary" onClick={() => void pay(p)}>Marquer payé</button>}
              <button type="button" className="small" onClick={() => setEditing(p)}>Modifier</button>
            </div>
          </Card>
        ))}
      </div>
      {editing && (
        <FormModal
          title={editing === 'new' ? 'Nouveau paiement planifié' : 'Modifier le paiement'}
          fields={fields}
          row={editing === 'new' ? null : (editing as never)}
          defaults={{ status: 'planned', due_on: today() }}
          onSave={async (p, mode) => {
            if (mode === 'update') await api.patch(`/api/planned-payments/${(editing as PlannedPayment).id}`, p);
            else await api.post('/api/planned-payments', p);
            list.reload();
          }}
          onDelete={editing === 'new' ? undefined : async () => { await api.del(`/api/planned-payments/${(editing as PlannedPayment).id}`); list.reload(); }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

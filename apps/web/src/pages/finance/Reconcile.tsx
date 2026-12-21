import { useMemo, useState } from 'react';
import { api, type Account, type BankTx, type BtxStatus, type EnvelopeSummary, type Receipt } from '../../api';
import { attempt, confirmDo, useFetch, useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money, Stat, type Tone } from '../../components/ui';
import { FormModal, type FieldDef } from '../../components/Form';
import { fmtDate, thisMonth, today } from '../../format';

export const BTX_LABEL: Record<BtxStatus, string> = {
  unmatched: 'Non rapproché', matched: 'Rapproché', needs_receipt: 'Ticket manquant', needs_info: 'À préciser', joker: 'Joker', ignored: 'Ignoré',
};
const TONE: Record<BtxStatus, Tone> = { unmatched: 'warn', matched: 'ok', needs_receipt: 'bad', needs_info: 'bad', joker: 'info', ignored: 'neutral' };
const TODO = 'unmatched,needs_receipt,needs_info';

export function ReconcileTab() {
  const [filter, setFilter] = useState(TODO);
  const list = useList<BankTx>('bank-transactions', { status: filter, sort: '-booked_on' });
  const receipts = useList<Receipt>('receipts');
  const accounts = useList<Account>('accounts', { is_bank: 'true' });
  const jok = useFetch<EnvelopeSummary>(`/api/finance/envelopes?month=${thisMonth()}`);
  const [noteFor, setNoteFor] = useState<BankTx | null>(null);
  const [jokerFor, setJokerFor] = useState<BankTx | null>(null);
  const [creating, setCreating] = useState(false);

  const byTx = useMemo(() => {
    const m = new Map<number, Receipt[]>();
    for (const r of receipts.items) if (r.bank_tx_id !== null) m.set(r.bank_tx_id, [...(m.get(r.bank_tx_id) ?? []), r]);
    return m;
  }, [receipts.items]);
  const reload = () => { list.reload(); jok.reload(); };

  const setStatus = async (t: BankTx, status: BtxStatus) => {
    await attempt(() => api.patch(`/api/bank-transactions/${t.id}`, { status }));
    reload();
  };
  const unjoker = async (t: BankTx) => {
    if (!confirmDo('Retirer le joker ? La transaction repassera en « À préciser ».')) return;
    await attempt(() => api.del(`/api/bank-transactions/${t.id}/joker`), 'Joker retiré');
    reload();
  };

  const jk = jok.data?.jokers;
  const noteFields: FieldDef[] = [{ name: 'note', label: 'Note / justification', type: 'textarea', nullable: true, maxLength: 1000 }];
  const txFields: FieldDef[] = [
    { name: 'account_id', label: 'Compte bancaire', type: 'select', numeric: true, required: true, options: accounts.items.map((a) => ({ value: String(a.id), label: `${a.code} ${a.name}` })) },
    { name: 'booked_on', label: 'Date', type: 'date', required: true },
    { name: 'amount_cents', label: 'Montant (négatif = débit)', type: 'money', required: true },
    { name: 'counterparty', label: 'Contrepartie', type: 'text', nullable: true, maxLength: 200 },
    { name: 'description', label: 'Description', type: 'textarea', nullable: true, maxLength: 500 },
  ];

  return (
    <>
      <div className="stats compact">
        <Stat label="Jokers utilisés ce mois" tone={jk && jk.used >= jk.limit ? 'bad' : 'info'}>{jk ? `${jk.used} / ${jk.limit}` : '…'}</Stat>
      </div>
      <div className="filters">
        <div className="field"><label htmlFor="r-st">Statut</label>
          <select id="r-st" value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value={TODO}>À traiter</option>
            {(Object.keys(BTX_LABEL) as BtxStatus[]).map((s) => <option key={s} value={s}>{BTX_LABEL[s]}</option>)}
            <option value="">Tous</option>
          </select></div>
        <span className="spacer" />
        <button type="button" onClick={() => setCreating(true)}>＋ Transaction</button>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.loaded && <Loading />}
      {list.loaded && !list.items.length && <Empty>Rien à traiter ici. 🎉</Empty>}
      <div className="stack">
        {list.items.map((t) => {
          const rs = byTx.get(t.id) ?? [];
          return (
            <Card key={t.id} className="btx">
              <div className="card-head">
                <div>
                  <strong>{fmtDate(t.booked_on)}</strong> · {t.counterparty ?? 'Sans contrepartie'}
                  {t.description && <div className="muted">{t.description}</div>}
                </div>
                <div className="right">
                  <Money cents={t.amount_cents} className="big" />
                  <div><Badge tone={TONE[t.status]}>{BTX_LABEL[t.status]}</Badge></div>
                </div>
              </div>
              {t.note && <p className="note">📝 {t.note}</p>}
              {rs.length > 0 && (
                <ul className="plain-list small-text">
                  {rs.map((r) => <li key={r.id}>🧾 {r.merchant} · {fmtDate(r.purchased_on)} · <Money cents={r.total_cents} /></li>)}
                </ul>
              )}
              <div className="card-foot wrap">
                {t.status !== 'matched' && <button type="button" className="small primary" onClick={() => void setStatus(t, 'matched')}>Rapproché</button>}
                {t.status !== 'needs_receipt' && t.status !== 'joker' && <button type="button" className="small" onClick={() => void setStatus(t, 'needs_receipt')}>Ticket manquant</button>}
                {t.status !== 'needs_info' && t.status !== 'joker' && <button type="button" className="small" onClick={() => void setStatus(t, 'needs_info')}>À préciser</button>}
                {t.status !== 'ignored' && t.status !== 'joker' && <button type="button" className="small" onClick={() => void setStatus(t, 'ignored')}>Ignorer</button>}
                <button type="button" className="small" onClick={() => setNoteFor(t)}>Note</button>
                {t.status === 'joker'
                  ? <button type="button" className="small danger" onClick={() => void unjoker(t)}>Retirer le joker</button>
                  : t.amount_cents < 0 && <button type="button" className="small" onClick={() => setJokerFor(t)}>🃏 Joker</button>}
              </div>
            </Card>
          );
        })}
      </div>

      {noteFor && (
        <FormModal title="Note" fields={noteFields} row={noteFor as never}
          onSave={async (p) => { await api.patch(`/api/bank-transactions/${noteFor.id}`, p); reload(); }}
          onClose={() => setNoteFor(null)} />
      )}
      {jokerFor && (
        <FormModal title="Utiliser un joker" fields={[{ name: 'note', label: 'Note (optionnelle)', type: 'textarea', maxLength: 500 }]}
          intro={<p className="muted">Dépense imprévue sans justificatif : {jk ? `${jk.used}/${jk.limit} jokers utilisés ce mois.` : ''} Le quota est vérifié par le serveur.</p>}
          submitLabel="Utiliser un joker"
          onSave={async (p) => { await api.post(`/api/bank-transactions/${jokerFor.id}/joker`, p); reload(); }}
          onClose={() => setJokerFor(null)} />
      )}
      {creating && (
        <FormModal title="Nouvelle transaction" fields={txFields} defaults={{ booked_on: today(), account_id: accounts.items[0]?.id }}
          onSave={async (p) => { await api.post('/api/bank-transactions', p); reload(); }}
          onClose={() => setCreating(false)} />
      )}
    </>
  );
}


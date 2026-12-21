import { useState } from 'react';
import type { Receipt, ReceiptItem } from '../../api';
import { useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money } from '../../components/ui';
import { fmtDate } from '../../format';

const METHOD: Record<string, string> = { card: 'Carte', cash: 'Espèces', twint: 'TWINT', transfer: 'Virement', other: 'Autre' };

export function ReceiptsTab() {
  const [q, setQ] = useState('');
  const list = useList<Receipt>('receipts', { q: q.trim(), sort: '-purchased_on' });
  const [open, setOpen] = useState<number | null>(null);
  return (
    <>
      <div className="filters">
        <div className="field grow"><label htmlFor="rc-q">Recherche</label>
          <input id="rc-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Commerçant, notes…" /></div>
      </div>
      <p className="muted">Les tickets sont ajoutés via Claude (photo → ingestion). Cette vue est en lecture seule.</p>
      <ErrorBox error={list.error} />
      {list.loading && !list.loaded && <Loading />}
      {list.loaded && !list.items.length && <Empty>Aucun ticket.</Empty>}
      <div className="stack">
        {list.items.map((r) => (
          <Card key={r.id}>
            <div className="card-head">
              <div>
                <h2>{r.merchant}</h2>
                <div className="muted">
                  {fmtDate(r.purchased_on)} {r.payment_method && <Badge>{METHOD[r.payment_method] ?? r.payment_method}</Badge>}
                  {r.bank_tx_id ? <> <Badge tone="ok">Rapproché</Badge></> : <> <Badge tone="warn">Non rapproché</Badge></>}
                </div>
              </div>
              <Money cents={r.total_cents} className="big" />
            </div>
            {r.notes && <p>{r.notes}</p>}
            <button type="button" className="small" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
              {open === r.id ? 'Masquer les articles' : 'Voir les articles'}
            </button>
            {open === r.id && <Items id={r.id} />}
          </Card>
        ))}
      </div>
    </>
  );
}

function Items({ id }: { id: number }) {
  const items = useList<ReceiptItem>('receipt-items', { receipt_id: id });
  if (items.loading) return <Loading />;
  if (!items.items.length) return <Empty>Aucun article détaillé.</Empty>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th>Article</th><th>Catégorie</th><th className="num">Qté</th><th className="num">Total</th></tr></thead>
        <tbody>
          {items.items.map((i) => (
            <tr key={i.id}><td>{i.label}</td><td>{i.category ?? ''}</td><td className="num">{i.quantity}</td><td className="num"><Money cents={i.total_cents} /></td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

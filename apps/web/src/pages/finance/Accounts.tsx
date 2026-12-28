import { useState } from 'react';
import { api, type Account, type AccountType, type Balance } from '../../api';
import { useFetch, useList } from '../../hooks';
import { Badge, Empty, ErrorBox, Loading, Money, Card, Stat } from '../../components/ui';
import { Modal } from '../../components/Modal';
import { FormModal, opts, type FieldDef } from '../../components/Form';
import { fmtDate } from '../../format';

const TYPES: [AccountType, string][] = [
  ['asset', 'Actifs'], ['liability', 'Passifs'], ['equity', 'Fonds propres'], ['income', 'Produits'], ['expense', 'Charges'],
];
const TYPE_ONE: [string, string][] = [['asset', 'Actif'], ['liability', 'Passif'], ['equity', 'Fonds propres'], ['income', 'Produit'], ['expense', 'Charge']];

interface Ledger {
  account: Account; opening_balance_cents: number; closing_balance_cents: number;
  lines: { id: number; entry_id: number; entry_date: string; description: string; reference: string | null; debit_cents: number; credit_cents: number; memo: string | null; balance_cents: number }[];
}

export function AccountsTab() {
  const bal = useFetch<Balance[]>('/api/finance/balances');
  const accs = useList<Account>('accounts', { sort: 'code' });
  const [ledgerId, setLedgerId] = useState<number | null>(null);
  const [editing, setEditing] = useState<Account | 'new' | null>(null);

  const fields: FieldDef[] = [
    { name: 'code', label: 'Code', type: 'text', required: true, maxLength: 20, hint: 'Lettres, chiffres, point, tiret' },
    { name: 'name', label: 'Nom', type: 'text', required: true, maxLength: 100 },
    { name: 'type', label: 'Type', type: 'select', required: true, options: opts(TYPE_ONE) },
    { name: 'iban', label: 'IBAN', type: 'text', nullable: true, maxLength: 34, hint: 'Sans espaces, en majuscules' },
    { name: 'currency', label: 'Devise', type: 'text', maxLength: 3 },
    { name: 'is_bank', label: 'Compte bancaire', type: 'checkbox' },
    { name: 'archived', label: 'Archivé', type: 'checkbox' },
  ];
  const reload = () => { bal.reload(); accs.reload(); };
  const total = (keep: (a: Balance) => boolean) => (bal.data ?? []).filter(keep).reduce((s, a) => s + a.balance_cents, 0);
  const bank = total((a) => a.type === 'asset' && a.is_bank === 1);
  const otherAssets = total((a) => a.type === 'asset' && a.is_bank !== 1);
  const debts = total((a) => a.type === 'liability');

  return (
    <>
      <div className="toolbar">
        <span className="spacer" />
        <button type="button" className="primary" onClick={() => setEditing('new')}>＋ Compte</button>
      </div>
      <ErrorBox error={bal.error} />
      {bal.loading && !bal.data && <Loading />}
      {bal.data && !bal.data.length && <Empty>Aucun compte.</Empty>}
      {bal.data && bal.data.length > 0 && (
        <div className="stats">
          <Stat label="Patrimoine net" tone={bank + otherAssets - debts < 0 ? 'bad' : 'ok'}><Money cents={bank + otherAssets - debts} /></Stat>
          <Stat label="Comptes bancaires"><Money cents={bank} /></Stat>
          <Stat label="Titres et autres actifs"><Money cents={otherAssets} /> <span className="stat-sub">non disponibles</span></Stat>
          <Stat label="Dettes"><Money cents={debts} /></Stat>
        </div>
      )}
      {TYPES.map(([type, name]) => {
        const rows = bal.data?.filter((a) => a.type === type) ?? [];
        if (!rows.length) return null;
        const total = rows.reduce((s, a) => s + a.balance_cents, 0);
        return (
          <Card key={type}>
            <div className="card-head"><h2>{name}</h2><Money cents={total} className="big" /></div>
            <ul className="plain-list">
              {rows.map((a) => (
                <li key={a.id} className="row">
                  <button type="button" className="link task-main" onClick={() => setLedgerId(a.id)}>
                    <span className="mono">{a.code}</span> {a.name} {a.is_bank === 1 && <Badge tone="info">Banque</Badge>} {a.archived === 1 && <Badge>Archivé</Badge>}
                  </button>
                  <Money cents={a.balance_cents} />
                  <button type="button" className="small" onClick={() => { const row = accs.items.find((x) => x.id === a.id); if (row) setEditing(row); }}>Modifier</button>
                </li>
              ))}
            </ul>
          </Card>
        );
      })}
      {ledgerId !== null && <LedgerModal id={ledgerId} onClose={() => setLedgerId(null)} />}
      {editing && (
        <FormModal
          title={editing === 'new' ? 'Nouveau compte' : 'Modifier le compte'}
          fields={fields}
          row={editing === 'new' ? null : (editing as never)}
          defaults={{ type: 'expense', currency: 'CHF' }}
          onSave={async (p, mode) => {
            if (mode === 'update') await api.patch(`/api/accounts/${(editing as Account).id}`, p);
            else await api.post('/api/accounts', p);
            reload();
          }}
          onDelete={editing === 'new' ? undefined : async () => { await api.del(`/api/accounts/${(editing as Account).id}`); reload(); }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function LedgerModal({ id, onClose }: { id: number; onClose: () => void }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const q = new URLSearchParams();
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  const l = useFetch<Ledger>(`/api/finance/ledger/${id}${q.size ? `?${q}` : ''}`);
  return (
    <Modal title={l.data ? `Grand livre — ${l.data.account.code} ${l.data.account.name}` : 'Grand livre'} onClose={onClose} wide>
      <div className="filters">
        <div className="field"><label htmlFor="lg-from">Du</label><input id="lg-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div className="field"><label htmlFor="lg-to">Au</label><input id="lg-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
      </div>
      <ErrorBox error={l.error} />
      {l.loading && !l.data && <Loading />}
      {l.data && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Date</th><th>Libellé</th><th className="num">Débit</th><th className="num">Crédit</th><th className="num">Solde</th></tr></thead>
            <tbody>
              <tr className="muted"><td colSpan={4}>Solde d’ouverture</td><td className="num"><Money cents={l.data.opening_balance_cents} /></td></tr>
              {l.data.lines.map((x) => (
                <tr key={x.id}>
                  <td className="nowrap">{fmtDate(x.entry_date)}</td>
                  <td>{x.description}{x.memo && <div className="muted small-text">{x.memo}</div>}</td>
                  <td className="num">{x.debit_cents ? <Money cents={x.debit_cents} /> : ''}</td>
                  <td className="num">{x.credit_cents ? <Money cents={x.credit_cents} /> : ''}</td>
                  <td className="num"><Money cents={x.balance_cents} /></td>
                </tr>
              ))}
              <tr><th colSpan={4}>Solde de clôture</th><th className="num"><Money cents={l.data.closing_balance_cents} /></th></tr>
            </tbody>
          </table>
          {!l.data.lines.length && <Empty>Aucun mouvement validé sur la période.</Empty>}
        </div>
      )}
    </Modal>
  );
}

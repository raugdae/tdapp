import { useEffect, useState } from 'react';
import { api, type BankTx } from '../../api';
import { errMsg, toast } from '../../hooks';
import { ErrorBox, Loading, Money } from '../../components/ui';
import { Modal } from '../../components/Modal';
import { fmtDate, fmtMoney } from '../../format';

/** Crédit d'épargne par arrondi (Raiffeisen) : il se rattache à son achat, il ne se comptabilise jamais seul. */
export const isRoundupCredit = (t: BankTx) => t.amount_cents > 0 && /^Crédit issu de l['’]épargne par arrondi/i.test(t.description ?? '');

interface EntryView {
  entry_id: number; entry_date: string; description: string;
  lines: { account_code: string; account_name: string; envelope_name: string | null; debit_cents: number; credit_cents: number; memo: string | null }[];
}
interface Preview {
  dry_run: boolean; note: string;
  undone?: EntryView | EntryView[]; new_entry?: EntryView | null;
  purchase?: { id: number; booked_on: string; amount_cents: number; counterparty: string | null; purchased_at: string | null };
  net_purchase_cents?: number; released_receipts?: { id: number; merchant: string }[];
  reversed?: EntryView; kept?: EntryView;
}

function EntryTable({ e, title }: { e: EntryView; title: string }) {
  return (
    <div>
      <h3>{title} : n° {e.entry_id} du {fmtDate(e.entry_date)} – {e.description}</h3>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Compte</th><th>Enveloppe</th><th className="num">Débit</th><th className="num">Crédit</th></tr></thead>
          <tbody>
            {e.lines.map((l, i) => (
              <tr key={i}>
                <td>{l.account_code} {l.account_name}{l.memo && <div className="muted small-text">{l.memo}</div>}</td>
                <td>{l.envelope_name ?? ''}</td>
                <td className="num">{l.debit_cents ? <Money cents={l.debit_cents} /> : ''}</td>
                <td className="num">{l.credit_cents ? <Money cents={l.credit_cents} /> : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Annuler un rapprochement (unbook) ou rattacher un arrondi à son achat (link) : aperçu calculé par le serveur
 * (même chemin que l'écriture, rien d'écrit), puis confirmation.
 */
export type BankAction = 'unbook' | 'link' | 'merge';
const PATHS: Record<BankAction, string> = { unbook: 'unbook', link: 'link-roundup', merge: 'merge-transfer' };
const TITLES: Record<BankAction, (t: BankTx) => string> = {
  unbook: (t) => `Annuler le rapprochement – ${fmtMoney(t.amount_cents)}`,
  link: (t) => `Rattacher l’arrondi de ${fmtMoney(t.amount_cents)} à son achat`,
  merge: (t) => `Fusionner le virement interne de ${fmtMoney(Math.abs(t.amount_cents))}`,
};
const DONE: Record<BankAction, string> = { unbook: 'Rapprochement annulé', link: 'Arrondi rattaché à son achat', merge: 'Virement fusionné : une seule écriture' };

export function BankActionModal({ tx, action, onClose, onDone }: { tx: BankTx; action: BankAction; onClose: () => void; onDone: () => void }) {
  const path = `/api/bank-transactions/${tx.id}/${PATHS[action]}`;
  const [purchaseId, setPurchaseId] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const body = (dryRun: boolean) => ({ dry_run: dryRun, ...(action === 'link' && purchaseId.trim() ? { purchase_id: Number(purchaseId.trim()) } : {}) });
  const load = async () => {
    setBusy(true);
    setError(null);
    setPreview(null);
    try { setPreview(await api.post<Preview>(path, body(true))); } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, []);

  const confirm = async () => {
    setBusy(true);
    try {
      await api.post(path, body(false));
      toast(DONE[action]);
      onDone();
      onClose();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  const undone = preview?.undone ? (Array.isArray(preview.undone) ? preview.undone : [preview.undone]) : [];
  return (
    <Modal title={TITLES[action](tx)} onClose={onClose} wide>
      <div className="form">
        <p className="muted">{fmtDate(tx.booked_on)} · {tx.counterparty} {tx.description && <span className="pre small-text">{`\n${tx.description}`}</span>}</p>
        {action === 'link' && (
          <div className="row">
            <div className="field"><label htmlFor="ba-p">N° de l’achat (si plusieurs correspondent)</label>
              <input id="ba-p" inputMode="numeric" value={purchaseId} onChange={(e) => setPurchaseId(e.target.value)} placeholder="auto" /></div>
            <button type="button" className="small" disabled={busy} onClick={() => void load()}>Recalculer l’aperçu</button>
          </div>
        )}
        {busy && !preview && <Loading text="Calcul de l’aperçu…" />}
        {preview && (
          <>
            {preview.purchase && (
              <p>Achat #{preview.purchase.id} du {fmtDate(preview.purchase.booked_on)}{preview.purchase.purchased_at && ` (achat le ${fmtDate(preview.purchase.purchased_at.slice(0, 10))} à ${preview.purchase.purchased_at.slice(11)})`} · {preview.purchase.counterparty} · débit <Money cents={preview.purchase.amount_cents} />
                {preview.net_purchase_cents !== undefined && <> · net <Money cents={-preview.net_purchase_cents} /></>}</p>
            )}
            {undone.map((e) => <EntryTable key={e.entry_id} e={e} title="Contre-passée" />)}
            {preview.reversed && <EntryTable e={preview.reversed} title="Contre-passée (doublon)" />}
            {preview.kept && <EntryTable e={preview.kept} title="Conservée pour les deux jambes" />}
            {preview.new_entry && <EntryTable e={preview.new_entry} title="Nouvelle écriture" />}
            {!!preview.released_receipts?.length && <p className="small-text">Tickets libérés : {preview.released_receipts.map((r) => r.merchant).join(', ')}</p>}
            <p className="muted small-text">Rien n’est encore écrit. {preview.note}</p>
          </>
        )}
        <ErrorBox error={error} />
        <div className="form-actions">
          <span className="spacer" />
          <button type="button" onClick={onClose} disabled={busy && !!preview}>Annuler</button>
          <button type="button" className={action === 'link' ? 'primary' : 'danger'} disabled={busy || !preview} onClick={() => void confirm()}>
            {action === 'unbook' ? 'Confirmer l’annulation' : action === 'merge' ? 'Confirmer la fusion' : 'Confirmer le rattachement'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

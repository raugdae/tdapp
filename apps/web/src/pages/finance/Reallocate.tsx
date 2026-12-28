import { useEffect, useState } from 'react';
import { api, type Account, type EntryAllocation, type Envelope, type ReallocationResult } from '../../api';
import { errMsg, toast, useFetch, useList } from '../../hooks';
import { Badge, ErrorBox, Loading, Money } from '../../components/ui';
import { Modal } from '../../components/Modal';
import { centsToInput, fmtDate, fmtDateTime, fmtMoney, parseMoney } from '../../format';

interface Row { account_id: string; envelope_id: string; amount: string; memo: string }

/**
 * Correction de la ventilation (compte + enveloppe) d'une écriture du rapprochement, d'un ticket ou d'un relevé de carte.
 * Le montant total et le lien bancaire ne changent pas : le serveur passe une écriture de reclassement (aperçu → confirmation).
 */
export function ReallocateModal({ entryId, onClose, onDone }: { entryId: number; onClose: () => void; onDone: () => void }) {
  const a = useFetch<EntryAllocation>(`/api/journal/${entryId}/allocation`);
  const accounts = useList<Account>('accounts', { archived: 'false', sort: 'code' });
  const envelopes = useList<Envelope>('envelopes', { archived: 'false' });
  const [rows, setRows] = useState<Row[] | null>(null);
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<ReallocationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const data = a.data;
  useEffect(() => {
    if (data && rows === null) {
      setRows(data.allocation.map((l) => ({ account_id: String(l.account_id), envelope_id: l.envelope_id ? String(l.envelope_id) : '', amount: centsToInput(l.amount_cents), memo: l.memo ?? '' })));
    }
  }, [data, rows]);

  const candidates = accounts.items.filter((x) => (x.type === 'expense' || x.type === 'income') && !x.is_bank);
  const edit = (fn: (rs: Row[]) => Row[]) => { setRows((rs) => fn(rs ?? [])); setPreview(null); setError(null); };
  const setRow = (i: number, patch: Partial<Row>) => edit((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const pickEnvelope = (i: number, envelopeId: string) => {
    const env = envelopes.items.find((x) => String(x.id) === envelopeId);
    const r = rows?.[i];
    // Changer d'enveloppe propose son compte de charge (modifiable)
    setRow(i, { envelope_id: envelopeId, ...(env?.expense_account_id && r ? { account_id: String(env.expense_account_id) } : {}) });
  };
  const sum = (rows ?? []).reduce((s, r) => s + (parseMoney(r.amount) ?? 0), 0);
  const total = data?.total_cents ?? 0;

  const send = async (dryRun: boolean) => {
    setError(null);
    try {
      const splits = (rows ?? []).map((r, i) => {
        const c = parseMoney(r.amount);
        if (!r.account_id) throw new Error(`Ligne ${i + 1} : choisissez un compte`);
        if (c === null || c <= 0) throw new Error(`Ligne ${i + 1} : montant invalide`);
        return { account_id: Number(r.account_id), envelope_id: r.envelope_id ? Number(r.envelope_id) : null, amount_cents: c, ...(r.memo.trim() ? { memo: r.memo.trim() } : {}) };
      });
      if (sum !== total) throw new Error(`La ventilation doit rester égale à ${fmtMoney(total)}`);
      setBusy(true);
      const res = await api.post<ReallocationResult>(`/api/journal/${entryId}/reallocate`, { splits, ...(reason.trim() ? { reason: reason.trim() } : {}), dry_run: dryRun });
      if (dryRun) setPreview(res);
      else {
        toast(`Ventilation corrigée (écriture n° ${res.correction_entry.id})`);
        onDone();
        onClose();
      }
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Corriger la ventilation – écriture n° ${entryId}`} onClose={onClose} wide>
      <ErrorBox error={a.error} />
      {!data && !a.error && <Loading />}
      {data && (
        <div className="form">
          <p>
            <strong>{fmtDate(data.entry_date)}</strong> · {data.description}
            {data.bank_transaction && <span className="muted"> · mouvement bancaire #{data.bank_transaction.id} (<Money cents={data.bank_transaction.amount_cents} />)</span>}
          </p>
          <p className="muted small-text">
            Inchangé : {data.fixed_lines.map((l) => `${l.account_code} ${l.account_name} ${fmtMoney(l.debit_cents || l.credit_cents)}`).join(' · ') || '—'}.
            {' '}Le montant total ({fmtMoney(total)}) et le lien avec le mouvement restent ; seule la différence est passée, à la date d’origine.
          </p>
          {!data.correctable && <ErrorBox error={`Non corrigeable : ${data.not_correctable_reason ?? ''}`} />}
          {data.correctable && rows && (
            <>
              <div className="lines">
                {rows.map((r, i) => (
                  <fieldset key={i} className="line">
                    <legend>Ligne {i + 1}</legend>
                    <div className="field"><label htmlFor={`ra-env-${i}`}>Enveloppe</label>
                      <select id={`ra-env-${i}`} value={r.envelope_id} onChange={(e) => pickEnvelope(i, e.target.value)}>
                        <option value="">—</option>
                        {envelopes.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                      </select></div>
                    <div className="field"><label htmlFor={`ra-acc-${i}`}>Compte</label>
                      <select id={`ra-acc-${i}`} value={r.account_id} onChange={(e) => setRow(i, { account_id: e.target.value })}>
                        <option value="">Choisir…</option>
                        {candidates.map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}
                      </select></div>
                    <div className="field"><label htmlFor={`ra-amt-${i}`}>Montant</label>
                      <input id={`ra-amt-${i}`} inputMode="decimal" value={r.amount} placeholder="0.00" onChange={(e) => setRow(i, { amount: e.target.value })} /></div>
                    <div className="field"><label htmlFor={`ra-memo-${i}`}>Précision</label>
                      <input id={`ra-memo-${i}`} value={r.memo} maxLength={200} onChange={(e) => setRow(i, { memo: e.target.value })} /></div>
                    {rows.length > 1 && <button type="button" className="small danger" onClick={() => edit((rs) => rs.filter((_, j) => j !== i))}>Retirer</button>}
                  </fieldset>
                ))}
              </div>
              <button type="button" className="small" onClick={() => edit((rs) => [...rs, { account_id: '', envelope_id: '', amount: sum < total ? centsToInput(total - sum) : '', memo: '' }])}>＋ Ligne</button>
              <p className={`balance ${sum === total ? 'ok' : 'bad'}`} role="status">
                Ventilé {fmtMoney(sum)} sur {fmtMoney(total)} · {sum === total ? '✔ Montant respecté' : `Écart ${fmtMoney(sum - total)}`}
              </p>
              <div className="field"><label htmlFor="ra-reason">Motif de la correction</label>
                <input id="ra-reason" value={reason} maxLength={500} placeholder="Ex. c’était un cadeau, pas des courses" onChange={(e) => { setReason(e.target.value); setPreview(null); }} /></div>

              {preview && (
                <div>
                  <h3>Aperçu de l’écriture de correction ({fmtDate(preview.correction_entry.entry_date)})</h3>
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th>Compte</th><th>Enveloppe</th><th className="num">Débit</th><th className="num">Crédit</th></tr></thead>
                      <tbody>
                        {preview.correction_entry.lines.map((l, i) => (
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
                  <p className="muted small-text">Rien n’est encore écrit. {preview.note}</p>
                </div>
              )}
              <ErrorBox error={error} />
              <div className="form-actions">
                <span className="spacer" />
                <button type="button" onClick={onClose} disabled={busy}>Annuler</button>
                {preview
                  ? <button type="button" className="primary" disabled={busy} onClick={() => void send(false)}>Confirmer la correction</button>
                  : <button type="button" className="primary" disabled={busy || sum !== total} onClick={() => void send(true)}>Aperçu</button>}
              </div>
            </>
          )}

          {data.corrections.length > 0 && (
            <details className="small-text" open={!data.correctable}>
              <summary>Corrections précédentes ({data.corrections.length})</summary>
              <ul className="plain-list">
                {data.corrections.map((c) => (
                  <li key={c.id}>
                    {fmtDateTime(c.created_at)} · écriture n° {c.correction_entry_id} · {c.channel === 'mcp' ? 'via Claude' : 'dans l’app'}
                    {c.reversed_by && <> · <Badge tone="neutral">annulée (n° {c.reversed_by})</Badge></>}
                    {c.reason && <div>Motif : {c.reason}</div>}
                    <div className="muted">
                      {c.before.map((l) => `${l.envelope_name ?? l.account_name} ${fmtMoney(l.amount_cents)}`).join(' + ')}
                      {' → '}
                      {c.after.map((l) => `${l.envelope_name ?? l.account_name} ${fmtMoney(l.amount_cents)}`).join(' + ')}
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </Modal>
  );
}

import { useState, type FormEvent } from 'react';
import { api, type Account, type Envelope, type JournalEntry } from '../../api';
import { attempt, confirmDo, errMsg, useFetch, useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money } from '../../components/ui';
import { Modal } from '../../components/Modal';
import { centsToInput, fmtDate, fmtMoney, parseMoney, today } from '../../format';
import { ReallocateModal } from './Reallocate';

export function JournalTab() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [status, setStatus] = useState('');
  const [editing, setEditing] = useState<JournalEntry | 'new' | null>(null);
  const [fixing, setFixing] = useState<number | null>(null);
  const p = new URLSearchParams({ limit: '300' });
  if (from) p.set('from', from);
  if (to) p.set('to', to);
  if (status) p.set('status', status);
  const j = useFetch<{ items: JournalEntry[]; total: number }>(`/api/journal?${p}`);
  const data = j.data;
  const error = j.error;
  const reload = j.reload;

  const items = data?.items ?? [];
  const sum = (f: 'debit_cents' | 'credit_cents') => items.reduce((s, e) => s + e.lines.reduce((a, l) => a + l[f], 0), 0);

  const post = async (e: JournalEntry) => { await attempt(() => api.post(`/api/journal/${e.id}/post`), 'Écriture validée'); reload(); };
  const reverse = async (e: JournalEntry) => {
    if (!confirmDo('Créer l’écriture inverse (contre-passation) à la date du jour ?')) return;
    await attempt(() => api.post(`/api/journal/${e.id}/reverse`, { date: today() }), 'Contre-passation créée');
    reload();
  };
  const del = async (e: JournalEntry) => {
    if (!confirmDo('Supprimer ce brouillon ?')) return;
    await attempt(() => api.del(`/api/journal/${e.id}`), 'Brouillon supprimé');
    reload();
  };

  return (
    <>
      <div className="filters">
        <div className="field"><label htmlFor="j-from">Du</label><input id="j-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div className="field"><label htmlFor="j-to">Au</label><input id="j-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        <div className="field"><label htmlFor="j-st">Statut</label>
          <select id="j-st" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Tous</option><option value="posted">Validées</option><option value="draft">Brouillons</option>
          </select></div>
        <span className="spacer" />
        <button type="button" className="primary" onClick={() => setEditing('new')}>＋ Écriture</button>
      </div>
      <ErrorBox error={error} />
      {!data && !error && <Loading />}
      {data && !items.length && <Empty>Aucune écriture pour cette période.</Empty>}
      <div className="stack">
        {items.map((e) => (
          <Card key={e.id} className="entry">
            <div className="card-head">
              <div>
                <strong>{fmtDate(e.entry_date)}</strong> · n° {e.id}{e.reference ? ` · réf. ${e.reference}` : ''}
                <h3>{e.description}</h3>
              </div>
              <div className="badges">
                <Badge tone={e.status === 'posted' ? 'ok' : 'warn'}>{e.status === 'posted' ? 'Validée' : 'Brouillon'}</Badge>
                {e.reverses_id && <Badge tone="info">Contre-passe n° {e.reverses_id}</Badge>}
                {e.corrects_id && <Badge tone="info">Corrige la ventilation du n° {e.corrects_id}</Badge>}
                {!!e.correction_count && <Badge tone="warn">Ventilation corrigée ({e.correction_count})</Badge>}
              </div>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Compte</th><th>Enveloppe</th><th className="num">Débit</th><th className="num">Crédit</th></tr></thead>
                <tbody>
                  {e.lines.map((l) => (
                    <tr key={l.id}>
                      <td>{l.account_code} {l.account_name}{l.memo && <div className="muted small-text">{l.memo}</div>}</td>
                      <td>{l.envelope_name ?? ''}</td>
                      <td className="num">{l.debit_cents ? <Money cents={l.debit_cents} /> : ''}</td>
                      <td className="num">{l.credit_cents ? <Money cents={l.credit_cents} /> : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="card-foot">
              {e.status === 'draft' ? (
                <>
                  <button type="button" className="small primary" onClick={() => void post(e)}>Valider</button>
                  <button type="button" className="small" onClick={() => setEditing(e)}>Modifier</button>
                  <button type="button" className="small danger" onClick={() => void del(e)}>Supprimer</button>
                </>
              ) : (
                <>
                  {(e.correctable || !!e.correction_count) && <button type="button" className="small" onClick={() => setFixing(e.id)}>{e.correctable ? 'Corriger la ventilation' : 'Historique des corrections'}</button>}
                  <button type="button" className="small" onClick={() => void reverse(e)}>Contre-passer</button>
                </>
              )}
            </div>
          </Card>
        ))}
      </div>
      {items.length > 0 && (
        <p className="totals">Totaux affichés ({data?.total} écriture(s) au total) : débit <Money cents={sum('debit_cents')} /> · crédit <Money cents={sum('credit_cents')} /></p>
      )}
      {fixing !== null && <ReallocateModal entryId={fixing} onClose={() => setFixing(null)} onDone={reload} />}
      {editing && <EntryModal entry={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={reload} />}
    </>
  );
}

interface LineState { account_id: string; side: 'debit' | 'credit'; amount: string; envelope_id: string; memo: string }
const blank = (side: 'debit' | 'credit'): LineState => ({ account_id: '', side, amount: '', envelope_id: '', memo: '' });

function EntryModal({ entry, onClose, onSaved }: { entry: JournalEntry | null; onClose: () => void; onSaved: () => void }) {
  const accounts = useList<Account>('accounts', { archived: 'false', sort: 'code' });
  const envelopes = useList<Envelope>('envelopes', { archived: 'false' });
  const [date, setDate] = useState(entry?.entry_date ?? today());
  const [description, setDescription] = useState(entry?.description ?? '');
  const [reference, setReference] = useState(entry?.reference ?? '');
  const [lines, setLines] = useState<LineState[]>(
    entry
      ? entry.lines.map((l) => ({
        account_id: String(l.account_id), side: l.debit_cents ? 'debit' : 'credit',
        amount: centsToInput(l.debit_cents || l.credit_cents), envelope_id: l.envelope_id ? String(l.envelope_id) : '', memo: l.memo ?? '',
      }))
      : [blank('debit'), blank('credit')],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const setLine = (i: number, patch: Partial<LineState>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const cents = (l: LineState) => parseMoney(l.amount) ?? 0;
  const debit = lines.filter((l) => l.side === 'debit').reduce((s, l) => s + cents(l), 0);
  const credit = lines.filter((l) => l.side === 'credit').reduce((s, l) => s + cents(l), 0);
  const diff = debit - credit;

  const save = async (e: FormEvent, status: 'draft' | 'posted') => {
    e.preventDefault();
    setError(null);
    try {
      if (!description.trim()) throw new Error('Libellé obligatoire');
      const out = lines.map((l, i) => {
        const c = parseMoney(l.amount);
        if (!l.account_id) throw new Error(`Ligne ${i + 1} : choisissez un compte`);
        if (c === null || c <= 0) throw new Error(`Ligne ${i + 1} : montant invalide`);
        const o: Record<string, unknown> = { account_id: Number(l.account_id), [l.side === 'debit' ? 'debit_cents' : 'credit_cents']: c };
        if (l.envelope_id) o.envelope_id = Number(l.envelope_id);
        if (l.memo.trim()) o.memo = l.memo.trim();
        return o;
      });
      if (diff !== 0) throw new Error('L’écriture doit être équilibrée (débit = crédit)');
      setBusy(true);
      const head: Record<string, unknown> = { entry_date: date, description: description.trim() };
      if (reference.trim()) head.reference = reference.trim();
      else if (entry) head.reference = null;
      if (entry) {
        await api.patch(`/api/journal/${entry.id}`, { ...head, lines: out });
        if (status === 'posted') await api.post(`/api/journal/${entry.id}/post`);
      } else {
        await api.post('/api/journal', { ...head, status, lines: out });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={entry ? `Modifier le brouillon n° ${entry.id}` : 'Nouvelle écriture'} onClose={onClose} wide>
      <form className="form" onSubmit={(e) => void save(e, 'draft')}>
        <div className="form-grid">
          <div className="field"><label htmlFor="je-date">Date</label><input id="je-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></div>
          <div className="field"><label htmlFor="je-ref">Référence</label><input id="je-ref" value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} /></div>
          <div className="field span2"><label htmlFor="je-desc">Libellé</label><input id="je-desc" value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} required /></div>
        </div>
        <div className="lines">
          {lines.map((l, i) => (
            <fieldset key={i} className="line">
              <legend>Ligne {i + 1}</legend>
              <div className="field"><label htmlFor={`jl-acc-${i}`}>Compte</label>
                <select id={`jl-acc-${i}`} value={l.account_id} onChange={(e) => setLine(i, { account_id: e.target.value })}>
                  <option value="">Choisir…</option>
                  {accounts.items.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                </select></div>
              <div className="field"><label htmlFor={`jl-side-${i}`}>Sens</label>
                <select id={`jl-side-${i}`} value={l.side} onChange={(e) => setLine(i, { side: e.target.value as 'debit' | 'credit' })}>
                  <option value="debit">Débit</option><option value="credit">Crédit</option>
                </select></div>
              <div className="field"><label htmlFor={`jl-amt-${i}`}>Montant</label>
                <input id={`jl-amt-${i}`} inputMode="decimal" value={l.amount} placeholder="0.00" onChange={(e) => setLine(i, { amount: e.target.value })} /></div>
              <div className="field"><label htmlFor={`jl-env-${i}`}>Enveloppe</label>
                <select id={`jl-env-${i}`} value={l.envelope_id} onChange={(e) => setLine(i, { envelope_id: e.target.value })}>
                  <option value="">—</option>
                  {envelopes.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select></div>
              <div className="field"><label htmlFor={`jl-memo-${i}`}>Mémo</label>
                <input id={`jl-memo-${i}`} value={l.memo} maxLength={200} onChange={(e) => setLine(i, { memo: e.target.value })} /></div>
              {lines.length > 2 && <button type="button" className="small danger" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>Retirer</button>}
            </fieldset>
          ))}
        </div>
        <button type="button" className="small" onClick={() => setLines((ls) => [...ls, blank(diff > 0 ? 'credit' : 'debit')])}>＋ Ligne</button>
        <p className={`balance ${diff === 0 && debit > 0 ? 'ok' : 'bad'}`} role="status">
          Débit {fmtMoney(debit)} · Crédit {fmtMoney(credit)} · {diff === 0 ? (debit > 0 ? '✔ Équilibrée' : 'Saisissez des montants') : `Écart ${fmtMoney(Math.abs(diff))}`}
        </p>
        <ErrorBox error={error} />
        <div className="form-actions">
          <span className="spacer" />
          <button type="button" onClick={onClose} disabled={busy}>Annuler</button>
          <button type="submit" disabled={busy}>Enregistrer en brouillon</button>
          <button type="button" className="primary" disabled={busy} onClick={(e) => void save(e as unknown as FormEvent, 'posted')}>Valider</button>
        </div>
      </form>
    </Modal>
  );
}

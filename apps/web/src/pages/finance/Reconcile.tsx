import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  api, ApiError, type Account, type BankTx, type BtxStatus, type Envelope, type EnvelopeSummary, type ImportResult, type Receipt,
} from '../../api';
import { attempt, confirmDo, errMsg, toast, useFetch, useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money, Stat, type Tone } from '../../components/ui';
import { FormModal, type FieldDef } from '../../components/Form';
import { Modal } from '../../components/Modal';
import { fmtDate, fmtMoney, thisMonth } from '../../format';
import { ReallocateModal } from './Reallocate';
import { BankActionModal, isRoundupCredit, type BankAction } from './BankActions';

interface TransferLeg { transaction_id: number; account: string; booked_on: string; amount_cents: number; entry_id: number }
interface TransferDuplicate { keep: TransferLeg; drop: TransferLeg }

export const BTX_LABEL: Record<BtxStatus, string> = {
  unmatched: 'Non rapproché', matched: 'Rapproché', needs_receipt: 'Ticket manquant', needs_info: 'À préciser', joker: 'Joker', ignored: 'Historique / ignoré',
};
const TONE: Record<BtxStatus, Tone> = { unmatched: 'warn', matched: 'ok', needs_receipt: 'bad', needs_info: 'bad', joker: 'info', ignored: 'neutral' };
const TODO = 'unmatched,needs_receipt,needs_info';
const METHOD: Record<string, string> = { card: '💳', twint: '📱', transfer: '🏦', direct_debit: '🔁', cash: '💵', fee: '🧾', other: '•' };

export function ReconcileTab() {
  const [filter, setFilter] = useState(TODO);
  const [q, setQ] = useState('');
  const list = useList<BankTx>('bank-transactions', { status: filter, sort: '-booked_on', q: q.trim(), limit: 300 });
  const receipts = useList<Receipt>('receipts');
  const accounts = useList<Account>('accounts', { archived: 'false', sort: 'code' });
  const envelopes = useList<Envelope>('envelopes', { archived: 'false' });
  const jok = useFetch<EnvelopeSummary>(`/api/finance/envelopes?month=${thisMonth()}`);
  const [noteFor, setNoteFor] = useState<BankTx | null>(null);
  const [jokerFor, setJokerFor] = useState<BankTx | null>(null);
  const [bookFor, setBookFor] = useState<BankTx | null>(null);
  const [fixEntry, setFixEntry] = useState<number | null>(null);
  const [action, setAction] = useState<{ tx: BankTx; kind: BankAction } | null>(null);
  const dups = useFetch<{ items: TransferDuplicate[] }>('/api/bank/transfer-duplicates');

  const accName = useMemo(() => new Map(accounts.items.map((a) => [a.id, `${a.code} ${a.name}`])), [accounts.items]);
  const envName = useMemo(() => new Map(envelopes.items.map((e) => [e.id, e.name])), [envelopes.items]);
  const byTx = useMemo(() => {
    const m = new Map<number, Receipt[]>();
    for (const r of receipts.items) if (r.bank_tx_id !== null) m.set(r.bank_tx_id, [...(m.get(r.bank_tx_id) ?? []), r]);
    return m;
  }, [receipts.items]);
  const reload = () => { list.reload(); jok.reload(); receipts.reload(); dups.reload(); };

  const setStatus = async (t: BankTx, status: BtxStatus) => {
    await attempt(() => api.patch(`/api/bank-transactions/${t.id}`, { status }));
    reload();
  };
  const acceptSuggestion = async (t: BankTx) => {
    if (!t.suggestion) return;
    await attempt(() => api.post(`/api/bank-transactions/${t.id}/book`, { account_id: t.suggestion!.account_id, envelope_id: t.suggestion!.envelope_id }), 'Comptabilisé');
    reload();
  };
  const unjoker = async (t: BankTx) => {
    if (!confirmDo('Retirer le joker ? Son écriture est contre-passée et la transaction repasse en « À préciser ».')) return;
    await attempt(() => api.del(`/api/bank-transactions/${t.id}/joker`), 'Joker retiré');
    reload();
  };
  const rerun = async () => {
    const r = await attempt(() => api.post<ImportResult['reconcile']>('/api/bank/reconcile'));
    if (r) toast(`${Object.values(r.booked).reduce((a, b) => a + b, 0)} mouvement(s) comptabilisé(s) automatiquement`);
    reload();
  };

  const jk = jok.data?.jokers;
  const ledgerAccounts = accounts.items.filter((a) => a.type !== 'equity');

  return (
    <>
      <ImportCard bankAccounts={accounts.items.filter((a) => a.is_bank && a.type === 'asset')} onDone={reload} />
      {!!dups.data?.items.length && (
        <Card>
          <h2>Virements internes comptés deux fois</h2>
          <p className="muted small-text">Chaque jambe a sa propre écriture : la seconde est contre-passée et la jambe rattachée à l’écriture conservée.</p>
          <ul className="plain-list">
            {dups.data.items.map((d) => (
              <li key={d.drop.transaction_id} className="row wrap">
                <span>{fmtDate(d.drop.booked_on)} · <Money cents={Math.abs(d.drop.amount_cents)} /> · #{d.keep.transaction_id} {d.keep.account} (écriture n° {d.keep.entry_id}) ↔ #{d.drop.transaction_id} {d.drop.account} (écriture n° {d.drop.entry_id})</span>
                <span className="spacer" />
                <button type="button" className="small primary" onClick={() => setAction({ kind: 'merge', tx: { id: d.drop.transaction_id, booked_on: d.drop.booked_on, amount_cents: d.drop.amount_cents, counterparty: d.drop.account, description: null } as BankTx })}>Fusionner…</button>
              </li>
            ))}
          </ul>
        </Card>
      )}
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
        <div className="field grow"><label htmlFor="r-q">Recherche</label>
          <input id="r-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Commerçant, libellé, référence…" /></div>
        <button type="button" onClick={() => void rerun()}>↻ Rapprocher</button>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.loaded && <Loading />}
      {list.loaded && !list.items.length && <Empty>Rien à traiter ici. 🎉</Empty>}
      {list.total > list.items.length && <p className="muted">{list.items.length} affichés sur {list.total} — affinez avec la recherche.</p>}
      <div className="stack">
        {list.items.map((t) => {
          const rs = byTx.get(t.id) ?? [];
          const roundup = isRoundupCredit(t);
          const sug = roundup ? null : t.suggestion;
          return (
            <Card key={t.id} className="btx">
              <div className="card-head">
                <div>
                  <strong>{fmtDate(t.booked_on)}</strong> · <span aria-hidden="true">{METHOD[t.payment_method ?? 'other'] ?? '•'}</span> {t.counterparty ?? 'Sans contrepartie'}
                  {t.purchased_at && <span className="muted"> · achat le {fmtDate(t.purchased_at.slice(0, 10))} {t.purchased_at.slice(11)}</span>}
                  {t.description && t.description !== t.counterparty && <div className="muted small-text pre">{t.description}</div>}
                  {t.reference && <div className="muted small-text">Réf. {t.reference}</div>}
                </div>
                <div className="right">
                  <Money cents={t.amount_cents} className="big" />
                  {!!t.roundup_cents && t.amount_cents < 0 && (
                    <div className="muted small-text">achat <Money cents={-(Math.abs(t.amount_cents) - t.roundup_cents)} /> + <Money cents={t.roundup_cents} /> épargne</div>
                  )}
                  {!!t.roundup_of && <div className="muted small-text">arrondi de l’achat #{t.roundup_of}</div>}
                  <div><Badge tone={TONE[t.status]}>{BTX_LABEL[t.status]}</Badge></div>
                </div>
              </div>
              {t.details && t.details.length > 0 && (
                <ul className="plain-list small-text">
                  {t.details.map((d, i) => <li key={i}>↳ {d.counterparty ?? '—'} · <Money cents={d.amount_cents} />{d.reference && <span className="muted"> · {d.reference}</span>}</li>)}
                </ul>
              )}
              {t.note && <p className="note">📝 {t.note}</p>}
              {rs.length > 0 && (
                <ul className="plain-list small-text">
                  {rs.map((r) => <li key={r.id}>🧾 {r.merchant} · {fmtDate(r.purchased_on)} · <Money cents={r.total_cents} /></li>)}
                </ul>
              )}
              {sug && !t.entry_id && (
                <p className="small-text">💡 Suggestion : {accName.get(sug.account_id) ?? `compte #${sug.account_id}`}
                  {sug.envelope_id ? ` · enveloppe ${envName.get(sug.envelope_id) ?? sug.envelope_id}` : ''}
                  {sug.uses ? <span className="muted"> (déjà utilisée {sug.uses}×)</span> : null}</p>
              )}
              <div className="card-foot wrap">
                {!t.entry_id && sug && <button type="button" className="small primary" onClick={() => void acceptSuggestion(t)}>✓ Valider la suggestion</button>}
                {roundup && !t.roundup_of && <button type="button" className="small primary" onClick={() => setAction({ tx: t, kind: 'link' })}>🔗 Rattacher à l’achat</button>}
                {!t.entry_id && !roundup && <button type="button" className={`small ${sug ? '' : 'primary'}`} onClick={() => setBookFor(t)}>Comptabiliser…</button>}
                {!t.entry_id && t.status !== 'needs_receipt' && t.status !== 'joker' && <button type="button" className="small" onClick={() => void setStatus(t, 'needs_receipt')}>Ticket manquant</button>}
                {!t.entry_id && t.status !== 'ignored' && t.status !== 'joker' && <button type="button" className="small" onClick={() => void setStatus(t, 'ignored')}>Ignorer</button>}
                {!!t.entry_id && !t.roundup_of && !roundup && <button type="button" className="small" onClick={() => setFixEntry(t.entry_id)}>Corriger la ventilation</button>}
                {!!t.entry_id && !t.roundup_of && <button type="button" className="small" onClick={() => setAction({ tx: t, kind: 'unbook' })}>↶ Annuler le rapprochement</button>}
                <button type="button" className="small" onClick={() => setNoteFor(t)}>Note</button>
                {t.status === 'joker'
                  ? <button type="button" className="small danger" onClick={() => void unjoker(t)}>Retirer le joker</button>
                  : t.amount_cents < 0 && t.status !== 'matched' && <button type="button" className="small" onClick={() => setJokerFor(t)}>🃏 Joker</button>}
              </div>
            </Card>
          );
        })}
      </div>

      {bookFor && (
        <BookModal tx={bookFor} accounts={ledgerAccounts} envelopes={envelopes.items} onClose={() => setBookFor(null)} onDone={reload} />
      )}
      {action && <BankActionModal tx={action.tx} action={action.kind} onClose={() => setAction(null)} onDone={reload} />}
      {fixEntry !== null && <ReallocateModal entryId={fixEntry} onClose={() => setFixEntry(null)} onDone={reload} />}
      {noteFor && (
        <FormModal title="Note" fields={[{ name: 'note', label: 'Note / justification', type: 'textarea', nullable: true, maxLength: 1000 }]} row={noteFor as never}
          onSave={async (p) => { await api.patch(`/api/bank-transactions/${noteFor.id}`, p); reload(); }}
          onClose={() => setNoteFor(null)} />
      )}
      {jokerFor && (
        <FormModal title="Utiliser un joker" fields={[{ name: 'note', label: 'Note (optionnelle)', type: 'textarea', maxLength: 500 }]}
          intro={<p className="muted">Dépense imprévue sans justificatif : {jk ? `${jk.used}/${jk.limit} jokers utilisés ce mois.` : ''} Le quota est vérifié par le serveur. La dépense est comptabilisée aussitôt, sans enveloppe (6800 Divers), épargne par arrondi comprise.</p>}
          submitLabel="Utiliser un joker"
          onSave={async (p) => { await api.post(`/api/bank-transactions/${jokerFor.id}/joker`, p); reload(); }}
          onClose={() => setJokerFor(null)} />
      )}
    </>
  );
}

/** Comptabilisation d'un mouvement : un compte (+ enveloppe) ; la règle est mémorisée pour les prochaines fois. */
function BookModal({ tx, accounts, envelopes, onClose, onDone }: { tx: BankTx; accounts: Account[]; envelopes: Envelope[]; onClose: () => void; onDone: () => void }) {
  const debit = tx.amount_cents < 0;
  const purchase = debit && (tx.payment_method === 'card' || tx.payment_method === 'twint');
  const candidates = accounts.filter((a) => (debit ? a.type === 'expense' || a.type === 'asset' || a.type === 'liability' : a.type === 'income' || a.type === 'asset' || a.type === 'liability'));
  const fields: FieldDef[] = [
    { name: 'account_id', label: debit ? 'Compte de charge (ou de bilan)' : 'Compte de produit (ou de bilan)', type: 'select', numeric: true, required: true,
      options: candidates.filter((a) => a.id !== tx.account_id).map((a) => ({ value: String(a.id), label: `${a.code} ${a.name}` })) },
    { name: 'envelope_id', label: 'Enveloppe', type: 'select', numeric: true, nullable: true, options: envelopes.map((e) => ({ value: String(e.id), label: e.name })) },
    { name: 'memo', label: 'Précision', type: 'text', nullable: true, maxLength: 200, placeholder: 'Ex. cadeau anniversaire, pièces vélo…' },
    { name: 'remember', label: `Retenir pour « ${tx.counterparty ?? 'cette contrepartie'} » (suggestion la prochaine fois)`, type: 'checkbox' },
    ...(purchase ? [{ name: 'needs_receipt', label: 'Toujours exiger un ticket pour ce commerçant', type: 'checkbox' } as FieldDef] : []),
  ];
  // Pré-remplissage : suggestion, sinon compte lié à l'enveloppe choisie
  const defaults = {
    account_id: tx.suggestion?.account_id, envelope_id: tx.suggestion?.envelope_id ?? undefined, remember: true, needs_receipt: true,
  };
  return (
    <FormModal
      title={`Comptabiliser ${fmtMoney(tx.roundup_cents && debit ? -(Math.abs(tx.amount_cents) - tx.roundup_cents) : tx.amount_cents)} – ${tx.counterparty ?? ''}`}
      intro={<>
        <p className="muted">{fmtDate(tx.booked_on)} · {tx.description}</p>
        {!!tx.roundup_cents && debit && (
          <p className="muted">Débit {fmtMoney(tx.amount_cents)} dont {fmtMoney(tx.roundup_cents)} d’épargne par arrondi : seule la dépense nette est imputée à l’enveloppe, l’arrondi va automatiquement en épargne.</p>
        )}
      </>}
      fields={fields}
      defaults={defaults as never}
      submitLabel="Comptabiliser"
      onSave={async (p) => {
        const env = envelopes.find((e) => e.id === p.envelope_id);
        const body = { ...p, account_id: p.account_id ?? env?.expense_account_id };
        await api.post(`/api/bank-transactions/${tx.id}/book`, body);
        toast('Comptabilisé');
        onDone();
      }}
      onClose={onClose}
    />
  );
}

/** Import d'un relevé camt.053 (XML e-banking). */
function ImportCard({ bankAccounts, onDone }: { bankAccounts: Account[]; onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [from, setFrom] = useState(`${thisMonth()}-01`);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [pendingFile, setPendingFile] = useState<{ file: File; iban: string } | null>(null);
  const [accountId, setAccountId] = useState('');
  const imports = useFetch<{ id: number; created_at: string; account_name: string; period_from: string; period_to: string; inserted: number; duplicates: number; balance_ok: number }[]>('/api/bank/imports');

  const send = async (file: File, account?: string) => {
    setBusy(true);
    try {
      const r = await api.upload<ImportResult>('/api/bank/import', file, { reconcile_from: from, account_id: account });
      setResult(r);
      setPendingFile(null);
      onDone();
      imports.reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'unknown_iban') {
        setPendingFile({ file, iban: (e.details as { iban: string }).iban });
        setAccountId(String(bankAccounts.find((a) => !a.iban)?.id ?? bankAccounts[0]?.id ?? ''));
      } else toast(errMsg(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const onFile = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) void send(f);
  };
  const s = result?.statements[0];
  const r = result?.reconcile;

  return (
    <Card>
      <div className="card-head">
        <h2>Relevé bancaire (camt.053)</h2>
        <div className="row">
          <label className="inline small-text">Rapprocher à partir du{' '}
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="Date de début du rapprochement" />
          </label>
          <button type="button" className="primary" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Import…' : '📥 Importer'}</button>
          <input ref={input} type="file" accept=".xml,application/xml,text/xml" hidden onChange={onFile} />
        </div>
      </div>
      <p className="muted small-text">
        E-banking Raiffeisen → export ISO 20022 camt.053. Les mouvements antérieurs à la date choisie sont gardés comme historique,
        sans question. Réimporter une période qui chevauche ne crée aucun doublon.
      </p>
      {s && r && (
        <div className={`import-result ${s.balance_ok ? '' : 'bad'}`}>
          <strong>{s.account_name}</strong> · {fmtDate(s.period_from)} → {fmtDate(s.period_to)} :{' '}
          {s.inserted} nouveau(x) ({s.history} en historique), {s.duplicates} déjà connu(s).{' '}
          {s.balance_ok
            ? <Badge tone="ok">Soldes cohérents ({s.closing ? fmtMoney(s.closing.cents) : ''})</Badge>
            : <Badge tone="bad">Soldes incohérents : relevé incomplet ?</Badge>}
          <div className="small-text">
            Comptabilisés automatiquement : {r.booked.payments} facture(s)/paiement(s), {r.booked.receipts} ticket(s), {r.booked.transfers} virement(s) interne(s),
            {' '}{r.booked.cash} retrait(s), {r.booked.fees} frais{r.booked.jokers ? `, ${r.booked.jokers} joker(s) rattrapé(s)` : ''} · Tickets réclamés : {r.needs_receipt} · À préciser : {r.needs_info}
            {r.roundups && r.roundups.linked > 0 && <> · Arrondis épargnés reliés : {r.roundups.linked}{r.roundups.rebooked > 0 && ` (${r.roundups.rebooked} achat(s) recomptabilisé(s) au net)`}</>}
          </div>
        </div>
      )}
      {imports.data && imports.data.length > 0 && (
        <details className="small-text">
          <summary>Imports précédents</summary>
          <ul className="plain-list">
            {imports.data.map((i) => (
              <li key={i.id}>{fmtDate(i.created_at.slice(0, 10))} · {i.account_name} · {fmtDate(i.period_from)} → {fmtDate(i.period_to)} · +{i.inserted} / {i.duplicates} doublons {i.balance_ok ? '✓' : '⚠️'}</li>
            ))}
          </ul>
        </details>
      )}
      {pendingFile && (
        <Modal title="Compte bancaire à associer" onClose={() => setPendingFile(null)}>
          <p>L’IBAN <strong>{pendingFile.iban}</strong> n’est encore lié à aucun compte. Lequel correspond ?</p>
          <div className="field">
            <label htmlFor="imp-acc">Compte</label>
            <select id="imp-acc" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {bankAccounts.map((a) => <option key={a.id} value={a.id} disabled={!!a.iban}>{a.code} {a.name}{a.iban ? ` (${a.iban})` : ''}</option>)}
            </select>
          </div>
          {!bankAccounts.some((a) => !a.iban) && <ErrorBox error="Tous les comptes bancaires ont déjà un IBAN : créez-en un dans Finances → Comptes." />}
          <div className="row">
            <button type="button" className="primary" disabled={busy || !accountId} onClick={() => void send(pendingFile.file, accountId)}>Associer et importer</button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

import { useState, type FormEvent } from 'react';
import { api, type Envelope } from '../../api';
import { attempt, confirmDo, errMsg, toast, useFetch, useList } from '../../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, Money, Stat } from '../../components/ui';
import { Modal } from '../../components/Modal';
import { FormModal, opts, type FieldDef } from '../../components/Form';
import { fmtDate, fmtMoney, parseMoney, today } from '../../format';

/**
 * Badge repas (porte-monnaie prépayé) : solde, boutons à prix fixe, saisie libre, annulation du dernier débit,
 * ajustement au solde du ticket. Les recharges arrivent par le rapprochement bancaire.
 */
interface WalletButton { id: number; label: string; price_cents: number | null; envelope_id: number | null; envelope_name: string | null; position: number; archived?: number; wallet_id?: number }
interface Wallet {
  id: number; name: string; account_code: string; start_on: string; opened: boolean; balance_cents: number; today: string;
  adjust_envelope_id: number | null; adjust_envelope_name: string | null; recharge_pattern: string | null; recharge_step_cents: number;
  buttons: WalletButton[]; last_debit: { entry_id: number; entry_date: string; label: string | null; description: string } | null;
}
interface Movement {
  entry_id: number; entry_date: string; description: string; amount_cents: number; kind: string; label: string | null;
  envelope_name: string | null; reversed_by: number | null;
}
interface EntryView { id?: number; entry_date: string; description: string; lines: { account_code: string; account_name: string; envelope_name: string | null; debit_cents: number; credit_cents: number; memo: string | null }[] }
interface AdjustPreview {
  dry_run: boolean; kind: 'opening' | 'adjust'; date: string; ticket_balance_cents: number; computed_balance_cents: number;
  difference_cents: number; later_entries?: number; unchanged?: boolean; envelope?: string; entry: EntryView | null; message: string; balance_after_cents: number;
}

const KIND: Record<string, [string, 'ok' | 'info' | 'warn' | 'neutral' | 'bad']> = {
  recharge: ['Recharge', 'ok'], debit: ['Débit', 'neutral'], adjust: ['Ajustement', 'warn'], opening: ['Ouverture', 'info'],
  reversal: ['Annulation', 'bad'], other: ['Autre', 'neutral'],
};

export function BadgeTab() {
  const list = useFetch<{ items: Wallet[] }>('/api/wallets');
  const [pick, setPick] = useState<number | null>(null);
  const wallets = list.data?.items ?? [];
  const w = wallets.find((x) => x.id === pick) ?? wallets[0];
  if (list.error) return <ErrorBox error={list.error} />;
  if (!list.data) return <Loading />;
  if (!w) return <Empty>Aucun badge configuré.</Empty>;
  return (
    <>
      {wallets.length > 1 && (
        <div className="subtabs" role="tablist" aria-label="Badges">
          {wallets.map((x) => <button key={x.id} type="button" role="tab" aria-selected={x.id === w.id} className={x.id === w.id ? 'active' : ''} onClick={() => setPick(x.id)}>{x.name}</button>)}
        </div>
      )}
      <WalletView key={w.id} w={w} reload={list.reload} />
    </>
  );
}

function WalletView({ w, reload: reloadWallet }: { w: Wallet; reload: () => void }) {
  const moves = useFetch<{ items: Movement[] }>(`/api/wallets/${w.id}/movements?limit=60`);
  const envs = useList<Envelope>('envelopes', { archived: false, sort: 'position' });
  const [date, setDate] = useState(() => (today() < w.start_on ? w.start_on : today()));
  const [busy, setBusy] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const [askPrice, setAskPrice] = useState<WalletButton | null>(null);
  const [config, setConfig] = useState(false);
  const reload = () => { reloadWallet(); moves.reload(); };

  const debit = async (body: Record<string, unknown>, what: string) => {
    setBusy(true);
    const r = await attempt(() => api.post<{ amount_cents: number; balance_after_cents: number }>(`/api/wallets/${w.id}/debits`, { ...body, date }));
    setBusy(false);
    if (r) { toast(`${what} ${fmtMoney(r.amount_cents)} débité · solde ${fmtMoney(r.balance_after_cents)}`); reload(); }
    return !!r;
  };
  const undo = async () => {
    const l = w.last_debit;
    if (!l || !confirmDo(`Annuler « ${l.label ?? l.description} » du ${fmtDate(l.entry_date)} ? (contre-passation, rien n’est supprimé)`)) return;
    setBusy(true);
    const r = await attempt(() => api.post(`/api/wallets/${w.id}/undo`, {}), 'Dernier débit annulé');
    setBusy(false);
    if (r) reload();
  };
  const click = (b: WalletButton) => {
    if (b.price_cents === null) setAskPrice(b);
    else void debit({ button_id: b.id }, b.label);
  };
  const beforeStart = date < w.start_on;

  return (
    <>
      <div className="stats grid-3">
        <Stat label={`Solde ${w.name}`} tone={w.balance_cents < 0 ? 'bad' : 'ok'}><Money cents={w.balance_cents} /></Stat>
        <Stat label="Suivi depuis">{fmtDate(w.start_on)} <span className="stat-sub">compte {w.account_code}</span></Stat>
        <Stat label="Écart de solde">{w.adjust_envelope_name ?? '—'} <span className="stat-sub">enveloppe d’ajustement</span></Stat>
      </div>

      {!w.opened && (
        <Card className="needs">
          <p>Saisissez le solde du badge au {fmtDate(w.start_on)} (ticket) pour démarrer le suivi. Les recharges antérieures restent des dépenses.</p>
          <div className="card-foot"><button type="button" className="primary" onClick={() => setAdjusting(true)}>Saisir le solde d’ouverture</button></div>
        </Card>
      )}

      <Card>
        <div className="card-head">
          <h2>Débit badge</h2>
          <div className="row">
            <label htmlFor="wb-date" className="muted small-text">Date</label>
            <input id="wb-date" type="date" value={date} min={w.start_on} onChange={(e) => setDate(e.target.value)} />
          </div>
        </div>
        {beforeStart && <p className="muted small-text">Le suivi commence le {fmtDate(w.start_on)}.</p>}
        <div className="wallet-buttons">
          {w.buttons.map((b) => (
            <button key={b.id} type="button" className="wallet-btn" disabled={busy || !w.opened || beforeStart} onClick={() => click(b)}>
              <span className="wallet-btn-label">{b.label}</span>
              <span className="wallet-btn-price">{b.price_cents === null ? 'prix à saisir' : fmtMoney(b.price_cents)}</span>
              <span className="muted small-text">{b.envelope_name ?? 'sans enveloppe'}</span>
            </button>
          ))}
        </div>
        <FreeDebit envs={envs.items} defaultEnvelope={w.adjust_envelope_id} disabled={busy || !w.opened || beforeStart} onSubmit={(b, what) => debit(b, what)} />
        <div className="card-foot">
          <button type="button" disabled={busy || !w.last_debit} onClick={() => void undo()}>
            ↶ Annuler le dernier débit{w.last_debit && ` (${w.last_debit.label ?? ''}, ${fmtDate(w.last_debit.entry_date)})`}
          </button>
          <span className="spacer" />
          {w.opened && <button type="button" onClick={() => setAdjusting(true)}>Ajuster le solde</button>}
          <button type="button" className="small" onClick={() => setConfig(true)}>Réglages</button>
        </div>
      </Card>

      <Card>
        <h2>Mouvements</h2>
        <ErrorBox error={moves.error} />
        {moves.loading && !moves.data && <Loading />}
        {moves.data && !moves.data.items.length && <Empty>Aucun mouvement.</Empty>}
        {!!moves.data?.items.length && (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Date</th><th>Type</th><th>Libellé</th><th>Enveloppe</th><th className="num">Montant</th></tr></thead>
              <tbody>
                {moves.data.items.map((m) => {
                  const [k, tone] = KIND[m.kind] ?? KIND.other!;
                  return (
                    <tr key={m.entry_id} className={m.reversed_by ? 'muted' : ''}>
                      <td>{fmtDate(m.entry_date)}</td>
                      <td><Badge tone={tone}>{k}</Badge>{m.reversed_by && <> <Badge>annulé</Badge></>}</td>
                      <td>{m.label ?? m.description}</td>
                      <td>{m.envelope_name ?? ''}</td>
                      <td className="num"><Money cents={m.amount_cents} signed /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {askPrice && (
        <PriceModal b={askPrice} onClose={() => setAskPrice(null)} onSubmit={async (cents) => { if (await debit({ button_id: askPrice.id, amount_cents: cents }, askPrice.label)) setAskPrice(null); }} />
      )}
      {adjusting && <AdjustModal w={w} onClose={() => setAdjusting(false)} onDone={reload} />}
      {config && <ConfigModal w={w} envs={envs.items} onClose={() => { setConfig(false); reload(); }} />}
    </>
  );
}

function FreeDebit({ envs, defaultEnvelope, disabled, onSubmit }: {
  envs: Envelope[]; defaultEnvelope: number | null; disabled: boolean; onSubmit: (b: Record<string, unknown>, what: string) => Promise<boolean>;
}) {
  const [amount, setAmount] = useState('');
  const [label, setLabel] = useState('');
  const [env, setEnv] = useState(defaultEnvelope ? String(defaultEnvelope) : '');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseMoney(amount);
    if (!cents || cents <= 0) { setError('Montant invalide (ex. 3.20)'); return; }
    if (!label.trim()) { setError('Libellé requis'); return; }
    if (!env) { setError('Enveloppe requise'); return; }
    setError(null);
    if (await onSubmit({ amount_cents: cents, label: label.trim(), envelope_id: Number(env) }, label.trim())) { setAmount(''); setLabel(''); }
  };
  return (
    <form className="form wallet-form" onSubmit={submit}>
      <h3>Saisie libre</h3>
      <div className="row wrap">
        <div className="field"><label htmlFor="wf-a">Montant</label><input id="wf-a" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" /></div>
        <div className="field"><label htmlFor="wf-l">Libellé</label><input id="wf-l" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Vitrine, soda…" /></div>
        <div className="field"><label htmlFor="wf-e">Enveloppe</label>
          <select id="wf-e" value={env} onChange={(e) => setEnv(e.target.value)}>
            <option value="">—</option>
            {envs.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </div>
        <button type="submit" className="primary" disabled={disabled}>Débiter</button>
      </div>
      <ErrorBox error={error} />
    </form>
  );
}

function PriceModal({ b, onClose, onSubmit }: { b: WalletButton; onClose: () => void; onSubmit: (cents: number) => Promise<void> }) {
  const [v, setV] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const c = parseMoney(v);
    if (!c || c <= 0) { setError('Montant invalide (ex. 4.50)'); return; }
    await onSubmit(c);
  };
  return (
    <Modal title={`${b.label} : montant`} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <p className="muted small-text">Ce bouton n’a pas encore de prix : fixez-le dans les réglages pour un clic direct.</p>
        <div className="field"><label htmlFor="wp-v">Montant</label><input id="wp-v" inputMode="decimal" value={v} onChange={(e) => setV(e.target.value)} placeholder="0.00" /></div>
        <ErrorBox error={error} />
        <div className="form-actions"><span className="spacer" /><button type="button" onClick={onClose}>Annuler</button><button type="submit" className="primary">Débiter</button></div>
      </form>
    </Modal>
  );
}

function AdjustModal({ w, onClose, onDone }: { w: Wallet; onClose: () => void; onDone: () => void }) {
  const opening = !w.opened;
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(() => (today() < w.start_on ? w.start_on : today()));
  const [preview, setPreview] = useState<AdjustPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const body = (dryRun: boolean) => {
    const c = parseMoney(amount);
    if (c === null || c < 0) throw new Error('Solde invalide (ex. 23.40)');
    return { balance_cents: c, ...(opening ? {} : { date }), dry_run: dryRun };
  };
  const load = async (e?: FormEvent) => {
    e?.preventDefault();
    setError(null);
    setPreview(null);
    setBusy(true);
    try { setPreview(await api.post<AdjustPreview>(`/api/wallets/${w.id}/adjust`, body(true))); } catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };
  const confirm = async () => {
    setBusy(true);
    try {
      const r = await api.post<AdjustPreview>(`/api/wallets/${w.id}/adjust`, body(false));
      toast(r.message);
      onDone();
      onClose();
    } catch (err) { setError(errMsg(err)); setBusy(false); }
  };
  return (
    <Modal title={opening ? `Solde d’ouverture ${w.name}` : `Ajuster le solde ${w.name}`} onClose={onClose} wide>
      <form className="form wallet-form" onSubmit={load}>
        <p className="muted small-text">
          {opening
            ? `Solde du badge au ${fmtDate(w.start_on)}, avant tout mouvement (contrepartie 2900).`
            : `Solde imprimé sur le ticket. L’écart avec le solde calculé est passé en ${w.adjust_envelope_name ?? '(enveloppe à choisir dans les réglages)'} ; s’il est positif, il est rendu à cette enveloppe.`}
        </p>
        <div className="row wrap">
          <div className="field"><label htmlFor="wa-v">{opening ? 'Solde d’ouverture' : 'Solde du ticket'}</label>
            <input id="wa-v" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setPreview(null); }} placeholder="0.00" /></div>
          {!opening && <div className="field"><label htmlFor="wa-d">Date du ticket</label>
            <input id="wa-d" type="date" value={date} min={w.start_on} onChange={(e) => { setDate(e.target.value); setPreview(null); }} /></div>}
          <button type="submit" disabled={busy || !amount.trim()}>Calculer l’aperçu</button>
        </div>
        {preview && (
          <>
            <dl className="defs">
              {!opening && <><dt>Solde calculé au {fmtDate(preview.date)}</dt><dd><Money cents={preview.computed_balance_cents} /></dd></>}
              <dt>{opening ? 'Solde d’ouverture' : 'Solde du ticket'}</dt><dd><Money cents={preview.ticket_balance_cents} /></dd>
              {!opening && <><dt>Écart</dt><dd><Money cents={preview.difference_cents} signed /></dd></>}
            </dl>
            <p>{preview.message}</p>
            {!!preview.later_entries && <p className="muted small-text">{preview.later_entries} mouvement(s) postérieur(s) à cette date : vérifiez que le ticket est bien du {fmtDate(preview.date)}.</p>}
            {preview.entry && (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>Compte</th><th>Enveloppe</th><th className="num">Débit</th><th className="num">Crédit</th></tr></thead>
                  <tbody>
                    {preview.entry.lines.map((l, i) => (
                      <tr key={i}>
                        <td>{l.account_code} {l.account_name}</td><td>{l.envelope_name ?? ''}</td>
                        <td className="num">{l.debit_cents ? <Money cents={l.debit_cents} /> : ''}</td>
                        <td className="num">{l.credit_cents ? <Money cents={l.credit_cents} /> : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="muted small-text">Rien n’est encore écrit.</p>
          </>
        )}
        <ErrorBox error={error} />
        <div className="form-actions">
          <span className="spacer" />
          <button type="button" onClick={onClose}>Annuler</button>
          <button type="button" className="primary" disabled={busy || !preview || (!!preview.unchanged && !opening)} onClick={() => void confirm()}>Confirmer</button>
        </div>
      </form>
    </Modal>
  );
}

function ConfigModal({ w, envs, onClose }: { w: Wallet; envs: Envelope[]; onClose: () => void }) {
  const btns = useList<WalletButton>('wallet-buttons', { wallet_id: w.id, sort: 'position' });
  const [editing, setEditing] = useState<WalletButton | 'new' | null>(null);
  const [settings, setSettings] = useState(false);
  const envOpts = opts(envs.map((e) => [String(e.id), e.name]));
  const fields: FieldDef[] = [
    { name: 'label', label: 'Libellé', type: 'text', required: true, maxLength: 40 },
    { name: 'price_cents', label: 'Prix', type: 'money', nullable: true, hint: 'Vide : le montant est demandé au clic' },
    { name: 'envelope_id', label: 'Enveloppe', type: 'select', numeric: true, nullable: true, options: envOpts },
    { name: 'position', label: 'Ordre', type: 'int', min: 0, max: 10000 },
    { name: 'archived', label: 'Archivé (masqué)', type: 'checkbox' },
  ];
  const settingsFields: FieldDef[] = [
    { name: 'adjust_envelope_id', label: 'Enveloppe des écarts de solde', type: 'select', numeric: true, nullable: true, options: envOpts },
    { name: 'recharge_pattern', label: 'Contrepartie bancaire des recharges', type: 'text', nullable: true, maxLength: 100, hint: 'Ex. « Bell-5871 Cheseaux R »' },
    { name: 'recharge_step_cents', label: 'Une recharge est un multiple de', type: 'money', hint: 'Les autres montants restent des achats directs' },
  ];
  if (editing) {
    return (
      <FormModal
        title={editing === 'new' ? 'Nouveau bouton' : `Bouton « ${editing.label} »`}
        fields={fields}
        row={editing === 'new' ? null : (editing as never)}
        defaults={{ envelope_id: w.adjust_envelope_id ?? '', position: (btns.items.length + 1) * 10 }}
        onSave={async (p, mode) => {
          if (mode === 'update') await api.patch(`/api/wallet-buttons/${(editing as WalletButton).id}`, p);
          else await api.post('/api/wallet-buttons', { ...p, wallet_id: w.id });
          btns.reload();
        }}
        onDelete={editing === 'new' ? undefined : async () => { await api.del(`/api/wallet-buttons/${(editing as WalletButton).id}`); btns.reload(); }}
        onClose={() => setEditing(null)}
      />
    );
  }
  if (settings) {
    return (
      <FormModal
        title={`Réglages ${w.name}`}
        fields={settingsFields}
        row={w as never}
        onSave={async (p) => { await api.patch(`/api/wallets-config/${w.id}`, p); }}
        onClose={() => setSettings(false)}
      />
    );
  }
  return (
    <Modal title={`Réglages ${w.name}`} onClose={onClose}>
      <div className="form">
        <ErrorBox error={btns.error} />
        {btns.loading && !btns.loaded && <Loading />}
        <ul className="plain-list">
          {btns.items.map((b) => (
            <li key={b.id} className="row">
              <span className="task-main">{b.label} {b.archived === 1 && <Badge>Archivé</Badge>}
                <span className="muted small-text"> · {envs.find((e) => e.id === b.envelope_id)?.name ?? 'sans enveloppe'}</span></span>
              <span>{b.price_cents === null ? <span className="muted">à saisir</span> : <Money cents={b.price_cents} />}</span>
              <button type="button" className="small" onClick={() => setEditing(b)}>Modifier</button>
            </li>
          ))}
        </ul>
        <div className="form-actions">
          <button type="button" onClick={() => setSettings(true)}>Enveloppe d’ajustement, recharges…</button>
          <span className="spacer" />
          <button type="button" className="primary" onClick={() => setEditing('new')}>＋ Bouton</button>
        </div>
      </div>
    </Modal>
  );
}

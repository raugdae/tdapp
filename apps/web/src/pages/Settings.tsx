import { useState, type FormEvent } from 'react';
import { api, type AuditRow, type Passkey, type SessionInfo } from '../api';
import { useAuth } from '../auth';
import { attempt, confirmDo, errMsg, toast, useFetch } from '../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, PageHeader } from '../components/ui';
import { Modal } from '../components/Modal';
import { b64uToBuf, bufToB64u, fmtDateTime } from '../format';
import { ConnectedAppsCard, PushCard, TokensCard } from './Devices';

export function SettingsPage() {
  const { me, logout } = useAuth();
  return (
    <div className="page">
      <PageHeader title="Paramètres">
        <button type="button" onClick={() => void logout()}>Se déconnecter</button>
      </PageHeader>
      <Card>
        <h2>Compte</h2>
        <dl className="defs">
          <dt>Identifiant</dt><dd>{me?.user?.username}</dd>
          <dt>Nom affiché</dt><dd>{me?.user?.displayName ?? '—'}</dd>
          <dt>Connexion actuelle</dt><dd>{me?.authMethod}</dd>
          <dt>Devise</dt><dd>{me?.settings?.currency}</dd>
          <dt>Jokers par mois</dt><dd>{me?.settings?.jokersPerMonth}</dd>
          <dt>Codes de récupération restants</dt><dd>{me?.recoveryCodesRemaining}</dd>
        </dl>
      </Card>
      <SessionsCard />
      <PasskeysCard />
      <PushCard />
      <TokensCard />
      <ConnectedAppsCard />
      <SecurityCard />
      <AuditCard />
    </div>
  );
}

function SessionsCard() {
  const s = useFetch<SessionInfo[]>('/api/auth/sessions');
  return (
    <Card>
      <h2>Sessions actives</h2>
      <ErrorBox error={s.error} />
      {s.loading && !s.data && <Loading />}
      <ul className="plain-list">
        {s.data?.map((x) => (
          <li key={x.id} className="row wrap">
            <div>
              <strong>{x.current ? 'Cette session' : 'Session'}</strong> <Badge>{x.auth_method}</Badge>
              <div className="muted small-text">{x.ip ?? '?'} · {x.user_agent?.slice(0, 80) ?? '?'}<br />Créée {fmtDateTime(x.created_at)} · vue {fmtDateTime(x.last_seen_at)}</div>
            </div>
            <span className="spacer" />
            {!x.current && (
              <button type="button" className="small danger" onClick={async () => {
                if (!confirmDo('Révoquer cette session ?')) return;
                await attempt(() => api.del(`/api/auth/sessions/${x.id}`), 'Session révoquée');
                s.reload();
              }}>Révoquer</button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function PasskeysCard() {
  const list = useFetch<Passkey[]>('/api/auth/passkeys');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const add = async () => {
    if (!window.PublicKeyCredential) { toast('Passkeys non prises en charge par ce navigateur', 'error'); return; }
    setBusy(true);
    try {
      const { challengeId, publicKey } = await api.post<{ challengeId: string; publicKey: Record<string, any> }>('/api/auth/passkeys/register/options');
      const pk = publicKey as {
        challenge: string; rp: PublicKeyCredentialRpEntity; user: { id: string; name: string; displayName: string };
        pubKeyCredParams: PublicKeyCredentialParameters[]; authenticatorSelection?: AuthenticatorSelectionCriteria;
        attestation?: AttestationConveyancePreference; timeout?: number; excludeCredentials?: { type: 'public-key'; id: string }[];
      };
      const cred = (await navigator.credentials.create({
        publicKey: {
          challenge: b64uToBuf(pk.challenge),
          rp: pk.rp,
          user: { id: b64uToBuf(pk.user.id), name: pk.user.name, displayName: pk.user.displayName },
          pubKeyCredParams: pk.pubKeyCredParams,
          authenticatorSelection: pk.authenticatorSelection,
          attestation: pk.attestation,
          timeout: pk.timeout,
          excludeCredentials: (pk.excludeCredentials ?? []).map((c) => ({ type: c.type, id: b64uToBuf(c.id) })),
        },
      })) as PublicKeyCredential | null;
      if (!cred) throw new Error('Création annulée');
      const r = cred.response as AuthenticatorAttestationResponse;
      await api.post('/api/auth/passkeys/register/verify', {
        challengeId,
        name: name.trim() || 'Passkey',
        credential: {
          id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
          response: { clientDataJSON: bufToB64u(r.clientDataJSON), attestationObject: bufToB64u(r.attestationObject) },
        },
      });
      toast('Passkey ajoutée');
      setName('');
      list.reload();
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <h2>Passkeys</h2>
      <ErrorBox error={list.error} />
      {list.data && !list.data.length && <Empty>Aucune passkey enregistrée.</Empty>}
      <ul className="plain-list">
        {list.data?.map((p) => (
          <li key={p.id} className="row">
            <div><strong>{p.name}</strong><div className="muted small-text">Ajoutée {fmtDateTime(p.created_at)} · dernier usage {fmtDateTime(p.last_used_at)}</div></div>
            <span className="spacer" />
            <button type="button" className="small danger" onClick={async () => {
              if (!confirmDo(`Supprimer la passkey « ${p.name} » ?`)) return;
              await attempt(() => api.del(`/api/auth/passkeys/${p.id}`), 'Passkey supprimée');
              list.reload();
            }}>Supprimer</button>
          </li>
        ))}
      </ul>
      <div className="row wrap">
        <div className="field grow"><label htmlFor="pk-name">Nom de la nouvelle passkey</label>
          <input id="pk-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Ex. Téléphone, YubiKey…" /></div>
        <button type="button" className="primary" onClick={() => void add()} disabled={busy}>Ajouter une passkey</button>
      </div>
    </Card>
  );
}

function SecurityCard() {
  const [codes, setCodes] = useState<string[] | null>(null);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [pwErr, setPwErr] = useState<string | null>(null);

  const regen = async () => {
    if (!confirmDo('Les anciens codes de récupération seront invalidés. Continuer ?')) return;
    const r = await attempt(() => api.post<{ codes: string[] }>('/api/auth/recovery-codes'));
    if (r) setCodes(r.codes);
  };
  const changePw = async (e: FormEvent) => {
    e.preventDefault();
    setPwErr(null);
    if (pw.length < 12) { setPwErr('12 caractères minimum'); return; }
    if (pw !== pw2) { setPwErr('Les mots de passe ne correspondent pas'); return; }
    try {
      await api.post('/api/auth/password', { newPassword: pw });
      toast('Mot de passe modifié (les autres sessions ont été révoquées)');
      setPw(''); setPw2('');
    } catch (err) { setPwErr(errMsg(err)); }
  };
  return (
    <Card>
      <h2>Sécurité</h2>
      <h3>Mot de passe</h3>
      <form onSubmit={changePw} className="form">
        <div className="form-grid">
          <div className="field"><label htmlFor="np1">Nouveau mot de passe (12 caractères min.)</label>
            <input id="np1" type="password" autoComplete="new-password" minLength={12} value={pw} onChange={(e) => setPw(e.target.value)} required /></div>
          <div className="field"><label htmlFor="np2">Confirmation</label>
            <input id="np2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} required /></div>
        </div>
        <ErrorBox error={pwErr} />
        <div className="form-actions"><button type="submit" className="primary">Changer le mot de passe</button></div>
      </form>
      <h3>Codes de récupération</h3>
      <p className="muted">À utiliser si vous perdez votre application d’authentification. Chaque code ne sert qu’une fois.</p>
      <button type="button" onClick={() => void regen()}>Régénérer les codes</button>
      {codes && (
        <Modal title="Codes de récupération" onClose={() => setCodes(null)}>
          <p><strong>Notez-les maintenant : ils ne seront plus affichés.</strong></p>
          <pre className="codes">{codes.join('\n')}</pre>
          <div className="form-actions">
            <span className="spacer" />
            <button type="button" onClick={() => { void navigator.clipboard.writeText(codes.join('\n')).then(() => toast('Codes copiés')); }}>Copier</button>
            <button type="button" className="primary" onClick={() => setCodes(null)}>J’ai noté les codes</button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

function AuditCard() {
  const [open, setOpen] = useState(false);
  const log = useFetch<{ items: AuditRow[] }>(open ? '/api/audit-log?limit=100' : null);
  return (
    <Card>
      <h2>Journal d’audit</h2>
      {!open ? <button type="button" onClick={() => setOpen(true)}>Afficher les 100 derniers événements</button> : (
        <>
          <ErrorBox error={log.error} />
          {log.loading && <Loading />}
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Date</th><th>Canal</th><th>Action</th><th>Objet</th><th>Détails</th></tr></thead>
              <tbody>
                {log.data?.items.map((a) => (
                  <tr key={a.id}>
                    <td className="nowrap">{fmtDateTime(a.ts)}</td>
                    <td>{a.channel}</td>
                    <td>{a.action}</td>
                    <td>{a.entity ? `${a.entity}${a.entity_id ? ` #${a.entity_id}` : ''}` : ''}</td>
                    <td className="small-text">{a.details ? JSON.stringify(a.details).slice(0, 120) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}

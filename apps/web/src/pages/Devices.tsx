import { useState } from 'react';
import { api, type ApiToken, type PushSub } from '../api';
import { attempt, confirmDo, useFetch } from '../hooks';
import { Badge, Card, Empty } from '../components/ui';
import { Modal } from '../components/Modal';
import { b64uToBuf, fmtDateTime } from '../format';

/** Notifications push sur cet appareil (iPhone : app ajoutée à l'écran d'accueil, iOS ≥ 16.4). */
export function PushCard() {
  const key = useFetch<{ publicKey: string | null }>('/api/push/key');
  const subs = useFetch<PushSub[]>('/api/push/subscriptions');
  const [busy, setBusy] = useState(false);
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  const isIOS = /iPhone|iPad/.test(navigator.userAgent);

  const enable = async () => {
    if (!key.data?.publicKey) return;
    setBusy(true);
    await attempt(async () => {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') throw new Error('Autorisation refusée dans les réglages de l’appareil');
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBuf(key.data!.publicKey!) });
      const json = sub.toJSON();
      await api.post('/api/push/subscribe', { endpoint: json.endpoint, keys: json.keys, label: isIOS ? 'iPhone' : navigator.platform || 'Navigateur' });
    }, 'Notifications activées sur cet appareil');
    setBusy(false);
    subs.reload();
  };

  return (
    <Card>
      <h2>Notifications push</h2>
      {!key.data?.publicKey && key.data && <p className="muted">Désactivées côté serveur : renseignez VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY dans .env (npm run gen:key).</p>}
      {isIOS && !standalone && (
        <p className="muted">Sur iPhone : ouvrez TDApp dans Safari → Partager → « Sur l’écran d’accueil », puis activez les notifications depuis l’app installée.</p>
      )}
      {!supported && !(isIOS && !standalone) && <p className="muted">Ce navigateur ne gère pas les notifications push.</p>}
      <div className="row">
        <button type="button" className="primary" disabled={busy || !supported || !key.data?.publicKey} onClick={() => void enable()}>
          Activer sur cet appareil
        </button>
        <button type="button" disabled={!subs.data?.length} onClick={() => void attempt(() => api.post('/api/push/test'), 'Notification de test envoyée')}>
          Envoyer un test
        </button>
      </div>
      {subs.data && !subs.data.length && <Empty>Aucun appareil abonné.</Empty>}
      <ul className="plain">
        {subs.data?.map((s) => (
          <li key={s.id} className="row">
            <span className="grow">{s.label ?? 'Appareil'} <span className="muted">· {s.service} · depuis {fmtDateTime(s.created_at)}</span>
              {s.failures > 0 && <> <Badge tone="warn">{s.failures} échec(s)</Badge></>}</span>
            <button type="button" className="small" onClick={() => void attempt(() => api.del(`/api/push/subscriptions/${s.id}`)).then(subs.reload)}>Retirer</button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Jetons pour le Raccourci iOS (dépôt de photos uniquement). */
export function TokensCard() {
  const tokens = useFetch<ApiToken[]>('/api/auth/tokens');
  const [created, setCreated] = useState<string | null>(null);

  const create = async () => {
    const name = window.prompt('Nom du jeton (ex. « Raccourci iPhone »)', 'Raccourci iPhone');
    if (!name) return;
    const r = await attempt(() => api.post<{ token: string }>('/api/auth/tokens', { name, scope: 'upload' }));
    if (r) setCreated(r.token);
    tokens.reload();
  };

  return (
    <Card>
      <h2>Raccourci iPhone (envoi de photos)</h2>
      <p className="muted">
        Un jeton « upload » permet uniquement de déposer une photo ou un PDF dans la boîte de réception : il ne donne
        accès à aucune donnée. Mode d’emploi : docs/raccourci-ios.md dans le dépôt.
      </p>
      <button type="button" onClick={() => void create()}>＋ Nouveau jeton</button>
      {tokens.data && !tokens.data.length && <Empty>Aucun jeton.</Empty>}
      <ul className="plain">
        {tokens.data?.map((t) => (
          <li key={t.id} className="row">
            <span className="grow">{t.name} <Badge>{t.scope}</Badge>{' '}
              <span className="muted">· créé {fmtDateTime(t.created_at)} · {t.last_used_at ? `utilisé ${fmtDateTime(t.last_used_at)}` : 'jamais utilisé'}</span></span>
            <button type="button" className="small danger" onClick={() => { if (confirmDo(`Révoquer « ${t.name} » ?`)) void attempt(() => api.del(`/api/auth/tokens/${t.id}`), 'Jeton révoqué').then(tokens.reload); }}>Révoquer</button>
          </li>
        ))}
      </ul>
      {created && (
        <Modal title="Jeton créé" onClose={() => setCreated(null)}>
          <p>Copiez-le maintenant dans le Raccourci : <strong>il ne sera plus affiché</strong>.</p>
          <p className="token-box">{created}</p>
          <div className="row">
            <button type="button" className="primary" onClick={() => void navigator.clipboard.writeText(created).then(() => setCreated(null))}>Copier et fermer</button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

interface OAuthClient { id: number; client_name: string; authorized_at: string; last_used_at: string | null; expires_at: string }

/** Applications connectées via OAuth (connecteur MCP de Claude). */
export function ConnectedAppsCard() {
  const clients = useFetch<OAuthClient[]>('/api/oauth/clients');
  const mcpUrl = `${window.location.origin}/mcp`;
  return (
    <Card>
      <h2>Claude (connecteur MCP)</h2>
      <p className="muted">
        Dans claude.ai ou Claude Desktop : Paramètres → Connecteurs → Ajouter un connecteur personnalisé, URL :
      </p>
      <p className="token-box">{mcpUrl}</p>
      <p className="muted">Claude vous redirigera ici pour autoriser l’accès. Applications actuellement autorisées :</p>
      {clients.data && !clients.data.length && <Empty>Aucune application connectée.</Empty>}
      <ul className="plain">
        {clients.data?.map((c) => (
          <li key={c.id} className="row">
            <span className="grow">{c.client_name}{' '}
              <span className="muted">· autorisé {fmtDateTime(c.authorized_at)} · {c.last_used_at ? `actif ${fmtDateTime(c.last_used_at)}` : 'jamais utilisé'}</span></span>
            <button type="button" className="small danger" onClick={() => { if (confirmDo(`Déconnecter « ${c.client_name} » ? Claude devra être ré-autorisé.`)) void attempt(() => api.del(`/api/oauth/clients/${c.id}`), 'Accès révoqué').then(clients.reload); }}>Déconnecter</button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

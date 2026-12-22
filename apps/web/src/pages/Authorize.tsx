import { useState } from 'react';
import { api } from '../api';
import { errMsg, useFetch } from '../hooks';
import { Card, ErrorBox, Loading } from '../components/ui';

interface AuthRequest {
  client_name: string; redirect_host: string; scope: string; resource: string; expires_at: string;
  requested_seconds_ago: number; requested_from: string; same_ip: boolean;
}

/**
 * Consentement OAuth du connecteur MCP (claude.ai / Claude Desktop).
 * Atteint via /oauth/authorize → /autoriser?req=…, après connexion si nécessaire.
 */
export function AuthorizePage() {
  const req = new URLSearchParams(window.location.search).get('req') ?? '';
  const info = useFetch<AuthRequest>(req ? `/api/oauth/requests/${encodeURIComponent(req)}` : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ redirect: string }>('/api/oauth/consent', { request: req, approve });
      window.location.replace(r.redirect);
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  const trusted = info.data && /(^|\.)claude\.(ai|com)$/.test(info.data.redirect_host);

  return (
    <div className="center-screen">
      <div className="login">
        <h1>TDApp</h1>
        <Card>
          {!req && <ErrorBox error="Demande d’autorisation absente." />}
          {info.loading && <Loading />}
          <ErrorBox error={info.error} />
          {info.data && (
            <>
              <h2>Autoriser une application ?</h2>
              <p>Nom déclaré par l’application : <strong>« {info.data.client_name} »</strong></p>
              <p>
                Cette application pourra <strong>lire et modifier</strong> vos tâches, documents, budget et écritures
                comptables en votre nom (pas vos réglages de sécurité). Chaque action est journalisée (canal « mcp »).
              </p>
              <p className="muted">
                Retour vers <strong>{info.data.redirect_host}</strong>
                {!trusted && ' — ce n’est pas Claude : n’acceptez que si vous avez lancé cette connexion vous-même.'}
              </p>
              <p className="muted">
                Demande reçue il y a {info.data.requested_seconds_ago} s depuis l’adresse {info.data.requested_from}.
              </p>
              {!info.data.same_ip && (
                <p className="error-box" role="alert">
                  Cette demande vient d’une autre adresse IP que la vôtre. Si vous n’avez pas cliqué vous-même sur
                  « Se connecter » dans Claude à l’instant, <strong>refusez</strong> : quelqu’un pourrait tenter de relier
                  son propre compte Claude à vos données.
                </p>
              )}
              <p className="muted">Révocable à tout moment dans Paramètres → Applications connectées.</p>
              <ErrorBox error={error} />
              <div className="row">
                <button type="button" className="primary" disabled={busy} onClick={() => void decide(true)}>Autoriser</button>
                <button type="button" disabled={busy} onClick={() => void decide(false)}>Refuser</button>
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

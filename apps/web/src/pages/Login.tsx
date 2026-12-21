import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { bufToB64u, b64uToBuf } from '../format';
import { errMsg } from '../hooks';
import { ErrorBox } from '../components/ui';

interface PasskeyOptions {
  challengeId: string;
  publicKey: { challenge: string; rpId?: string; userVerification?: UserVerificationRequirement; timeout?: number; allowCredentials?: { type: 'public-key'; id: string }[] };
}

export function LoginPage() {
  const { refresh } = useAuth();
  const [step, setStep] = useState<'password' | 'mfa'>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try { await fn(); } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  };

  const login = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.post<{ next: string }>('/api/auth/login', { username: username.trim(), password });
      setPassword('');
      setStep('mfa');
    });
  };

  const mfa = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      try {
        await api.post('/api/auth/mfa', { code: code.trim() });
      } catch (err) {
        // Trop d'essais : la session intermédiaire est détruite → retour à l'étape 1
        if (err instanceof Error && /Reconnectez-vous/.test(err.message)) setStep('password');
        throw err;
      }
      await refresh();
    });
  };

  const passkey = () => void run(async () => {
    if (!window.PublicKeyCredential) throw new Error('Les passkeys ne sont pas prises en charge par ce navigateur');
    const { challengeId, publicKey } = await api.post<PasskeyOptions>('/api/auth/passkeys/login/options');
    const cred = (await navigator.credentials.get({
      publicKey: {
        challenge: b64uToBuf(publicKey.challenge),
        rpId: publicKey.rpId,
        userVerification: publicKey.userVerification,
        timeout: publicKey.timeout,
        allowCredentials: (publicKey.allowCredentials ?? []).map((c) => ({ type: c.type, id: b64uToBuf(c.id) })),
      },
    })) as PublicKeyCredential | null;
    if (!cred) throw new Error('Aucune passkey sélectionnée');
    const r = cred.response as AuthenticatorAssertionResponse;
    await api.post('/api/auth/passkeys/login/verify', {
      challengeId,
      credential: {
        id: cred.id,
        rawId: bufToB64u(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: bufToB64u(r.clientDataJSON),
          authenticatorData: bufToB64u(r.authenticatorData),
          signature: bufToB64u(r.signature),
          userHandle: r.userHandle ? bufToB64u(r.userHandle) : null,
        },
      },
    });
    await refresh();
  });

  return (
    <div className="center-screen">
      <div className="login card">
        <h1>TDApp</h1>
        {step === 'password' ? (
          <>
            <form onSubmit={login} className="form">
              <div className="field">
                <label htmlFor="lg-user">Identifiant</label>
                <input id="lg-user" autoComplete="username webauthn" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} required />
              </div>
              <div className="field">
                <label htmlFor="lg-pw">Mot de passe</label>
                <input id="lg-pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </div>
              <ErrorBox error={error} />
              <button type="submit" className="primary block" disabled={busy}>Continuer</button>
            </form>
            <div className="sep"><span>ou</span></div>
            <button type="button" className="block" onClick={passkey} disabled={busy}>🔑 Se connecter avec une passkey</button>
          </>
        ) : (
          <form onSubmit={mfa} className="form">
            <p className="muted">Entrez le code à 6 chiffres de votre application d’authentification, ou un code de récupération (<code>xxxxx-xxxxx</code>).</p>
            <div className="field">
              <label htmlFor="lg-code">Code de vérification</label>
              <input id="lg-code" inputMode="text" autoComplete="one-time-code" autoFocus maxLength={20} value={code} onChange={(e) => setCode(e.target.value)} required />
            </div>
            <ErrorBox error={error} />
            <button type="submit" className="primary block" disabled={busy}>Se connecter</button>
            <button type="button" className="link" onClick={() => { setStep('password'); setCode(''); setError(null); }}>← Retour</button>
          </form>
        )}
      </div>
    </div>
  );
}

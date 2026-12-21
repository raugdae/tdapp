import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, setApiHandlers, type Me } from './api';
import { setCurrency } from './format';
import { errMsg } from './hooks';
import { Modal } from './components/Modal';
import { ErrorBox } from './components/ui';

interface AuthCtx {
  me: Me | null;
  status: 'loading' | 'out' | 'in';
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}
const Ctx = createContext<AuthCtx | null>(null);
export const useAuth = (): AuthCtx => {
  const c = useContext(Ctx);
  if (!c) throw new Error('AuthProvider manquant');
  return c;
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [status, setStatus] = useState<AuthCtx['status']>('loading');
  const [reauthOpen, setReauthOpen] = useState(false);
  const reauthWaiters = useRef<((ok: boolean) => void)[]>([]);

  const refresh = useCallback(async () => {
    try {
      const m = await api.get<Me>('/api/auth/me');
      if (m.authenticated && m.settings) {
        setCurrency(m.settings.currency);
        setMe(m);
        setStatus('in');
      } else {
        setMe(null);
        setStatus('out');
      }
    } catch {
      setMe(null);
      setStatus('out');
    }
  }, []);

  const logout = useCallback(async () => {
    try { await api.post('/api/auth/logout'); } catch { /* session déjà invalide */ }
    setMe(null);
    setStatus('out');
  }, []);

  useEffect(() => {
    setApiHandlers({
      onUnauthorized: () => { setMe(null); setStatus('out'); },
      reauth: () => new Promise<boolean>((resolve) => {
        reauthWaiters.current.push(resolve);
        setReauthOpen(true);
      }),
    });
    void refresh();
  }, [refresh]);

  const finishReauth = (ok: boolean) => {
    setReauthOpen(false);
    reauthWaiters.current.splice(0).forEach((w) => w(ok));
  };

  return (
    <Ctx.Provider value={{ me, status, refresh, logout }}>
      {children}
      {reauthOpen && <ReauthModal onDone={finishReauth} />}
    </Ctx.Provider>
  );
}

function ReauthModal({ onDone }: { onDone: (ok: boolean) => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/auth/reauth', { password, code: code.trim() });
      onDone(true);
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };
  return (
    <Modal title="Confirmez votre identité" onClose={() => onDone(false)}>
      <form onSubmit={submit} className="form">
        <p className="muted">Cette opération sensible nécessite une confirmation récente : mot de passe et code à 6 chiffres de votre application d’authentification.</p>
        <div className="field">
          <label htmlFor="ra-pw">Mot de passe</label>
          <input id="ra-pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        <div className="field">
          <label htmlFor="ra-code">Code à 6 chiffres</label>
          <input id="ra-code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={20} value={code} onChange={(e) => setCode(e.target.value)} required />
        </div>
        <ErrorBox error={error} />
        <div className="form-actions">
          <span className="spacer" />
          <button type="button" onClick={() => onDone(false)} disabled={busy}>Annuler</button>
          <button type="submit" className="primary" disabled={busy}>Confirmer</button>
        </div>
      </form>
    </Modal>
  );
}

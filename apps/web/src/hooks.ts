import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, qs, type Page, type Params } from './api';

export function errMsg(e: unknown): string {
  return e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Erreur inattendue';
}

export function useFetch<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(path !== null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (path === null) { setLoading(false); return; }
    let alive = true;
    setLoading(true);
    api.get<T>(path)
      .then((d) => { if (alive) { setData(d); setError(null); } })
      .catch((e) => { if (alive) setError(errMsg(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

export function useList<T>(resource: string | null, params: Params = {}) {
  const r = useFetch<Page<T>>(resource === null ? null : `/api/${resource}${qs({ limit: 500, ...params })}`);
  return { items: r.data?.items ?? [], total: r.data?.total ?? 0, loading: r.loading, error: r.error, reload: r.reload, loaded: r.data !== null };
}

// ---- Toasts
export interface Toast { id: number; kind: 'ok' | 'error'; text: string }
let toasts: Toast[] = [];
let seq = 0;
const subs = new Set<(t: Toast[]) => void>();
export function toast(text: string, kind: Toast['kind'] = 'ok'): void {
  const t = { id: ++seq, kind, text };
  toasts = [...toasts, t];
  subs.forEach((s) => s(toasts));
  setTimeout(() => { toasts = toasts.filter((x) => x.id !== t.id); subs.forEach((s) => s(toasts)); }, kind === 'error' ? 7000 : 3000);
}
export function useToasts(): Toast[] {
  const [list, setList] = useState(toasts);
  useEffect(() => { subs.add(setList); return () => { subs.delete(setList); }; }, []);
  return list;
}

/** Exécute une action ; affiche l'erreur API en toast. Retourne undefined en cas d'échec. */
export async function attempt<T>(fn: () => Promise<T>, okMsg?: string): Promise<T | undefined> {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    toast(errMsg(e), 'error');
    return undefined;
  }
}

export function confirmDo(msg: string): boolean {
  return window.confirm(msg);
}

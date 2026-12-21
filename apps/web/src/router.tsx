import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

// Mini routeur basé sur l'History API.
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
window.addEventListener('popstate', notify);

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
const snapshot = () => window.location.pathname;

export function usePath(): string {
  return useSyncExternalStore(subscribe, snapshot);
}
export function navigate(to: string, replace = false): void {
  if (to === window.location.pathname + window.location.search) return;
  if (replace) window.history.replaceState(null, '', to);
  else window.history.pushState(null, '', to);
  window.scrollTo(0, 0);
  notify();
}

export function Link({ to, onClick, children, ...rest }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={handle} {...rest}>{children}</a>;
}

/** Actif si le chemin courant est `to` (ou un sous-chemin, sauf pour "/"). */
export function isActive(path: string, to: string, exact = false): boolean {
  if (exact || to === '/') return path === to;
  return path === to || path.startsWith(`${to}/`);
}

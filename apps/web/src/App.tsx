import { useEffect } from 'react';
import { useAuth } from './auth';
import { Link, usePath, isActive } from './router';
import { useFetch, useToasts } from './hooks';
import type { Page, Question, Notification } from './api';
import { Loading } from './components/ui';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { TasksPage } from './pages/Tasks';
import { RangementPage } from './pages/Rangement';
import { DocumentsPage } from './pages/Documents';
import { FinancePage } from './pages/finance/Finance';
import { QuestionsPage } from './pages/Questions';
import { SettingsPage } from './pages/Settings';
import { NotificationsPage } from './pages/Notifications';
import { AuthorizePage } from './pages/Authorize';

const NAV = [
  { to: '/', label: 'Tableau de bord', short: 'Accueil', icon: '🏠', exact: true },
  { to: '/taches', label: 'Tâches', short: 'Tâches', icon: '✅' },
  { to: '/rangement', label: 'Rangement', short: 'Rangement', icon: '📦' },
  { to: '/documents', label: 'Documents', short: 'Docs', icon: '📄' },
  { to: '/finances', label: 'Finances', short: 'Finances', icon: '💶' },
  { to: '/notifications', label: 'Notifications', short: 'Notifs', icon: '🔔', desktopOnly: true },
  { to: '/questions', label: 'Questions', short: 'Questions', icon: '❓', desktopOnly: true },
  { to: '/parametres', label: 'Paramètres', short: 'Réglages', icon: '⚙️', desktopOnly: true },
];

function Shell() {
  const path = usePath();
  const q = useFetch<Page<Question>>('/api/questions?status=open&limit=1');
  const { reload } = q;
  useEffect(() => { reload(); }, [path, reload]);
  const open = q.data?.total ?? 0;
  const notif = useFetch<Page<Notification>>('/api/notifications?read_at=null&limit=1');
  const reloadNotif = notif.reload;
  useEffect(() => { reloadNotif(); }, [path, reloadNotif]);
  useEffect(() => { const t = setInterval(reloadNotif, 60_000); return () => clearInterval(t); }, [reloadNotif]);
  const unread = notif.data?.total ?? 0;
  const toasts = useToasts();

  const page = (() => {
    if (path === '/') return <DashboardPage />;
    if (isActive(path, '/taches')) return <TasksPage />;
    if (isActive(path, '/rangement')) return <RangementPage />;
    if (isActive(path, '/documents')) return <DocumentsPage />;
    if (isActive(path, '/finances')) return <FinancePage />;
    if (isActive(path, '/questions')) return <QuestionsPage />;
    if (isActive(path, '/notifications')) return <NotificationsPage onChange={reloadNotif} />;
    if (isActive(path, '/parametres')) return <SettingsPage />;
    return (
      <div className="page"><h1>Page introuvable</h1><p><Link to="/">Retour au tableau de bord</Link></p></div>
    );
  })();

  return (
    <div className="shell">
      <a className="skip" href="#main">Aller au contenu</a>
      <aside className="sidebar" aria-label="Navigation principale">
        <div className="brand">TDApp</div>
        <nav>
          {NAV.map((n) => (
            <Link key={n.to} to={n.to} className={isActive(path, n.to, n.exact) ? 'active' : ''} aria-current={isActive(path, n.to, n.exact) ? 'page' : undefined}>
              <span aria-hidden="true">{n.icon}</span> {n.label}
              {n.to === '/questions' && open > 0 && <span className="count">{open}</span>}
              {n.to === '/notifications' && unread > 0 && <span className="count">{unread}</span>}
            </Link>
          ))}
        </nav>
      </aside>
      <header className="topbar">
        <span className="brand">TDApp</span>
        <span className="spacer" />
        <Link to="/notifications" className="top-link" aria-label={`Notifications non lues : ${unread}`}>🔔{unread > 0 && <span className="count">{unread}</span>}</Link>
        <Link to="/questions" className="top-link" aria-label={`Questions ouvertes : ${open}`}>❓{open > 0 && <span className="count">{open}</span>}</Link>
        <Link to="/parametres" className="top-link" aria-label="Paramètres">⚙️</Link>
      </header>
      <main id="main" className="main">{page}</main>
      <nav className="tabbar" aria-label="Navigation mobile">
        {NAV.filter((n) => !n.desktopOnly).map((n) => (
          <Link key={n.to} to={n.to} className={isActive(path, n.to, n.exact) ? 'active' : ''} aria-current={isActive(path, n.to, n.exact) ? 'page' : undefined}>
            <span aria-hidden="true">{n.icon}</span>
            <span>{n.short}</span>
          </Link>
        ))}
      </nav>
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>{t.text}</div>)}
      </div>
    </div>
  );
}

export function App() {
  const { status } = useAuth();
  const path = usePath();
  if (status === 'loading') return <div className="center-screen"><Loading /></div>;
  if (status === 'out') return <LoginPage />;
  if (path === '/autoriser') return <AuthorizePage />;
  return <Shell />;
}

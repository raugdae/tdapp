import { api, type Notification, type Page } from '../api';
import { attempt, useFetch } from '../hooks';
import { Card, Empty, ErrorBox, Loading, PageHeader } from '../components/ui';
import { fmtDateTime } from '../format';
import { navigate } from '../router';

export function NotificationsPage({ onChange }: { onChange?: () => void }) {
  const list = useFetch<Page<Notification>>('/api/notifications?limit=100');
  const items = list.data?.items ?? [];
  const unread = items.filter((n) => !n.read_at);

  const markRead = async (n: Notification) => {
    await attempt(() => api.patch(`/api/notifications/${n.id}`, { read_at: new Date().toISOString() }));
    list.reload();
    onChange?.();
  };
  const markAll = async () => {
    const now = new Date().toISOString();
    await attempt(async () => { for (const n of unread) await api.patch(`/api/notifications/${n.id}`, { read_at: now }); }, 'Tout est lu');
    list.reload();
    onChange?.();
  };
  const open = async (n: Notification) => {
    if (!n.read_at) await markRead(n);
    if (n.url?.startsWith('/')) navigate(n.url);
  };

  return (
    <div className="page">
      <PageHeader title="Notifications">
        {unread.length > 0 && <button type="button" onClick={() => void markAll()}>Tout marquer comme lu</button>}
      </PageHeader>
      <ErrorBox error={list.error} />
      {list.loading && !list.data && <Loading />}
      {list.data && !items.length && <Empty>Aucune notification.</Empty>}
      <div className="stack">
        {items.map((n) => (
          <Card key={n.id} className={`notif ${n.read_at ? '' : 'unread'}`}>
            <div className="grow">
              <h3>{n.title}</h3>
              {n.body && <div>{n.body}</div>}
              <div className="muted small-text">{fmtDateTime(n.created_at)}</div>
            </div>
            {n.url && <button type="button" className="small" onClick={() => void open(n)}>Ouvrir</button>}
            {!n.read_at && <button type="button" className="small" onClick={() => void markRead(n)}>Lu</button>}
          </Card>
        ))}
      </div>
    </div>
  );
}

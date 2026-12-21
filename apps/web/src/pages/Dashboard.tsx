import { api, type Dashboard, type Task } from '../api';
import { useFetch, attempt } from '../hooks';
import { useAuth } from '../auth';
import { Badge, Card, Empty, ErrorBox, Loading, Money, PageHeader, Stat } from '../components/ui';
import { fmtDate } from '../format';
import { Link } from '../router';

export function DashboardPage() {
  const { me } = useAuth();
  const { data, error, loading, reload } = useFetch<Dashboard>('/api/dashboard');

  const done = async (t: Task) => {
    await attempt(() => api.patch(`/api/tasks/${t.id}`, { status: 'done' }), 'Tâche terminée');
    reload();
  };

  if (!data) return <div className="page"><PageHeader title="Tableau de bord" />{loading ? <Loading /> : <ErrorBox error={error} />}</div>;
  const f = data.finance;
  const taskList = (tasks: Task[], overdue: boolean) => (
    <ul className="plain-list">
      {tasks.map((t) => (
        <li key={t.id} className="row">
          <input type="checkbox" checked={false} onChange={() => void done(t)} aria-label={`Terminer : ${t.title}`} />
          <span>{t.title}</span>
          <span className="spacer" />
          <span className={overdue ? 'neg' : 'muted'}>{fmtDate(t.due_on)}</span>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="page">
      <PageHeader title={`Bonjour${me?.user?.displayName ? `, ${me.user.displayName}` : ''}`} />
      <ErrorBox error={error} />
      <div className="stats">
        <Stat label="Documents à trier"><Link to="/documents">{data.documents_inbox}</Link></Stat>
        <Stat label="Questions ouvertes"><Link to="/questions">{data.questions_open.length}</Link></Stat>
        <Stat label="Banque à traiter" tone={data.bank.to_process ? 'warn' : undefined}><Link to="/finances/rapprochement">{data.bank.to_process}</Link></Stat>
        <Stat label="Jokers ce mois" tone={data.jokers.used >= data.jokers.limit ? 'bad' : undefined}>{data.jokers.used} / {data.jokers.limit}</Stat>
      </div>

      <div className="grid cards">
        <Card>
          <h2 className="neg">En retard <span className="muted">({data.tasks.overdue.length})</span></h2>
          {data.tasks.overdue.length ? taskList(data.tasks.overdue, true) : <Empty>Rien en retard 👍</Empty>}
        </Card>
        <Card>
          <h2>À venir (7 jours) <span className="muted">({data.tasks.upcoming.length})</span></h2>
          {data.tasks.upcoming.length ? taskList(data.tasks.upcoming, false) : <Empty>Rien de prévu.</Empty>}
          <p className="muted"><Link to="/taches">{data.tasks.open_count} tâche(s) ouverte(s) au total →</Link></p>
        </Card>

        <Card>
          <h2>Finances</h2>
          <div className="stats compact">
            <Stat label="Solde bancaire"><Money cents={f.bank_balance_cents} /></Stat>
            <Stat label="À répartir" tone={f.to_assign_cents < 0 ? 'bad' : undefined}><Money cents={f.to_assign_cents} /></Stat>
            <Stat label="Apports nécessaires" tone={f.funding_needed_cents > 0 ? 'warn' : undefined}><Money cents={f.funding_needed_cents} /></Stat>
          </div>
          <h3>Enveloppes à alimenter</h3>
          {data.envelopes_to_fund.length ? (
            <ul className="plain-list">
              {data.envelopes_to_fund.map((e) => (
                <li key={e.id} className="row"><span>{e.name}</span><span className="spacer" /><Money cents={e.funding_needed_cents} /></li>
              ))}
            </ul>
          ) : <Empty>Toutes les enveloppes sont couvertes.</Empty>}
          <p className="muted"><Link to="/finances">Voir les enveloppes →</Link></p>
        </Card>

        <Card>
          <h2>Paiements des 30 prochains jours <span className="muted">({data.payments_next_30d.length})</span></h2>
          {data.payments_next_30d.length ? (
            <ul className="plain-list">
              {data.payments_next_30d.map((p) => (
                <li key={p.id} className="row">
                  <span>{p.title}</span>
                  <span className="spacer" />
                  <Badge tone={p.due_on < data.today ? 'bad' : 'neutral'}>{fmtDate(p.due_on)}</Badge>
                  <Money cents={p.amount_cents} />
                </li>
              ))}
            </ul>
          ) : <Empty>Aucun paiement planifié.</Empty>}
          <p className="muted"><Link to="/finances/paiements">Paiements planifiés →</Link></p>
        </Card>

        {data.questions_open.length > 0 && (
          <Card>
            <h2>Questions en attente</h2>
            <ul className="plain-list">
              {data.questions_open.slice(0, 5).map((q) => <li key={q.id}>{q.question}</li>)}
            </ul>
            <p className="muted"><Link to="/questions">Répondre →</Link></p>
          </Card>
        )}
      </div>
    </div>
  );
}

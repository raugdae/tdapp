import { api, type Dashboard, type Task } from '../api';
import { useFetch, attempt } from '../hooks';
import { useAuth } from '../auth';
import { Badge, Card, Empty, ErrorBox, Loading, Money, PageHeader, Progress, Stat } from '../components/ui';
import { fmtDate } from '../format';
import { Holdings } from '../components/Holdings';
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
          <dl className="figures">
            <dt>Solde bancaire</dt><dd><Money cents={f.bank_balance_cents} /></dd>
            <dt>Reste à dépenser ce mois</dt><dd><Money cents={f.remaining_month_cents} /></dd>
            <dt>Réserves et épargne</dt><dd><Money cents={f.reserves_cents} /></dd>
            <dt>Libre</dt><dd className={f.free_cents < 0 ? 'neg' : ''}><Money cents={f.free_cents} /></dd>
          </dl>
          <h3>Avoirs par compte</h3>
          <Holdings items={f.holdings ?? []} netWorth={f.net_worth_cents} />
          {f.budget_month_cents > 0 && (
            <div className="budget-line">
              <Progress value={f.budget_spent_month_cents / f.budget_month_cents} label="Budget du mois consommé"
                tone={f.over_budget_count ? 'bad' : f.budget_spent_month_cents >= 0.9 * f.budget_month_cents ? 'warn' : undefined} />
              <small className="muted">Dépensé <Money cents={f.budget_spent_month_cents} /> sur <Money cents={f.budget_month_cents} /> de budget ce mois</small>
            </div>
          )}
          <h3>Budgets à surveiller</h3>
          {data.envelopes_watch.length ? (
            <ul className="plain-list">
              {data.envelopes_watch.map((e) => (
                <li key={e.id} className="row wrap">
                  <span>{e.name}</span>
                  <Badge tone={e.state === 'over' ? 'bad' : 'warn'}>{e.state === 'over' ? 'Dépassé' : 'Proche'}</Badge>
                  <span className="spacer" />
                  <span className="nowrap"><Money cents={e.spent_cents} /> <span className="muted">/ <Money cents={e.budget_cents} /></span></span>
                </li>
              ))}
            </ul>
          ) : <Empty>Tous les budgets sont sous contrôle.</Empty>}
          {data.envelopes_to_fund.length > 0 && (
            <>
              <h3>À approvisionner ce mois</h3>
              <ul className="plain-list">
                {data.envelopes_to_fund.map((e) => (
                  <li key={e.id} className="row"><span>{e.name}</span><span className="spacer" /><Money cents={e.to_fund_cents} /></li>
                ))}
              </ul>
            </>
          )}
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

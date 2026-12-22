import { useState } from 'react';
import { api, type PlanResult, type ScheduleBlock } from '../api';
import { attempt, useFetch } from '../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, PageHeader } from '../components/ui';
import { fmtMinutes } from '../format';

const dayFmt = new Intl.DateTimeFormat('fr-CH', { weekday: 'long', day: 'numeric', month: 'long' });
const timeFmt = new Intl.DateTimeFormat('fr-CH', { hour: '2-digit', minute: '2-digit' });

/** Agenda des créneaux planifiés + déclenchement du planificateur. */
export function AgendaSection({ onPlanned }: { onPlanned?: () => void }) {
  const agenda = useFetch<ScheduleBlock[]>('/api/schedule');
  const [days, setDays] = useState(14);
  const [result, setResult] = useState<PlanResult | null>(null);
  const [busy, setBusy] = useState(false);

  const plan = async () => {
    setBusy(true);
    const r = await attempt(() => api.post<PlanResult>('/api/schedule/plan', { days }), 'Planning mis à jour');
    setBusy(false);
    if (r) setResult(r);
    agenda.reload();
    onPlanned?.();
  };

  const byDay = new Map<string, ScheduleBlock[]>();
  for (const b of agenda.data ?? []) {
    const key = dayFmt.format(new Date(b.start_at));
    byDay.set(key, [...(byDay.get(key) ?? []), b]);
  }

  return (
    <section className="section">
      <PageHeader title="Agenda">
        <label className="inline">
          Sur{' '}
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Horizon de planification">
            {[7, 14, 21, 30].map((d) => <option key={d} value={d}>{d} jours</option>)}
          </select>
        </label>
        <button type="button" className="primary" disabled={busy} onClick={() => void plan()}>{busy ? 'Calcul…' : '🗓️ Planifier'}</button>
      </PageHeader>
      <p className="muted">
        Les tâches estimées sont placées dans vos disponibilités, dans l’ordre des projets. Une tâche trop longue est
        découpée en modules d’au moins 15 min. Vous recevez un rappel 15 min avant chaque créneau.
      </p>
      <ErrorBox error={agenda.error} />
      {result && result.unscheduled.length > 0 && (
        <Card className="warn">
          <strong>Non planifié faute de créneaux :</strong>
          <ul>{result.unscheduled.map((u) => <li key={u.task_id}>{u.title} — reste {fmtMinutes(u.remaining_minutes)}</li>)}</ul>
          <span className="muted">Ajoutez des disponibilités ou allongez l’horizon.</span>
        </Card>
      )}
      {agenda.loading && !agenda.data && <Loading />}
      {agenda.data && !agenda.data.length && <Empty>Rien de planifié. Ajoutez des estimations aux tâches puis cliquez sur « Planifier ».</Empty>}
      {[...byDay].map(([day, blocks]) => (
        <div key={day}>
          <div className="agenda-day">{day}</div>
          {blocks.map((b) => (
            <div key={b.id} className={`agenda-block ${b.status === 'done' ? 'done' : ''}`}>
              <span className="when">{timeFmt.format(new Date(b.start_at))}–{timeFmt.format(new Date(b.end_at))}</span>
              <span>
                {b.title}
                {b.project_title && <span className="muted"> · {b.project_title}{b.area ? ` (${b.area})` : ''}</span>}
                {b.locked === 1 && <> <Badge>verrouillé</Badge></>}
              </span>
              <span className="spacer" />
              <button type="button" className="small" title={b.locked ? 'Libérer : le planificateur pourra le déplacer' : 'Verrouiller : ce créneau ne bougera plus'}
                aria-label={`${b.locked ? 'Libérer' : 'Verrouiller'} : ${b.title}`}
                onClick={async () => {
                  await attempt(() => api.patch(`/api/schedule-blocks/${b.id}`, { locked: !b.locked }), b.locked ? 'Créneau libéré' : 'Créneau verrouillé');
                  agenda.reload();
                }}>{b.locked ? '🔓' : '📌'}</button>
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}

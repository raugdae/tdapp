import { useState } from 'react';
import { api, type Availability, type Project, type Task } from '../api';
import { attempt, confirmDo, useList } from '../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, PageHeader } from '../components/ui';
import { FormModal, opts, type FieldDef } from '../components/Form';
import { WEEKDAYS, fmtDate, fmtMinutes } from '../format';
import { TaskFormModal, TaskRow, isOpen, toggleDone } from './taskParts';
import { AgendaSection } from './Agenda';

const PROJECT_STATUS: [string, string][] = [['active', 'Actif'], ['paused', 'En pause'], ['done', 'Terminé'], ['archived', 'Archivé']];

const projectFields: FieldDef[] = [
  { name: 'title', label: 'Titre', type: 'text', required: true, maxLength: 200 },
  { name: 'area', label: 'Pièce / zone', type: 'text', nullable: true, maxLength: 100, placeholder: 'Cave, garage, bureau…' },
  { name: 'status', label: 'Statut', type: 'select', required: true, options: opts(PROJECT_STATUS) },
  { name: 'description', label: 'Description', type: 'textarea', nullable: true },
];

export function RangementPage() {
  const projects = useList<Project>('projects', { kind: 'rangement', sort: 'created_at' });
  const [editing, setEditing] = useState<Project | 'new' | null>(null);

  return (
    <div className="page">
      <PageHeader title="Rangement">
        <button type="button" className="primary" onClick={() => setEditing('new')}>＋ Nouveau projet</button>
      </PageHeader>
      <ErrorBox error={projects.error} />
      {projects.loading && !projects.loaded && <Loading />}
      {projects.loaded && !projects.items.length && <Empty>Aucun projet de rangement. Créez-en un, puis découpez-le en petites tâches.</Empty>}
      <div className="grid cards">
        {projects.items.map((p) => <ProjectCard key={p.id} project={p} onEdit={() => setEditing(p)} />)}
      </div>

      <AgendaSection />
      <AvailabilitySection />

      {editing && (
        <FormModal
          title={editing === 'new' ? 'Nouveau projet de rangement' : 'Modifier le projet'}
          fields={projectFields}
          row={editing === 'new' ? null : (editing as never)}
          defaults={{ status: 'active' }}
          onSave={async (payload, mode) => {
            if (mode === 'update') await api.patch(`/api/projects/${(editing as Project).id}`, payload);
            else await api.post('/api/projects', { ...payload, kind: 'rangement' });
            projects.reload();
          }}
          onDelete={editing === 'new' ? undefined : async () => { await api.del(`/api/projects/${(editing as Project).id}`); projects.reload(); }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function ProjectCard({ project, onEdit }: { project: Project; onEdit: () => void }) {
  const tasks = useList<Task>('tasks', { project_id: project.id, sort: 'position' });
  const [editing, setEditing] = useState<{ task?: Task } | null>(null);
  const open = tasks.items.filter(isOpen);
  const totalMin = tasks.items.reduce((s, t) => s + (t.estimate_minutes ?? 0), 0);
  const remainMin = open.reduce((s, t) => s + (t.estimate_minutes ?? 0), 0);
  const tone = project.status === 'active' ? 'ok' : project.status === 'done' ? 'info' : 'neutral';

  return (
    <Card className="project">
      <div className="card-head">
        <div>
          <h2>{project.title}</h2>
          <div className="muted">{project.area ?? 'Sans zone'} · <Badge tone={tone}>{PROJECT_STATUS.find(([k]) => k === project.status)?.[1]}</Badge></div>
        </div>
        <button type="button" className="small" onClick={onEdit}>Modifier</button>
      </div>
      {project.description && <p>{project.description}</p>}
      <ErrorBox error={tasks.error} />
      {tasks.loaded && !tasks.items.length && <Empty>Aucune tâche — découpez en petits modules.</Empty>}
      <ul className="task-list">
        {tasks.items.map((t) => (
          <TaskRow key={t.id} task={t} nested={t.parent_id !== null}
            onToggle={() => void toggleDone(t, tasks.reload)} onEdit={() => setEditing({ task: t })} />
        ))}
      </ul>
      <div className="card-foot">
        <span className="muted">{open.length}/{tasks.items.length} à faire · ⏱ restant {fmtMinutes(remainMin)} / total {fmtMinutes(totalMin)}</span>
        <button type="button" className="small primary" onClick={() => setEditing({})}>＋ Tâche</button>
      </div>
      {editing && (
        <TaskFormModal task={editing.task} lockProject defaults={{ project_id: project.id, category: 'rangement' }}
          onClose={() => setEditing(null)} onSaved={tasks.reload} />
      )}
    </Card>
  );
}

function AvailabilitySection() {
  const av = useList<Availability>('availability', { sort: 'weekday' });
  const [editing, setEditing] = useState<Availability | 'new' | null>(null);
  const fields: FieldDef[] = [
    { name: 'kind', label: 'Type', type: 'select', required: true, options: [
      { value: 'available', label: 'Disponible (je peux ranger)' },
      { value: 'unavailable', label: 'Indisponible (absence, vacances…)' },
    ], hint: 'Une indisponibilité retire ce temps aux créneaux récurrents' },
    { name: 'label', label: 'Libellé', type: 'text', nullable: true, maxLength: 100, placeholder: 'Ex. Soirée, samedi matin, vacances…' },
    { name: 'weekday', label: 'Jour de semaine (récurrent)', type: 'select', numeric: true, nullable: true, options: WEEKDAYS.map((d, i) => ({ value: String(i), label: d })), hint: 'Laisser vide si date ponctuelle' },
    { name: 'on_date', label: 'Date (ponctuel)', type: 'date', nullable: true, hint: 'Laisser vide si récurrent' },
    { name: 'until_on', label: 'Jusqu’au (inclus)', type: 'date', nullable: true, hint: 'Ponctuel sur plusieurs jours (vacances)' },
    { name: 'start_time', label: 'Début', type: 'time', required: true },
    { name: 'end_time', label: 'Fin', type: 'time', required: true, hint: '23:59 = jusqu’à minuit (journée entière : 00:00 → 23:59)' },
  ];
  const when = (a: Availability) => a.weekday !== null ? `${WEEKDAYS[a.weekday]} (chaque semaine)`
    : a.until_on ? `Du ${fmtDate(a.on_date)} au ${fmtDate(a.until_on)}` : fmtDate(a.on_date);
  const hours = (a: Availability) => (a.start_time === '00:00' && a.end_time === '23:59' ? 'toute la journée' : `${a.start_time}–${a.end_time}`);
  // Récurrents d'abord (lundi→dimanche), puis ponctuels par date
  const sorted = [...av.items].sort((a, b) => {
    if ((a.weekday === null) !== (b.weekday === null)) return a.weekday === null ? 1 : -1;
    if (a.weekday !== null && b.weekday !== null) return ((a.weekday + 6) % 7) - ((b.weekday + 6) % 7) || a.start_time.localeCompare(b.start_time);
    return String(a.on_date).localeCompare(String(b.on_date)) || a.start_time.localeCompare(b.start_time);
  });
  return (
    <section className="section">
      <PageHeader title="Disponibilités">
        <button type="button" onClick={() => setEditing('new')}>＋ Fenêtre</button>
      </PageHeader>
      <p className="muted">Indiquez quand vous pouvez ranger : l’agenda ci-dessus répartit les tâches estimées dans ces fenêtres. Une indisponibilité (absence, vacances) en retire le temps correspondant.</p>
      <ErrorBox error={av.error} />
      {av.loaded && !sorted.length && <Empty>Aucune disponibilité définie.</Empty>}
      <ul className="plain-list">
        {sorted.map((a) => (
          <li key={a.id} className="row">
            <div>
              <strong>{when(a)}</strong>
              {a.kind === 'unavailable' && <> <Badge tone="warn">indisponible</Badge></>}
              <span className="muted"> · {hours(a)}{a.label ? ` · ${a.label}` : ''}</span>
            </div>
            <span className="spacer" />
            <button type="button" className="small" onClick={() => setEditing(a)}>Modifier</button>
            <button type="button" className="small danger" onClick={async () => {
              if (!confirmDo('Supprimer cette fenêtre ?')) return;
              await attempt(() => api.del(`/api/availability/${a.id}`), 'Fenêtre supprimée');
              av.reload();
            }}>Supprimer</button>
          </li>
        ))}
      </ul>
      {editing && (
        <FormModal
          title={editing === 'new' ? 'Nouvelle disponibilité' : 'Modifier la disponibilité'}
          fields={fields}
          row={editing === 'new' ? null : (editing as never)}
          defaults={{ kind: 'available', start_time: '18:00', end_time: '20:00' }}
          onSave={async (payload, mode) => {
            if (mode === 'update') await api.patch(`/api/availability/${(editing as Availability).id}`, payload);
            else await api.post('/api/availability', payload);
            av.reload();
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

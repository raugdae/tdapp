import { useMemo, useState } from 'react';
import type { Project, Task } from '../api';
import { useList } from '../hooks';
import { Card, Empty, ErrorBox, Loading, PageHeader } from '../components/ui';
import { addDays, today } from '../format';
import { CategoriesModal, TaskFormModal, TaskRow, isOpen, toggleDone, useCategories } from './taskParts';

const STATUS_FILTERS: [string, string][] = [
  ['todo,in_progress', 'Ouvertes'], ['todo', 'À faire'], ['in_progress', 'En cours'], ['done', 'Terminées'], ['cancelled', 'Annulées'], ['', 'Toutes'],
];

function bucketOf(t: Task, now: string): string {
  if (!t.due_on) return 'none';
  if (t.due_on < now && isOpen(t)) return 'overdue';
  if (t.due_on === now) return 'today';
  if (t.due_on <= addDays(now, 7)) return 'week';
  return 'later';
}
const BUCKETS: [string, string][] = [['overdue', 'En retard'], ['today', "Aujourd'hui"], ['week', 'Cette semaine'], ['later', 'Plus tard'], ['none', 'Sans date']];

export function TasksPage() {
  const [status, setStatus] = useState('todo,in_progress');
  const [category, setCategory] = useState('');
  const [q, setQ] = useState('');
  const [managing, setManaging] = useState(false);
  const cats = useCategories();
  const [editing, setEditing] = useState<{ task?: Task; defaults?: Partial<Task> } | null>(null);
  const list = useList<Task>('tasks', { status, category, q: q.trim(), sort: 'due_on' });
  const projects = useList<Project>('projects');
  const pname = useMemo(() => new Map(projects.items.map((p) => [p.id, p.title])), [projects.items]);

  const { top, children } = useMemo(() => {
    const ids = new Set(list.items.map((t) => t.id));
    const kids = new Map<number, Task[]>();
    const top: Task[] = [];
    for (const t of list.items) {
      if (t.parent_id !== null && ids.has(t.parent_id)) kids.set(t.parent_id, [...(kids.get(t.parent_id) ?? []), t]);
      else top.push(t);
    }
    return { top, children: kids };
  }, [list.items]);

  const now = today();
  const groups = BUCKETS.map(([key, name]) => ({ key, name, tasks: top.filter((t) => bucketOf(t, now) === key) })).filter((g) => g.tasks.length);

  return (
    <div className="page">
      <PageHeader title="Tâches">
        <button type="button" onClick={() => setManaging(true)}>Catégories</button>
        <button type="button" className="primary" onClick={() => setEditing({})}>＋ Nouvelle tâche</button>
      </PageHeader>
      <div className="filters">
        <div className="field"><label htmlFor="t-status">Statut</label>
          <select id="t-status" value={status} onChange={(e) => setStatus(e.target.value)}>
            {STATUS_FILTERS.map(([v, l]) => <option key={l} value={v}>{l}</option>)}
          </select></div>
        <div className="field"><label htmlFor="t-cat">Catégorie</label>
          <select id="t-cat" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">Toutes</option>
            {cats.choices(category).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select></div>
        <div className="field grow"><label htmlFor="t-q">Recherche</label>
          <input id="t-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Titre ou description…" /></div>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.loaded && <Loading />}
      {list.loaded && !groups.length && <Empty>Aucune tâche pour ces critères.</Empty>}
      {groups.map((g) => (
        <Card key={g.key}>
          <h2 className={g.key === 'overdue' ? 'neg' : ''}>{g.name} <span className="muted">({g.tasks.length})</span></h2>
          <ul className="task-list">
            {g.tasks.map((t) => (
              <TaskNode key={t.id} t={t} kids={children.get(t.id) ?? []} pname={pname} clabel={category ? undefined : cats.labels}
                onToggle={(x) => void toggleDone(x, list.reload)}
                onEdit={(x) => setEditing({ task: x })}
                onAddSub={(x) => setEditing({ defaults: { parent_id: x.id, project_id: x.project_id, category: x.category } })} />
            ))}
          </ul>
        </Card>
      ))}
      {editing && (
        <TaskFormModal task={editing.task} defaults={editing.defaults} onClose={() => setEditing(null)} onSaved={list.reload} />
      )}
      {managing && <CategoriesModal onClose={() => { setManaging(false); cats.reload(); }} />}
    </div>
  );
}

function TaskNode({ t, kids, pname, clabel, onToggle, onEdit, onAddSub }: {
  t: Task; kids: Task[]; pname: Map<number, string>; clabel?: Map<string, string>;
  onToggle: (t: Task) => void; onEdit: (t: Task) => void; onAddSub: (t: Task) => void;
}) {
  return (
    <>
      <TaskRow task={t} projectName={t.project_id ? pname.get(t.project_id) : undefined} categoryLabel={clabel?.get(t.category)}
        onToggle={() => onToggle(t)} onEdit={() => onEdit(t)} onAddSub={() => onAddSub(t)} />
      {kids.map((k) => (
        <TaskRow key={k.id} task={k} nested onToggle={() => onToggle(k)} onEdit={() => onEdit(k)} />
      ))}
    </>
  );
}

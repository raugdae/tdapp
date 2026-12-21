import { api, type Doc, type Project, type Task } from '../api';
import { useList, attempt } from '../hooks';
import { FormModal, opts, type FieldDef } from '../components/Form';
import { Badge } from '../components/ui';
import { fmtDate, fmtMinutes, today } from '../format';

export const CATEGORIES: [string, string][] = [['admin', 'Admin'], ['rangement', 'Rangement'], ['finance', 'Finance'], ['autre', 'Autre']];
export const STATUSES: [string, string][] = [['todo', 'À faire'], ['in_progress', 'En cours'], ['done', 'Terminée'], ['cancelled', 'Annulée']];
export const PRIORITIES: [string, string][] = [['1', '1 – Urgente'], ['2', '2 – Normale'], ['3', '3 – Basse'], ['4', '4 – Très basse']];
export const RECURRENCES: [string, string][] = [['weekly', 'Chaque semaine'], ['monthly', 'Chaque mois'], ['quarterly', 'Chaque trimestre'], ['yearly', 'Chaque année']];
export const label = (pairs: [string, string][], v: string | null | undefined) => pairs.find(([k]) => k === v)?.[1] ?? v ?? '';

export const isOpen = (t: Task) => t.status === 'todo' || t.status === 'in_progress';

export async function toggleDone(t: Task, reload: () => void) {
  const next = t.status === 'done' ? 'todo' : 'done';
  await attempt(() => api.patch(`/api/tasks/${t.id}`, { status: next }), next === 'done' ? 'Tâche terminée' : 'Tâche rouverte');
  reload();
}

export function TaskFormModal({ task, defaults, lockProject, onClose, onSaved }: {
  task?: Task | null;
  defaults?: Partial<Task>;
  lockProject?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const projects = useList<Project>('projects');
  const tasks = useList<Task>('tasks');
  const docs = useList<Doc>('documents');
  const fields: FieldDef[] = [
    { name: 'title', label: 'Titre', type: 'text', required: true, maxLength: 200 },
    { name: 'category', label: 'Catégorie', type: 'select', required: true, options: opts(CATEGORIES) },
    { name: 'status', label: 'Statut', type: 'select', required: true, options: opts(STATUSES) },
    { name: 'priority', label: 'Priorité', type: 'select', numeric: true, required: true, options: opts(PRIORITIES) },
    { name: 'due_on', label: 'Échéance', type: 'date', nullable: true },
    { name: 'remind_at', label: 'Rappel', type: 'datetime', nullable: true },
    { name: 'estimate_minutes', label: 'Durée estimée (min)', type: 'int', min: 1, max: 1440, nullable: true },
    { name: 'recurrence', label: 'Récurrence', type: 'select', nullable: true, options: opts(RECURRENCES) },
    ...(lockProject ? [] : [{
      name: 'project_id', label: 'Projet', type: 'select', numeric: true, nullable: true,
      options: projects.items.map((p) => ({ value: String(p.id), label: p.title })),
    } as FieldDef]),
    {
      name: 'parent_id', label: 'Tâche parente', type: 'select', numeric: true, nullable: true,
      options: tasks.items.filter((t) => t.id !== task?.id && t.parent_id === null).map((t) => ({ value: String(t.id), label: t.title })),
    },
    {
      name: 'document_id', label: 'Document lié', type: 'select', numeric: true, nullable: true,
      options: docs.items.map((d) => ({ value: String(d.id), label: d.title })),
    },
    { name: 'position', label: 'Ordre', type: 'int', min: 0, max: 1000000 },
    { name: 'description', label: 'Description', type: 'textarea', nullable: true, maxLength: 10000 },
  ];
  const ready = !projects.loading && !tasks.loading && !docs.loading;
  if (!ready) return null;
  return (
    <FormModal
      title={task ? 'Modifier la tâche' : 'Nouvelle tâche'}
      fields={fields}
      row={task as never}
      defaults={{ category: 'admin', status: 'todo', priority: 2, position: 0, ...defaults }}
      onSave={async (payload, mode) => {
        if (mode === 'update') await api.patch(`/api/tasks/${task!.id}`, payload);
        else await api.post('/api/tasks', payload);
        onSaved();
      }}
      onDelete={task ? async () => { await api.del(`/api/tasks/${task.id}`); onSaved(); } : undefined}
      onClose={onClose}
    />
  );
}

export function TaskRow({ task, projectName, onToggle, onEdit, onAddSub, nested }: {
  task: Task; projectName?: string; nested?: boolean;
  onToggle: () => void; onEdit: () => void; onAddSub?: () => void;
}) {
  const overdue = isOpen(task) && task.due_on !== null && task.due_on < today();
  return (
    <li className={`task-row${nested ? ' nested' : ''}${task.status === 'done' || task.status === 'cancelled' ? ' done' : ''}`}>
      <input type="checkbox" checked={task.status === 'done'} onChange={onToggle} aria-label={`Terminer : ${task.title}`} />
      <button type="button" className="task-main link" onClick={onEdit}>
        <span className="task-title">{task.title}</span>
        <span className="task-meta">
          {task.due_on && <span className={overdue ? 'neg' : ''}>📅 {fmtDate(task.due_on)}</span>}
          {task.estimate_minutes && <span>⏱ {fmtMinutes(task.estimate_minutes)}</span>}
          {projectName && <span>📁 {projectName}</span>}
          {task.recurrence && <span>🔁</span>}
        </span>
      </button>
      {task.priority === 1 && <Badge tone="bad">Urgent</Badge>}
      {task.status === 'in_progress' && <Badge tone="info">En cours</Badge>}
      {onAddSub && <button type="button" className="small" onClick={onAddSub} title="Ajouter une sous-tâche" aria-label={`Ajouter une sous-tâche à ${task.title}`}>＋</button>}
    </li>
  );
}

import { useState } from 'react';
import { api, type Question } from '../api';
import { attempt, useList } from '../hooks';
import { Badge, Card, Empty, ErrorBox, Loading, PageHeader } from '../components/ui';
import { fmtDateTime } from '../format';

const ENTITY: Record<string, string> = {
  bank_transaction: 'Transaction bancaire', receipt: 'Ticket', document: 'Document', task: 'Tâche', journal_entry: 'Écriture',
};

export function QuestionsPage() {
  const [status, setStatus] = useState('open');
  const list = useList<Question>('questions', { status, sort: '-created_at' });
  return (
    <div className="page">
      <PageHeader title="Questions" />
      <div className="filters">
        <div className="field"><label htmlFor="q-status">Statut</label>
          <select id="q-status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="open">Ouvertes</option><option value="answered">Répondues</option>
            <option value="dismissed">Ignorées</option><option value="">Toutes</option>
          </select></div>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.loaded && <Loading />}
      {list.loaded && !list.items.length && <Empty>Aucune question. 🎉</Empty>}
      <div className="stack">
        {list.items.map((q) => <QuestionCard key={q.id} q={q} onDone={list.reload} />)}
      </div>
    </div>
  );
}

function QuestionCard({ q, onDone }: { q: Question; onDone: () => void }) {
  const [answer, setAnswer] = useState(q.answer ?? '');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!answer.trim()) return;
    setBusy(true);
    await attempt(() => api.patch(`/api/questions/${q.id}`, { answer: answer.trim() }), 'Réponse enregistrée');
    setBusy(false);
    onDone();
  };
  const dismiss = async () => {
    setBusy(true);
    await attempt(() => api.patch(`/api/questions/${q.id}`, { status: 'dismissed' }), 'Question ignorée');
    setBusy(false);
    onDone();
  };
  return (
    <Card>
      <div className="muted"><Badge>{ENTITY[q.entity] ?? q.entity} #{q.entity_id}</Badge> {fmtDateTime(q.created_at)}</div>
      <h2>{q.question}</h2>
      {q.status === 'open' ? (
        <>
          <div className="field">
            <label htmlFor={`qa-${q.id}`}>Votre réponse</label>
            <textarea id={`qa-${q.id}`} rows={2} value={answer} onChange={(e) => setAnswer(e.target.value)} />
          </div>
          <div className="form-actions">
            <button type="button" onClick={() => void dismiss()} disabled={busy}>Ignorer</button>
            <span className="spacer" />
            <button type="button" className="primary" onClick={() => void send()} disabled={busy || !answer.trim()}>Répondre</button>
          </div>
        </>
      ) : (
        <p><Badge tone={q.status === 'answered' ? 'ok' : 'neutral'}>{q.status === 'answered' ? 'Répondue' : 'Ignorée'}</Badge> {q.answer}</p>
      )}
    </Card>
  );
}

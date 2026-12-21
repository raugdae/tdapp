import { useRef, useState, type ChangeEvent } from 'react';
import { api, type Doc } from '../api';
import { attempt, useList } from '../hooks';
import { useAuth } from '../auth';
import { Badge, Card, Empty, ErrorBox, Loading, Money, PageHeader, type Tone } from '../components/ui';
import { FormModal, opts, type FieldDef } from '../components/Form';
import { fmtDate } from '../format';
import { navigate } from '../router';

export const DOC_KINDS: [string, string][] = [
  ['invoice', 'Facture'], ['letter', 'Courrier'], ['receipt', 'Ticket'], ['vote', 'Votation'], ['contract', 'Contrat'], ['tax', 'Impôts'], ['other', 'Autre'],
];
const DOC_STATUS: [string, string][] = [['inbox', 'À trier'], ['todo', 'À traiter'], ['done', 'Traité'], ['archived', 'Archivé']];
const statusTone: Record<string, Tone> = { inbox: 'warn', todo: 'info', done: 'ok', archived: 'neutral' };
const kindLabel = (k: string) => DOC_KINDS.find(([v]) => v === k)?.[1] ?? k;

export function DocumentsPage() {
  const { me } = useAuth();
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Doc | 'new' | null>(null);
  const list = useList<Doc>('documents', { kind, status, q: q.trim(), sort: '-created_at' });
  const [busy, setBusy] = useState(false);
  const newFile = useRef<HTMLInputElement>(null);
  const attachFile = useRef<HTMLInputElement>(null);
  const attachTarget = useRef<Doc | null>(null);

  const onNewFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setBusy(true);
    await attempt(() => api.upload('/api/inbox', f, { kind: kind || 'other' }), 'Document ajouté à la boîte de réception');
    setBusy(false);
    list.reload();
  };
  const onAttach = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    const d = attachTarget.current;
    e.target.value = '';
    if (!f || !d) return;
    setBusy(true);
    await attempt(() => api.upload(`/api/documents/${d.id}/file`, f), 'Fichier joint');
    setBusy(false);
    list.reload();
  };

  const fields: FieldDef[] = [
    { name: 'kind', label: 'Type', type: 'select', required: true, options: opts(DOC_KINDS) },
    { name: 'title', label: 'Titre', type: 'text', required: true, maxLength: 200 },
    { name: 'issuer', label: 'Émetteur', type: 'text', nullable: true, maxLength: 200 },
    { name: 'reference', label: 'Référence', type: 'text', nullable: true, maxLength: 100 },
    { name: 'received_on', label: 'Reçu le', type: 'date', nullable: true },
    { name: 'due_on', label: 'Échéance', type: 'date', nullable: true },
    { name: 'amount_cents', label: 'Montant', type: 'money', nullable: true },
    { name: 'currency', label: 'Devise', type: 'text', maxLength: 3 },
    { name: 'status', label: 'Statut', type: 'select', required: true, options: opts(DOC_STATUS) },
    { name: 'notes', label: 'Notes', type: 'textarea', nullable: true },
  ];

  const makeTask = async (d: Doc) => {
    const body: Record<string, unknown> = { title: `${kindLabel(d.kind)} : ${d.title}`, category: 'admin', document_id: d.id };
    if (d.due_on) body.due_on = d.due_on;
    const t = await attempt(() => api.post('/api/tasks', body), 'Tâche créée');
    if (t) await attempt(() => api.patch(`/api/documents/${d.id}`, { status: 'todo' }));
    list.reload();
  };

  return (
    <div className="page">
      <PageHeader title="Documents">
        <button type="button" className="primary" disabled={busy} onClick={() => newFile.current?.click()}>
          {busy ? 'Envoi…' : '📷 Photo / PDF'}
        </button>
        <button type="button" onClick={() => setEditing('new')}>＋ Saisie manuelle</button>
        <input ref={newFile} type="file" accept="image/*,application/pdf" hidden onChange={(e) => void onNewFile(e)} />
        <input ref={attachFile} type="file" accept="image/*,application/pdf" hidden onChange={(e) => void onAttach(e)} />
      </PageHeader>
      <p className="muted">Les photos arrivent dans « À trier ». Claude (via MCP) les lira pour remplir émetteur, montant et échéance.</p>
      <div className="filters">
        <div className="field"><label htmlFor="d-kind">Type</label>
          <select id="d-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">Tous</option>{DOC_KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select></div>
        <div className="field"><label htmlFor="d-status">Statut</label>
          <select id="d-status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Tous</option>{DOC_STATUS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select></div>
        <div className="field grow"><label htmlFor="d-q">Recherche</label>
          <input id="d-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Titre, émetteur, référence…" /></div>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.loaded && <Loading />}
      {list.loaded && !list.items.length && <Empty>Aucun document.</Empty>}
      <div className="stack">
        {list.items.map((d) => (
          <Card key={d.id} className="doc">
            <div className="card-head">
              <div>
                <h2>{d.title}</h2>
                <div className="muted">
                  <Badge>{kindLabel(d.kind)}</Badge> <Badge tone={statusTone[d.status]}>{DOC_STATUS.find(([k]) => k === d.status)?.[1]}</Badge>
                  {d.issuer && <> · {d.issuer}</>}{d.reference && <> · réf. {d.reference}</>}
                </div>
              </div>
              {d.amount_cents !== null && <Money cents={d.amount_cents} className="big" />}
            </div>
            <div className="muted">
              {d.received_on && <>Reçu le {fmtDate(d.received_on)} · </>}
              {d.due_on ? <strong>Échéance {fmtDate(d.due_on)}</strong> : 'Sans échéance'}
              {d.currency && d.currency !== me?.settings?.currency && <> · {d.currency}</>}
            </div>
            {d.notes && <p>{d.notes}</p>}
            <div className="card-foot">
              {d.file_id
                ? <a className="btn small" href={`/api/files/${d.file_id}`} target="_blank" rel="noopener">📎 Pièce jointe</a>
                : <button type="button" className="small" disabled={busy} onClick={() => { attachTarget.current = d; attachFile.current?.click(); }}>📎 Joindre</button>}
              <button type="button" className="small" onClick={() => void makeTask(d)}>Créer une tâche</button>
              <button type="button" className="small" onClick={() => navigate('/taches')}>Voir les tâches</button>
              <span className="spacer" />
              <button type="button" className="small" onClick={() => setEditing(d)}>Modifier</button>
            </div>
          </Card>
        ))}
      </div>
      {editing && (
        <FormModal
          title={editing === 'new' ? 'Nouveau document' : 'Modifier le document'}
          fields={fields}
          row={editing === 'new' ? null : (editing as never)}
          defaults={{ kind: 'invoice', status: 'inbox', currency: me?.settings?.currency ?? 'CHF' }}
          onSave={async (payload, mode) => {
            if (mode === 'update') await api.patch(`/api/documents/${(editing as Doc).id}`, payload);
            else await api.post('/api/documents', payload);
            list.reload();
          }}
          onDelete={editing === 'new' ? undefined : async () => { await api.del(`/api/documents/${(editing as Doc).id}`); list.reload(); }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { migrate } from '../src/db/index.ts';
import { categoryKey } from '../src/resources/definitions.ts';
import { TOOL_INDEX } from '../src/mcp/tools.ts';
import { buildRouter } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { Caller } from '../src/mcp/dispatch.ts';

let srv: TestServer;
let c: Client;
let caller: Caller;
before(async () => {
  srv = await startServer();
  c = await login(srv);
  caller = { db: srv.db, config: loadConfig(), router: buildRouter(), userId: 1, ip: '127.0.0.1' };
});
after(() => srv.close());

const run = (name: string, args: Record<string, unknown> = {}) => TOOL_INDEX.get(name)!.run(caller, args) as Promise<any>;

describe('Migration 005 : reconstruction de tasks', () => {
  test('sous-tâches, créneaux et données conservés ; catégories libres mais contrôlées', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, '004_oauth.sql');
    db.exec(`
      INSERT INTO projects (id, title) VALUES (1, 'Garage');
      INSERT INTO tasks (id, title, category, project_id, estimate_minutes, reminded_at) VALUES (1, 'Parent', 'rangement', 1, 30, '2026-12-01T00:00:00.000Z');
      INSERT INTO tasks (id, title, category, parent_id) VALUES (2, 'Enfant', 'admin', 1);
      INSERT INTO schedule_blocks (task_id, start_at, end_at) VALUES (1, '2026-12-23T08:00:00.000Z', '2026-12-23T08:30:00.000Z');
    `);
    migrate(db);
    const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
    assert.equal(count('SELECT COUNT(*) n FROM tasks'), 2);
    assert.equal(count('SELECT COUNT(*) n FROM schedule_blocks'), 1, 'créneau conservé (pas de cascade)');
    assert.equal(count("SELECT COUNT(*) n FROM tasks WHERE id = 1 AND reminded_at IS NOT NULL AND project_id = 1"), 1);
    assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1, 'clés étrangères réactivées');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    // Catégorie personnalisée acceptée, inconnue refusée par la clé étrangère
    db.exec("INSERT INTO tasks (title, category) VALUES ('Lessive', 'lessive')");
    assert.throws(() => db.exec("INSERT INTO tasks (title, category) VALUES ('X', 'inexistante')"), /FOREIGN KEY/);
    // La cascade fonctionne toujours après reconstruction
    db.exec('DELETE FROM tasks WHERE id = 1');
    assert.equal(count('SELECT COUNT(*) n FROM tasks WHERE id = 2'), 0);
    assert.equal(count('SELECT COUNT(*) n FROM schedule_blocks'), 0);
    db.close();
  });
});

describe('Catégories de tâches (API)', () => {
  test('création (clé dérivée du libellé), usage, doublon, archivage, suppression protégée', async () => {
    assert.equal(categoryKey('Ménage & lessive'), 'menage-lessive');
    const list = await c.get('/api/task-categories');
    assert.equal(list.status, 200);
    const keys = list.json.items.map((k: any) => k.key);
    for (const k of ['admin', 'rangement', 'finance', 'lessive', 'courses', 'autre']) assert.ok(keys.includes(k), k);
    assert.equal(keys.at(-1), 'autre', '« Autre » reste en dernier');

    const jardin = await c.post('/api/task-categories', { label: 'Jardin', color: '#2f6f62' });
    assert.equal(jardin.status, 201, JSON.stringify(jardin.json));
    assert.equal(jardin.json.key, 'jardin');
    assert.equal((await c.post('/api/task-categories', { label: 'jardin' })).status, 409);

    const t = await c.post('/api/tasks', { title: 'Tailler la haie', category: 'jardin' });
    assert.equal(t.status, 201, JSON.stringify(t.json));
    const bad = await c.post('/api/tasks', { title: 'X', category: 'inexistante' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.message ?? bad.json.error ?? JSON.stringify(bad.json), /jardin/);
    assert.equal((await c.get('/api/tasks?category=jardin')).json.total, 1);

    // Clé immuable, libellé renommable
    assert.equal((await c.patch(`/api/task-categories/${jardin.json.id}`, { key: 'potager' })).status, 400);
    assert.equal((await c.patch(`/api/task-categories/${jardin.json.id}`, { label: 'Jardin & potager' })).json.label, 'Jardin & potager');

    // Utilisée → suppression refusée ; archivée → plus proposée pour une nouvelle tâche
    assert.equal((await c.del(`/api/task-categories/${jardin.json.id}`)).status, 409);
    assert.equal((await c.patch(`/api/task-categories/${jardin.json.id}`, { archived: true })).status, 200);
    assert.equal((await c.post('/api/tasks', { title: 'Y', category: 'jardin' })).status, 400);
    assert.equal((await c.patch(`/api/tasks/${t.json.id}`, { title: 'Tailler la haie (bis)' })).status, 200, 'tâche existante toujours modifiable');

    // Catégories de l'application : ni suppression ni archivage
    const admin = list.json.items.find((k: any) => k.key === 'admin');
    assert.equal((await c.del(`/api/task-categories/${admin.id}`)).status, 409);
    assert.equal((await c.patch(`/api/task-categories/${admin.id}`, { archived: true })).status, 409);

    // Catégorie libre et inutilisée : supprimable
    const tmp = await c.post('/api/task-categories', { label: 'Temporaire' });
    assert.equal((await c.del(`/api/task-categories/${tmp.json.id}`)).status, 200);
  });

  test('planificateur : catégories existantes acceptées', async () => {
    assert.equal((await c.post('/api/schedule/plan', { categories: ['rangement', 'lessive'], dry_run: true })).status, 200);
    assert.equal((await c.post('/api/schedule/plan', { categories: ['nope'], dry_run: true })).status, 400);
  });
});

describe('MCP : catégories, projets, enveloppes', () => {
  test('save_task par libellé de catégorie, save_task_category', async () => {
    const ref = await run('list_reference_data');
    assert.ok(ref.task_categories.some((k: any) => k.key === 'courses'));
    const t = await run('save_task', { title: 'Acheter du lait', category: 'Courses' });
    assert.equal(t.category, 'courses');
    await assert.rejects(run('save_task', { title: 'X', category: 'Bricolage' }), /save_task_category/);
    const k = await run('save_task_category', { label: 'Bricolage' });
    assert.equal(k.key, 'bricolage');
    assert.equal((await run('save_task', { title: 'Réparer l’étagère', category: 'bricolage' })).category, 'bricolage');
    assert.equal((await run('save_task_category', { key: 'bricolage', label: 'Bricolage & réparations' })).label, 'Bricolage & réparations');
    const listed = await run('list_tasks', { category: 'courses' });
    assert.ok(listed.tasks.some((x: any) => x.title === 'Acheter du lait'));
  });

  test('save_project avec étapes ordonnées, ajout à la suite, list_projects', async () => {
    const p = await run('save_project', {
      title: 'Ranger le garage', area: 'Garage',
      steps: [{ title: 'Vider l’étagère du fond', estimate_minutes: 30 }, { title: 'Trier les outils', estimate_minutes: 20 }],
    });
    assert.equal(p.project.kind, 'rangement');
    assert.equal(p.steps_added.length, 2);
    const id = p.project.id;
    await run('save_project', { id, steps: [{ title: 'Déchetterie', estimate_minutes: 45 }] });

    const detail = await run('list_projects', { project_id: id });
    assert.deepEqual(detail.steps.map((s: any) => s.title), ['Vider l’étagère du fond', 'Trier les outils', 'Déchetterie']);
    assert.equal(detail.steps_open, 3);
    assert.equal(detail.open_minutes, 95);
    const tasks = srv.db.prepare('SELECT category, position FROM tasks WHERE project_id = ? ORDER BY position').all(id) as any[];
    assert.deepEqual(tasks.map((t) => [t.category, t.position]), [['rangement', 0], ['rangement', 1], ['rangement', 2]]);

    const all = await run('list_projects');
    assert.ok(all.projects.some((x: any) => x.id === id && x.steps_open === 3));

    // Étape invalide : rien n'est créé
    const before = Number((srv.db.prepare('SELECT COUNT(*) n FROM projects').get() as any).n);
    await assert.rejects(run('save_project', { title: 'Cave', steps: [{ title: 'OK' }, { title: '' }] }), /steps\[1\]/);
    assert.equal(Number((srv.db.prepare('SELECT COUNT(*) n FROM projects').get() as any).n), before);
  });

  test('save_envelope : création, doublon refusé, modification', async () => {
    const e = await run('save_envelope', { name: 'Cadeaux de Noël', kind: 'savings', monthly_chf: 150, target_chf: '2000' });
    assert.equal(e.monthly_chf, 150);
    assert.equal(e.target_chf, 2000);
    await assert.rejects(run('save_envelope', { name: 'cadeaux de noël', kind: 'savings' }), /existe déjà/);
    await assert.rejects(run('save_envelope', { name: 'Sans type' }), /kind/);
    const u = await run('save_envelope', { id: e.id, monthly_chf: '200.50' });
    assert.equal(u.monthly_chf, 200.5);
    const ref = await run('list_reference_data');
    assert.ok(ref.envelopes.some((x: any) => x.name === 'Cadeaux de Noël'));
  });
});

describe('Dépenses du mois (donut)', () => {
  test('total = somme des enveloppes + dépenses sans enveloppe', async () => {
    const r = await c.get('/api/finance/envelopes');
    assert.equal(r.status, 200);
    const t = r.json.totals;
    assert.equal(typeof t.unassigned_spent_month_cents, 'number');
    const byEnvelope = r.json.envelopes.reduce((s: number, e: any) => s + e.spent_month_cents, 0);
    assert.equal(t.spent_month_cents, byEnvelope + t.unassigned_spent_month_cents);
  });
});

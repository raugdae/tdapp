import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, type Client, type TestServer } from './helpers.ts';
import { openDatabase } from '../src/db/index.ts';
import { freeIntervals } from '../src/schedule/planner.ts';
import { TOOL_INDEX } from '../src/mcp/tools.ts';
import { buildRouter } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { addDays, todayLocal } from '../src/util/dates.ts';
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

describe('Planificateur : indisponibilités', () => {
  test('retirées des fenêtres récurrentes ; plage de jours et journée entière', () => {
    const db = openDatabase(':memory:');
    db.exec(`
      INSERT INTO availability (weekday, start_time, end_time) VALUES (1, '18:00', '20:00'), (6, '09:00', '12:00');
      INSERT INTO availability (on_date, start_time, end_time, kind) VALUES ('2027-01-09', '10:00', '11:00', 'unavailable');
      INSERT INTO availability (on_date, until_on, start_time, end_time, kind) VALUES ('2027-01-11', '2027-01-12', '00:00', '23:59', 'unavailable');
      INSERT INTO availability (on_date, start_time, end_time) VALUES ('2027-01-13', '14:00', '15:00');
    `);
    // Lundi 4 janvier 2027, minuit à Zurich (UTC+1)
    const free = freeIntervals(db, Date.parse('2027-01-03T23:00:00Z'), 10, 'Europe/Zurich')
      .map((i) => `${new Date(i.start).toISOString().slice(5, 16)}→${new Date(i.end).toISOString().slice(11, 16)}`);
    assert.deepEqual(free, [
      '01-04T17:00→19:00', // lundi 4
      '01-09T08:00→09:00', // samedi 9, avant le rendez-vous
      '01-09T10:00→11:00', // samedi 9, après
      // lundi 11 : journée entière indisponible
      '01-13T13:00→14:00', // créneau ponctuel du mercredi 13
    ]);
    db.close();
  });

  test('validation : plage cohérente, uniquement pour un créneau ponctuel', async () => {
    assert.equal((await c.post('/api/availability', { weekday: 2, until_on: '2027-02-01', start_time: '18:00', end_time: '19:00' })).status, 400, 'plage refusée pour un récurrent');
    assert.equal((await c.post('/api/availability', { on_date: '2027-02-10', until_on: '2027-02-01', start_time: '00:00', end_time: '23:59', kind: 'unavailable' })).status, 400);
    assert.equal((await c.post('/api/availability', { on_date: '2027-02-01', until_on: '2028-06-01', start_time: '00:00', end_time: '23:59', kind: 'unavailable' })).status, 400);
    assert.equal((await c.post('/api/availability', { on_date: '2027-02-01', start_time: '09:00', end_time: '10:00', kind: 'peut-être' })).status, 400);
    const r = await c.post('/api/availability', { on_date: '2027-02-01', until_on: '2027-02-07', start_time: '00:00', end_time: '23:59', kind: 'unavailable', label: 'Ski' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.until_on, '2027-02-07');
  });
});

describe('MCP : créneaux et verrouillage', () => {
  const day = addDays(todayLocal('Europe/Zurich'), 30);

  test('save_availability / list_availability / delete_availability', async () => {
    const off = await run('save_availability', { kind: 'unavailable', date: day, until: addDays(day, 2), all_day: true, label: 'Vacances', replan: false });
    assert.equal(off.creneau.type, 'indisponible');
    assert.equal(off.creneau.horaire, 'toute la journée');
    assert.equal(off.creneau.quand, `du ${day} au ${addDays(day, 2)}`);
    assert.equal(off.planning, undefined);

    const wed = await run('save_availability', { weekday: 'mercredi', start_time: '19:00', end_time: '20:30' });
    assert.equal(wed.creneau.quand, 'chaque mercredi');
    assert.ok(wed.planning, 'replanification par défaut');

    const list = await run('list_availability');
    assert.ok(list.recurrents.some((x: any) => x.id === wed.creneau.id));
    assert.ok(list.ponctuels.some((x: any) => x.id === off.creneau.id && x.label === 'Vacances'));

    await assert.rejects(run('save_availability', { weekday: 'mercredi', date: day, start_time: '09:00', end_time: '10:00' }), /pas les deux/);
    await assert.rejects(run('save_availability', { date: day }), /start_time/);

    const moved = await run('save_availability', { id: wed.creneau.id, weekday: 'jeudi', replan: false });
    assert.equal(moved.creneau.quand, 'chaque jeudi');
    await run('delete_availability', { id: wed.creneau.id, replan: false });
    assert.ok(!(await run('list_availability')).recurrents.some((x: any) => x.id === wed.creneau.id));
  });

  test('pin_block : réserver, déplacer, chevauchement signalé, libérer', async () => {
    const t1 = await c.post('/api/tasks', { title: 'Trier le garage', category: 'rangement', estimate_minutes: 45 });
    const t2 = await c.post('/api/tasks', { title: 'Vider la cave', category: 'rangement', estimate_minutes: 30 });
    const pinDay = addDays(day, 5);

    const a = await run('pin_block', { task_id: t1.json.id, date: pinDay, time: '09:00', replan: false });
    assert.equal(a.bloc.debut, `${pinDay} 09:00`);
    assert.equal(a.bloc.fin, `${pinDay} 09:45`, 'durée = estimation');
    assert.equal(a.bloc.verrouille, true);

    const agenda = await run('get_agenda', { from: pinDay, to: pinDay });
    assert.ok(agenda.agenda.some((b: any) => b.id === a.bloc.id && b.verrouille === true && b.debut === `${pinDay} 09:00`));

    const m = await run('pin_block', { block_id: a.bloc.id, time: '10:00', replan: false });
    assert.equal(m.bloc.debut, `${pinDay} 10:00`);
    assert.equal(m.bloc.fin, `${pinDay} 10:45`, 'durée conservée');

    const b = await run('pin_block', { task_id: t2.json.id, date: pinDay, time: '10:30', minutes: 20, replan: false });
    assert.equal(b.avertissements.length, 1);
    assert.match(b.avertissements[0], /Trier le garage/);

    // Le replanificateur ne touche pas aux blocs verrouillés
    await run('get_agenda', { replan: true });
    const kept = srv.db.prepare('SELECT start_at, locked FROM schedule_blocks WHERE id = ?').get(a.bloc.id) as any;
    assert.equal(kept.locked, 1);

    const u = await run('pin_block', { block_id: b.bloc.id, locked: false, replan: false });
    assert.equal(u.bloc.verrouille, false);

    await assert.rejects(run('pin_block', { task_id: t1.json.id, date: '2020-01-01', time: '09:00' }), /passé/);
    await assert.rejects(run('pin_block', { task_id: t1.json.id }), /date et time/);
  });
});

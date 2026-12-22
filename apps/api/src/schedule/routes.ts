import type { Router } from '../http/core.ts';
import { audit } from '../audit.ts';
import { badRequest } from '../http/core.ts';
import { validate } from '../resources/validate.ts';
import { planSchedule } from './planner.ts';
import { zonedToUtc } from '../util/tz.ts';
import { addDays, todayLocal } from '../util/dates.ts';

const tz = () => process.env.TZ || 'Europe/Zurich';

export function registerScheduleRoutes(r: Router): void {
  /** Agenda : blocs planifiés entre deux dates locales (défaut : 14 jours). */
  r.get('/api/schedule', (ctx) => {
    const q = validate(
      { from: { type: 'date' }, to: { type: 'date' } },
      Object.fromEntries(ctx.url.searchParams),
      'update',
    );
    const from = (q.from as string | undefined) ?? todayLocal();
    const to = (q.to as string | undefined) ?? addDays(from, 14);
    return ctx.db
      .prepare(
        `SELECT b.id, b.task_id, b.start_at, b.end_at, b.locked, t.title, t.status, t.category, t.estimate_minutes,
                t.project_id, p.title AS project_title, p.area
         FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id LEFT JOIN projects p ON p.id = t.project_id
         WHERE b.start_at >= ? AND b.start_at < ? ORDER BY b.start_at`,
      )
      .all(new Date(zonedToUtc(from, '00:00', tz())).toISOString(), new Date(zonedToUtc(addDays(to, 1), '00:00', tz())).toISOString());
  });

  /** (Re)planifie les tâches estimées dans les créneaux. dry_run=true pour un aperçu sans écriture. */
  r.post('/api/schedule/plan', async (ctx) => {
    const b = validate({
      days: { type: 'int', min: 1, max: 60 },
      min_chunk: { type: 'int', min: 5, max: 240 },
      categories: { type: 'json' },
      dry_run: { type: 'bool' },
    }, await ctx.body(), 'update');
    let categories: string[] | undefined;
    if (b.categories !== undefined) {
      const parsed = JSON.parse(String(b.categories)) as unknown;
      const allowed = (ctx.db.prepare('SELECT key FROM task_categories').all() as { key: string }[]).map((x) => x.key);
      if (!Array.isArray(parsed) || !parsed.every((c) => allowed.includes(c))) {
        throw badRequest(`categories : tableau parmi ${allowed.join(', ')}`);
      }
      categories = parsed as string[];
    }
    const result = planSchedule(ctx.db, {
      tz: tz(), days: b.days as number | undefined, minChunk: b.min_chunk as number | undefined,
      categories, dryRun: b.dry_run === 1,
    });
    if (b.dry_run !== 1) {
      audit(ctx.db, { userId: ctx.auth!.userId, action: 'schedule_planned', details: { blocks: result.blocks.length, unscheduled: result.unscheduled.length }, ip: ctx.ip });
    }
    return result;
  });
}

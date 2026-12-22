import type { DB } from '../db/index.ts';
import { tx } from '../db/index.ts';
import { addDays } from '../util/dates.ts';
import { zonedToUtc, localParts } from '../util/tz.ts';

/**
 * Planificateur : répartit les tâches estimées dans les fenêtres de disponibilité.
 * - fenêtres récurrentes (jour de semaine) + ponctuelles (date ou plage), en heure locale, moins les indisponibilités
 * - les blocs verrouillés sont conservés et occupent le temps ; les autres blocs futurs sont recalculés
 * - ordre : priorité, échéance, puis ordre (position) au sein d'un projet ; une étape d'un projet
 *   ne commence jamais avant la fin de l'étape précédente
 * - une tâche tient d'un seul bloc si possible ; sinon elle est découpée en modules (≥ minChunk minutes)
 */

export interface PlanOptions {
  now?: number;
  days?: number;
  tz: string;
  categories?: string[];
  minChunk?: number;
  dryRun?: boolean;
}

export interface PlannedBlock { task_id: number; title: string; start_at: string; end_at: string; part: number; parts: number }
export interface PlanResult {
  blocks: PlannedBlock[];
  unscheduled: { task_id: number; title: string; remaining_minutes: number; reason: string }[];
  free_minutes_left: number;
}

type Interval = { start: number; end: number };
const MIN = 60_000;

function subtract(intervals: Interval[], busy: Interval[]): Interval[] {
  let out = intervals;
  for (const b of busy) {
    const next: Interval[] = [];
    for (const i of out) {
      if (b.end <= i.start || b.start >= i.end) { next.push(i); continue; }
      if (b.start > i.start) next.push({ start: i.start, end: b.start });
      if (b.end < i.end) next.push({ start: b.end, end: i.end });
    }
    out = next;
  }
  return out;
}

export function freeIntervals(db: DB, from: number, days: number, tz: string): Interval[] {
  const startDate = localParts(from, tz).date;
  const windows = db.prepare('SELECT weekday, on_date, until_on, start_time, end_time, kind FROM availability').all() as
    { weekday: number | null; on_date: string | null; until_on: string | null; start_time: string; end_time: string; kind: string }[];
  const out: Interval[] = [];
  const busy: Interval[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(startDate, i);
    const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
    for (const w of windows) {
      const applies = w.on_date !== null ? date >= w.on_date && date <= (w.until_on ?? w.on_date) : w.weekday === wd;
      if (!applies) continue;
      // 23:59 = jusqu'à minuit (journée entière)
      const end = w.end_time === '23:59' ? zonedToUtc(addDays(date, 1), '00:00', tz) : zonedToUtc(date, w.end_time, tz);
      if (w.kind === 'unavailable') { busy.push({ start: zonedToUtc(date, w.start_time, tz), end }); continue; }
      const start = Math.max(zonedToUtc(date, w.start_time, tz), from);
      if (end - start >= MIN) out.push({ start, end });
    }
  }
  out.sort((a, b) => a.start - b.start);
  // fusionne les fenêtres qui se chevauchent
  const merged: Interval[] = [];
  for (const i of out) {
    const last = merged.at(-1);
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else merged.push({ ...i });
  }
  // Les indisponibilités l'emportent sur les fenêtres (récurrentes ou ponctuelles)
  return subtract(merged, busy).filter((i) => i.end - i.start >= MIN);
}

export function planSchedule(db: DB, opts: PlanOptions): PlanResult {
  // Arrondi au quart d'heure suivant : on ne planifie pas « dans 3 minutes »
  const now = Math.ceil((opts.now ?? Date.now()) / (15 * MIN)) * 15 * MIN;
  const days = opts.days ?? 14;
  const minChunk = (opts.minChunk ?? 15) * MIN;
  const categories = opts.categories ?? ['rangement'];
  const nowIso = new Date(now).toISOString();

  return tx(db, () => {
    const locked = db.prepare('SELECT task_id, start_at, end_at FROM schedule_blocks WHERE locked = 1').all() as
      { task_id: number; start_at: string; end_at: string }[];
    let free = subtract(
      freeIntervals(db, now, days, opts.tz),
      locked.map((b) => ({ start: Date.parse(b.start_at), end: Date.parse(b.end_at) })),
    );

    const lockedMinutes = new Map<number, number>();
    for (const b of locked) {
      lockedMinutes.set(b.task_id, (lockedMinutes.get(b.task_id) ?? 0) + (Date.parse(b.end_at) - Date.parse(b.start_at)) / MIN);
    }

    const tasks = db
      .prepare(
        `SELECT t.id, t.title, t.estimate_minutes, t.priority, t.due_on, t.project_id, t.position
         FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.status IN ('todo','in_progress') AND t.estimate_minutes IS NOT NULL
           AND t.category IN (${categories.map(() => '?').join(',')})
           AND (p.id IS NULL OR p.status = 'active')
         ORDER BY t.priority, t.due_on IS NULL, t.due_on, t.project_id, t.position, t.id`,
      )
      .all(...categories) as { id: number; title: string; estimate_minutes: number; priority: number; due_on: string | null; project_id: number | null; position: number }[];

    // Respect de l'ordre intra-projet : on place les étapes d'un projet dans l'ordre de leur position
    const byProject = new Map<number, typeof tasks>();
    for (const t of tasks) if (t.project_id !== null) {
      const list = byProject.get(t.project_id) ?? [];
      list.push(t);
      byProject.set(t.project_id, list);
    }
    for (const list of byProject.values()) list.sort((a, b) => a.position - b.position || a.id - b.id);
    const ordered: typeof tasks = [];
    const seenProject = new Set<number>();
    for (const t of tasks) {
      if (t.project_id === null) { ordered.push(t); continue; }
      if (seenProject.has(t.project_id)) continue;
      seenProject.add(t.project_id);
      ordered.push(...byProject.get(t.project_id)!);
    }

    const blocks: PlannedBlock[] = [];
    const unscheduled: PlanResult['unscheduled'] = [];
    const projectCursor = new Map<number, number>();

    for (const t of ordered) {
      let remaining = (t.estimate_minutes - (lockedMinutes.get(t.id) ?? 0)) * MIN;
      if (remaining <= 0) continue;
      const earliest = t.project_id !== null ? (projectCursor.get(t.project_id) ?? now) : now;
      const candidates = free
        .map((i) => ({ start: Math.max(i.start, earliest), end: i.end }))
        .filter((i) => i.end - i.start >= Math.min(minChunk, remaining));

      const chosen: Interval[] = [];
      const whole = candidates.find((i) => i.end - i.start >= remaining);
      if (whole) {
        chosen.push({ start: whole.start, end: whole.start + remaining });
        remaining = 0;
      } else {
        for (const i of candidates) {
          if (remaining <= 0) break;
          let len = Math.min(i.end - i.start, remaining);
          // évite de laisser un reliquat inférieur au module minimum
          if (remaining - len > 0 && remaining - len < minChunk) len = remaining - minChunk;
          if (len < minChunk) continue;
          chosen.push({ start: i.start, end: i.start + len });
          remaining -= len;
        }
      }
      if (remaining > 0) {
        unscheduled.push({
          task_id: t.id, title: t.title, remaining_minutes: Math.round(remaining / MIN),
          reason: chosen.length ? 'Pas assez de créneaux sur la période' : 'Aucun créneau disponible',
        });
        if (!chosen.length) continue;
      }
      free = subtract(free, chosen);
      chosen.forEach((c, idx) => blocks.push({
        task_id: t.id, title: t.title, start_at: new Date(c.start).toISOString(), end_at: new Date(c.end).toISOString(),
        part: idx + 1, parts: chosen.length,
      }));
      if (t.project_id !== null) projectCursor.set(t.project_id, Math.max(...chosen.map((c) => c.end)));
    }

    if (!opts.dryRun) {
      db.prepare('DELETE FROM schedule_blocks WHERE locked = 0 AND start_at >= ?').run(nowIso);
      const ins = db.prepare('INSERT INTO schedule_blocks (task_id, start_at, end_at, locked) VALUES (?, ?, ?, 0)');
      for (const b of blocks) ins.run(b.task_id, b.start_at, b.end_at);
    }
    blocks.sort((a, b) => a.start_at.localeCompare(b.start_at));
    return { blocks, unscheduled, free_minutes_left: Math.round(free.reduce((s, i) => s + i.end - i.start, 0) / MIN) };
  });
}

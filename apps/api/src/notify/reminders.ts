import type { DB } from '../db/index.ts';
import { nowIso } from '../db/index.ts';
import type { Config } from '../config.ts';
import { addDays } from '../util/dates.ts';
import { localParts } from '../util/tz.ts';
import { sendPush, type PushSubscription } from './webpush.ts';

/**
 * Génère les notifications de rappel (dédoublonnées) puis les pousse vers les appareils abonnés.
 * Appelé chaque minute par le serveur.
 */
export function generateReminders(db: DB, tz: string, now = Date.now()): number {
  const local = localParts(now, tz);
  const today = local.date;
  const tomorrow = addDays(today, 1);
  const in3 = addDays(today, 3);
  const nowS = new Date(now).toISOString();
  let created = 0;
  const notify = db.prepare('INSERT OR IGNORE INTO notifications (title, body, url, dedupe_key) VALUES (?, ?, ?, ?)');
  const add = (title: string, body: string | null, url: string, key: string) => {
    created += Number(notify.run(title, body, url, key).changes);
  };

  // 1) Rappels explicites (remind_at) — à toute heure
  const due = db.prepare(
    "SELECT id, title, remind_at FROM tasks WHERE remind_at <= ? AND reminded_at IS NULL AND status IN ('todo','in_progress')",
  ).all(nowS) as { id: number; title: string; remind_at: string }[];
  for (const t of due) {
    add(`Rappel : ${t.title}`, null, '/taches', `task-remind:${t.id}:${t.remind_at}`);
    db.prepare('UPDATE tasks SET reminded_at = ? WHERE id = ?').run(nowS, t.id);
  }

  // 2) Blocs de l'agenda qui commencent dans les 15 prochaines minutes
  const soon = db.prepare(
    `SELECT b.id, b.start_at, t.title FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id
     WHERE b.start_at > ? AND b.start_at <= ? AND t.status IN ('todo','in_progress')`,
  ).all(nowS, new Date(now + 15 * 60_000).toISOString()) as { id: number; start_at: string; title: string }[];
  for (const b of soon) {
    add(`Dans 15 min : ${b.title}`, `Créneau prévu à ${localParts(Date.parse(b.start_at), tz).time}`, '/rangement', `block:${b.id}:${b.start_at}`);
  }

  // 3) Échéances : une fois par jour, entre 7 h et 21 h (pas de notification nocturne)
  if (local.hour >= 7 && local.hour < 21) {
    const tasksDue = db.prepare(
      "SELECT id, title, due_on FROM tasks WHERE status IN ('todo','in_progress') AND due_on IS NOT NULL AND due_on <= ?",
    ).all(tomorrow) as { id: number; title: string; due_on: string }[];
    for (const t of tasksDue) {
      const when = t.due_on < today ? 'en retard' : t.due_on === today ? "aujourd'hui" : 'demain';
      add(`À faire ${when} : ${t.title}`, null, '/taches', `task-due:${t.id}:${t.due_on}:${today}`);
    }
    const docs = db.prepare(
      "SELECT id, title, due_on, amount_cents, currency FROM documents WHERE status IN ('inbox','todo') AND due_on IS NOT NULL AND due_on <= ?",
    ).all(in3) as { id: number; title: string; due_on: string; amount_cents: number | null; currency: string }[];
    for (const d of docs) {
      const amount = d.amount_cents !== null ? ` – ${d.currency} ${(d.amount_cents / 100).toFixed(2)}` : '';
      add(`Échéance ${d.due_on < today ? 'dépassée' : `le ${d.due_on.split('-').reverse().join('.')}`} : ${d.title}`, `${d.title}${amount}`, '/documents', `doc-due:${d.id}:${d.due_on}:${today}`);
    }
    const pays = db.prepare(
      "SELECT id, title, due_on, amount_cents FROM planned_payments WHERE status = 'planned' AND due_on <= ? AND due_on >= ?",
    ).all(in3, today) as { id: number; title: string; due_on: string; amount_cents: number }[];
    for (const p of pays) {
      add(`Paiement à prévoir : ${p.title}`, `CHF ${(p.amount_cents / 100).toFixed(2)} le ${p.due_on.split('-').reverse().join('.')}`, '/finances/paiements', `pay-due:${p.id}:${p.due_on}`);
    }
  }
  return created;
}

let pushing = false;

/** Pousse les notifications non encore envoyées (des dernières 24 h) vers tous les abonnements. */
export async function pushPending(db: DB, config: Config): Promise<number> {
  if (!config.vapid || pushing) return 0;
  pushing = true;
  try {
    const pending = db.prepare(
      'SELECT id, title, body, url FROM notifications WHERE pushed_at IS NULL AND read_at IS NULL AND created_at >= ? ORDER BY id LIMIT 20',
    ).all(new Date(Date.now() - 86400_000).toISOString()) as { id: number; title: string; body: string | null; url: string | null }[];
    if (!pending.length) return 0;
    const subs = db.prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions').all() as unknown as (PushSubscription & { id: number })[];
    let sent = 0;
    for (const n of pending) {
      for (const s of subs) {
        try {
          const status = await sendPush(s, { title: n.title, body: n.body ?? undefined, url: n.url ?? '/', tag: `n${n.id}` }, config.vapid);
          if (status === 404 || status === 410) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
          else if (status >= 400) db.prepare('UPDATE push_subscriptions SET failures = failures + 1, last_error = ? WHERE id = ?').run(`HTTP ${status}`, s.id);
          else { db.prepare('UPDATE push_subscriptions SET failures = 0, last_error = NULL WHERE id = ?').run(s.id); sent++; }
        } catch (e) {
          db.prepare('UPDATE push_subscriptions SET failures = failures + 1, last_error = ? WHERE id = ?').run(String((e as Error).message).slice(0, 200), s.id);
        }
      }
      db.prepare('UPDATE notifications SET pushed_at = ? WHERE id = ?').run(nowIso(), n.id);
    }
    db.prepare('DELETE FROM push_subscriptions WHERE failures >= 20').run();
    return sent;
  } finally {
    pushing = false;
  }
}

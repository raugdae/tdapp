/** Conversions heure locale (ex: Europe/Zurich, avec heure d'été) ↔ UTC, via Intl uniquement. */

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

function parts(utcMs: number, tz: string) {
  const p = fmt(tz).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') };
}

/** Décalage (ms) heure locale − UTC à l'instant donné. */
export function tzOffsetMs(utcMs: number, tz: string): number {
  const p = parts(utcMs, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000;
}

/** 'YYYY-MM-DD' + 'HH:MM' locaux → timestamp UTC (ms). */
export function zonedToUtc(date: string, time: string, tz: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const off1 = tzOffsetMs(guess, tz);
  let t = guess - off1;
  const off2 = tzOffsetMs(t, tz);
  if (off2 !== off1) t = guess - off2;
  return t;
}

/** Timestamp UTC → date, heure et jour de semaine locaux. */
export function localParts(utcMs: number, tz: string): { date: string; time: string; weekday: number; hour: number } {
  const p = parts(utcMs, tz);
  const date = `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
  return {
    date,
    time: `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`,
    weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
    hour: p.h,
  };
}

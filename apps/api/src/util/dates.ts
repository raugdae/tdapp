/** Utilitaires de dates (chaînes 'YYYY-MM-DD', calculs en UTC pour éviter les surprises DST). */

export function todayLocal(tz = process.env.TZ || 'Europe/Zurich', d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Ajoute n mois en bornant au dernier jour du mois (31 jan + 1 mois = 28/29 fév). */
export function addMonths(date: string, n: number): string {
  const [y, m, day] = date.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

export function nextOccurrence(date: string, recurrence: string): string {
  switch (recurrence) {
    case 'weekly': return addDays(date, 7);
    case 'monthly': return addMonths(date, 1);
    case 'quarterly': return addMonths(date, 3);
    case 'yearly': return addMonths(date, 12);
    default: throw new Error(`Récurrence inconnue: ${recurrence}`);
  }
}

export function monthOf(date: string): string {
  return date.slice(0, 7);
}

export function monthBounds(month: string): { first: string; last: string } {
  const first = `${month}-01`;
  return { first, last: addDays(addMonths(first, 1), -1) };
}

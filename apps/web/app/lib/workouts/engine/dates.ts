/**
 * Date helpers for the engine. Pure and deterministic (no clock reads):
 * every "now" / "today" is passed in by the caller.
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse YYYY-MM-DD into a UTC epoch-day number. Throws on malformed input. */
export function epochDay(date: string): number {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error(`Invalid date: ${date}`);
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). Positive when `to` is later. */
export function daysBetween(from: string, to: string): number {
  return epochDay(to) - epochDay(from);
}

/** Add `days` to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const d = new Date((epochDay(date) + days) * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/** Monday (ISO week start) of the week containing `date` (YYYY-MM-DD). */
export function mondayOf(date: string): string {
  const day = epochDay(date);
  // 1970-01-01 was a Thursday → ISO weekday index (Mon=0) = (day + 3) mod 7.
  const idx = (((day + 3) % 7) + 7) % 7;
  return addDays(date, -idx);
}

/**
 * Local calendar date (YYYY-MM-DD) of an ISO timestamp in an IANA time zone.
 * A bare YYYY-MM-DD input is returned unchanged. Unknown zones fall back to UTC.
 */
export function localDateOf(iso: string, timeZone?: string | null): string {
  if (DATE_RE.test(iso)) return iso;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) throw new Error(`Invalid timestamp: ${iso}`);
  const fmt = (tz: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  try {
    return fmt(timeZone || 'UTC');
  } catch {
    return fmt('UTC');
  }
}

/** Hours between two ISO timestamps (`to − from`). */
export function hoursBetween(fromIso: string, toIso: string): number {
  return (new Date(toIso).getTime() - new Date(fromIso).getTime()) / 3_600_000;
}

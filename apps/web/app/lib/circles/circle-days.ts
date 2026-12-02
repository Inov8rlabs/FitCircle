/**
 * Circle days — the one rule for when a circle starts and ends (docs/CIRCLE_WRAPUP_SPEC.md §1).
 *
 * fitcircles.start_date / end_date stand for CALENDAR DAYS: the date part of the
 * stored value is the day. end_date is INCLUSIVE — "ends Nov 30" means Nov 30
 * counts. Days are always someone's own local day: a circle is completed for a
 * member once their local today is after last_day, i.e. after midnight at the
 * end of last_day in THEIR timezone. Never compare the stored instant to `now`.
 *
 * Pure: no I/O.
 */
import { isValidTimezone } from '@/lib/streaks/streak-calculator';

export type CirclePhase = 'upcoming' | 'active' | 'completed';

const DAY_MS = 86_400_000;
const toUtc = (day: string): number => Date.parse(`${day}T00:00:00Z`);

export function addDays(day: string, n: number): string {
  return new Date(toUtc(day) + n * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toUtc(to) - toUtc(from)) / DAY_MS);
}

/** '2026-11-30 00:00:00+00' | '2026-11-30T23:59:59Z' | '2026-11-30' → '2026-11-30'. */
export function circleDay(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = value instanceof Date ? value.toISOString() : String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

export interface CircleDays {
  first_day: string;
  /** Last counted day (inclusive). Never before first_day. */
  last_day: string;
  total_days: number;
}

export function circleDays(startDate: string | Date, endDate: string | Date): CircleDays {
  const first = circleDay(startDate) ?? circleDay(new Date())!;
  let last = circleDay(endDate) ?? first;
  if (last < first) last = first;
  return { first_day: first, last_day: last, total_days: daysBetween(first, last) + 1 };
}

export function phaseOn(days: Pick<CircleDays, 'first_day' | 'last_day'>, today: string): CirclePhase {
  if (today < days.first_day) return 'upcoming';
  if (today > days.last_day) return 'completed';
  return 'active';
}

/** Days left including today while active; 0 otherwise. */
export function daysRemainingOn(days: Pick<CircleDays, 'first_day' | 'last_day'>, today: string): number {
  return phaseOn(days, today) === 'active' ? daysBetween(today, days.last_day) + 1 : 0;
}

/** Whole days until first_day (0 once started). */
export function daysUntilStartOn(days: Pick<CircleDays, 'first_day'>, today: string): number {
  return Math.max(0, daysBetween(today, days.first_day));
}

/** Local today in `timezone`, UTC when the zone is missing or invalid. */
export function localTodayIn(timezone: string | null | undefined, now: Date = new Date()): string {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * The circle is over for everyone: every member's local today is after last_day.
 * With no member zones known, the last zone on Earth (UTC-12) decides.
 */
export function endedEverywhere(lastDay: string, timezones: Array<string | null | undefined>, now: Date = new Date()): boolean {
  const zones = timezones.filter((z): z is string => isValidTimezone(z));
  if (zones.length === 0) zones.push('Etc/GMT+12');
  return zones.every((z) => localTodayIn(z, now) > lastDay);
}

/** The circle has started for at least someone: the first zone on Earth (UTC+14) is on/after first_day. */
export function startedAnywhere(firstDay: string, now: Date = new Date()): boolean {
  return localTodayIn('Etc/GMT-14', now) >= firstDay;
}

/** Circle-facing status + day counts for one viewer. */
export function circleViewFor(startDate: string | Date, endDate: string | Date, timezone: string | null | undefined, now: Date = new Date()) {
  const days = circleDays(startDate, endDate);
  const today = localTodayIn(timezone, now);
  return {
    ...days,
    today,
    status: phaseOn(days, today),
    days_remaining: daysRemainingOn(days, today),
    days_until_start: daysUntilStartOn(days, today),
  };
}

/**
 * A stored end_date whose last day is over everywhere (no member zones needed):
 * for "is this circle still joinable / live" checks outside a viewer's context.
 */
export function pastLastDay(endDate: string | Date | null | undefined, now: Date = new Date()): boolean {
  const last = circleDay(endDate);
  return last !== null && endedEverywhere(last, [], now);
}

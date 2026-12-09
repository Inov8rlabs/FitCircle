/**
 * Which plan day is today (docs/WORKOUTS_SPEC.md §5.1, §5.2). Pure: `today` is passed in.
 *
 * Order: in-progress session → done today → skipped today → swap-day override →
 * rotation (`days[rotation_index mod n]`) | fixed (weekday match, else rest).
 * Rotation only advances at finish, so "Not today" never advances and a missed day waits.
 */
import { addDays, daysBetween, epochDay, mondayOf } from '@/lib/workouts/engine';
import type { ScheduleMode, TodayKind, TodayOverride } from '@/lib/workouts/types';

export interface ScheduleDay {
  id: string;
  position: number;
  name: string;
  weekday: number | null;
}

export interface ScheduleInput {
  today: string;
  schedule_mode: ScheduleMode;
  rotation_index: number;
  today_override: TodayOverride | null;
  skipped_on: string | null;
  days: readonly ScheduleDay[];
  in_progress: boolean;
  done_today: boolean;
}

export interface ScheduleResult {
  kind: Extract<TodayKind, 'in_progress' | 'done' | 'skipped' | 'workout' | 'rest'>;
  day: ScheduleDay | null;
  next: { day: ScheduleDay; date: string | null } | null;
}

/** ISO weekday 1 = Monday … 7 = Sunday. */
export function isoWeekday(date: string): number {
  const idx = (((epochDay(date) + 3) % 7) + 7) % 7; // 1970-01-01 was a Thursday
  return idx + 1;
}

const byPosition = (days: readonly ScheduleDay[]) => [...days].sort((a, b) => a.position - b.position);

export function rotationDay(days: readonly ScheduleDay[], rotationIndex: number): ScheduleDay | null {
  const sorted = byPosition(days);
  if (!sorted.length) return null;
  const n = sorted.length;
  return sorted[(((rotationIndex % n) + n) % n)];
}

/** Fixed mode: the first plan day strictly after `today` (wrapping), with its date. */
export function nextFixedDay(days: readonly ScheduleDay[], today: string): { day: ScheduleDay; date: string } | null {
  const withWeekday = days.filter((d) => d.weekday != null);
  if (!withWeekday.length) return null;
  for (let offset = 1; offset <= 7; offset++) {
    const date = addDays(today, offset);
    const wd = isoWeekday(date);
    const day = byPosition(withWeekday).find((d) => d.weekday === wd);
    if (day) return { day, date };
  }
  return null;
}

function nextAfter(input: ScheduleInput, current: ScheduleDay | null): ScheduleResult['next'] {
  if (input.schedule_mode === 'fixed') return nextFixedDay(input.days, input.today);
  if (!current) return null;
  const sorted = byPosition(input.days);
  const i = sorted.findIndex((d) => d.id === current.id);
  const next = sorted[(i + 1) % sorted.length];
  return next ? { day: next, date: null } : null;
}

export function resolveSchedule(input: ScheduleInput): ScheduleResult {
  const { today } = input;
  if (input.in_progress) return { kind: 'in_progress', day: null, next: null };

  if (input.done_today) {
    // Rotation already advanced at finish → the day at rotation_index is next.
    if (input.schedule_mode === 'fixed') return { kind: 'done', day: null, next: nextFixedDay(input.days, today) };
    const day = rotationDay(input.days, input.rotation_index);
    return { kind: 'done', day: null, next: day ? { day, date: null } : null };
  }

  if (input.skipped_on === today) {
    if (input.schedule_mode === 'fixed') return { kind: 'skipped', day: null, next: nextFixedDay(input.days, today) };
    const day = rotationDay(input.days, input.rotation_index);
    return { kind: 'skipped', day: null, next: day ? { day, date: addDays(today, 1) } : null };
  }

  if (input.today_override?.date === today) {
    const day = input.days.find((d) => d.id === input.today_override!.plan_day_id);
    if (day) return { kind: 'workout', day, next: nextAfter(input, day) };
  }

  if (input.schedule_mode === 'fixed') {
    const wd = isoWeekday(today);
    const day = byPosition(input.days).find((d) => d.weekday === wd) ?? null;
    if (day) return { kind: 'workout', day, next: nextFixedDay(input.days, today) };
    return { kind: 'rest', day: null, next: nextFixedDay(input.days, today) };
  }

  const day = rotationDay(input.days, input.rotation_index);
  if (!day) return { kind: 'rest', day: null, next: null };
  return { kind: 'workout', day, next: nextAfter(input, day) };
}

/** §5.2 `week_number` (1-based) or null when never activated. */
export function planWeekNumber(startedOn: string | null | undefined, today: string): number | null {
  if (!startedOn) return null;
  return Math.max(1, Math.floor(daysBetween(startedOn, today) / 7) + 1);
}

/**
 * §5.2 deload week (Pro only): every `deload_every_weeks`-th week unless a deload happened
 * in the last 21 days, or an accepted deload_week proposal for this Monday.
 */
export function isDeloadWeek(input: {
  today: string;
  started_on: string | null;
  deload_every_weeks: number | null;
  deload_week_of: string | null;
  /** max(last_deload_at) over the plan's main exercises. */
  last_deload_at: string | null;
}): boolean {
  if (input.deload_week_of && input.deload_week_of === mondayOf(input.today)) return true;
  const week = planWeekNumber(input.started_on, input.today);
  if (input.deload_every_weeks == null || week == null) return false;
  if (week % input.deload_every_weeks !== 0) return false;
  return input.last_deload_at == null || daysBetween(input.last_deload_at, input.today) >= 21;
}

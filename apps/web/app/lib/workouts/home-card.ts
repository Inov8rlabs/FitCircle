/**
 * Home feed card `workout_today@1` (docs/WORKOUTS_SPEC.md §3.12.8): props built from the §3.6
 * Today response. Pure (the feed context loads Today lazily, see lib/home-feed/context.ts).
 *
 * Shown only for `workout` | `in_progress` | `no_plan`; `no_plan` (the "Get a training plan"
 * door) at most once per 7 days after a dismissal. Kill switches: `HOME_FEED_WORKOUT_CARD=false`
 * and `WORKOUTS_ENABLED=false`. Numbers in `target_text` are the prescription's own (engine or
 * plan rows, display-rounded by the engine), never invented.
 *
 * 1.2.0 Pro gate (§10.4): a `locked` Today (no `workouts_training`) shows no card, except a live
 * `in_progress` session (resume is never gated); non-Pro users get `workouts_teaser@1` instead.
 */
import { HOME_FEED_WORKOUT_CARD_ENV, type Prescription, type TodayResponse, type WorkoutTodayCardProps } from '@/lib/workouts/types';

export const WORKOUT_TODAY_CARD_TYPE = 'workout_today';
export const WORKOUT_TODAY_NO_PLAN_SNOOZE_MS = 7 * 86_400_000;
export const WORKOUT_TODAY_PREVIEW_MAX = 3;

const CARD_KINDS = new Set<TodayResponse['kind']>(['workout', 'in_progress', 'no_plan']);

export function workoutCardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const off = (v: string | undefined) => ['0', 'false', 'off', 'no'].includes((v ?? '').trim().toLowerCase());
  return !off(env[HOME_FEED_WORKOUT_CARD_ENV]) && !off(env.WORKOUTS_ENABLED);
}

/** "3 × 8–12 · 60 kg", "3 × 10", "3 × 30 s" — from the prescription (§3.12.8). */
export function targetText(p: Prescription): string {
  let reps = '';
  if (p.target_seconds != null && p.rep_min == null) reps = `${p.target_seconds} s`;
  else if (p.rep_min != null && p.rep_max != null && p.rep_max !== p.rep_min) reps = `${p.rep_min}–${p.rep_max}`;
  else if (p.rep_min != null) reps = `${p.rep_min}`;
  const base = reps ? `${p.target_sets} × ${reps}` : `${p.target_sets} sets`;
  const load = p.load;
  const showsWeight = (load.mode === 'engine' || load.mode === 'last_time') && !load.locked && load.display_weight != null && load.display_weight > 0;
  return showsWeight ? `${base} · ${formatWeight(load.display_weight as number)} ${load.display_unit}` : base;
}

function formatWeight(w: number): string {
  return Number.isInteger(w) ? String(w) : String(Math.round(w * 100) / 100);
}

/** Today → card props, or null when the card must not show. */
export function workoutTodayCardProps(today: TodayResponse, opts: { noPlanSnoozed: boolean }): WorkoutTodayCardProps | null {
  if (!CARD_KINDS.has(today.kind)) return null;
  if (today.locked === true && today.kind !== 'in_progress') return null;
  if (today.kind === 'no_plan' && opts.noPlanSnoozed) return null;
  const kind = today.kind as WorkoutTodayCardProps['kind'];
  if (kind === 'in_progress') {
    const s = today.active_session;
    return {
      kind,
      day_name: s?.day_name ?? today.day?.name ?? null,
      focus_muscles: today.day?.focus_muscles ?? [],
      estimated_minutes: today.day?.estimated_minutes ?? null,
      preview: [],
      active_session_id: s?.client_session_id ?? null,
      plan_day_id: s?.plan_day_id ?? null,
    };
  }
  if (kind === 'no_plan') {
    return { kind, day_name: null, focus_muscles: [], estimated_minutes: null, preview: [], active_session_id: null, plan_day_id: null };
  }
  return {
    kind,
    day_name: today.day?.name ?? null,
    focus_muscles: today.day?.focus_muscles ?? [],
    estimated_minutes: today.day?.shortened_to_minutes ?? today.day?.estimated_minutes ?? null,
    preview: today.exercises
      .filter((e) => !e.dropped)
      .slice(0, WORKOUT_TODAY_PREVIEW_MAX)
      .map((e) => ({ name: e.exercise.name, target_text: targetText(e) })),
    active_session_id: null,
    plan_day_id: today.day?.id ?? null,
  };
}

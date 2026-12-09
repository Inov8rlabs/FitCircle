/**
 * Legacy readers of `exercise_logs` vs live workout sessions (docs/WORKOUTS_SPEC.md §1.3
 * checklist, §3.12.1).
 *
 * Migration 142 adds `exercise_logs.status` (`in_progress | completed | abandoned`). Every
 * query that reads exercise_logs as "workouts the user did" must only see `completed` rows, so
 * a live session (or an abandoned one) never shows up in lists, stats, streaks, circle
 * progress or Fitzy grounding. Until 142 is applied the column does not exist, so each call
 * site runs WITH the filter and, on a missing-column error, again WITHOUT it; the miss is
 * remembered for a few minutes (same pattern as `withCircumferencesColumn`).
 *
 * Usage:
 *   const { data, error } = await withWorkoutSessionColumns((has) =>
 *     completedOnly(supabase.from('exercise_logs').select('…').eq('user_id', id), has)
 *   );
 * Embedded reads (`log:exercise_logs!inner (…)`) use `completedOnly(query, has, 'log.status')`
 * and add `status` to the embed only when `has`.
 *
 * Dependency-free on purpose: legacy services import it without pulling in the workouts code.
 */
import { isMissingColumnError } from '@/lib/validators/exercise-source';

export const WORKOUT_STATUS_COLUMN = 'status';
export const WORKOUT_STATUS_COMPLETED = 'completed';

const MISSING_COLUMN_RECHECK_MS = 5 * 60_000;
let statusMissingAt: number | null = null;

type DbError = { code?: string | null; message?: string | null } | null | undefined;

/** Test hook: forget a remembered missing column. */
export function resetWorkoutSessionColumnsProbe(): void {
  statusMissingAt = null;
}

/** Run `run(true)` (filter on `status`); on "column status does not exist" run `run(false)`. */
export async function withWorkoutSessionColumns<T extends { error?: DbError }>(run: (has: boolean) => PromiseLike<T>): Promise<T> {
  const knownMissing = statusMissingAt != null && Date.now() - statusMissingAt < MISSING_COLUMN_RECHECK_MS;
  if (!knownMissing) {
    const result = await run(true);
    if (!isMissingColumnError(result?.error ?? null, WORKOUT_STATUS_COLUMN)) {
      statusMissingAt = null;
      return result;
    }
    statusMissingAt = Date.now();
    console.warn('[workouts] exercise_logs.status missing (migration 142 not applied); reading without the completed filter');
  }
  return run(false);
}

/** Adds `.eq(column, 'completed')` when the column exists. */
export function completedOnly<Q>(query: Q, has: boolean, column: string = WORKOUT_STATUS_COLUMN): Q {
  if (!has) return query;
  return (query as unknown as { eq(c: string, v: unknown): Q }).eq(column, WORKOUT_STATUS_COMPLETED);
}

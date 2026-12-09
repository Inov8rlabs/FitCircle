/**
 * Post-finish side effects of a live session (docs/WORKOUTS_SPEC.md §3.7 step 9) — exactly what
 * `ExerciseService.createExercise` does for a manual log: engagement activity (streak history),
 * momentum check-in + circle boosts for a ≥ 10 min workout, and the circle `workout_done` post
 * (fire-and-forget). Then the streak claim (`StreakClaimingService.autoClaimForManualLog`, the
 * same call as `POST /api/mobile/exercises`) whose result is returned as `meta.streak`.
 *
 * Every step is failure-isolated: a side effect never fails the finish. The side effects
 * themselves are `ExerciseService.afterWorkoutCompleted`, shared with the legacy manual create.
 */
import { StreakClaimingService } from '@/lib/services/streak-claiming-service';
import { workoutCountsForStreak } from '@/lib/streaks/workout-claim-policy';
import type { AutoClaimResult } from '@/lib/types/streak-claiming';

export interface CompletedLogFacts {
  id: string;
  exercise_date: string;
  duration_minutes: number;
  counts_as_checkin: boolean;
}

export async function afterWorkoutCompleted(userId: string, log: CompletedLogFacts): Promise<void> {
  // One implementation with the legacy manual create (§3.7 step 9). Live sessions are manual
  // entries: the claim policy always counts them and they post to the circle chat.
  try {
    const { ExerciseService } = await import('@/lib/services/exercise-service');
    await ExerciseService.afterWorkoutCompleted(userId, { ...log, source: 'manual' });
  } catch (err) {
    console.error('[WorkoutSession.afterWorkoutCompleted] failed:', (err as Error)?.message ?? err);
  }
}

/** The streak claim `POST /exercises` makes for a manual log (→ `meta.streak`). */
export async function claimStreakForLog(
  userId: string,
  log: Pick<CompletedLogFacts, 'id' | 'exercise_date' | 'duration_minutes'>,
  opts: { timezone: string | null; inAppCelebration?: boolean }
): Promise<AutoClaimResult | null> {
  if (!workoutCountsForStreak(log.duration_minutes, 'manual')) return null;
  try {
    return await StreakClaimingService.autoClaimForManualLog(userId, {
      occurredAt: log.exercise_date,
      timezone: opts.timezone,
      source: 'exercise_log',
      referenceId: log.id,
      inAppCelebration: opts.inAppCelebration === true,
    });
  } catch (err) {
    console.error('[WorkoutSession.claimStreakForLog] failed:', (err as Error)?.message ?? err);
    return null;
  }
}

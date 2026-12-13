/**
 * `workouts_trial_ended` push copy (docs/WORKOUTS_SPEC.md §10.6; WORKOUTS_PRO_GATE_CONTRACT §2).
 * Pure and dependency-free so the notification orchestrator can import it without the workouts
 * services.
 */
export const TRIAL_ENDED_TITLE = 'Your plan is saved';

/** "Pick up Full Body A where you left off." — no next day → "Pick up where you left off." */
export function trialEndedBodyCopy(nextDayName: string | null | undefined): string {
  const day = (nextDayName ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return day ? `Pick up ${day} where you left off.` : 'Pick up where you left off.';
}

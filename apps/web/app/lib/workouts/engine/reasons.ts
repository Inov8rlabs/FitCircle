/**
 * Reason codes → copy (docs/WORKOUTS_SPEC.md §6.13). The server returns
 * `reason` + `reason_text`; clients may localize by code.
 */
import type { ReasonCode } from './types';

const SAME_REPS = "Same weight: aim to beat last time's reps.";
const UP = 'You hit your targets last time, so the weight goes up.';
const MASTERED = "You've mastered this. Ready for a harder version?";
const WELCOME_BACK = 'Welcome back. Starting a little lighter after the break.';

export const REASON_TEXT: Readonly<Record<ReasonCode, string>> = {
  calibrate: 'Find a weight you can lift {reps} times with about 2 reps left.',
  seed_history: 'Based on your recent sessions.',
  increase: UP,
  linear_increase: UP,
  increase_double: 'That felt easy, so the weight goes up a bit more.',
  cap_applied: 'Going up, but by no more than a safe step.',
  hold: SAME_REPS,
  hold_no_progress: SAME_REPS,
  hold_max_effort: 'Same weight until it feels a little easier.',
  reduce_max_effort: 'A little lighter so you can hit your reps.',
  stall_deload: "A lighter reset after a few tough sessions. You'll build back up.",
  linear_hold: 'Same weight: try for all your reps today.',
  linear_to_double: 'Switching to a rep range so you keep progressing.',
  reps_increase: 'Aim for one more rep per set.',
  reps_range_up: 'Raising the rep target.',
  reps_top_variation: MASTERED,
  reps_top_hold: MASTERED,
  duration_increase: 'Hold a few seconds longer.',
  duration_hold: 'Same hold time as last time.',
  assist_decrease: 'Less assistance today.',
  assist_increase: 'A bit more assistance so you can hit your reps.',
  pain_hold: 'You flagged discomfort last time. Go lighter or swap if it returns.',
  gap_resume_10: WELCOME_BACK,
  gap_resume_20: WELCOME_BACK,
  recalibrate_gap: "It's been a while. Find a comfortable weight again.",
  planned_deload: 'Deload week: lighter and fewer sets to recover.',
};

/** Copy for a reason code; `{reps}` is filled from `vars.reps` when given. */
export function reasonText(reason: ReasonCode, vars: { reps?: number | null } = {}): string {
  const text = REASON_TEXT[reason];
  if (text.includes('{reps}')) {
    return text.replace('{reps}', vars.reps != null ? String(vars.reps) : 'a few');
  }
  return text;
}

/**
 * Warm-up ramp (docs/WORKOUTS_SPEC.md §6.8). Pure.
 *
 * Applies to the first exercise of the day (in order) with
 * `mechanic = compound`, `tracking_type = weight_reps` and a known working
 * weight. Others get none (clients offer "Add warm-up" with the same function).
 */
import type { EngineExercise, WeightUnit } from './types';
import { rN, toKg } from './units';

export interface WarmupSet {
  /** Display unit value. */
  weight: number;
  weight_kg: number;
  reps: number;
}

const RAMP: ReadonlyArray<readonly [number, number]> = [
  [0.4, 5],
  [0.6, 3],
  [0.8, 2],
];

/**
 * Warm-up sets for working weight `W` (display unit) on grid `s` with minimum
 * load `base`:
 * - `W ≤ base + s` → barbell: one set `base × 8`; otherwise none.
 * - else for (p, reps) in [(0.40, 5), (0.60, 3), (0.80, 2)]:
 *   `w = max(base, rN(W × p, s))`; skip when `w ≥ W` or `w ≤` previous warm-up.
 */
export function warmupRamp(input: {
  workingWeight: number;
  s: number;
  base: number;
  isBarbell: boolean;
  unit: WeightUnit;
}): WarmupSet[] {
  const { workingWeight: W, s, base, isBarbell, unit } = input;
  if (!(W > 0)) return [];
  if (W <= base + s + 1e-9) {
    return isBarbell ? [{ weight: base, weight_kg: toKg(base, unit), reps: 8 }] : [];
  }
  const out: WarmupSet[] = [];
  let prev = -Infinity;
  for (const [p, reps] of RAMP) {
    const w = Math.max(base, rN(W * p, s));
    if (w >= W - 1e-9 || w <= prev + 1e-9) continue;
    out.push({ weight: w, weight_kg: toKg(w, unit), reps });
    prev = w;
  }
  return out;
}

/** Whether an exercise can receive the automatic warm-up ramp. */
export function isWarmupEligible(exercise: Pick<EngineExercise, 'mechanic' | 'tracking_type'>): boolean {
  return exercise.mechanic === 'compound' && exercise.tracking_type === 'weight_reps';
}

/**
 * Index of the exercise that gets the automatic warm-up: the first (in order)
 * that is compound, weight_reps and has a known working weight. -1 if none.
 */
export function warmupTargetIndex(
  items: ReadonlyArray<{ exercise: Pick<EngineExercise, 'mechanic' | 'tracking_type'>; workingWeight: number | null }>,
): number {
  return items.findIndex((it) => isWarmupEligible(it.exercise) && it.workingWeight != null && it.workingWeight > 0);
}

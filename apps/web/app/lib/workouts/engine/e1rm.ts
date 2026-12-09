/**
 * e1RM math, working-set selection and effective reserve
 * (docs/WORKOUTS_SPEC.md §6.1, §6.3, §7.1). Pure.
 */
import type { Effort, PerformedSet, SetType } from './types';
import { rD } from './units';

/** Max reps for which Epley is used (§7.1: sets with r > 10 do not count). */
export const EPLEY_MAX_REPS = 10;

/**
 * Epley e1RM: `r == 1 ? w : w × (1 + r / 30)`, defined only for
 * `1 ≤ r ≤ 10` and `w > 0`; otherwise null. Unrounded.
 */
export function epley(weight: number | null | undefined, reps: number | null | undefined): number | null {
  const w = Number(weight ?? 0);
  const r = Number(reps ?? 0);
  if (!(w > 0) || !Number.isFinite(w)) return null;
  if (!Number.isInteger(r) || r < 1 || r > EPLEY_MAX_REPS) return null;
  return r === 1 ? w : w * (1 + r / 30);
}

/** `calibrationReps(min, max) = min == max ? min : floor((min + max) / 2 + 0.5)`. */
export function calibrationReps(min: number, max: number | null | undefined): number {
  const hi = max ?? min;
  return min === hi ? min : Math.floor((min + hi) / 2 + 0.5);
}

/**
 * `fromE1rm(e, repMin) = max(base, rD(e / (1 + (repMin + 2) / 30), s))`.
 * `e`, `base` and `s` must all be in the display unit.
 */
export function fromE1rm(e: number, repMin: number, s: number, base: number): number {
  return Math.max(base, rD(e / (1 + (repMin + 2) / 30), s));
}

const WORKING_SET_TYPES: ReadonlySet<SetType> = new Set<SetType>(['normal', 'amrap', 'failure']);

/**
 * Working sets `S` (§6.1): completed, `set_type ∈ {normal, amrap, failure}`
 * (null set_type = normal), ordered by `set_number`.
 */
export function workingSets<T extends PerformedSet>(sets: readonly T[] | null | undefined): T[] {
  return (sets ?? [])
    .filter((s) => s.is_completed !== false && WORKING_SET_TYPES.has((s.set_type ?? 'normal')))
    .slice()
    .sort((a, b) => a.set_number - b.set_number);
}

/** Max Epley over a list of sets (kg, unrounded), or null when none qualifies. */
export function maxEpley(sets: readonly PerformedSet[]): number | null {
  let best: number | null = null;
  for (const s of sets) {
    const e = epley(s.weight_kg, s.reps);
    if (e !== null && (best === null || e > best)) best = e;
  }
  return best;
}

/**
 * Effective reserve `RIR_eff` (§6.1): effort easy → 3, solid → 1.5,
 * max → 0; else `10 − max(rpe)` clamped to [0, 5] when any working set has
 * an RPE; else 1.5.
 */
export function effectiveRir(effort: Effort | null | undefined, sets: readonly PerformedSet[]): number {
  if (effort === 'easy') return 3;
  if (effort === 'solid') return 1.5;
  if (effort === 'max') return 0;
  let maxRpe: number | null = null;
  for (const s of sets) {
    if (s.rpe != null && Number.isFinite(Number(s.rpe))) {
      const v = Number(s.rpe);
      if (maxRpe === null || v > maxRpe) maxRpe = v;
    }
  }
  if (maxRpe === null) return 1.5;
  return Math.min(5, Math.max(0, 10 - maxRpe));
}

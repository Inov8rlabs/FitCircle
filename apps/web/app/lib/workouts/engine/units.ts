/**
 * Units, increments and rounding (docs/WORKOUTS_SPEC.md §6.2). Pure.
 *
 * Engine arithmetic happens in the user's display unit `D` on that unit's
 * grid, then is stored back in kg with 2 decimals.
 */
import type { EngineExercise, Equipment, ProgressState, WeightUnit } from './types';

/** 1 lb in kg. */
export const LB = 0.45359237;
const EPS = 1e-9;

/** Remove binary floating-point noise (e.g. 2.5 * 23 = 57.49999…). */
export function clean(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

export function round2(x: number): number {
  const r = Math.round((x + (x >= 0 ? EPS : -EPS)) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

/** Nearest multiple of `s`, ties go down. */
export function rN(x: number, s: number): number {
  return clean(s * Math.floor(x / s + 0.5 - EPS));
}

/** Round down to a multiple of `s`. */
export function rD(x: number, s: number): number {
  return clean(s * Math.floor(x / s + EPS));
}

/** kg → display unit value (kg: 2 decimals; lb: nearest 0.5). */
export function toDisplay(kg: number, unit: WeightUnit): number {
  return unit === 'kg' ? round2(kg) : rN(kg / LB, 0.5);
}

/** Display unit value → kg (2 decimals). */
export function toKg(value: number, unit: WeightUnit): number {
  return unit === 'kg' ? round2(value) : round2(value * LB);
}

/** Unrounded kg → display conversion (for e1RM math). */
export function kgToUnitExact(kg: number, unit: WeightUnit): number {
  return unit === 'kg' ? kg : kg / LB;
}

/** Equipment priority for the default increment (§6.2 table). */
const INCREMENT_PRIORITY: ReadonlyArray<{ eq: Equipment; kg: number; lb: number }> = [
  { eq: 'barbell', kg: 2.5, lb: 5 },
  { eq: 'smith', kg: 2.5, lb: 5 },
  { eq: 'dumbbell', kg: 2, lb: 5 },
  { eq: 'kettlebell', kg: 4, lb: 5 },
  { eq: 'cable', kg: 2.5, lb: 5 },
  { eq: 'machine', kg: 2.5, lb: 5 },
];

/** Equipment default increment, or null for band / bodyweight / other. */
export function equipmentDefaultIncrement(
  equipment: readonly Equipment[] | null | undefined,
  unit: WeightUnit,
): number | null {
  const list = equipment ?? [];
  for (const row of INCREMENT_PRIORITY) {
    if (list.includes(row.eq)) return unit === 'kg' ? row.kg : row.lb;
  }
  return null;
}

/**
 * Whether the exercise supports load progression at all (an explicit
 * increment or loadable equipment). Exercises without one progress by reps.
 */
export function hasLoadProgression(exercise: Pick<EngineExercise, 'equipment_needed' | 'load_increment_kg' | 'load_increment_lb'>): boolean {
  if (positive(exercise.load_increment_kg) || positive(exercise.load_increment_lb)) return true;
  return equipmentDefaultIncrement(exercise.equipment_needed, 'kg') !== null;
}

/**
 * Increment `s` in display unit: state override (kg users) → exercise
 * increment for the unit → equipment default. Falls back to the smallest
 * sensible step (kg 2.5 / lb 5) so assisted/machine-less rows still work.
 */
export function incrementFor(
  exercise: Pick<EngineExercise, 'equipment_needed' | 'load_increment_kg' | 'load_increment_lb'>,
  unit: WeightUnit,
  state?: Pick<ProgressState, 'increment_kg_override'> | null,
): number {
  if (unit === 'kg' && positive(state?.increment_kg_override)) return Number(state!.increment_kg_override);
  if (unit === 'kg' && positive(exercise.load_increment_kg)) return Number(exercise.load_increment_kg);
  if (unit === 'lb' && positive(exercise.load_increment_lb)) return Number(exercise.load_increment_lb);
  return equipmentDefaultIncrement(exercise.equipment_needed, unit) ?? (unit === 'kg' ? 2.5 : 5);
}

/** Minimum load `base` in display unit (§6.2). Exercises without a base: `s`. */
export function baseFor(
  exercise: Pick<EngineExercise, 'base_weight_kg'>,
  unit: WeightUnit,
  s: number,
): number {
  const b = exercise.base_weight_kg;
  if (!positive(b)) return s;
  return unit === 'kg' ? round2(Number(b)) : rN(Number(b) / LB, 5);
}

export interface StepResult {
  value: number;
  /** true when the 10% per-session cap reduced the step. */
  capped: boolean;
}

/** `increase(W, k) = min(W + k·s, max(rD(W × 1.10, s), W + s))`. */
export function increase(w: number, k: number, s: number): StepResult {
  const candidate = clean(w + k * s);
  const cap = Math.max(rD(w * 1.1, s), clean(w + s));
  const value = clean(Math.min(candidate, cap));
  return { value, capped: value < candidate - EPS };
}

/** `decrease(W, f) = max(base, min(rN(W × f, s), W − s))`. */
export function decrease(w: number, f: number, s: number, base: number): number {
  return clean(Math.max(base, Math.min(rN(w * f, s), clean(w - s))));
}

/** Display grid context for one exercise + user. */
export interface LoadGrid {
  unit: WeightUnit;
  s: number;
  base: number;
}

export function gridFor(
  exercise: Pick<EngineExercise, 'equipment_needed' | 'load_increment_kg' | 'load_increment_lb' | 'base_weight_kg'>,
  unit: WeightUnit,
  state?: Pick<ProgressState, 'increment_kg_override'> | null,
): LoadGrid {
  const s = incrementFor(exercise, unit, state);
  return { unit, s, base: baseFor(exercise, unit, s) };
}

function positive(x: number | null | undefined): boolean {
  return x !== null && x !== undefined && Number.isFinite(Number(x)) && Number(x) > 0;
}

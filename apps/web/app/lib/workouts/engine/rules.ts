/**
 * Rule helpers: rep-scheme keys, default progression rules, beginner linear,
 * rest defaults, volume bands (docs/WORKOUTS_SPEC.md §4.1, §6.1, §6.9, §6.12). Pure.
 */
import type { EngineExercise, Equipment, Experience, ProgressionRule } from './types';
import { hasLoadProgression } from './units';

/**
 * `rep_scheme` key (§6.1): `"{min}-{max}"` for double / linear / assisted,
 * `"reps:{min}-{max}"` for reps, `"dur"` for duration, null for none.
 */
export function repSchemeKey(
  rule: ProgressionRule,
  repMin: number | null | undefined,
  repMax: number | null | undefined,
): string | null {
  if (rule === 'none') return null;
  if (rule === 'duration') return 'dur';
  const min = repMin ?? repMax ?? 0;
  const max = repMax ?? min;
  if (rule === 'reps') return `reps:${min}-${max}`;
  return `${min}-${max}`;
}

/** Bodyweight-style: `reps_only`, or `weight_reps` without load progression. */
export function isUnloaded(exercise: Pick<EngineExercise, 'tracking_type' | 'equipment_needed' | 'load_increment_kg' | 'load_increment_lb'>): boolean {
  if (exercise.tracking_type === 'reps_only') return true;
  return exercise.tracking_type === 'weight_reps' && !hasLoadProgression(exercise);
}

/**
 * Default `progression_rule` when a template or builder omits it (§4.1):
 * duration → duration; reps_only or bodyweight with no load → reps;
 * assisted → assisted; weight_reps → linear for `strength_5x5`, else double;
 * distance_duration → none.
 */
export function defaultProgressionRule(
  exercise: Pick<EngineExercise, 'tracking_type' | 'equipment_needed' | 'load_increment_kg' | 'load_increment_lb'>,
  opts: { templateKey?: string | null } = {},
): ProgressionRule {
  switch (exercise.tracking_type) {
    case 'duration':
      return 'duration';
    case 'assisted':
      return 'assisted';
    case 'distance_duration':
      return 'none';
    case 'reps_only':
      return 'reps';
    case 'weight_reps':
    default:
      if (isUnloaded(exercise)) return 'reps';
      return opts.templateKey === 'strength_5x5' ? 'linear' : 'double';
  }
}

const LINEAR_EQUIPMENT: ReadonlySet<Equipment> = new Set<Equipment>(['barbell', 'dumbbell', 'smith', 'machine']);

/**
 * Linear for beginners (§6.1): for an `experience = beginner` profile, every
 * main compound `weight_reps` exercise needing barbell/dumbbell/smith/machine
 * gets `linear`. Returns the rule to use.
 */
export function beginnerLinearRule(
  current: ProgressionRule,
  exercise: Pick<EngineExercise, 'tracking_type' | 'mechanic' | 'equipment_needed'>,
  isMain: boolean,
  experience: Experience | null | undefined,
): ProgressionRule {
  if (experience !== 'beginner' || !isMain) return current;
  if (exercise.mechanic !== 'compound' || exercise.tracking_type !== 'weight_reps') return current;
  const eq = exercise.equipment_needed ?? [];
  return eq.some((e) => LINEAR_EQUIPMENT.has(e)) ? 'linear' : current;
}

/**
 * Rest defaults (§6.12): main lift with rep_max ≤ 6 → 180 s; other compound
 * → 120 s; isolation → 75 s; core / duration → 45 s; inside a superset (not
 * last) → 15 s.
 */
export function defaultRestSeconds(input: {
  exercise: Pick<EngineExercise, 'tracking_type' | 'mechanic' | 'movement_pattern'>;
  isMain: boolean;
  repMax: number | null | undefined;
  inSupersetNotLast?: boolean;
}): number {
  if (input.inSupersetNotLast) return 15;
  const { exercise } = input;
  const pattern = exercise.movement_pattern ?? null;
  const isCore = pattern === 'core_anti_extension' || pattern === 'core_anti_rotation' || pattern === 'core_flexion';
  if (exercise.tracking_type === 'duration' || isCore) return 45;
  if (input.isMain && input.repMax != null && input.repMax <= 6) return 180;
  if (exercise.mechanic === 'compound') return 120;
  return 75;
}

/** Weekly hard-set bands by experience (§6.9). */
export const VOLUME_BANDS: Readonly<Record<Experience, readonly [number, number]>> = {
  beginner: [8, 12],
  intermediate: [10, 16],
  advanced: [12, 20],
};

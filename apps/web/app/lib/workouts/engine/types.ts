/**
 * Engine-local types for the deterministic progression engine
 * (docs/WORKOUTS_SPEC.md §4.3, §5.6, §6, §7).
 *
 * The engine is PURE: no DB, no network, no clock reads, no randomness.
 * Callers (services) map DB rows onto these shapes. Field names follow the
 * DB / response casing (snake_case) so rows can be passed through with
 * minimal mapping.
 */

export const MUSCLE_GROUPS = [
  'chest',
  'front_delts',
  'side_delts',
  'rear_delts',
  'lats',
  'upper_back',
  'traps',
  'biceps',
  'triceps',
  'forearms',
  'abs',
  'obliques',
  'lower_back',
  'glutes',
  'quads',
  'hamstrings',
  'adductors',
  'abductors',
  'calves',
] as const;
export type MuscleGroup = (typeof MUSCLE_GROUPS)[number];

export const EQUIPMENT = [
  'barbell',
  'dumbbell',
  'kettlebell',
  'cable',
  'machine',
  'smith',
  'bench',
  'pull_up_bar',
  'band',
  'bodyweight',
  'cardio_machine',
  'other',
] as const;
export type Equipment = (typeof EQUIPMENT)[number];

export type MovementPattern =
  | 'squat'
  | 'hinge'
  | 'lunge'
  | 'horizontal_push'
  | 'vertical_push'
  | 'horizontal_pull'
  | 'vertical_pull'
  | 'carry'
  | 'core_anti_extension'
  | 'core_anti_rotation'
  | 'core_flexion'
  | 'isolation'
  | 'conditioning'
  | 'mobility';

export type TrackingType = 'weight_reps' | 'reps_only' | 'duration' | 'distance_duration' | 'assisted';
export type Level = 'beginner' | 'intermediate' | 'advanced';
export type Experience = Level;
export type Mechanic = 'compound' | 'isolation';
export type Laterality = 'bilateral' | 'unilateral';
export type Limitation =
  | 'shoulder'
  | 'lower_back'
  | 'knee'
  | 'wrist'
  | 'hip'
  | 'neck'
  | 'pregnancy'
  | 'hypertension_valsalva';

export type ProgressionRule = 'double' | 'linear' | 'reps' | 'duration' | 'assisted' | 'none';
export type ProgressionMode = ProgressionRule;
export type Effort = 'easy' | 'solid' | 'max';
export type EndedReason = 'pain' | 'skipped';
export type SetType = 'normal' | 'warmup' | 'drop' | 'failure' | 'amrap';
export type WeightUnit = 'kg' | 'lb';
export type PrKind = 'e1rm' | 'weight' | 'reps_at_weight' | 'volume' | 'duration';

/** Reason codes (§6.13). */
export type ReasonCode =
  | 'calibrate'
  | 'seed_history'
  | 'increase'
  | 'linear_increase'
  | 'increase_double'
  | 'cap_applied'
  | 'hold'
  | 'hold_no_progress'
  | 'hold_max_effort'
  | 'reduce_max_effort'
  | 'stall_deload'
  | 'linear_hold'
  | 'linear_to_double'
  | 'reps_increase'
  | 'reps_range_up'
  | 'reps_top_variation'
  | 'reps_top_hold'
  | 'duration_increase'
  | 'duration_hold'
  | 'assist_decrease'
  | 'assist_increase'
  | 'pain_hold'
  | 'gap_resume_10'
  | 'gap_resume_20'
  | 'recalibrate_gap'
  | 'planned_deload';

/**
 * The exercise fields the engine needs (subset of an `exercises` row after
 * migration 142). Every taxonomy field is optional/nullable because custom
 * exercises carry null taxonomy.
 */
export interface EngineExercise {
  id: string;
  slug?: string | null;
  name?: string | null;
  tracking_type: TrackingType;
  movement_pattern?: MovementPattern | null;
  primary_muscle_groups?: readonly MuscleGroup[] | null;
  secondary_muscle_groups?: readonly MuscleGroup[] | null;
  equipment_needed?: readonly Equipment[] | null;
  level?: Level | null;
  mechanic?: Mechanic | null;
  laterality?: Laterality | null;
  load_increment_kg?: number | null;
  load_increment_lb?: number | null;
  /** Minimum load (empty bar). null = none. */
  base_weight_kg?: number | null;
  substitution_group?: string | null;
  contraindications?: readonly Limitation[] | null;
  is_core?: boolean | null;
  sort_rank?: number | null;
  is_custom?: boolean | null;
  is_deleted?: boolean | null;
}

/** A performed set (subset of an `exercise_sets` row). Weights in kg. */
export interface PerformedSet {
  id?: string | null;
  set_number: number;
  set_type?: SetType | null;
  reps?: number | null;
  weight_kg?: number | null;
  duration_seconds?: number | null;
  rpe?: number | null;
  is_completed?: boolean | null;
  completed_at?: string | null;
  pain_flag?: boolean | null;
}

/** The plan-exercise fields the engine needs (subset of `plan_exercises`). */
export interface EnginePlanExercise {
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
  target_rir?: number | null;
  rest_seconds?: number | null;
  progression_rule: ProgressionRule;
  is_main?: boolean | null;
  set_type_defaults?: { last_set?: SetType | null } | null;
}

/** Snapshot of the state stored in `last_decision.before` (no nested last_decision). */
export type ProgressStateSnapshot = Omit<ProgressState, 'last_decision'> & { last_decision?: null };

export interface LastDecision {
  reason: ReasonCode;
  from_kg: number | null;
  to_kg: number | null;
  log_id: string;
  /** State before this evaluation; null when the evaluation created the state. */
  before: ProgressStateSnapshot | null;
}

/** Mirrors `exercise_progress` (minus user_id / exercise_id / updated_at). */
export interface ProgressState {
  rep_scheme: string;
  mode: ProgressionMode;
  calibrated: boolean;
  working_weight_kg: number | null;
  e1rm_kg: number | null;
  rep_min: number | null;
  rep_max: number | null;
  next_target_reps: number | null;
  next_target_seconds: number | null;
  best_total_reps_at_weight: number | null;
  stall_count: number;
  linear_miss_count: number;
  top_of_range_streak: number;
  increment_kg_override: number | null;
  last_evaluated_log_id: string | null;
  last_performed_at: string | null;
  /** YYYY-MM-DD (local). */
  last_deload_at: string | null;
  last_decision: LastDecision | null;
}

/** Compact exercise reference returned as `suggest_variation`. */
export interface VariationRef {
  id: string;
  slug?: string | null;
  name?: string | null;
}

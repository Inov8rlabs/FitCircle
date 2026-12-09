import type {
  EngineExercise,
  EnginePlanExercise,
  PerformedSet,
  ProgressState,
  SetType,
} from '../types';

export const squat: EngineExercise = {
  id: 'ex-squat',
  slug: 'barbell-back-squat',
  name: 'Barbell Back Squat',
  tracking_type: 'weight_reps',
  movement_pattern: 'squat',
  primary_muscle_groups: ['quads'],
  secondary_muscle_groups: ['glutes', 'adductors'],
  equipment_needed: ['barbell'],
  level: 'beginner',
  mechanic: 'compound',
  laterality: 'bilateral',
  base_weight_kg: 20,
  substitution_group: 'squat_bilateral',
  contraindications: ['knee', 'lower_back'],
  is_core: true,
  sort_rank: 10,
};

export const bench: EngineExercise = {
  id: 'ex-bench',
  slug: 'barbell-bench-press',
  name: 'Barbell Bench Press',
  tracking_type: 'weight_reps',
  movement_pattern: 'horizontal_push',
  primary_muscle_groups: ['chest'],
  secondary_muscle_groups: ['front_delts', 'triceps'],
  equipment_needed: ['barbell', 'bench'],
  level: 'beginner',
  mechanic: 'compound',
  laterality: 'bilateral',
  base_weight_kg: 20,
  substitution_group: 'horizontal_press_chest',
  contraindications: ['shoulder'],
  is_core: true,
  sort_rank: 10,
};

export const deadlift: EngineExercise = {
  ...squat,
  id: 'ex-deadlift',
  slug: 'deadlift',
  name: 'Deadlift',
  movement_pattern: 'hinge',
  primary_muscle_groups: ['hamstrings', 'glutes'],
  secondary_muscle_groups: ['lower_back', 'upper_back'],
  substitution_group: 'hinge_bilateral',
};

export const dumbbellPress: EngineExercise = {
  id: 'ex-db-press',
  slug: 'dumbbell-shoulder-press',
  name: 'Dumbbell Shoulder Press',
  tracking_type: 'weight_reps',
  movement_pattern: 'vertical_push',
  primary_muscle_groups: ['front_delts'],
  secondary_muscle_groups: ['triceps', 'side_delts'],
  equipment_needed: ['dumbbell'],
  level: 'beginner',
  mechanic: 'compound',
  laterality: 'bilateral',
  substitution_group: 'vertical_press',
  contraindications: ['shoulder'],
  is_core: true,
  sort_rank: 20,
};

export const dumbbellCurl: EngineExercise = {
  id: 'ex-db-curl',
  slug: 'dumbbell-curl',
  name: 'Dumbbell Curl',
  tracking_type: 'weight_reps',
  movement_pattern: 'isolation',
  primary_muscle_groups: ['biceps'],
  secondary_muscle_groups: ['forearms'],
  equipment_needed: ['dumbbell'],
  level: 'beginner',
  mechanic: 'isolation',
  laterality: 'bilateral',
  substitution_group: 'biceps_curl',
  is_core: true,
  sort_rank: 10,
};

export const pushUp: EngineExercise = {
  id: 'ex-push-up',
  slug: 'push-up',
  name: 'Push-up',
  tracking_type: 'reps_only',
  movement_pattern: 'horizontal_push',
  primary_muscle_groups: ['chest'],
  secondary_muscle_groups: ['front_delts', 'triceps'],
  equipment_needed: ['bodyweight'],
  level: 'beginner',
  mechanic: 'compound',
  laterality: 'bilateral',
  substitution_group: 'horizontal_press_chest',
  contraindications: ['wrist'],
  is_core: true,
  sort_rank: 15,
};

export const declinePushUp: EngineExercise = {
  ...pushUp,
  id: 'ex-decline-push-up',
  slug: 'decline-push-up',
  name: 'Decline Push-up',
  level: 'intermediate',
  substitution_group: 'incline_press_chest',
};

export const plank: EngineExercise = {
  id: 'ex-plank',
  slug: 'plank',
  name: 'Plank',
  tracking_type: 'duration',
  movement_pattern: 'core_anti_extension',
  primary_muscle_groups: ['abs'],
  secondary_muscle_groups: ['obliques'],
  equipment_needed: ['bodyweight'],
  level: 'beginner',
  mechanic: 'isolation',
  laterality: 'bilateral',
  substitution_group: 'core_anti_extension',
  is_core: true,
  sort_rank: 10,
};

export const assistedPullUp: EngineExercise = {
  id: 'ex-assisted-pull-up',
  slug: 'assisted-pull-up',
  name: 'Assisted Pull-up',
  tracking_type: 'assisted',
  movement_pattern: 'vertical_pull',
  primary_muscle_groups: ['lats'],
  secondary_muscle_groups: ['biceps', 'upper_back'],
  equipment_needed: ['machine'],
  level: 'beginner',
  mechanic: 'compound',
  laterality: 'bilateral',
  substitution_group: 'vertical_pull',
  is_core: true,
  sort_rank: 30,
};

export function plan(over: Partial<EnginePlanExercise> = {}): EnginePlanExercise {
  return {
    target_sets: 3,
    rep_min: 8,
    rep_max: 12,
    target_seconds: null,
    target_rir: 2,
    rest_seconds: 120,
    progression_rule: 'double',
    is_main: true,
    set_type_defaults: null,
    ...over,
  };
}

/** Working sets at one weight (kg) with the given reps. */
export function sets(weightKg: number | null, reps: number[], over: Partial<PerformedSet> = {}): PerformedSet[] {
  return reps.map((r, i) => ({
    id: `set-${i + 1}`,
    set_number: i + 1,
    set_type: 'normal' as SetType,
    reps: r,
    weight_kg: weightKg,
    is_completed: true,
    ...over,
  }));
}

export function durationSets(seconds: number[]): PerformedSet[] {
  return seconds.map((d, i) => ({
    id: `set-${i + 1}`,
    set_number: i + 1,
    set_type: 'normal' as SetType,
    duration_seconds: d,
    is_completed: true,
  }));
}

export function state(over: Partial<ProgressState> = {}): ProgressState {
  return {
    rep_scheme: '8-12',
    mode: 'double',
    calibrated: true,
    working_weight_kg: 60,
    e1rm_kg: null,
    rep_min: 8,
    rep_max: 12,
    next_target_reps: 8,
    next_target_seconds: null,
    best_total_reps_at_weight: null,
    stall_count: 0,
    linear_miss_count: 0,
    top_of_range_streak: 0,
    increment_kg_override: null,
    last_evaluated_log_id: null,
    last_performed_at: '2026-12-01T18:00:00Z',
    last_deload_at: null,
    last_decision: null,
    ...over,
  };
}

/**
 * Fixtures for the session / PR / recap / share service tests: an in-memory Supabase
 * (__tests__/helpers/fake-supabase) with the 142 tables, a small exercise catalog and helpers to
 * build SessionExerciseWrite payloads.
 */
import type { SessionExerciseWriteInput, SessionFinishInput, SetWriteInput } from '@/lib/workouts/types';

import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';

export const uid = (n: number | string) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const USER = uid('9001');
export const OTHER_USER = uid('9002');

export const EX = {
  bench: uid('101'),
  squat: uid('102'),
  row: uid('103'),
  pushup: uid('104'),
  plank: uid('105'),
  decline: uid('106'),
} as const;

const base = { is_custom: false, is_public: true, is_deleted: false, created_by: null, media: null, aliases: [], is_core: true, sort_rank: 1 };

export function catalog() {
  return [
    {
      ...base,
      id: EX.bench,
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
      load_increment_kg: 2.5,
      load_increment_lb: 5,
      base_weight_kg: 20,
      contraindications: ['shoulder'],
      variations: null,
    },
    {
      ...base,
      id: EX.squat,
      slug: 'barbell-back-squat',
      name: 'Barbell Back Squat',
      tracking_type: 'weight_reps',
      movement_pattern: 'squat',
      primary_muscle_groups: ['quads'],
      secondary_muscle_groups: ['glutes'],
      equipment_needed: ['barbell'],
      level: 'beginner',
      mechanic: 'compound',
      laterality: 'bilateral',
      load_increment_kg: 2.5,
      load_increment_lb: 5,
      base_weight_kg: 20,
      contraindications: [],
      variations: null,
    },
    {
      ...base,
      id: EX.row,
      slug: 'seated-cable-row',
      name: 'Seated Cable Row',
      tracking_type: 'weight_reps',
      movement_pattern: 'horizontal_pull',
      primary_muscle_groups: ['upper_back', 'lats'],
      secondary_muscle_groups: ['biceps'],
      equipment_needed: ['cable'],
      level: 'beginner',
      mechanic: 'compound',
      laterality: 'bilateral',
      load_increment_kg: 2.5,
      load_increment_lb: 5,
      base_weight_kg: null,
      contraindications: [],
      variations: null,
    },
    {
      ...base,
      id: EX.pushup,
      slug: 'push-up',
      name: 'Push-Up',
      tracking_type: 'reps_only',
      movement_pattern: 'horizontal_push',
      primary_muscle_groups: ['chest'],
      secondary_muscle_groups: ['triceps'],
      equipment_needed: ['bodyweight'],
      level: 'beginner',
      mechanic: 'compound',
      laterality: 'bilateral',
      load_increment_kg: null,
      load_increment_lb: null,
      base_weight_kg: null,
      contraindications: [],
      variations: { harder: ['decline-push-up'] },
    },
    {
      ...base,
      id: EX.plank,
      slug: 'plank',
      name: 'Plank',
      tracking_type: 'duration',
      movement_pattern: 'core_anti_extension',
      primary_muscle_groups: ['abs'],
      secondary_muscle_groups: [],
      equipment_needed: ['bodyweight'],
      level: 'beginner',
      mechanic: 'isolation',
      laterality: 'bilateral',
      load_increment_kg: null,
      load_increment_lb: null,
      base_weight_kg: null,
      contraindications: [],
      variations: null,
    },
    {
      ...base,
      id: EX.decline,
      slug: 'decline-push-up',
      name: 'Decline Push-Up',
      tracking_type: 'reps_only',
      movement_pattern: 'horizontal_push',
      primary_muscle_groups: ['chest'],
      secondary_muscle_groups: ['front_delts', 'triceps'],
      equipment_needed: ['bodyweight'],
      level: 'beginner',
      mechanic: 'compound',
      laterality: 'bilateral',
      load_increment_kg: null,
      load_increment_lb: null,
      base_weight_kg: null,
      contraindications: [],
      variations: null,
    },
  ];
}

export function makeDb(): FakeSupabase {
  const db = new FakeSupabase({
    exercises: { uniqueKey: ['id'], rows: catalog() },
    profiles: { uniqueKey: ['id'], rows: [{ id: USER, display_name: 'Anki', weight_unit_preference: 'kg', weight_kg: 80, timezone: 'America/Los_Angeles' }] },
    exercise_logs: { uniqueKey: ['id'] },
    workout_exercises: { uniqueKey: ['id'] },
    exercise_sets: { uniqueKey: ['id'] },
    personal_records: { uniqueKey: ['exercise_log_id', 'exercise_id', 'kind'] },
    exercise_progress: { uniqueKey: ['user_id', 'exercise_id', 'rep_scheme'] },
    training_profiles: { uniqueKey: ['user_id'] },
    workout_plans: { uniqueKey: ['id'] },
    plan_days: { uniqueKey: ['id'] },
    plan_exercises: { uniqueKey: ['id'] },
    workout_weekly_recaps: { uniqueKey: ['user_id', 'week_of'] },
    fitzy_training_proposals: { uniqueKey: ['id'] },
    fitcircle_members: {},
    fitcircles: { uniqueKey: ['id'] },
    circle_messages: { uniqueKey: ['id'] },
  });
  return db;
}

export const PLAN = uid('501');
export const DAY_A = uid('511');
export const DAY_B = uid('512');
export const PE_BENCH = uid('521');
export const PE_SQUAT = uid('522');

/** Active 2-day rotation plan: A = bench 3×8–12 (main), B = squat 3×6–8 (main). */
export function seedPlan(db: FakeSupabase, overrides: Record<string, unknown> = {}) {
  db.seed('workout_plans', [
    {
      id: PLAN,
      user_id: USER,
      name: 'Two Day',
      source: 'manual',
      status: 'active',
      schedule_mode: 'rotation',
      rotation_index: 0,
      block_weeks: 6,
      deload_every_weeks: null,
      started_on: '2026-11-30',
      today_override: null,
      skipped_on: null,
      deload_week_of: null,
      version: 1,
      ...overrides,
    },
  ]);
  db.seed('plan_days', [
    { id: DAY_A, plan_id: PLAN, position: 0, name: 'Push', weekday: null },
    { id: DAY_B, plan_id: PLAN, position: 1, name: 'Legs', weekday: null },
  ]);
  db.seed('plan_exercises', [
    { id: PE_BENCH, plan_day_id: DAY_A, exercise_id: EX.bench, position: 0, target_sets: 3, rep_min: 8, rep_max: 12, target_seconds: null, target_rir: 2, rest_seconds: 120, progression_rule: 'double', is_main: true, superset_group: null, set_type_defaults: null },
    { id: PE_SQUAT, plan_day_id: DAY_B, exercise_id: EX.squat, position: 0, target_sets: 3, rep_min: 6, rep_max: 8, target_seconds: null, target_rir: 2, rest_seconds: 150, progression_rule: 'double', is_main: true, superset_group: null, set_type_defaults: null },
  ]);
}

let setSeq = 0;
export function set(reps: number | null, weightKg: number | null, extra: Partial<SetWriteInput> = {}): SetWriteInput {
  setSeq += 1;
  return {
    id: uid(70000 + setSeq),
    setNumber: extra.setNumber ?? 1,
    setType: 'normal',
    reps,
    weightKg,
    durationSeconds: null,
    distanceMeters: null,
    rpe: null,
    isCompleted: true,
    completedAt: '2026-12-07T18:10:00.000Z',
    targetReps: null,
    targetWeightKg: null,
    targetRir: null,
    targetSeconds: null,
    painFlag: false,
    ...extra,
  };
}

let exSeq = 0;
export function exercise(exerciseId: string, sets: SetWriteInput[], extra: Partial<SessionExerciseWriteInput> = {}): SessionExerciseWriteInput {
  exSeq += 1;
  return {
    id: uid(60000 + exSeq),
    exerciseId,
    planExerciseId: null,
    position: extra.position ?? 0,
    supersetGroup: null,
    restSeconds: 120,
    notes: null,
    effort: null,
    swappedFromExerciseId: null,
    endedReason: null,
    ...extra,
    sets: sets.map((s, i) => ({ ...s, setNumber: s.setNumber === 1 ? i + 1 : s.setNumber })),
  };
}

export function finishInput(exercises: SessionExerciseWriteInput[], extra: Partial<SessionFinishInput> = {}): SessionFinishInput {
  return {
    mode: 'freestyle',
    planDayId: null,
    startedAt: '2026-12-07T18:00:00.000Z',
    endedAt: '2026-12-07T18:48:00.000Z',
    activeDurationSeconds: 2880,
    perceivedEffort: 3,
    notes: null,
    shortenedToMinutes: null,
    exercises,
    ...extra,
  } as SessionFinishInput;
}

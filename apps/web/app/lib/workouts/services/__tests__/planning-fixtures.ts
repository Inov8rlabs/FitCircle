/**
 * Shared fixtures for the planning services / routes tests: the real exercise-library seed
 * (supabase/seed/exercise-library/base.json) turned into `exercises` rows with deterministic
 * UUIDs, plus a FakeSupabase pre-wired with the 142 tables' unique keys.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';

import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import type { ExerciseRow, TrainingProfileRow } from '../../types';
import { buildCatalog, normalizeExerciseRow, type GlobalCatalog } from '../library-service';
import { normalizeEquipmentProfiles, type TrainingContext } from '../profile-service';

export const USER = '11111111-1111-4111-8111-111111111111';
export const OTHER_USER = '22222222-2222-4222-8222-222222222222';

export function uuidFor(seed: string): string {
  const h = createHash('md5').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const SEED_FILE = path.resolve(__dirname, '../../../../../../../supabase/seed/exercise-library/base.json');

let cachedRows: Record<string, any>[] | null = null;

/** Raw `exercises` DB rows for every seed exercise (global, not deleted). */
export function seedExerciseRows(): Record<string, any>[] {
  if (cachedRows) return cachedRows.map((r) => ({ ...r }));
  const seed = JSON.parse(readFileSync(SEED_FILE, 'utf8')) as Record<string, any>[];
  cachedRows = seed.map((s) => ({
    id: uuidFor(s.slug),
    name: s.name,
    slug: s.slug,
    aliases: s.aliases ?? [],
    primary_muscle: null,
    secondary_muscles: [],
    equipment: null,
    movement: null,
    tracking_type: s.tracking_type,
    is_custom: false,
    created_by: null,
    is_public: true,
    is_deleted: false,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    movement_pattern: s.movement_pattern,
    primary_muscle_groups: s.primary_muscle_groups,
    secondary_muscle_groups: s.secondary_muscle_groups,
    equipment_needed: s.equipment_needed,
    level: s.level,
    mechanic: s.mechanic,
    laterality: s.laterality,
    load_increment_kg: s.load_increment_kg,
    load_increment_lb: s.load_increment_lb,
    base_weight_kg: s.base_weight_kg,
    substitution_group: s.substitution_group,
    contraindications: s.contraindications ?? [],
    default_rep_ranges: s.default_rep_ranges ?? null,
    is_core: s.is_core === true,
    sort_rank: s.sort_rank ?? 1000,
    media: null,
    instructions: s.content?.instructions ?? null,
    setup: s.content?.setup ?? null,
    cues: s.content?.cues ?? null,
    mistakes: s.content?.mistakes ?? null,
    safety: s.content?.safety ?? null,
    breathing: s.content?.breathing ?? null,
    variations: s.content?.variations ?? null,
    content_reviewed: s.content_reviewed === true,
    content_reviewed_at: null,
    content_version: 1,
    content_source: s.content_source ?? null,
  }));
  return cachedRows.map((r) => ({ ...r }));
}

let cachedCatalog: GlobalCatalog | null = null;
export function seedCatalog(): GlobalCatalog {
  if (!cachedCatalog) cachedCatalog = buildCatalog(seedExerciseRows().map(normalizeExerciseRow));
  return cachedCatalog;
}

export function bySlug(slug: string): ExerciseRow {
  const row = seedCatalog().bySlug.get(slug);
  if (!row) throw new Error(`fixture: no seed exercise ${slug}`);
  return row;
}

export function customExerciseRow(name: string, owner = USER): Record<string, any> {
  return {
    ...seedExerciseRows()[0],
    id: uuidFor(`custom:${owner}:${name}`),
    name,
    slug: null,
    aliases: [],
    tracking_type: 'weight_reps',
    is_custom: true,
    created_by: owner,
    is_public: false,
    movement_pattern: null,
    primary_muscle_groups: [],
    secondary_muscle_groups: [],
    equipment_needed: [],
    level: null,
    mechanic: null,
    laterality: null,
    substitution_group: null,
    contraindications: [],
    is_core: false,
    sort_rank: 1000,
    variations: null,
  };
}

export function profileRow(overrides: Partial<TrainingProfileRow> = {}): TrainingProfileRow {
  return {
    user_id: USER,
    goal: 'build_muscle',
    experience: 'intermediate',
    days_per_week: 3,
    schedule_mode: 'rotation',
    weekdays: [],
    session_minutes: 45,
    preferred_time: null,
    reminders_enabled: false,
    timezone: 'America/Los_Angeles',
    equipment_profiles: normalizeEquipmentProfiles(null),
    active_equipment_profile: 'gym',
    limitations: [],
    parq: null,
    clearance_acknowledged_at: null,
    completed_at: '2026-12-01T00:00:00Z',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

export function ctxFor(overrides: Partial<TrainingContext> = {}): TrainingContext {
  const profile = overrides.profile === undefined ? profileRow() : overrides.profile;
  return {
    userId: USER,
    profile,
    profileComplete: !!profile?.completed_at,
    unit: 'kg',
    timezone: 'America/Los_Angeles',
    equipment: normalizeEquipmentProfiles(null).find((p) => p.key === 'gym')!.equipment,
    limitations: [],
    experience: profile?.experience ?? null,
    needsClearance: false,
    ...overrides,
  };
}

/** FakeSupabase with the seed catalog + the 142 tables' unique keys. */
export function makeWorkoutsDb(opts: { profile?: TrainingProfileRow | null; unit?: 'kg' | 'lb' } = {}): FakeSupabase {
  const db = new FakeSupabase({
    exercises: { rows: seedExerciseRows(), uniqueKey: ['id'] },
    profiles: {
      rows: [{ id: USER, weight_unit_preference: opts.unit ?? 'kg', timezone: 'UTC', fitness_level: 'intermediate' }],
      uniqueKey: ['id'],
    },
    training_profiles: { rows: opts.profile ? [{ ...opts.profile }] : [], uniqueKey: ['user_id'] },
    workout_plans: { uniqueKey: ['id'] },
    plan_days: { uniqueKey: ['id'] },
    plan_exercises: { uniqueKey: ['id'] },
    exercise_logs: { uniqueKey: ['id'] },
    workout_exercises: { uniqueKey: ['id'] },
    exercise_sets: { uniqueKey: ['id'] },
    exercise_progress: { uniqueKey: ['user_id', 'exercise_id', 'rep_scheme'] },
    personal_records: { uniqueKey: ['id'] },
    feature_gates: {},
    remote_config_rules: {},
    remote_config_defaults: {},
  });
  return db;
}

/** A completed structured session with one exercise and the given working sets. */
export function seedSession(
  db: FakeSupabase,
  opts: {
    logId: string;
    date: string;
    exerciseSlug?: string;
    exerciseId?: string;
    sets: { reps: number; weight_kg: number | null; set_type?: string; pain_flag?: boolean; duration_seconds?: number | null }[];
    planId?: string | null;
    planDayId?: string | null;
    status?: string;
    userId?: string;
  }
) {
  const exerciseId = opts.exerciseId ?? bySlug(opts.exerciseSlug!).id;
  db.seed('exercise_logs', [
    {
      id: opts.logId,
      user_id: opts.userId ?? USER,
      exercise_type: 'strengthTraining',
      category: 'strength',
      duration_minutes: 40,
      exercise_date: opts.date,
      started_at: `${opts.date}T17:00:00Z`,
      created_at: `${opts.date}T17:00:00Z`,
      status: opts.status ?? 'completed',
      is_deleted: false,
      has_exercise_log: true,
      plan_id: opts.planId ?? null,
      plan_day_id: opts.planDayId ?? null,
      client_session_id: uuidFor(`client:${opts.logId}`),
      summary: null,
    },
  ]);
  const wexId = uuidFor(`wex:${opts.logId}:${exerciseId}`);
  db.seed('workout_exercises', [
    { id: wexId, exercise_log_id: opts.logId, exercise_id: exerciseId, position: 0, ended_reason: null },
  ]);
  db.seed(
    'exercise_sets',
    opts.sets.map((s, i) => ({
      id: uuidFor(`set:${opts.logId}:${exerciseId}:${i}`),
      workout_exercise_id: wexId,
      set_number: i + 1,
      set_type: s.set_type ?? 'normal',
      reps: s.reps,
      weight_kg: s.weight_kg,
      duration_seconds: s.duration_seconds ?? null,
      rpe: null,
      is_completed: true,
      completed_at: `${opts.date}T17:10:00Z`,
      pain_flag: s.pain_flag === true,
    }))
  );
  return { exerciseId, wexId };
}

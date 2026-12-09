import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));

import type { ExerciseProgressRow, ExerciseRow, PlanExerciseRow } from '../../types';
import { buildDayPrescriptions, resolveDayExercises, type LastSession } from '../today-service';

import { bySlug, ctxFor, seedCatalog, uuidFor } from './planning-fixtures';

const catalog = seedCatalog();

function pe(slug: string, position: number, o: Partial<PlanExerciseRow> = {}): PlanExerciseRow {
  return {
    id: uuidFor(`pe:${slug}:${position}`),
    plan_day_id: 'day-a',
    exercise_id: bySlug(slug).id,
    position,
    superset_group: null,
    target_sets: 3,
    rep_min: 8,
    rep_max: 12,
    target_seconds: null,
    target_rir: 2,
    rest_seconds: 90,
    progression_rule: 'double',
    is_main: false,
    set_type_defaults: null,
    notes: null,
    substituted_from_exercise_id: null,
    created_at: '',
    updated_at: '',
    ...o,
  };
}

/** Full Body A (§4.1) exactly as the §5.6 worked example. */
const fullBodyA: PlanExerciseRow[] = [
  pe('barbell-back-squat', 0, { rep_min: 6, rep_max: 8, rest_seconds: 150, is_main: true }),
  pe('barbell-bench-press', 1, { rep_min: 6, rep_max: 8, rest_seconds: 150, is_main: true }),
  pe('seated-cable-row', 2, { rep_min: 8, rep_max: 12, rest_seconds: 90 }),
  pe('dumbbell-lateral-raise', 3, { target_sets: 2, rep_min: 12, rep_max: 15, target_rir: 1, rest_seconds: 60 }),
  pe('plank', 4, { target_sets: 2, rep_min: null, rep_max: null, target_seconds: 30, rest_seconds: 60, progression_rule: 'duration' }),
];

const exercises = new Map<string, ExerciseRow>(catalog.rows.map((r) => [r.id, r]));

const opts = (o: Partial<Parameters<typeof buildDayPrescriptions>[1]> = {}) => ({
  unit: 'kg' as const,
  timezone: 'America/Los_Angeles',
  today: '2026-12-07',
  progressionAllowed: false,
  isDeloadWeek: false,
  minutes: null,
  ctx: ctxFor(),
  ...o,
});

const data = (o: { states?: ExerciseProgressRow[]; last?: Map<string, LastSession>; rows?: PlanExerciseRow[] } = {}) => ({
  catalog,
  planExercises: o.rows ?? fullBodyA,
  exercises,
  states: o.states ?? [],
  lastSessions: o.last ?? new Map(),
});

function state(slug: string, scheme: string, o: Partial<ExerciseProgressRow> = {}): ExerciseProgressRow {
  return {
    user_id: 'u',
    exercise_id: bySlug(slug).id,
    rep_scheme: scheme,
    mode: 'double',
    calibrated: true,
    working_weight_kg: 100,
    e1rm_kg: 120,
    rep_min: 6,
    rep_max: 8,
    next_target_reps: 7,
    next_target_seconds: null,
    best_total_reps_at_weight: null,
    stall_count: 0,
    linear_miss_count: 0,
    top_of_range_streak: 0,
    increment_kg_override: null,
    last_evaluated_log_id: null,
    last_performed_at: '2026-12-04T18:00:00Z',
    last_deload_at: null,
    last_decision: null,
    updated_at: '',
    ...o,
  };
}

describe('buildDayPrescriptions — estimate + shorten (§5.6 worked example)', () => {
  it('free, no history: Full Body A = 30 min, first-time weighted lifts calibrate (no number)', () => {
    const built = buildDayPrescriptions(data(), opts());
    expect(built.estimated_minutes).toBe(30);
    expect(built.shortened_to_minutes).toBeNull();
    const squat = built.exercises[0];
    expect(squat.load).toMatchObject({ mode: 'calibrate', weight_kg: null, display_weight: null, locked: false });
    expect(squat.sets.every((s) => s.target_weight_kg === null)).toBe(true);
    expect(built.exercises[4].load.mode).toBe('none');
    expect(built.exercises[4].sets.map((s) => s.target_seconds)).toEqual([30, 30]);
  });

  it('shorten to 20 → squat + bench, row / lateral raise / plank dropped (kept in the list)', () => {
    const built = buildDayPrescriptions(data(), opts({ minutes: 20 }));
    expect(built.estimated_minutes).toBe(20);
    expect(built.shortened_to_minutes).toBe(20);
    expect(built.exercises.map((e) => [e.exercise.slug, e.dropped, e.drop_reason ?? null])).toEqual([
      ['barbell-back-squat', false, null],
      ['barbell-bench-press', false, null],
      ['seated-cable-row', true, 'shortened'],
      ['dumbbell-lateral-raise', true, 'shortened'],
      ['plank', true, 'shortened'],
    ]);
  });

  it('shorten to a value that already fits changes nothing', () => {
    const built = buildDayPrescriptions(data(), opts({ minutes: 45 }));
    expect(built.shortened_to_minutes).toBeNull();
    expect(built.exercises.every((e) => !e.dropped)).toBe(true);
  });
});

describe('buildDayPrescriptions — loads (§6.7)', () => {
  const last = new Map<string, LastSession>([
    [
      bySlug('barbell-back-squat').id,
      {
        exercise_log_id: 'log-1',
        date: '2026-12-04',
        ended_reason: null,
        sets: [
          { id: 's1', set_number: 1, set_type: 'warmup', reps: 5, weight_kg: 40, duration_seconds: null, is_completed: true },
          { id: 's2', set_number: 2, set_type: 'normal', reps: 8, weight_kg: 100, duration_seconds: null, is_completed: true },
          { id: 's3', set_number: 3, set_type: 'normal', reps: 7, weight_kg: 100, duration_seconds: null, is_completed: true, pain_flag: true },
        ],
      },
    ],
  ]);

  it('free: last time\'s heaviest working weight, locked when an engine state exists, warm-ups from it', () => {
    const built = buildDayPrescriptions(
      data({ last, states: [state('barbell-back-squat', '6-8')] }),
      opts({ progressionAllowed: false })
    );
    const squat = built.exercises[0];
    expect(squat.load).toMatchObject({ mode: 'last_time', weight_kg: 100, display_weight: 100, locked: true });
    expect(squat.sets.filter((s) => s.set_type === 'warmup').map((s) => [s.target_weight_kg, s.target_reps])).toEqual([
      [40, 5],
      [60, 3],
      [80, 2],
    ]);
    expect(squat.last_time).toEqual({
      exercise_log_id: 'log-1',
      date: '2026-12-04',
      sets: [
        { set_type: 'warmup', reps: 5, weight_kg: 40, duration_seconds: null },
        { set_type: 'normal', reps: 8, weight_kg: 100, duration_seconds: null },
        { set_type: 'normal', reps: 7, weight_kg: 100, duration_seconds: null },
      ],
    });
    expect(squat.caution?.kind).toBe('pain_recent');
  });

  it('Pro: engine target from state with reason text; lb users get display weights', () => {
    const built = buildDayPrescriptions(
      data({ last, states: [state('barbell-back-squat', '6-8', { last_decision: { reason: 'increase', from_kg: 97.5, to_kg: 100, log_id: 'x', before: null } })] }),
      opts({ progressionAllowed: true })
    );
    const squat = built.exercises[0];
    expect(squat.load).toMatchObject({ mode: 'engine', weight_kg: 100, display_unit: 'kg', display_weight: 100, reason: 'increase', locked: false });
    expect(squat.sets.filter((s) => s.set_type === 'normal').map((s) => s.target_reps)).toEqual([7, 7, 7]);

    const lb = buildDayPrescriptions(data({ last, states: [state('barbell-back-squat', '6-8')] }), opts({ progressionAllowed: true, unit: 'lb' }));
    expect(lb.exercises[0].load.display_unit).toBe('lb');
    expect(lb.exercises[0].load.display_weight).toBe(220.5); // toDisplay = rN(kg / LB, 0.5) (§6.2)
  });

  it('Pro deload week: fewer sets, lighter, RIR ≥ 3', () => {
    const built = buildDayPrescriptions(
      data({ states: [state('barbell-back-squat', '6-8')] }),
      opts({ progressionAllowed: true, isDeloadWeek: true })
    );
    const squat = built.exercises[0];
    expect(squat.load.reason).toBe('planned_deload');
    expect(squat.load.weight_kg).toBe(90);
    expect(squat.target_sets).toBe(2);
    expect(squat.target_rir).toBe(3);
  });
});

describe('on-the-fly re-adaptation (§5.5)', () => {
  it('knee limitation: squat shown as a substitute with substituted_from; plan row untouched', () => {
    const ctx = ctxFor({ limitations: ['knee'] });
    const built = buildDayPrescriptions(data(), opts({ ctx }));
    const first = built.exercises[0];
    expect(first.plan_exercise_id).toBe(fullBodyA[0].id);
    if (first.dropped) {
      expect(first.drop_reason).toBe('no_equipment');
      expect(first.sets).toEqual([]);
    } else {
      expect(first.exercise.slug).not.toBe('barbell-back-squat');
      expect(first.substituted_from?.slug).toBe('barbell-back-squat');
      expect(first.substitution_reason).toBe('limitation');
    }
  });

  it('no equipment for anything similar → dropped with no_equipment, never prescribed', () => {
    const ctx = ctxFor({ equipment: ['bodyweight'], limitations: ['knee', 'lower_back', 'hip'] });
    const resolved = resolveDayExercises(fullBodyA, exercises, catalog, ctx);
    const built = buildDayPrescriptions(data(), opts({ ctx }));
    resolved.forEach((r, i) => {
      if (!r.target) {
        expect(built.exercises[i]).toMatchObject({ dropped: true, drop_reason: 'no_equipment', sets: [] });
      } else {
        expect(r.target.equipment_needed.every((e) => e === 'bodyweight')).toBe(true);
      }
    });
  });

  it('custom exercises (no taxonomy) are always kept', () => {
    const custom = { ...bySlug('plank'), id: 'custom-1', slug: null, is_custom: true, equipment_needed: [], contraindications: [] } as ExerciseRow;
    const map = new Map(exercises);
    map.set(custom.id, custom);
    const resolved = resolveDayExercises([pe('plank', 0, { exercise_id: custom.id })], map, catalog, ctxFor({ equipment: ['band'] }));
    expect(resolved[0].target?.id).toBe('custom-1');
  });
});

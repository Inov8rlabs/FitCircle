import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { adaptPlanFields, repSchemeKey } from '../../engine';
import { clientSessionIdSchema, sessionFinishSchema } from '../../schemas';
import { toEngineExercise } from '../progress-state-service';
import { WorkoutSessionService } from '../sessions-service';

import { DAY_A, EX, OTHER_USER, PE_BENCH, PLAN, USER, catalog, exercise, finishInput, makeDb, seedPlan, set, uid } from './sessions-fixtures';

let db: FakeSupabase;
const afterWorkoutCompleted = vi.fn();
const claimStreakForLog = vi.fn();
const isFeatureAllowed = vi.fn();

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: { isFeatureAllowed: (...a: unknown[]) => isFeatureAllowed(...a) },
}));
vi.mock('@/lib/services/exercise-service', () => ({
  ExerciseService: { estimateCalories: (_t: string, minutes: number, kg: number) => Math.round(5 * kg * (minutes / 60)) },
}));
vi.mock('../sessions-side-effects', () => ({
  afterWorkoutCompleted: (...a: unknown[]) => afterWorkoutCompleted(...a),
  claimStreakForLog: (...a: unknown[]) => claimStreakForLog(...a),
}));


const sb = () => db as never;
const TZ = 'America/Los_Angeles';
const CS = uid('8001');

beforeEach(() => {
  db = makeDb();
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  isFeatureAllowed.mockResolvedValue(false);
  claimStreakForLog.mockResolvedValue({ claimed: true, day: '2026-12-07' });
});

const logs = () => db.getRows('exercise_logs');

describe('start (PUT /sessions/{id})', () => {
  it('creates an in-progress log with no side effects, then updates the header on replay', async () => {
    const ex = exercise(EX.bench, [set(10, 60, { isCompleted: false, completedAt: null })]);
    const first = await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z', exercises: [ex] } as never, { timezone: TZ }, sb());
    expect(first.created).toBe(true);
    expect(first.session.status).toBe('in_progress');
    expect(first.session.exercises).toHaveLength(1);
    expect(first.session.exercises[0].sets[0].is_completed).toBe(false);
    expect(logs()[0]).toMatchObject({ status: 'in_progress', exercise_type: 'strengthTraining', category: 'strength', duration_minutes: 1, counts_as_checkin: false, exercise_date: '2026-12-07' });

    const again = await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z', shortenedToMinutes: 30 } as never, { timezone: TZ }, sb());
    expect(again.created).toBe(false);
    expect(again.session.shortened_to_minutes).toBe(30);
    expect(logs()).toHaveLength(1);
    expect(afterWorkoutCompleted).not.toHaveBeenCalled();
  });

  it('409 ACTIVE_SESSION_EXISTS carries the other in-progress session', async () => {
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    await expect(
      WorkoutSessionService.start(USER, uid('8002'), { mode: 'freestyle', startedAt: '2026-12-07T19:00:00Z' } as never, { timezone: TZ }, sb())
    ).rejects.toMatchObject({ status: 409, code: 'ACTIVE_SESSION_EXISTS', data: { session: { client_session_id: CS } } });
  });

  it('a plan day of another user is dropped, never trusted', async () => {
    seedPlan(db, { user_id: OTHER_USER });
    const { session } = await WorkoutSessionService.start(USER, CS, { mode: 'plan', planDayId: DAY_A, startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    expect(session.plan_day_id).toBeNull();
    expect(session.plan_id).toBeNull();
  });
});

describe('incremental sync (PUT /sessions/{id}/exercises)', () => {
  it('404 SESSION_NOT_FOUND before the start arrived', async () => {
    await expect(WorkoutSessionService.syncExercises(USER, CS, { exercises: [], deletedExerciseIds: [], deletedSetIds: [] }, sb())).rejects.toMatchObject({
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('upserts by client id (last write wins) and deletes', async () => {
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    const s1 = set(8, 60);
    const ex = exercise(EX.bench, [s1]);
    await WorkoutSessionService.syncExercises(USER, CS, { exercises: [ex], deletedExerciseIds: [], deletedSetIds: [] }, sb());
    const updated = { ...ex, sets: [{ ...s1, reps: 9 }] };
    const session = await WorkoutSessionService.syncExercises(USER, CS, { exercises: [updated], deletedExerciseIds: [], deletedSetIds: [] }, sb());
    expect(session.exercises[0].sets).toHaveLength(1);
    expect(session.exercises[0].sets[0].reps).toBe(9);

    const after = await WorkoutSessionService.syncExercises(USER, CS, { exercises: [], deletedExerciseIds: [], deletedSetIds: [s1.id] }, sb());
    expect(after.exercises[0].sets).toHaveLength(0);
    const gone = await WorkoutSessionService.syncExercises(USER, CS, { exercises: [], deletedExerciseIds: [ex.id], deletedSetIds: [] }, sb());
    expect(gone.exercises).toHaveLength(0);
  });

  it('409 ID_CONFLICT when an id belongs to another session', async () => {
    db.seed('exercise_logs', [{ id: uid('7777'), user_id: OTHER_USER, status: 'completed', is_deleted: false }]);
    const foreign = exercise(EX.bench, [set(5, 50)]);
    db.seed('workout_exercises', [{ id: foreign.id, exercise_log_id: uid('7777'), exercise_id: EX.bench, position: 0 }]);
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    await expect(WorkoutSessionService.syncExercises(USER, CS, { exercises: [foreign], deletedExerciseIds: [], deletedSetIds: [] }, sb())).rejects.toMatchObject({
      status: 409,
      code: 'ID_CONFLICT',
      details: { ids: [foreign.id] },
    });
  });

  it('rejects an exercise the user cannot see (another user\'s custom)', async () => {
    db.seed('exercises', [{ id: uid('199'), name: 'Secret', is_custom: true, is_public: false, created_by: OTHER_USER, is_deleted: false, tracking_type: 'weight_reps' }]);
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    await expect(
      WorkoutSessionService.syncExercises(USER, CS, { exercises: [exercise(uid('199'), [])], deletedExerciseIds: [], deletedSetIds: [] }, sb())
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });
});

describe('finish (POST /sessions/{id}/finish)', () => {
  it('offline finish without a start: creates the row, reconciles, summarises, runs side effects once', async () => {
    const warm = set(5, 40, { setType: 'warmup' });
    const bench = exercise(EX.bench, [warm, set(10, 60), set(9, 60), set(8, 60), set(8, 60, { isCompleted: false, completedAt: null })]);
    const r = await WorkoutSessionService.finish(USER, CS, finishInput([bench]), { timezone: TZ, claim: { inAppCelebration: false } }, sb());

    expect(r.replayed).toBe(false);
    expect(r.session.status).toBe('completed');
    expect(r.summary).toMatchObject({
      version: 1,
      duration_minutes: 48,
      active_seconds: 2880,
      sets_completed: 4,
      working_sets: 3,
      planned_sets: 4,
      volume_kg: 1620,
      exercises_completed: 1,
      perceived_effort: 3,
      prs: [], // first-ever data = baselines, never celebrated
      compare: null,
      auto_closed: false,
    });
    expect(r.summary!.muscles).toEqual([
      { muscle: 'chest', hard_sets: 3 },
      { muscle: 'front_delts', hard_sets: 1.5 },
      { muscle: 'triceps', hard_sets: 1.5 },
    ]);
    // Incomplete sets are not stored.
    expect(db.getRows('exercise_sets')).toHaveLength(4);
    const log = logs()[0];
    expect(log).toMatchObject({
      status: 'completed',
      is_deleted: false,
      duration_minutes: 48,
      counts_as_checkin: true,
      effort_level: 6,
      body_areas: ['chest', 'shoulders', 'arms'],
      calories_burned: 320,
      exercise_count: 1,
      total_sets: 4,
      has_exercise_log: true,
    });
    // Baseline PR rows exist (previous_value null).
    const prs = db.getRows('personal_records');
    expect(prs.map((p) => p.kind).sort()).toEqual(['e1rm', 'reps_at_weight', 'volume', 'weight']);
    expect(prs.every((p) => p.previous_value === null)).toBe(true);
    expect(afterWorkoutCompleted).toHaveBeenCalledTimes(1);
    expect(claimStreakForLog).toHaveBeenCalledTimes(1);
    expect(r.streak).toEqual({ claimed: true, day: '2026-12-07' });
  });

  it('a finished session replays the stored result with no side effects', async () => {
    const bench = exercise(EX.bench, [set(10, 60)]);
    const first = await WorkoutSessionService.finish(USER, CS, finishInput([bench]), { timezone: TZ }, sb());
    const again = await WorkoutSessionService.finish(USER, CS, finishInput([bench]), { timezone: TZ }, sb());
    expect(again.replayed).toBe(true);
    expect(again.summary).toEqual(first.summary);
    expect(afterWorkoutCompleted).toHaveBeenCalledTimes(1);
    expect(again.streak).toBeNull();
  });

  it('second session: PR vs history (legacy shape too) and compare to the last same plan day', async () => {
    seedPlan(db);
    const s1 = exercise(EX.bench, [set(8, 70), set(8, 70)], { planExerciseId: PE_BENCH });
    await WorkoutSessionService.finish(USER, uid('8101'), finishInput([s1], { mode: 'plan', planDayId: DAY_A, startedAt: '2026-12-03T18:00:00Z', endedAt: '2026-12-03T18:40:00Z' }), { timezone: TZ }, sb());
    const s2 = exercise(EX.bench, [set(6, 75), set(6, 72.5)], { planExerciseId: PE_BENCH });
    const r = await WorkoutSessionService.finish(USER, uid('8102'), finishInput([s2], { mode: 'plan', planDayId: DAY_A }), { timezone: TZ }, sb());

    const kinds = r.summary!.prs.map((p) => p.kind).sort();
    // 6 reps at 75 kg: nothing was ever done at ≥ 75 → reps_at_weight with previous 0 (§17 deviation 7).
    expect(kinds).toEqual(['e1rm', 'reps_at_weight', 'weight']);
    const weight = r.summary!.prs.find((p) => p.kind === 'weight')!;
    expect(weight).toMatchObject({ value: 75, previous_value: 70, exercise: { name: 'Barbell Bench Press' } });
    expect(r.new_personal_records).toContainEqual({ type: 'heaviest_weight', exercise_type: 'Barbell Bench Press', value: 75, previous_value: 70, unit: 'kg' });
    expect(r.summary!.compare).toMatchObject({ previous_date: '2026-12-03', same_day: true, sets_delta: 0, volume_delta_kg: 885 - 1120 });
    expect(r.summary!.day_name).toBe('Push');
  });

  it('plan-linked exercises update exercise_progress and advance the rotation', async () => {
    seedPlan(db, { today_override: { date: '2026-12-07', plan_day_id: DAY_A } });
    const bench = exercise(EX.bench, [set(12, 60), set(12, 60), set(12, 60)], { planExerciseId: PE_BENCH, effort: 'solid' });
    await WorkoutSessionService.finish(USER, CS, finishInput([bench], { mode: 'plan', planDayId: DAY_A }), { timezone: TZ }, sb());

    const state = db.getRows('exercise_progress');
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({ user_id: USER, exercise_id: EX.bench, rep_scheme: '8-12', mode: 'double' });
    const plan = db.getRows('workout_plans').find((p) => p.id === PLAN)!;
    expect(plan.rotation_index).toBe(1);
    expect(plan.today_override).toBeNull();
  });

  it('zero completed working sets → discarded (abandoned + hidden), no side effects', async () => {
    const r = await WorkoutSessionService.finish(USER, CS, finishInput([exercise(EX.bench, [set(5, 40, { setType: 'warmup' })])]), { timezone: TZ }, sb());
    expect(r.discarded).toBe(true);
    expect(r.summary).toBeNull();
    expect(logs()[0]).toMatchObject({ status: 'abandoned', is_deleted: true });
    expect(afterWorkoutCompleted).not.toHaveBeenCalled();
  });

  it('late finish after an auto-close re-runs 2–8, keeps side effects single and clears auto_closed', async () => {
    const s = set(10, 60, { completedAt: '2026-12-07T18:05:00Z' });
    const bench = exercise(EX.bench, [s, set(10, 60, { isCompleted: false, completedAt: null })]);
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z', exercises: [bench] } as never, { timezone: TZ }, sb());
    logs()[0].last_activity_at = '2026-12-07T18:05:00Z';

    const closed = await WorkoutSessionService.autoCloseStale({ now: new Date('2026-12-07T23:00:00Z') }, sb());
    expect(closed).toMatchObject({ scanned: 1, finished: 1, abandoned: 0 });
    expect(logs()[0].summary).toMatchObject({ auto_closed: true, working_sets: 1, planned_sets: 2 });
    expect(logs()[0].ended_at).toBe('2026-12-07T18:05:00Z');
    expect(afterWorkoutCompleted).toHaveBeenCalledTimes(1);

    const late = await WorkoutSessionService.finish(USER, CS, finishInput([{ ...bench, sets: [s, set(9, 60)] }]), { timezone: TZ }, sb());
    expect(late.replayed).toBe(false);
    expect(late.summary).toMatchObject({ auto_closed: false, working_sets: 2 });
    expect(afterWorkoutCompleted).toHaveBeenCalledTimes(1);
    // PR rows for the log were recomputed, not duplicated.
    const kinds = db.getRows('personal_records').map((p) => p.kind).sort();
    expect(kinds).toEqual(['e1rm', 'reps_at_weight', 'volume', 'weight']);
  });

  it('auto-close abandons a stale session without completed working sets', async () => {
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    logs()[0].last_activity_at = '2026-12-07T18:00:00Z';
    const r = await WorkoutSessionService.autoCloseStale({ now: new Date('2026-12-07T23:00:00Z') }, sb());
    expect(r).toMatchObject({ scanned: 1, finished: 0, abandoned: 1 });
    expect(logs()[0]).toMatchObject({ status: 'abandoned', is_deleted: true });
  });
});

describe('abandon / active / detail / health-link', () => {
  it('abandon is idempotent and 409s a finished session', async () => {
    expect(await WorkoutSessionService.abandon(USER, CS, sb())).toEqual({ abandoned: true });
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    expect(await WorkoutSessionService.active(USER, sb())).toMatchObject({ client_session_id: CS });
    await WorkoutSessionService.abandon(USER, CS, sb());
    await WorkoutSessionService.abandon(USER, CS, sb());
    expect(logs()[0]).toMatchObject({ status: 'abandoned', is_deleted: true });
    expect(await WorkoutSessionService.active(USER, sb())).toBeNull();

    await WorkoutSessionService.finish(USER, uid('8003'), finishInput([exercise(EX.bench, [set(10, 60)])]), { timezone: TZ }, sb());
    await expect(WorkoutSessionService.abandon(USER, uid('8003'), sb())).rejects.toMatchObject({ status: 409, code: 'SESSION_CLOSED' });
  });

  it('detail accepts the log id or the client session id; legacy logs get a summary on read', async () => {
    const r = await WorkoutSessionService.finish(USER, CS, finishInput([exercise(EX.bench, [set(10, 60)])]), { timezone: TZ }, sb());
    expect((await WorkoutSessionService.detail(USER, r.session.id, sb())).summary).toEqual(r.summary);
    expect((await WorkoutSessionService.detail(USER, CS, sb())).session.id).toBe(r.session.id);
    await expect(WorkoutSessionService.detail(OTHER_USER, CS, sb())).rejects.toMatchObject({ status: 404 });

    // A legacy structured log (POST /exercises): no client id, no stored summary.
    const legacyId = uid('7001');
    db.seed('exercise_logs', [{ id: legacyId, user_id: USER, status: 'completed', is_deleted: false, exercise_date: '2026-12-01', duration_minutes: 30, has_exercise_log: true, summary: null }]);
    db.seed('workout_exercises', [{ id: uid('7002'), exercise_log_id: legacyId, exercise_id: EX.squat, position: 0 }]);
    db.seed('exercise_sets', [{ id: uid('7003'), workout_exercise_id: uid('7002'), set_number: 1, set_type: 'normal', reps: 5, weight_kg: 100, is_completed: true }]);
    const legacy = await WorkoutSessionService.detail(USER, legacyId, sb());
    expect(legacy.summary).toMatchObject({ working_sets: 1, volume_kg: 500, active_seconds: null });
    expect(logs().find((l) => l.id === legacyId)!.summary).toBeNull(); // never stored
  });

  it('health-link stamps the external id; 409 ALREADY_LINKED for another row', async () => {
    await WorkoutSessionService.finish(USER, CS, finishInput([exercise(EX.bench, [set(10, 60)])]), { timezone: TZ }, sb());
    expect(await WorkoutSessionService.healthLink(USER, CS, { platform: 'health_connect', externalId: 'hc-1' }, sb())).toEqual({ linked: true });
    expect(logs()[0]).toMatchObject({ healthkit_workout_id: 'hc-1', source_platform: 'health_connect', source: 'manual' });
    db.seed('exercise_logs', [{ id: uid('7101'), user_id: USER, status: 'completed', is_deleted: false, healthkit_workout_id: 'hk-x' }]);
    await expect(WorkoutSessionService.healthLink(USER, CS, { platform: 'healthkit', externalId: 'hk-x' }, sb())).rejects.toMatchObject({
      status: 409,
      code: 'ALREADY_LINKED',
    });
  });
});

describe('review fixes 2026-12-08', () => {
  it('deletedExerciseIds of ANOTHER user\'s log never touch their rows (no IDOR)', async () => {
    const victimLog = uid('7701');
    const victimWe = uid('7702');
    db.seed('exercise_logs', [{ id: victimLog, user_id: OTHER_USER, status: 'completed', is_deleted: false }]);
    db.seed('workout_exercises', [{ id: victimWe, exercise_log_id: victimLog, exercise_id: EX.bench, position: 0 }]);
    db.seed('exercise_sets', [{ id: uid('7703'), workout_exercise_id: victimWe, set_number: 1, reps: 5, weight_kg: 100, set_type: 'normal', is_completed: true }]);
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' } as never, { timezone: TZ }, sb());
    await WorkoutSessionService.syncExercises(USER, CS, { exercises: [], deletedExerciseIds: [victimWe], deletedSetIds: [] }, sb());
    expect(db.getRows('workout_exercises').map((r) => r.id)).toContain(victimWe);
    expect(db.getRows('exercise_sets').filter((s) => s.workout_exercise_id === victimWe)).toHaveLength(1);
  });

  it('uppercase client ids are normalized by the schema; the finished workout keeps its sets', async () => {
    const bench = exercise(EX.bench, [set(10, 60), set(10, 60)]);
    const upper = {
      ...finishInput([{ ...bench, id: bench.id.toUpperCase(), exerciseId: bench.exerciseId!.toUpperCase(), sets: bench.sets.map((s) => ({ ...s, id: s.id.toUpperCase() })) }]),
    };
    const parsed = sessionFinishSchema.parse(JSON.parse(JSON.stringify(upper)));
    const csId = clientSessionIdSchema.parse(CS.toUpperCase());
    expect(csId).toBe(CS);
    const r = await WorkoutSessionService.finish(USER, csId, parsed as never, { timezone: TZ }, sb());
    expect(r.discarded).toBeUndefined();
    expect(r.summary?.working_sets).toBe(2);
    expect(db.getRows('exercise_sets')).toHaveLength(2);
    expect(db.getRows('workout_exercises')[0].id).toBe(bench.id);
  });

  it('concurrent finishes of one session: single winner, side effects once, both get the summary', async () => {
    WorkoutSessionService.finishWait = { attempts: 200, intervalMs: 2 };
    try {
      const bench = exercise(EX.bench, [set(10, 60), set(9, 60)]);
      await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z', exercises: [bench] } as never, { timezone: TZ }, sb());
      const [a, b] = await Promise.all([
        WorkoutSessionService.finish(USER, CS, finishInput([bench]), { timezone: TZ }, sb()),
        WorkoutSessionService.finish(USER, CS, finishInput([bench]), { timezone: TZ }, sb()),
      ]);
      expect(afterWorkoutCompleted).toHaveBeenCalledTimes(1);
      expect(claimStreakForLog).toHaveBeenCalledTimes(1);
      expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
      expect(a.summary).toEqual(b.summary);
      expect(a.summary?.version).toBe(1);
    } finally {
      WorkoutSessionService.finishWait = { attempts: 8, intervalMs: 500 };
    }
  });

  it('a retry while another request holds a fresh finish claim never replays a half-built summary', async () => {
    WorkoutSessionService.finishWait = { attempts: 1, intervalMs: 1 };
    try {
      db.seed('exercise_logs', [
        {
          id: uid('7801'),
          user_id: USER,
          client_session_id: CS,
          status: 'completed',
          is_deleted: false,
          summary: { pending: true, finishing_at: new Date().toISOString(), shortened_to_minutes: null },
          exercise_date: '2026-12-07',
          started_at: '2026-12-07T18:00:00Z',
          created_at: '2026-12-07T18:00:00Z',
        },
      ]);
      await expect(WorkoutSessionService.finish(USER, CS, finishInput([exercise(EX.bench, [set(10, 60)])]), { timezone: TZ }, sb())).rejects.toMatchObject({
        status: 503,
        code: 'FINISH_IN_PROGRESS',
      });
      expect(afterWorkoutCompleted).not.toHaveBeenCalled();
    } finally {
      WorkoutSessionService.finishWait = { attempts: 8, intervalMs: 500 };
    }
  });

  it('a stale claim (crashed winner) answers on read instead of waiting', async () => {
    db.seed('exercise_logs', [
      {
        id: uid('7811'),
        user_id: USER,
        client_session_id: CS,
        status: 'completed',
        is_deleted: false,
        summary: { pending: true, finishing_at: '2026-12-07T18:00:00.000Z' },
        exercise_date: '2026-12-07',
        started_at: '2026-12-07T18:00:00Z',
        created_at: '2026-12-07T18:00:00Z',
      },
    ]);
    const r = await WorkoutSessionService.finish(USER, CS, finishInput([]), { timezone: TZ }, sb());
    expect(r.replayed).toBe(true);
  });

  it('a substitute performed for a plan exercise progresses under the plan fields Today uses (§5.5)', async () => {
    seedPlan(db);
    // Push-up for the barbell bench row: Today prescribes `reps` 8–14 (adaptPlanFields).
    const pushups = exercise(EX.pushup, [set(14, null), set(14, null), set(14, null)], { planExerciseId: PE_BENCH, swappedFromExerciseId: EX.bench });
    await WorkoutSessionService.finish(USER, CS, finishInput([pushups], { mode: 'plan', planDayId: DAY_A }), { timezone: TZ }, sb());
    const pe = db.getRows('plan_exercises').find((r) => r.id === PE_BENCH)!;
    const fields = adaptPlanFields(
      { target_sets: pe.target_sets, rep_min: pe.rep_min, rep_max: pe.rep_max, target_seconds: pe.target_seconds, progression_rule: pe.progression_rule },
      toEngineExercise(catalog().find((e) => e.id === EX.bench) as never),
      toEngineExercise(catalog().find((e) => e.id === EX.pushup) as never)
    );
    const todayKey = repSchemeKey(fields.progression_rule, fields.rep_min, fields.rep_max);
    expect(todayKey).toBe('reps:8-14');
    const state = db.getRows('exercise_progress');
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({ exercise_id: EX.pushup, rep_scheme: todayKey, mode: 'reps' });
  });

  it('an assisted substitute is judged as assisted, never as a double-progression load', async () => {
    seedPlan(db);
    const assisted = uid('107');
    db.seed('exercises', [
      {
        ...catalog().find((e) => e.id === EX.pushup)!,
        id: assisted,
        slug: 'assisted-dip',
        name: 'Assisted Dip',
        tracking_type: 'assisted',
        equipment_needed: ['machine'],
        load_increment_kg: 2.5,
        load_increment_lb: 5,
        variations: null,
      },
    ]);
    const dips = exercise(assisted, [set(12, 20), set(12, 20), set(12, 20)], { planExerciseId: PE_BENCH });
    await WorkoutSessionService.finish(USER, CS, finishInput([dips], { mode: 'plan', planDayId: DAY_A }), { timezone: TZ }, sb());
    const state = db.getRows('exercise_progress').find((r) => r.exercise_id === assisted);
    expect(state).toMatchObject({ rep_scheme: '8-12', mode: 'assisted' });
    // Assistance is never volume.
    expect(logs()[0].total_volume_kg).toBe(0);
  });
});

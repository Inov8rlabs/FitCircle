import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { WorkoutRecapService, consistencyWeeks, defaultRecapWeek, RECAP_TEMPLATE_NOTE } from '../recap-service';
import { WorkoutRecoveryService } from '../recovery-service';
import { WorkoutVolumeService, resolveWeek } from '../volume-service';

import { DAY_A, DAY_B, EX, PLAN, USER, makeDb, seedPlan, uid } from './sessions-fixtures';

let db: FakeSupabase;
const isFeatureAllowed = vi.fn();
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: { isFeatureAllowed: (...a: unknown[]) => isFeatureAllowed(...a) },
}));

const sb = () => db as never;

function seedLog(n: number, date: string, exerciseId: string, sets: Array<[number, number]>, extra: Record<string, unknown> = {}) {
  const logId = uid(3000 + n);
  const weId = uid(4000 + n);
  db.seed('exercise_logs', [{ id: logId, user_id: USER, status: 'completed', is_deleted: false, has_exercise_log: true, exercise_date: date, started_at: `${date}T18:00:00Z`, ended_at: `${date}T19:00:00Z`, duration_minutes: 60, category: 'strength', exercise_type: 'strengthTraining', ...extra }]);
  db.seed('workout_exercises', [{ id: weId, exercise_log_id: logId, exercise_id: exerciseId, position: 0 }]);
  db.seed('exercise_sets', sets.map(([reps, kg], i) => ({ id: uid(5000 + n * 10 + i), workout_exercise_id: weId, set_number: i + 1, set_type: 'normal', reps, weight_kg: kg, is_completed: true, completed_at: `${date}T18:30:00Z` })));
  return logId;
}

beforeEach(() => {
  db = makeDb();
  vi.clearAllMocks();
  isFeatureAllowed.mockResolvedValue(false);
});

describe('weekly recap', () => {
  it('default week: last complete week; Sunday from 17:00 local = the current week', () => {
    expect(defaultRecapWeek(new Date('2026-12-09T12:00:00Z'), 'UTC')).toBe('2026-11-30');
    expect(defaultRecapWeek(new Date('2026-12-13T16:59:00Z'), 'UTC')).toBe('2026-11-30');
    expect(defaultRecapWeek(new Date('2026-12-13T17:00:00Z'), 'UTC')).toBe('2026-12-07');
  });

  it('consistency = consecutive Monday-weeks with a session, ending with the week', () => {
    expect(consistencyWeeks(['2026-12-08', '2026-12-01', '2026-11-24', '2026-11-10'], '2026-12-07')).toBe(3);
    expect(consistencyWeeks([], '2026-12-07')).toBe(0);
  });

  it('free: basics + template note; Pro blocks locked without numbers', async () => {
    seedPlan(db);
    db.seed('training_profiles', [{ user_id: USER, days_per_week: 3, experience: 'beginner' }]);
    seedLog(1, '2026-11-24', EX.bench, [[8, 60]]);
    const a = seedLog(2, '2026-12-01', EX.bench, [[8, 70], [8, 70], [8, 70]]);
    seedLog(3, '2026-12-03', EX.squat, [[5, 100], [5, 100], [5, 100]]);
    db.seed('personal_records', [{ user_id: USER, exercise_id: EX.bench, kind: 'weight', value: 70, previous_value: 60, exercise_log_id: a, achieved_at: '2026-12-01T19:00:00Z' }]);
    const recap = await WorkoutRecapService.weekly(USER, '2026-11-30', 'UTC', { now: new Date('2026-12-09T12:00:00Z') }, sb());
    expect(recap).toMatchObject({
      week_of: '2026-11-30',
      sessions_done: 2,
      sessions_planned: 3,
      consistency_weeks: 2,
      volume: null,
      e1rm_trends: null,
      proposals: [],
      fitzy_note: { text: RECAP_TEMPLATE_NOTE, source: 'template' },
      locked: { volume: true, e1rm_trends: true, proposals: true, fitzy_note: true },
    });
    expect(recap.prs).toEqual([{ exercise: expect.objectContaining({ name: 'Barbell Bench Press' }), kind: 'weight', value: 70 }]);
    expect(recap.highlights).toEqual([{ kind: 'pr', exercise: expect.objectContaining({ id: EX.bench }), text: 'New best on Barbell Bench Press.' }]);
    // Complete week → cached without proposals.
    const cached = db.getRows('workout_weekly_recaps');
    expect(cached).toHaveLength(1);
    expect(cached[0].payload.proposals).toBeUndefined();
  });

  it('Pro: volume vs band, e1RM trends, ready_to_increase, pending proposals', async () => {
    isFeatureAllowed.mockResolvedValue(true);
    seedPlan(db);
    db.seed('training_profiles', [{ user_id: USER, days_per_week: 2, experience: 'beginner' }]);
    seedLog(1, '2026-11-24', EX.bench, [[8, 60]]); // e1rm 76
    const a = seedLog(2, '2026-12-01', EX.bench, [[8, 70], [8, 70], [8, 70]]); // e1rm 88.67
    db.seed('exercise_progress', [{ user_id: USER, exercise_id: EX.bench, rep_scheme: '8-12', last_evaluated_log_id: a, last_decision: { reason: 'increase' }, last_deload_at: null }]);
    db.seed('fitzy_training_proposals', [
      { id: uid('9501'), user_id: USER, plan_id: PLAN, kind: 'add_sets', source: 'weekly_recap', title: 'Add 2 sets', rationale: null, diff: { ops: [{ op: 'add_sets', plan_exercise_id: uid('521'), delta: 2 }], base_plan_version: 1 }, status: 'pending', week_of: '2026-11-30', expires_at: '2026-12-14T00:00:00Z', created_at: '2026-12-06T17:00:00Z' },
    ]);
    const recap = await WorkoutRecapService.weekly(USER, '2026-11-30', 'UTC', { now: new Date('2026-12-02T12:00:00Z') }, sb());
    expect(recap.volume!.band).toEqual({ min: 8, max: 12 });
    expect(recap.volume!.muscles.find((m) => m.muscle === 'chest')).toEqual({ muscle: 'chest', hard_sets: 3, status: 'under' });
    expect(recap.e1rm_trends).toEqual([{ exercise: expect.objectContaining({ id: EX.bench }), start_kg: 76, end_kg: 88.67 }]);
    expect(recap.highlights).toContainEqual({ kind: 'ready_to_increase', exercise: expect.objectContaining({ id: EX.bench }), text: 'Barbell Bench Press is ready to go up next session.' });
    expect(recap.proposals).toEqual([expect.objectContaining({ id: uid('9501'), ops: [{ op: 'add_sets', plan_exercise_id: uid('521'), delta: 2 }], preview: null })]);
    expect(recap.locked).toEqual({ volume: false, e1rm_trends: false, proposals: false, fitzy_note: false });
    expect(db.getRows('workout_weekly_recaps')).toHaveLength(0); // week still running
  });
});

describe('muscle volume', () => {
  it('free → 403 PREMIUM_REQUIRED with the workout_analytics paywall', async () => {
    await expect(WorkoutVolumeService.weekly(USER, undefined, 'UTC', sb())).rejects.toMatchObject({
      status: 403,
      code: 'PREMIUM_REQUIRED',
      paywall: { trigger: 'workout_analytics', headline: "See every muscle's weekly work", cta: 'Unlock Fitzy Pro' },
    });
  });

  it('§6.9 vector + planned weekly volume (rotation scaled by days_per_week / day_count)', async () => {
    isFeatureAllowed.mockResolvedValue(true);
    seedPlan(db);
    db.seed('training_profiles', [{ user_id: USER, days_per_week: 4, experience: 'intermediate' }]);
    seedLog(1, '2026-12-08', EX.bench, [[8, 60], [8, 60], [8, 60]]);
    const res = await WorkoutVolumeService.weekly(USER, '2026-12-07', 'UTC', sb());
    expect(res.band).toEqual({ experience: 'intermediate', min: 10, max: 16 });
    expect(res.muscles).toHaveLength(19);
    expect(res.muscles.find((m) => m.muscle === 'chest')).toEqual({ muscle: 'chest', hard_sets: 3, planned_sets: 6, status: 'under' });
    expect(res.muscles.find((m) => m.muscle === 'triceps')).toEqual({ muscle: 'triceps', hard_sets: 1.5, planned_sets: 3, status: 'under' });
    expect(res.muscles.find((m) => m.muscle === 'quads')).toEqual({ muscle: 'quads', hard_sets: 0, planned_sets: 6, status: 'under' });
  });

  it('week must be a Monday', () => {
    expect(() => resolveWeek('2026-12-08', 'UTC')).toThrow(/Monday/);
    expect(resolveWeek(undefined, 'UTC', new Date('2026-12-09T12:00:00Z'))).toBe('2026-12-07');
  });
});

describe('recovery v1-lite', () => {
  it('free → 403 with the workout_recovery paywall', async () => {
    await expect(WorkoutRecoveryService.current(USER, 'UTC', {}, sb())).rejects.toMatchObject({ status: 403, paywall: { trigger: 'workout_recovery' } });
  });

  it('§6.10 vector: 4 hard squat sets 24 h ago → quads 44 recovering, glutes 22 fresh; suggests another day when fatigued', async () => {
    isFeatureAllowed.mockResolvedValue(true);
    seedPlan(db, { rotation_index: 1 }); // today = Legs (squat)
    const logId = seedLog(1, '2026-12-08', EX.squat, [[5, 100], [5, 100], [5, 100], [5, 100]]);
    for (const s of db.getRows('exercise_sets')) s.completed_at = '2026-12-08T12:00:00Z';
    void logId;
    const now = new Date('2026-12-09T12:00:00Z');
    const res = await WorkoutRecoveryService.current(USER, 'UTC', { now }, sb());
    expect(res.muscles.find((m) => m.muscle === 'quads')).toEqual({ muscle: 'quads', score: 44, state: 'recovering' });
    expect(res.muscles.find((m) => m.muscle === 'glutes')).toEqual({ muscle: 'glutes', score: 22, state: 'fresh' });
    expect(res.suggested_day).toBeNull();

    // 7 more sets → quads fatigued → suggest Push.
    seedLog(2, '2026-12-09', EX.squat, Array.from({ length: 7 }, () => [5, 100] as [number, number]));
    for (const s of db.getRows('exercise_sets')) if (!s.completed_at?.startsWith('2026-12-08')) s.completed_at = '2026-12-09T11:00:00Z';
    const tired = await WorkoutRecoveryService.current(USER, 'UTC', { now }, sb());
    expect(tired.muscles.find((m) => m.muscle === 'quads')!.state).toBe('fatigued');
    expect(tired.suggested_day).toEqual({ day_id: DAY_A, day_name: 'Push' });
    expect(DAY_B).toBeTruthy();
  });
});

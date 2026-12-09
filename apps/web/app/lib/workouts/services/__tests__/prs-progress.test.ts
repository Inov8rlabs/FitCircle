import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { WorkoutProgressService, progressPoints } from '../progress-service';
import { PersonalRecordService, buildChainRows } from '../prs-service';

import { EX, USER, makeDb, uid } from './sessions-fixtures';

let db: FakeSupabase;
const isFeatureAllowed = vi.fn();
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: { isFeatureAllowed: (...a: unknown[]) => isFeatureAllowed(...a) },
}));

const sb = () => db as never;

/** A completed structured log with one exercise and its (reps, kg) working sets. */
function seedLog(n: number, date: string, exerciseId: string, sets: Array<[number, number]>) {
  const logId = uid(3000 + n);
  const weId = uid(4000 + n);
  db.seed('exercise_logs', [{ id: logId, user_id: USER, status: 'completed', is_deleted: false, has_exercise_log: true, exercise_date: date, started_at: `${date}T18:00:00Z`, ended_at: `${date}T19:00:00Z`, created_at: `${date}T19:00:00Z`, duration_minutes: 60 }]);
  db.seed('workout_exercises', [{ id: weId, exercise_log_id: logId, exercise_id: exerciseId, position: 0 }]);
  db.seed(
    'exercise_sets',
    sets.map(([reps, kg], i) => ({ id: uid(5000 + n * 10 + i), workout_exercise_id: weId, set_number: i + 1, set_type: 'normal', reps, weight_kg: kg, is_completed: true, completed_at: null }))
  );
  return logId;
}

beforeEach(() => {
  db = makeDb();
  vi.clearAllMocks();
  isFeatureAllowed.mockResolvedValue(false);
});

describe('PersonalRecordService', () => {
  it('§7.1-style vector: history 72.5×2 (e1rm 77.33, weight 72.5); today 70×4 → e1rm 79.33 beats, weight does not', async () => {
    const first = seedLog(1, '2026-11-20', EX.bench, [[2, 72.5]]); // e1rm 77.33, weight 72.5
    const today = seedLog(2, '2026-12-07', EX.bench, [[4, 70]]); // e1rm 79.33
    void first;
    const prs = await PersonalRecordService.recordForLog(USER, today, { supabase: sb(), timezone: 'UTC' });
    const e1rm = prs.find((p) => p.kind === 'e1rm')!;
    expect(e1rm).toMatchObject({ value: 79.33, previous_value: 77.33 });
    expect(prs.find((p) => p.kind === 'weight')).toBeUndefined();
    // Lazy baseline: the earlier log got backfill rows (previous_value null) before today was evaluated.
    const baseline = db.getRows('personal_records').filter((r) => r.exercise_log_id === first);
    expect(baseline.length).toBeGreaterThan(0);
    expect(baseline.every((r) => r.is_backfill === true && r.previous_value === null)).toBe(true);
    // achieved_at falls back to the log's ended_at (no completed_at on the set).
    expect(db.getRows('personal_records').find((r) => r.exercise_log_id === today && r.kind === 'e1rm')!.achieved_at).toBe('2026-12-07T19:00:00Z');
  });

  it('reps at weight: 60×12 after a max of 10 reps at ≥ 60 → 12 @ 60 (e1rm ignores > 10 reps)', async () => {
    seedLog(1, '2026-11-20', EX.bench, [[10, 60]]);
    const today = seedLog(2, '2026-12-07', EX.bench, [[12, 60]]);
    const prs = await PersonalRecordService.recordForLog(USER, today, { supabase: sb() });
    expect(prs.find((p) => p.kind === 'reps_at_weight')).toMatchObject({ value: 12, weight_kg: 60, previous_value: 10 });
    expect(prs.find((p) => p.kind === 'e1rm')).toBeUndefined();
  });

  it('bodyweight push-ups 20 after a max of 18 → reps_at_weight 20 @ 0', async () => {
    seedLog(1, '2026-11-20', EX.pushup, [[18, 0]]);
    const today = seedLog(2, '2026-12-07', EX.pushup, [[20, 0]]);
    const prs = await PersonalRecordService.recordForLog(USER, today, { supabase: sb() });
    expect(prs).toEqual([expect.objectContaining({ kind: 'reps_at_weight', value: 20, weight_kg: 0, previous_value: 18 })]);
  });

  it('recordForLog is idempotent (rows of the log are replaced)', async () => {
    seedLog(1, '2026-11-20', EX.bench, [[5, 60]]);
    const today = seedLog(2, '2026-12-07', EX.bench, [[5, 70]]);
    await PersonalRecordService.recordForLog(USER, today, { supabase: sb() });
    const n = db.getRows('personal_records').length;
    await PersonalRecordService.recordForLog(USER, today, { supabase: sb() });
    expect(db.getRows('personal_records')).toHaveLength(n);
  });

  it('deleteForLog drops the log rows and rebuilds the chain', async () => {
    seedLog(1, '2026-11-20', EX.bench, [[5, 60]]);
    const second = seedLog(2, '2026-12-01', EX.bench, [[5, 70]]);
    await PersonalRecordService.recordForLog(USER, second, { supabase: sb() });
    db.getRows('exercise_logs').find((l) => l.id === second)!.is_deleted = true;
    await PersonalRecordService.deleteForLog(USER, second, { supabase: sb() });
    const rows = db.getRows('personal_records');
    expect(rows.some((r) => r.exercise_log_id === second)).toBe(false);
    expect(rows.every((r) => r.previous_value === null)).toBe(true); // only the first log's baseline remains
  });

  it('timeline: newest first, baselines excluded; current = newest row per kind incl. baselines', async () => {
    seedLog(1, '2026-11-20', EX.bench, [[5, 60]]);
    const today = seedLog(2, '2026-12-07', EX.bench, [[5, 70]]);
    await PersonalRecordService.recordForLog(USER, today, { supabase: sb() });
    const res = await PersonalRecordService.timeline(USER, { limit: 50 }, sb());
    expect(res.items.every((i) => i.previous_value !== null)).toBe(true);
    expect(res.items.map((i) => i.kind)).toContain('weight');
    expect(res.items[0].exercise.name).toBe('Barbell Bench Press');
    expect(res.current.find((c) => c.kind === 'weight')).toMatchObject({ value: 70 });
  });

  it('buildChainRows is chronological and marks backfill', () => {
    const rows = buildChainRows(USER, EX.bench, 'weight_reps', [
      { log_id: 'b', exercise_date: '2026-12-02', started_at: null, created_at: null, ended_at: null, sets: [{ set_number: 1, reps: 5, weight_kg: 70, is_completed: true }] },
      { log_id: 'a', exercise_date: '2026-12-01', started_at: null, created_at: null, ended_at: null, sets: [{ set_number: 1, reps: 5, weight_kg: 60, is_completed: true }] },
    ], 'UTC');
    expect(rows.filter((r) => r.exercise_log_id === 'a').every((r) => r.previous_value === null)).toBe(true);
    expect(rows.find((r) => r.exercise_log_id === 'b' && r.kind === 'weight')).toMatchObject({ value: 70, previous_value: 60, is_backfill: true });
    expect(rows.find((r) => r.exercise_log_id === 'a')!.achieved_at).toBe('2026-12-01T12:00:00.000Z');
  });
});

describe('progress charts', () => {
  it('progressPoints merges same-day logs and caps e1rm at 10 reps', () => {
    const pts = progressPoints(
      [
        { exercise_date: '2026-11-30', sets: [{ set_number: 1, reps: 8, weight_kg: 70, is_completed: true }] },
        { exercise_date: '2026-11-30', sets: [{ set_number: 1, reps: 12, weight_kg: 60, is_completed: true }] },
        { exercise_date: '2026-12-02', sets: [{ set_number: 1, reps: 5, weight_kg: 40, set_type: 'warmup', is_completed: true }] },
      ],
      'weight_reps'
    );
    expect(pts).toEqual([{ date: '2026-11-30', best: { weight_kg: 70, reps: 8 }, volume_kg: 1280, e1rm_kg: 88.67 }]);
  });

  it('free users: e1rm locked + no engine; Pro: both', async () => {
    seedLog(1, '2026-12-01', EX.bench, [[8, 70]]);
    db.seed('exercise_progress', [{ user_id: USER, exercise_id: EX.bench, rep_scheme: '8-12', mode: 'double', working_weight_kg: 70, rep_min: 8, rep_max: 12, stall_count: 1, last_decision: { reason: 'hold' }, updated_at: '2026-12-01T19:00:00Z' }]);
    const free = await WorkoutProgressService.exerciseProgress(USER, EX.bench, 'all', 'UTC', sb());
    expect(free.best_set_series).toEqual([{ date: '2026-12-01', weight_kg: 70, reps: 8 }]);
    expect(free.e1rm_series).toEqual([]);
    expect(free.locked.e1rm_series).toBe(true);
    expect(free.engine).toBeNull();

    isFeatureAllowed.mockResolvedValue(true);
    const pro = await WorkoutProgressService.exerciseProgress(USER, EX.bench, 'all', 'UTC', sb());
    expect(pro.e1rm_series).toEqual([{ date: '2026-12-01', e1rm_kg: 88.67 }]);
    expect(pro.engine).toMatchObject({ mode: 'double', working_weight_kg: 70, stall_count: 1, last_reason: 'hold', last_reason_text: "Same weight: aim to beat last time's reps." });
  });

  it('404 for an exercise the user cannot see', async () => {
    await expect(WorkoutProgressService.exerciseProgress(USER, uid('999'), '12w', 'UTC', sb())).rejects.toMatchObject({ status: 404 });
  });
});

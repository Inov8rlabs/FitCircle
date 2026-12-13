/**
 * 1.2.0 Pro gate on sessions (docs/WORKOUTS_SPEC.md §10.4): only creating a NEW session row asks the
 * gate (start, or an offline whole-session finish); a session that already exists — started while
 * Pro — can always be updated, logged, finished and discarded.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { WorkoutHttpError } from '../../http';
import { WorkoutSessionService } from '../sessions-service';

import { EX, USER, exercise, finishInput, makeDb, set, uid } from './sessions-fixtures';

let db: FakeSupabase;
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({ EntitlementService: { isFeatureAllowed: async () => false } }));
vi.mock('@/lib/services/exercise-service', () => ({ ExerciseService: { estimateCalories: () => 100 } }));
vi.mock('../sessions-side-effects', () => ({ afterWorkoutCompleted: vi.fn(), claimStreakForLog: vi.fn(async () => ({ claimed: false })) }));

const sb = () => db as never;
const TZ = 'America/Los_Angeles';
const CS = uid('8101');
const blocked = () =>
  vi.fn(async () => {
    throw new WorkoutHttpError(403, 'PREMIUM_REQUIRED', 'Starting a workout is part of FitCircle Pro', { feature: 'workouts_training' }, null, {
      trigger: 'workout_start',
      headline: 'Start training with Pro',
      bullets: ['a', 'b', 'c'],
      cta: 'Subscribe',
    });
  });

beforeEach(() => {
  db = makeDb();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('session creation gate', () => {
  it('a NEW session asks the gate with the client startedAt; blocked → 403 and no row', async () => {
    const gate = blocked();
    await expect(
      WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-11T18:00:00Z' } as never, { timezone: TZ, gate }, sb())
    ).rejects.toMatchObject({ status: 403, code: 'PREMIUM_REQUIRED', paywall: { trigger: 'workout_start' } });
    expect(gate).toHaveBeenCalledWith('2026-12-11T18:00:00Z');
    expect(db.getRows('exercise_logs')).toHaveLength(0);
  });

  it('allowed gate → created as before', async () => {
    const gate = vi.fn(async () => undefined);
    const r = await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-11T18:00:00Z' } as never, { timezone: TZ, gate }, sb());
    expect(r.created).toBe(true);
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('a session started while Pro continues after Pro ended: header update, set sync, finish — the gate is never asked', async () => {
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-11T18:00:00Z' } as never, { timezone: TZ }, sb());
    const gate = blocked();
    const again = await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-11T18:00:00Z', shortenedToMinutes: 30 } as never, { timezone: TZ, gate }, sb());
    expect(again.created).toBe(false);
    const bench = exercise(EX.bench, [set(10, 60), set(9, 60)]);
    const synced = await WorkoutSessionService.syncExercises(USER, CS, { exercises: [bench], deletedExerciseIds: [], deletedSetIds: [] }, sb());
    expect(synced.exercises).toHaveLength(1);
    const done = await WorkoutSessionService.finish(USER, CS, finishInput([bench]), { timezone: TZ, claim: { inAppCelebration: false }, gate }, sb());
    expect(done.session.status).toBe('completed');
    expect(gate).not.toHaveBeenCalled();
  });

  it('discarding an existing session is never gated', async () => {
    await WorkoutSessionService.start(USER, CS, { mode: 'freestyle', startedAt: '2026-12-11T18:00:00Z' } as never, { timezone: TZ }, sb());
    await expect(WorkoutSessionService.abandon(USER, CS, sb())).resolves.toBeTruthy();
  });

  it('an offline whole-session finish (no row yet) is a start: gated with its startedAt', async () => {
    const gate = blocked();
    const bench = exercise(EX.bench, [set(10, 60)]);
    await expect(WorkoutSessionService.finish(USER, CS, finishInput([bench]), { timezone: TZ, claim: { inAppCelebration: false }, gate }, sb())).rejects.toMatchObject({ status: 403 });
    expect(gate).toHaveBeenCalledWith(finishInput([bench]).startedAt);
    expect(db.getRows('exercise_logs')).toHaveLength(0);
  });
});

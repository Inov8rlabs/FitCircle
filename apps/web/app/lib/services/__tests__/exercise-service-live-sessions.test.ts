/**
 * docs/WORKOUTS_SPEC.md §3.12.2: the legacy exercise-log reads only return finished workouts.
 * A live session (status in_progress) is hidden from lists, stats and recent types, and
 * `getExercise` 404s it unless the caller declares workouts@1 (`includeInProgress`).
 * §3.12.6: catalog taxonomy is additive; old clients never see `assisted`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ExerciseService } from '@/lib/services/exercise-service';
import { clientHasWorkouts, downgradeTrackingTypes, legacyTrackingType } from '@/lib/workouts/legacy-compat';
import { USER, makeDb, uid } from '@/lib/workouts/services/__tests__/sessions-fixtures';
import { resetWorkoutSessionColumnsProbe } from '@/lib/workouts/session-columns';

const DONE = uid('6001');
const LIVE = uid('6002');

function seed() {
  const db = makeDb();
  const base = {
    user_id: USER,
    exercise_type: 'strengthTraining',
    category: 'strength',
    is_deleted: false,
    source: 'manual',
    calories_burned: null,
    started_at: null,
    created_at: '2026-12-07T10:00:00Z',
    exercise_date: '2026-12-07',
  };
  db.seed('exercise_logs', [
    { ...base, id: DONE, status: 'completed', duration_minutes: 45 },
    { ...base, id: LIVE, status: 'in_progress', duration_minutes: 1, created_at: '2026-12-07T18:00:00Z' },
  ]);
  return db;
}

beforeEach(() => {
  resetWorkoutSessionColumnsProbe();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('legacy reads hide live sessions', () => {
  it('getExercises lists finished workouts only (and totals exclude the live one)', async () => {
    const db = seed();
    const res = await ExerciseService.getExercises(USER, {}, db as never);
    expect(res.error).toBeNull();
    expect(res.data.map((r) => r.id)).toEqual([DONE]);
    expect(res.totalMinutes).toBe(45);
  });

  it('getExercise: 404 for a live session unless includeInProgress (workouts@1)', async () => {
    const db = seed();
    expect((await ExerciseService.getExercise(LIVE, USER, db as never)).error).not.toBeNull();
    expect((await ExerciseService.getExercise(LIVE, USER, db as never, { includeInProgress: true })).data?.id).toBe(LIVE);
    expect((await ExerciseService.getExercise(DONE, USER, db as never)).data?.id).toBe(DONE);
  });

  it('getRecentTypes ignores a live session', async () => {
    const db = seed();
    const res = await ExerciseService.getRecentTypes(USER, db as never);
    expect(res.error).toBeNull();
    expect(res.data.length).toBe(1);
  });
});

describe('catalog compat (§3.12.6)', () => {
  it('catalog rows gain the ExerciseRef taxonomy additively (no media / content)', async () => {
    const db = makeDb();
    const res = await ExerciseService.searchCatalog(USER, {}, db as never); // the fake's ilike has no wildcards
    expect(res.error).toBeNull();
    const bench = res.data.find((r) => r.name === 'Barbell Bench Press')!;
    expect(bench).toMatchObject({
      tracking_type: 'weight_reps',
      is_custom: false,
      slug: 'barbell-bench-press',
      movement_pattern: 'horizontal_push',
      primary_muscle_groups: ['chest'],
      equipment_needed: ['barbell', 'bench'],
      has_media: false,
      thumbnail_url: null,
    });
    expect(bench).not.toHaveProperty('media');
    expect(bench).not.toHaveProperty('instructions');
  });

  it('old clients get assisted as weight_reps everywhere in a legacy body', () => {
    const body = { exercises: [{ exercise: { tracking_type: 'assisted' } }, { exercise: { tracking_type: 'duration' } }] };
    expect(downgradeTrackingTypes(body, false)).toEqual({
      exercises: [{ exercise: { tracking_type: 'weight_reps' } }, { exercise: { tracking_type: 'duration' } }],
    });
    expect(downgradeTrackingTypes(body, true)).toBe(body);
    expect(legacyTrackingType('assisted', false)).toBe('weight_reps');
    expect(legacyTrackingType('assisted', true)).toBe('assisted');
    expect(clientHasWorkouts(new Headers({ 'x-client-features': 'icon_keys, workouts@1' }))).toBe(true);
    expect(clientHasWorkouts(new Headers({ 'x-client-features': 'icon_keys' }))).toBe(false);
  });
});

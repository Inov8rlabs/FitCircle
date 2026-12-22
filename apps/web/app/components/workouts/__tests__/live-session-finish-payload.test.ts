/**
 * The web player's Finish request must pass the endpoint's own schema.
 *
 * It shipped without the `id` the schema requires on every exercise and every set, so every
 * Finish on the web returned 400 "Invalid request" and the only way out was Discard
 * (2026-12-21). Component tests mock the client, so nothing compared the two.
 */
import { describe, expect, it } from 'vitest';

import { sessionFinishSchema, trainingProfileUpdateSchema } from '@/lib/workouts/schemas';
import type { Prescription, Session } from '@/lib/workouts/types';

import { buildInitialDraft, newRowId, toFinishExercises, withRowIds, type LiveSessionStartPayload } from '../LiveSessionPlayer';
import { TRAINING_GOAL_OPTIONS } from '../WorkoutsHub';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EX_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EX_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PLAN_EX = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const exerciseRef = (id: string, name: string) => ({ id, name }) as Prescription['exercise'];

const prescription = (over: Partial<Prescription>): Prescription =>
  ({
    plan_exercise_id: PLAN_EX,
    position: 0,
    superset_group: null,
    is_main: true,
    exercise: exerciseRef(EX_A, 'Goblet Squat'),
    target_sets: 3,
    rep_min: 8,
    rep_max: 12,
    target_seconds: null,
    target_rir: 2,
    rest_seconds: 90,
    load: { weight_kg: 20 },
    sets: [],
    last_time: null,
    caution: null,
    dropped: false,
    ...over,
  }) as unknown as Prescription;

const payload = (over: Partial<LiveSessionStartPayload> = {}): LiveSessionStartPayload => ({
  clientSessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  mode: 'plan',
  planDayId: null,
  dayName: 'Full Body A',
  startedAt: '2026-12-21T15:00:00.000Z',
  shortenedToMinutes: null,
  ...over,
});

const finishBody = (draft: ReturnType<typeof buildInitialDraft>) => ({
  mode: 'plan',
  planDayId: null,
  startedAt: '2026-12-21T15:00:00.000Z',
  endedAt: '2026-12-21T15:40:00.000Z',
  activeDurationSeconds: 2400,
  perceivedEffort: 4,
  shortenedToMinutes: null,
  exercises: toFinishExercises(draft),
});

describe('web workout Finish payload', () => {
  it('a fresh plan day parses against sessionFinishSchema, every exercise and set with its own uuid', () => {
    const draft = buildInitialDraft(
      payload({
        prescriptions: [
          prescription({}),
          prescription({ exercise: exerciseRef(EX_B, 'Plank'), plan_exercise_id: null, rep_min: null, rep_max: null, target_seconds: 45, position: 1 }),
          prescription({ exercise: exerciseRef(EX_B, 'Dropped'), dropped: true, position: 2 }),
        ],
      })
    );
    expect(draft).toHaveLength(2); // dropped exercises never enter the session
    draft[0].sets[0] = { ...draft[0].sets[0], is_completed: true, completed_at: '2026-12-21T15:05:00.000Z', reps: '10', weight_kg: '22.5' };

    const parsed = sessionFinishSchema.safeParse(finishBody(draft));
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);

    // The schema really does demand the ids: the same body without them is rejected.
    const withoutIds = { ...finishBody(draft), exercises: toFinishExercises(draft).map(({ id: _id, ...ex }) => ex) };
    expect(sessionFinishSchema.safeParse(withoutIds).success).toBe(false);

    const ids = draft.flatMap((ex) => [ex.id, ...ex.sets.map((s) => s.id)]);
    for (const id of ids) expect(id).toMatch(UUID);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('resuming a server session keeps the server row ids', () => {
    const session = {
      exercises: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          exercise: exerciseRef(EX_A, 'Goblet Squat'),
          plan_exercise_id: PLAN_EX,
          superset_group: null,
          rest_seconds: 90,
          effort: null,
          swapped_from_exercise_id: null,
          ended_reason: null,
          sets: [
            {
              id: '22222222-2222-4222-8222-222222222222', set_number: 1, set_type: 'normal', reps: 10, weight_kg: 20, duration_seconds: null,
              target_reps: 10, target_weight_kg: 20, target_rir: 2, is_completed: true, completed_at: '2026-12-21T15:05:00.000Z', pain_flag: false,
            },
          ],
        },
      ],
    } as unknown as Session;
    const draft = buildInitialDraft(payload({ existingSession: session }));

    expect(draft[0].id).toBe('11111111-1111-4111-8111-111111111111');
    expect(draft[0].sets[0].id).toBe('22222222-2222-4222-8222-222222222222');
    const parsed = sessionFinishSchema.safeParse(finishBody(draft));
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  });

  it('a draft saved in the browser before ids existed is repaired on restore', () => {
    const fresh = buildInitialDraft(payload({ prescriptions: [prescription({})] }));
    // What the first web build wrote to localStorage: the same draft with no ids at all.
    const legacy = JSON.parse(JSON.stringify(fresh)).map((ex: any) => {
      const { id: _id, ...rest } = ex;
      return { ...rest, sets: ex.sets.map(({ id: _sid, ...set }: any) => set) };
    });
    const repaired = withRowIds(legacy) as ReturnType<typeof buildInitialDraft>;

    const parsed = sessionFinishSchema.safeParse(finishBody(repaired));
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
    // Ids that are already valid are kept, so a repaired draft stays stable across reloads.
    expect(withRowIds(repaired)).toEqual(repaired);
  });

  it('newRowId gives distinct v4 uuids', () => {
    const ids = Array.from({ length: 50 }, newRowId);
    for (const id of ids) expect(id).toMatch(UUID);
    expect(new Set(ids).size).toBe(50);
  });
});

describe('web training profile goals', () => {
  it('every goal the dialog offers is one the profile endpoint accepts', () => {
    for (const option of TRAINING_GOAL_OPTIONS) {
      const parsed = trainingProfileUpdateSchema.safeParse({ goal: option.key, daysPerWeek: 3, scheduleMode: 'rotation', sessionMinutes: 45 });
      expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
    }
    expect(TRAINING_GOAL_OPTIONS).toHaveLength(4);
  });
});

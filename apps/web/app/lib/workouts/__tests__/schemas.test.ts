/**
 * Request schemas parse the camelCase examples of docs/WORKOUTS_SPEC.md §3 and reject the
 * in-body inconsistencies the spec calls out.
 */
import { describe, expect, it } from 'vitest';

import {
  fitzyExplainSchema,
  isPlanFromLog,
  libraryQuerySchema,
  planCreateSchema,
  planExercisePatchSchema,
  planReorderSchema,
  planReplaceSchema,
  plansListQuerySchema,
  proposePlanChangeOutputSchema,
  proposePlanOutputSchema,
  proposalsListQuerySchema,
  sessionExercisesSyncSchema,
  sessionFinishSchema,
  sessionStartSchema,
  todayQuerySchema,
  todaySwapSchema,
  trainingProfileUpdateSchema,
  zodDetails,
} from '../schemas';
import { LEVEL_RANK, MUSCLE_GROUPS, PROGRESSION_REASONS, PROGRESSION_REASON_TEXT, WORKOUTS_CLIENT_FEATURE } from '../types';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('workouts types', () => {
  it('constants match the spec', () => {
    expect(WORKOUTS_CLIENT_FEATURE).toBe('workouts@1');
    expect(MUSCLE_GROUPS).toHaveLength(19);
    expect(LEVEL_RANK).toEqual({ beginner: 0, intermediate: 1, advanced: 2 });
    for (const r of PROGRESSION_REASONS) expect(PROGRESSION_REASON_TEXT[r]).toBeTruthy();
  });
});

describe('trainingProfileUpdateSchema (§3.1)', () => {
  const example = {
    goal: 'build_muscle',
    experience: 'beginner',
    daysPerWeek: 3,
    scheduleMode: 'fixed',
    weekdays: [1, 3, 5],
    sessionMinutes: 45,
    preferredTime: '18:30',
    remindersEnabled: true,
    equipmentProfiles: [{ key: 'home', equipment: ['dumbbell', 'band'] }],
    activeEquipmentProfile: 'home',
    limitations: ['knee'],
    parq: {
      heartCondition: false,
      chestPain: false,
      dizziness: false,
      doctorLimited: false,
      boneJoint: true,
      bpMedication: false,
      pregnant: false,
    },
    clearanceAcknowledged: true,
    unit: 'lb',
    complete: true,
  };

  it('parses the spec example', () => {
    expect(trainingProfileUpdateSchema.safeParse(example).success).toBe(true);
  });

  it('accepts a partial body', () => {
    expect(trainingProfileUpdateSchema.safeParse({ remindersEnabled: false }).success).toBe(true);
  });

  it('rejects fixed mode with weekdays ≠ daysPerWeek', () => {
    const r = trainingProfileUpdateSchema.safeParse({ ...example, weekdays: [1, 3] });
    expect(r.success).toBe(false);
    if (!r.success) expect(zodDetails(r.error)).toHaveProperty('weekdays');
  });

  it('rejects unknown keys, bad minutes and bad times', () => {
    expect(trainingProfileUpdateSchema.safeParse({ foo: 1 }).success).toBe(false);
    expect(trainingProfileUpdateSchema.safeParse({ sessionMinutes: 40 }).success).toBe(false);
    expect(trainingProfileUpdateSchema.safeParse({ preferredTime: '25:00' }).success).toBe(false);
  });
});

describe('plan schemas (§3.5)', () => {
  const planWrite = {
    name: 'Push Pull Legs',
    goal: 'build_muscle',
    scheduleMode: 'rotation',
    weekdays: [],
    blockWeeks: 6,
    deloadEveryWeeks: 6,
    activate: false,
    days: [
      {
        id: U(1),
        name: 'Push',
        weekday: null,
        exercises: [
          {
            id: U(2),
            exerciseId: U(3),
            supersetGroup: null,
            targetSets: 3,
            repMin: 8,
            repMax: 12,
            targetSeconds: null,
            targetRir: 2,
            restSeconds: 120,
            progressionRule: 'double',
            isMain: true,
            setTypeDefaults: null,
            notes: null,
          },
        ],
      },
    ],
  };

  it('parses PlanWrite and the from-history variant', () => {
    const a = planCreateSchema.parse(planWrite);
    expect(isPlanFromLog(a)).toBe(false);
    const b = planCreateSchema.parse({ fromExerciseLogId: U(9), name: 'Leg day' });
    expect(isPlanFromLog(b)).toBe(true);
  });

  it('applies defaults', () => {
    const p = planCreateSchema.parse({
      name: 'Mine',
      days: [{ name: 'A', exercises: [{ exerciseId: U(3), repMin: 8, repMax: 12 }] }],
    });
    if (isPlanFromLog(p)) throw new Error('wrong branch');
    expect(p.scheduleMode).toBe('rotation');
    expect(p.days[0].exercises[0]).toMatchObject({ targetSets: 3, targetRir: 2, isMain: false });
  });

  it('requires version on PUT and rejects bad rep ranges / missing targets', () => {
    expect(planReplaceSchema.safeParse(planWrite).success).toBe(false);
    expect(planReplaceSchema.safeParse({ ...planWrite, version: 3 }).success).toBe(true);
    const bad = structuredClone(planWrite);
    bad.days[0].exercises[0].repMin = 12;
    bad.days[0].exercises[0].repMax = 8;
    expect(planCreateSchema.safeParse(bad).success).toBe(false);
    const noTarget = structuredClone(planWrite) as unknown as { days: { exercises: Record<string, unknown>[] }[] };
    noTarget.days[0].exercises[0].repMin = null;
    expect(planCreateSchema.safeParse(noTarget).success).toBe(false);
  });

  it('fixed mode needs distinct weekdays on every day', () => {
    const fixed = { ...planWrite, scheduleMode: 'fixed' };
    expect(planCreateSchema.safeParse(fixed).success).toBe(false);
    const ok = structuredClone(fixed);
    (ok.days[0] as { weekday: number | null }).weekday = 1;
    expect(planCreateSchema.safeParse(ok).success).toBe(true);
  });

  it('patch and reorder', () => {
    expect(planExercisePatchSchema.safeParse({}).success).toBe(false);
    expect(planExercisePatchSchema.safeParse({ exerciseId: U(4) }).success).toBe(true);
    expect(planReorderSchema.safeParse({ days: [{ id: U(1), exerciseIds: [U(3), U(2)] }, { id: U(5) }] }).success).toBe(
      true
    );
    expect(planReorderSchema.safeParse({ days: [{ id: U(1) }, { id: U(1) }] }).success).toBe(false);
  });

  it('list query defaults', () => {
    expect(plansListQuerySchema.parse({}).status).toEqual(['active', 'inactive']);
    expect(plansListQuerySchema.parse({ status: 'archived' }).status).toEqual(['archived']);
    expect(plansListQuerySchema.safeParse({ status: 'nope' }).success).toBe(false);
    expect(proposalsListQuerySchema.parse({}).status).toEqual(['pending']);
  });
});

describe('today schemas (§3.6)', () => {
  it('minutes and swap', () => {
    expect(todayQuerySchema.parse({ minutes: '30' }).minutes).toBe(30);
    expect(todayQuerySchema.safeParse({ minutes: '25' }).success).toBe(false);
    expect(todaySwapSchema.safeParse({ planDayId: null }).success).toBe(true);
    expect(todaySwapSchema.safeParse({}).success).toBe(false);
  });
});

describe('session schemas (§3.7)', () => {
  const exercise = {
    id: U(10),
    exerciseId: U(3),
    planExerciseId: null,
    position: 0,
    supersetGroup: null,
    restSeconds: 120,
    notes: null,
    effort: 'solid',
    swappedFromExerciseId: null,
    endedReason: null,
    sets: [
      {
        id: U(11),
        setNumber: 1,
        setType: 'warmup',
        reps: 5,
        weightKg: 25,
        durationSeconds: null,
        distanceMeters: null,
        rpe: null,
        isCompleted: true,
        completedAt: '2026-12-07T18:05:10Z',
        targetReps: 5,
        targetWeightKg: 25,
        targetRir: null,
        targetSeconds: null,
        painFlag: false,
      },
    ],
  };

  it('start', () => {
    expect(
      sessionStartSchema.safeParse({
        mode: 'plan',
        planDayId: U(1),
        startedAt: '2026-12-07T18:00:00Z',
        timezone: 'America/Los_Angeles',
        shortenedToMinutes: null,
        exercises: [exercise],
      }).success
    ).toBe(true);
  });

  it('sync', () => {
    const r = sessionExercisesSyncSchema.parse({ exercises: [exercise], deletedSetIds: [U(12)] });
    expect(r.deletedExerciseIds).toEqual([]);
    const dup = { exercises: [exercise, { ...exercise, id: U(13) }] };
    expect(sessionExercisesSyncSchema.safeParse(dup).success).toBe(false); // duplicate set id across exercises
  });

  it('finish', () => {
    const body = {
      mode: 'plan',
      planDayId: null,
      startedAt: '2026-12-07T18:00:00Z',
      endedAt: '2026-12-07T18:52:00Z',
      activeDurationSeconds: 2880,
      timezone: 'America/Los_Angeles',
      perceivedEffort: 3,
      notes: null,
      shortenedToMinutes: null,
      exercises: [exercise],
    };
    expect(sessionFinishSchema.safeParse(body).success).toBe(true);
    expect(sessionFinishSchema.safeParse({ ...body, endedAt: '2026-12-07T17:00:00Z' }).success).toBe(false);
    const noCompleted = structuredClone(body) as unknown as { exercises: { sets: Record<string, unknown>[] }[] };
    delete noCompleted.exercises[0].sets[0].isCompleted;
    expect(sessionFinishSchema.safeParse(noCompleted).success).toBe(false);
  });

  it('custom exercise offline needs a name', () => {
    const { exerciseId: _omit, ...rest } = exercise;
    expect(sessionStartSchema.safeParse({ mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z', exercises: [rest] }).success).toBe(false);
    expect(
      sessionStartSchema.safeParse({
        mode: 'freestyle',
        startedAt: '2026-12-07T18:00:00Z',
        exercises: [{ ...rest, customName: 'Sled push' }],
      }).success
    ).toBe(true);
  });
});

describe('query + fitzy schemas', () => {
  it('library query csv + flags', () => {
    const q = libraryQuerySchema.parse({ muscle: 'chest,triceps', available: '1' });
    expect(q).toMatchObject({ muscle: ['chest', 'triceps'], available: true, includeCustom: true, limit: 50 });
    expect(libraryQuerySchema.safeParse({ muscle: 'shoulders' }).success).toBe(false);
    expect(libraryQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });

  it('explain', () => {
    expect(fitzyExplainSchema.safeParse({ exerciseId: U(3) }).success).toBe(true);
    expect(fitzyExplainSchema.safeParse({ exerciseId: U(3), question: 'x'.repeat(501) }).success).toBe(false);
  });

  it('LLM output schemas (§8.3)', () => {
    expect(
      proposePlanOutputSchema.safeParse({
        name: 'Home strength',
        rationale: 'Three full-body days fit your week.',
        schedule_mode: 'rotation',
        days: [
          {
            name: 'Day A',
            exercises: [
              { exercise: 'goblet-squat', main: true, rep_range: 'hypertrophy', volume: 'normal', superset_with_next: false },
            ],
          },
        ],
      }).success
    ).toBe(true);
    // No extra exercise fields (sets/reps numbers from the model are rejected).
    expect(
      proposePlanOutputSchema.safeParse({
        name: 'x',
        rationale: 'y',
        schedule_mode: 'rotation',
        days: [{ name: 'A', exercises: [{ exercise: 'goblet-squat', main: true, rep_range: 'strength', volume: 'low', sets: 5 }] }],
      }).success
    ).toBe(false);
    expect(
      proposePlanChangeOutputSchema.safeParse({
        reply: 'Swapped lunges for leg press.',
        ops: [
          { op: 'swap', ref: 'e4', to: 'leg-press' },
          { op: 'add', day: 'd2', after: 'e7', exercise: 'face-pull', rep_range: 'hypertrophy', volume: 'low', main: false },
          { op: 'remove', ref: 'e9' },
          { op: 'move', ref: 'e3', to_day: 'd1' },
          { op: 'rename_day', day: 'd2', name: 'Upper' },
          { op: 'volume', ref: 'e2', volume: 'high' },
        ],
      }).success
    ).toBe(true);
  });
});

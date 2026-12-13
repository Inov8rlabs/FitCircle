/**
 * Backend integration checks for docs/WORKOUTS_SPEC.md §3:
 * - every endpoint in the spec has a route file exporting that method (endpoint inventory);
 * - one WorkoutHttpError / envelope across the planning, session and Fitzy tracks;
 * - GET /taxonomy (§3.2) and GET /history (§3.9).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requireMobileAuth = vi.fn();
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: (...a: unknown[]) => requireMobileAuth(...a) }));

import { ALL_FEATURE_KEYS, WORKOUT_PRO_FEATURE_KEYS } from '@/lib/types/body-composition';
import * as http from '@/lib/workouts/http';
import { EX, USER, OTHER_USER, makeDb, uid } from '@/lib/workouts/services/__tests__/sessions-fixtures';
import { WorkoutHistoryService } from '@/lib/workouts/services/history-service';
import * as plansHttp from '@/lib/workouts/services/plans-http';
import * as sessionsCommon from '@/lib/workouts/services/sessions-common';
import { taxonomyResponse } from '@/lib/workouts/taxonomy';
import { EQUIPMENT, LIMITATIONS, MOVEMENT_PATTERNS, MUSCLE_GROUPS, TRAINING_GOALS, WORKOUT_FEATURE_KEYS } from '@/lib/workouts/types';

import { GET as taxonomyRoute } from '../taxonomy/route';

const ROOT = join(__dirname, '..', '..', '..'); // app/api

/** §3 endpoints (method + path under app/api). */
const SPEC_ENDPOINTS: [string, string][] = [
  ['GET', 'mobile/workouts/profile'],
  ['PUT', 'mobile/workouts/profile'],
  ['GET', 'mobile/workouts/taxonomy'],
  ['GET', 'mobile/workouts/library'],
  ['GET', 'mobile/workouts/library/[idOrSlug]'],
  ['GET', 'mobile/workouts/library/[idOrSlug]/substitutes'],
  ['GET', 'mobile/workouts/templates'],
  ['GET', 'mobile/workouts/templates/[key]'],
  ['POST', 'mobile/workouts/templates/[key]/instantiate'],
  ['GET', 'mobile/workouts/plans'],
  ['POST', 'mobile/workouts/plans'],
  ['GET', 'mobile/workouts/plans/[id]'],
  ['PUT', 'mobile/workouts/plans/[id]'],
  ['DELETE', 'mobile/workouts/plans/[id]'],
  ['PATCH', 'mobile/workouts/plans/[id]/exercises/[planExerciseId]'],
  ['POST', 'mobile/workouts/plans/[id]/reorder'],
  ['POST', 'mobile/workouts/plans/[id]/activate'],
  ['GET', 'mobile/workouts/today'],
  ['POST', 'mobile/workouts/today/skip'],
  ['POST', 'mobile/workouts/today/swap'],
  ['PUT', 'mobile/workouts/sessions/[clientSessionId]'],
  ['GET', 'mobile/workouts/sessions/[clientSessionId]'],
  ['PUT', 'mobile/workouts/sessions/[clientSessionId]/exercises'],
  ['POST', 'mobile/workouts/sessions/[clientSessionId]/finish'],
  ['POST', 'mobile/workouts/sessions/[clientSessionId]/abandon'],
  ['POST', 'mobile/workouts/sessions/[clientSessionId]/health-link'],
  ['POST', 'mobile/workouts/sessions/[clientSessionId]/share'],
  ['POST', 'mobile/workouts/sessions/[clientSessionId]/note'],
  ['GET', 'mobile/workouts/sessions/active'],
  ['GET', 'mobile/workouts/history'],
  ['GET', 'mobile/workouts/prs'],
  ['GET', 'mobile/workouts/progress/[exerciseId]'],
  ['GET', 'mobile/workouts/volume'],
  ['GET', 'mobile/workouts/recovery'],
  ['GET', 'mobile/workouts/recap'],
  ['GET', 'mobile/workouts/proposals'],
  ['POST', 'mobile/workouts/proposals/[id]/accept'],
  ['POST', 'mobile/workouts/proposals/[id]/decline'],
  ['POST', 'mobile/workouts/fitzy/plan'],
  ['POST', 'mobile/workouts/fitzy/plan/[proposalId]/revise'],
  ['POST', 'mobile/workouts/fitzy/proposals'],
  ['POST', 'mobile/workouts/fitzy/explain'],
  ['GET', 'mobile/workouts/fitzy/starters'],
  ['GET', 'cron/workouts/sessions'],
  ['GET', 'cron/workouts/reminders'],
  ['GET', 'cron/workouts/weekly'],
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  requireMobileAuth.mockResolvedValue({ id: USER });
  delete process.env.WORKOUTS_ENABLED;
});
afterEach(() => {
  delete process.env.WORKOUTS_ENABLED;
});

describe('endpoint inventory (§3)', () => {
  it.each(SPEC_ENDPOINTS)('%s /api/%s has a route handler', (method, path) => {
    const file = join(ROOT, path, 'route.ts');
    expect(existsSync(file), file).toBe(true);
    expect(readFileSync(file, 'utf8')).toMatch(new RegExp(`export (async )?(function|const) ${method}\\b`));
  });

  it('every workouts cron is scheduled in vercel.json (§3.14)', () => {
    const vercel = JSON.parse(readFileSync(join(ROOT, '..', '..', 'vercel.json'), 'utf8')) as { crons: { path: string; schedule: string }[] };
    const byPath = new Map(vercel.crons.map((c) => [c.path, c.schedule]));
    expect(byPath.get('/api/cron/workouts/sessions')).toBe('12 * * * *');
    expect(byPath.get('/api/cron/workouts/reminders')).toBe('*/15 * * * *');
    expect(byPath.get('/api/cron/workouts/weekly')).toBe('40 * * * *');
    expect(byPath.get('/api/cron/workouts/trial-ended')).toBe('22 * * * *');
  });
});

describe('Pro gates (§10.1, §3.12.7)', () => {
  it('GET /entitlements always lists every workout key', () => {
    expect([...WORKOUT_PRO_FEATURE_KEYS]).toEqual([...WORKOUT_FEATURE_KEYS]);
    for (const key of WORKOUT_FEATURE_KEYS) expect(ALL_FEATURE_KEYS).toContain(key);
  });

  it('migrations 142 + 144 seed every workout key as premium', () => {
    const dir = join(ROOT, '..', '..', '..', '..', 'supabase', 'migrations');
    const sql = ['142_workouts.sql', '144_workouts_pro_gate.sql'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    for (const key of WORKOUT_FEATURE_KEYS) expect(sql).toContain(`('${key}', 'premium')`);
  });
});

describe('one envelope across tracks', () => {
  it('planning, session and shared modules export the same WorkoutHttpError and failFrom', () => {
    expect(plansHttp.WorkoutHttpError).toBe(http.WorkoutHttpError);
    expect(sessionsCommon.WorkoutHttpError).toBe(http.WorkoutHttpError);
    expect(plansHttp.failFrom).toBe(http.failFrom);
    expect(sessionsCommon.failFrom).toBe(http.failFrom);
  });

  it('an error thrown by a planning service maps with status, code and paywall in a session route wrapper', async () => {
    const err = new plansHttp.WorkoutHttpError(403, 'PREMIUM_REQUIRED', 'Pro', { feature: 'workouts_ai_plans' }, null, plansHttp.workoutPaywall('workout_plan_ai'));
    const res = await sessionsCommon.workoutRoute(new NextRequest('http://localhost/x'), 'test', async () => {
      throw err;
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.error.code).toBe('PREMIUM_REQUIRED');
    expect(body.error.paywall.trigger).toBe('workout_plan_ai');
    expect(body.error.paywall.bullets).toHaveLength(3);
  });

  it('schema-missing errors → 503 FEATURE_DISABLED / SCHEMA_PENDING in both wrappers', async () => {
    const pgErr = Object.assign(new Error('relation "workout_plans" does not exist'), { code: '42P01' });
    const a = await sessionsCommon.workoutRoute(new NextRequest('http://localhost/x'), 'a', async () => {
      throw pgErr;
    });
    const b = await plansHttp.workoutRoute('b', new NextRequest('http://localhost/x'), async () => {
      throw pgErr;
    });
    for (const res of [a, b]) {
      expect(res.status).toBe(503);
      expect((await res.json()).error.details.code).toBe('SCHEMA_PENDING');
    }
  });

  it('the kill switch answers 503 FEATURE_DISABLED in both wrappers', async () => {
    process.env.WORKOUTS_ENABLED = 'false';
    const a = await sessionsCommon.workoutRoute(new NextRequest('http://localhost/x'), 'a', async () => plansHttp.ok({}, Date.now()));
    const b = await plansHttp.workoutRoute('b', new NextRequest('http://localhost/x'), async () => ({ data: {} }));
    for (const res of [a, b]) {
      expect(res.status).toBe(503);
      expect((await res.json()).error.code).toBe('FEATURE_DISABLED');
    }
    expect(requireMobileAuth).not.toHaveBeenCalled();
  });
});

describe('GET /api/mobile/workouts/taxonomy (§3.2)', () => {
  it('labels every enum value once, with the §3.2 regions and bands', () => {
    const t = taxonomyResponse();
    expect(t.version).toBe(1);
    expect(t.muscle_groups.map((m) => m.key)).toEqual([...MUSCLE_GROUPS]);
    expect(t.equipment.map((m) => m.key)).toEqual([...EQUIPMENT]);
    expect(t.movement_patterns.map((m) => m.key)).toEqual([...MOVEMENT_PATTERNS]);
    expect(t.limitations.map((m) => m.key)).toEqual([...LIMITATIONS]);
    expect(t.goals.map((m) => m.key)).toEqual([...TRAINING_GOALS]);
    for (const list of [t.muscle_groups, t.equipment, t.movement_patterns, t.limitations, t.goals]) {
      for (const item of list) expect(item.label.trim().length).toBeGreaterThan(0);
    }
    const front = t.muscle_groups.filter((m) => m.region === 'front').map((m) => m.key).sort();
    expect(front).toEqual(['abs', 'adductors', 'biceps', 'chest', 'forearms', 'front_delts', 'obliques', 'quads', 'side_delts']);
    expect(t.muscle_groups.filter((m) => m.region === 'back')).toHaveLength(10);
    expect(t.muscle_groups.find((m) => m.key === 'rear_delts')).toEqual({ key: 'rear_delts', label: 'Rear delts', region: 'back' });
    expect(t.equipment.find((e) => e.key === 'pull_up_bar')?.label).toBe('Pull-up bar');
    expect(t.limitations.find((e) => e.key === 'hypertension_valsalva')?.label).toBe('High blood pressure');
    expect(t.goals).toContainEqual({ key: 'build_habit', label: 'Build a habit' });
    expect(t.volume_bands).toEqual({ beginner: [8, 12], intermediate: [10, 16], advanced: [12, 20] });
  });

  it('route: auth + envelope + no-store', async () => {
    const res = await taxonomyRoute(new NextRequest('http://localhost/api/mobile/workouts/taxonomy'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.muscle_groups).toHaveLength(19);

    requireMobileAuth.mockRejectedValueOnce(new Error('Unauthorized'));
    const unauth = await taxonomyRoute(new NextRequest('http://localhost/api/mobile/workouts/taxonomy'));
    expect(unauth.status).toBe(401);
  });
});

describe('GET /api/mobile/workouts/history (§3.9)', () => {
  const PLAN_ID = uid('7001');
  const DAY_ID = uid('7002');

  function seed() {
    const db = makeDb();
    db.seed('workout_plans', [{ id: PLAN_ID, user_id: USER, name: 'Push Pull Legs', status: 'active' }]);
    db.seed('plan_days', [{ id: DAY_ID, plan_id: PLAN_ID, position: 0, name: 'Push' }]);
    const log = (id: string, over: Record<string, unknown>) => ({
      id,
      user_id: USER,
      client_session_id: null,
      status: 'completed',
      session_mode: null,
      plan_id: null,
      plan_day_id: null,
      started_at: null,
      ended_at: null,
      duration_minutes: 40,
      perceived_effort: null,
      summary: null,
      exercise_date: '2026-12-01',
      is_deleted: false,
      created_at: '2026-12-01T18:00:00Z',
      has_exercise_log: true,
      ...over,
    });
    db.seed('exercise_logs', [
      // live session with a stored summary
      log(uid('8001'), {
        client_session_id: uid('8101'),
        session_mode: 'plan',
        plan_id: PLAN_ID,
        plan_day_id: DAY_ID,
        exercise_date: '2026-12-05',
        created_at: '2026-12-05T18:00:00Z',
        duration_minutes: 48,
        summary: { version: 1, day_name: 'Push', working_sets: 14, volume_kg: 6120, prs: [] },
      }),
      // legacy structured log: sets computed on read
      log(uid('8002'), { exercise_date: '2026-12-03', created_at: '2026-12-03T18:00:00Z' }),
      // not listed: in progress, abandoned, deleted, unstructured, another user
      log(uid('8003'), { status: 'in_progress', exercise_date: '2026-12-06' }),
      log(uid('8004'), { status: 'abandoned', is_deleted: true }),
      log(uid('8005'), { is_deleted: true }),
      log(uid('8006'), { has_exercise_log: false }),
      log(uid('8007'), { user_id: OTHER_USER }),
      // older legacy log (second page)
      log(uid('8008'), { exercise_date: '2026-11-20', created_at: '2026-11-20T18:00:00Z' }),
    ]);
    db.seed('workout_exercises', [{ id: uid('8201'), exercise_log_id: uid('8002'), exercise_id: EX.bench, position: 0 }]);
    db.seed('exercise_sets', [
      { id: uid('8301'), workout_exercise_id: uid('8201'), set_number: 1, set_type: 'warmup', reps: 5, weight_kg: 20, is_completed: true },
      { id: uid('8302'), workout_exercise_id: uid('8201'), set_number: 2, set_type: 'normal', reps: 10, weight_kg: 60, is_completed: true },
      { id: uid('8303'), workout_exercise_id: uid('8201'), set_number: 3, set_type: null, reps: 8, weight_kg: 60, is_completed: true },
    ]);
    db.seed('personal_records', [
      { user_id: USER, exercise_log_id: uid('8001'), exercise_id: EX.bench, kind: 'e1rm', value: 80, previous_value: 77.5 },
      { user_id: USER, exercise_log_id: uid('8001'), exercise_id: EX.bench, kind: 'weight', value: 70, previous_value: 67.5 },
      { user_id: USER, exercise_log_id: uid('8002'), exercise_id: EX.bench, kind: 'e1rm', value: 76, previous_value: null }, // baseline
    ]);
    return db;
  }

  it('lists completed structured logs newest first with summary or computed numbers', async () => {
    const db = seed();
    const res = await WorkoutHistoryService.list(USER, { limit: 2 }, db as never);
    expect(res.items.map((i) => i.id)).toEqual([uid('8001'), uid('8002')]);
    expect(res.items[0]).toEqual({
      id: uid('8001'),
      client_session_id: uid('8101'),
      date: '2026-12-05',
      day_name: 'Push',
      plan_name: 'Push Pull Legs',
      duration_minutes: 48,
      working_sets: 14,
      volume_kg: 6120,
      pr_count: 2,
      source: 'session',
    });
    expect(res.items[1]).toMatchObject({
      client_session_id: null,
      day_name: null,
      plan_name: null,
      working_sets: 2, // warm-up excluded
      volume_kg: 1080, // 10×60 + 8×60
      pr_count: 0, // baselines excluded
      source: 'log',
    });
    expect(res.next_cursor).not.toBeNull();

    const page2 = await WorkoutHistoryService.list(USER, { limit: 2, cursor: res.next_cursor! }, db as never);
    expect(page2.items.map((i) => i.id)).toEqual([uid('8008')]);
    expect(page2.next_cursor).toBeNull();
  });

  it('empty history', async () => {
    const res = await WorkoutHistoryService.list(OTHER_USER + 'x', { limit: 20 }, makeDb() as never);
    expect(res).toEqual({ items: [], next_cursor: null });
  });
});

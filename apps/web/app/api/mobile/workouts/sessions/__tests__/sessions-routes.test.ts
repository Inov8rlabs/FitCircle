import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requireMobileAuth = vi.fn();
const start = vi.fn();
const syncExercises = vi.fn();
const finish = vi.fn();
const abandon = vi.fn();
const active = vi.fn();
const detail = vi.fn();
const healthLink = vi.fn();
const share = vi.fn();
const weekly = vi.fn();

vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: (...a: unknown[]) => requireMobileAuth(...a) }));
vi.mock('@/lib/supabase-admin', () => ({
  createAdminSupabase: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
  }),
}));
vi.mock('@/lib/workouts/services/sessions-service', () => ({
  WorkoutSessionService: {
    start: (...a: unknown[]) => start(...a),
    syncExercises: (...a: unknown[]) => syncExercises(...a),
    finish: (...a: unknown[]) => finish(...a),
    abandon: (...a: unknown[]) => abandon(...a),
    active: (...a: unknown[]) => active(...a),
    detail: (...a: unknown[]) => detail(...a),
    healthLink: (...a: unknown[]) => healthLink(...a),
  },
}));
vi.mock('@/lib/workouts/services/share-service', () => ({ WorkoutShareService: { share: (...a: unknown[]) => share(...a) } }));
vi.mock('@/lib/workouts/services/volume-service', () => ({ WorkoutVolumeService: { weekly: (...a: unknown[]) => weekly(...a) } }));

import { WorkoutHttpError, premiumRequired } from '@/lib/workouts/services/sessions-common';

import { GET as volumeRoute } from '../../volume/route';
import { POST as abandonRoute } from '../[clientSessionId]/abandon/route';
import { PUT as exercisesRoute } from '../[clientSessionId]/exercises/route';
import { POST as finishRoute } from '../[clientSessionId]/finish/route';
import { PUT as startRoute, GET as detailRoute } from '../[clientSessionId]/route';
import { POST as shareRoute } from '../[clientSessionId]/share/route';
import { GET as activeRoute } from '../active/route';

const CS = '00000000-0000-4000-8000-000000008001';
const params = { params: Promise.resolve({ clientSessionId: CS }) };
const req = (body?: unknown, method = 'POST', headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost/api/mobile/workouts/sessions/${CS}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-client-timezone': 'America/Los_Angeles', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const finishBody = {
  mode: 'freestyle',
  startedAt: '2026-12-07T18:00:00Z',
  endedAt: '2026-12-07T18:48:00Z',
  activeDurationSeconds: 2880,
  exercises: [
    {
      id: '00000000-0000-4000-8000-000000060001',
      exerciseId: '00000000-0000-4000-8000-000000000101',
      position: 0,
      sets: [{ id: '00000000-0000-4000-8000-000000070001', setNumber: 1, reps: 10, weightKg: 60, isCompleted: true }],
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  requireMobileAuth.mockResolvedValue({ id: 'user-1' });
  delete process.env.WORKOUTS_ENABLED;
});
afterEach(() => {
  delete process.env.WORKOUTS_ENABLED;
});

describe('session routes', () => {
  it('401 envelope without auth; no-store on every response', async () => {
    requireMobileAuth.mockRejectedValue(new Error('Unauthorized'));
    const res = await activeRoute(req(undefined, 'GET'));
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ success: false, data: null, error: { code: 'UNAUTHORIZED' }, meta: null });
  });

  it('503 FEATURE_DISABLED when WORKOUTS_ENABLED=false', async () => {
    process.env.WORKOUTS_ENABLED = 'false';
    const res = await activeRoute(req(undefined, 'GET'));
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('FEATURE_DISABLED');
  });

  it('PUT start: 201 on create, body timezone wins over the header; 400 on a bad body', async () => {
    start.mockResolvedValue({ session: { id: 'log-1' }, created: true });
    const res = await startRoute(req({ mode: 'plan', startedAt: '2026-12-07T18:00:00Z', timezone: 'Europe/Berlin' }, 'PUT'), params);
    expect(res.status).toBe(201);
    expect(start.mock.calls[0][3]).toMatchObject({ timezone: 'Europe/Berlin' });
    expect(typeof start.mock.calls[0][3].gate).toBe('function'); // the workouts_training gate for NEW rows (§10.4)
    const body = await res.json();
    expect(body).toMatchObject({ success: true, data: { session: { id: 'log-1' } }, error: null });
    expect(typeof body.meta.requestTime).toBe('number');

    const bad = await startRoute(req({ mode: 'sprint' }, 'PUT'), params);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { mode: expect.any(String), startedAt: expect.any(String) } });
  });

  it('409 ACTIVE_SESSION_EXISTS carries data.session', async () => {
    start.mockRejectedValue(new WorkoutHttpError(409, 'ACTIVE_SESSION_EXISTS', 'busy', {}, { session: { id: 'other' } }));
    const res = await startRoute(req({ mode: 'freestyle', startedAt: '2026-12-07T18:00:00Z' }, 'PUT'), params);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ success: false, data: { session: { id: 'other' } }, error: { code: 'ACTIVE_SESSION_EXISTS' } });
  });

  it('PUT exercises: a set without isCompleted is a 400 (never silent data loss)', async () => {
    const body = { exercises: [{ ...finishBody.exercises[0], sets: [{ id: '00000000-0000-4000-8000-000000070001', setNumber: 1 }] }] };
    const res = await exercisesRoute(req(body, 'PUT'), params);
    expect(res.status).toBe(400);
    expect(syncExercises).not.toHaveBeenCalled();
  });

  it('finish: summary + legacy PRs + meta.streak; replay flagged; discard shape', async () => {
    finish.mockResolvedValue({ session: { id: 'log-1' }, summary: { version: 1 }, new_personal_records: [], replayed: false, streak: { claimed: true } });
    const res = await finishRoute(req(finishBody, 'POST', { 'x-client-features': 'workouts@1,streak_celebration' }), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ session: { id: 'log-1' }, summary: { version: 1 }, new_personal_records: [] });
    expect(body.meta.streak).toEqual({ claimed: true });
    expect(body.meta.replayed).toBeUndefined();
    expect(finish.mock.calls[0][3]).toMatchObject({ timezone: 'America/Los_Angeles' });

    finish.mockResolvedValue({ session: { id: 'log-1' }, summary: { version: 1 }, new_personal_records: [], replayed: true, streak: null });
    expect((await (await finishRoute(req(finishBody), params)).json()).meta.replayed).toBe(true);

    finish.mockResolvedValue({ session: { id: 'log-1' }, summary: null, new_personal_records: [], discarded: true, replayed: false, streak: null });
    expect((await (await finishRoute(req(finishBody), params)).json()).data).toEqual({ session: { id: 'log-1' }, summary: null, discarded: true });
  });

  it('abandon accepts an empty body; detail and share pass through', async () => {
    abandon.mockResolvedValue({ abandoned: true });
    expect((await (await abandonRoute(req(undefined), params)).json()).data).toEqual({ abandoned: true });
    detail.mockResolvedValue({ session: { id: 'x' }, summary: null });
    expect((await (await detailRoute(req(undefined, 'GET'), params)).json()).data).toEqual({ session: { id: 'x' }, summary: null });
    share.mockResolvedValue({ shared: [], skipped: [] });
    const res = await shareRoute(req({ circleIds: ['00000000-0000-4000-8000-000000006001'] }), params);
    expect(res.status).toBe(200);
    expect(share.mock.calls[0][2]).toEqual({ circleIds: ['00000000-0000-4000-8000-000000006001'], includeSets: false });
  });

  it('Pro-gated route returns error.paywall', async () => {
    weekly.mockRejectedValue(premiumRequired('workouts_analytics', 'workout_analytics'));
    const res = await volumeRoute(new NextRequest('http://localhost/api/mobile/workouts/volume'));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ code: 'PREMIUM_REQUIRED', details: { feature: 'workouts_analytics' }, paywall: { trigger: 'workout_analytics', bullets: expect.any(Array) } });
  });
});

/**
 * The 1.2.0 Pro gate `workouts_training` on every route that starts a session or saves / activates /
 * edits a plan (docs/WORKOUTS_SPEC.md §10.4). In-memory Supabase; auth + the gate decision are
 * stubbed, the access service, paywall and routes run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
const requireMobileAuth = vi.fn();
const gate = { workouts_training: false };

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: (...a: unknown[]) => requireMobileAuth(...a) }));
vi.mock('@/lib/api/route-errors', () => ({ reportRouteError: vi.fn() }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: { isFeatureAllowed: async (_u: string, key: string) => (key === 'workouts_training' ? gate.workouts_training : true) },
}));
// trial_days = 3 from remote config: the paywall must carry it (never a hard-coded 7).
vi.mock('@/lib/remote-config/service', () => ({ RemoteConfigService: { value: async () => 3 } }));
vi.mock('@/lib/workouts/services/sessions-side-effects', () => ({ afterWorkoutCompleted: vi.fn(), claimStreakForLog: vi.fn(async () => ({ claimed: false })) }));

import { USER, makeWorkoutsDb, profileRow, uuidFor } from '@/lib/workouts/services/__tests__/planning-fixtures';
import { resetLibraryCache } from '@/lib/workouts/services/library-service';

import type { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { POST as activatePlan } from '../plans/[id]/activate/route';
import { PATCH as patchExercise } from '../plans/[id]/exercises/[planExerciseId]/route';
import { POST as reorderPlan } from '../plans/[id]/reorder/route';
import { DELETE as deletePlan, PUT as putPlan } from '../plans/[id]/route';
import { GET as listPlans, POST as createPlan } from '../plans/route';
import { POST as acceptProposal } from '../proposals/[id]/accept/route';
import { POST as finishSession } from '../sessions/[clientSessionId]/finish/route';
import { PUT as startSession } from '../sessions/[clientSessionId]/route';
import { POST as instantiate } from '../templates/[key]/instantiate/route';
import { POST as skipToday } from '../today/skip/route';
import { POST as swapToday } from '../today/swap/route';

const BASE = 'http://localhost/api/mobile/workouts';
const PLAN_ID = uuidFor('gate-plan');
const PE_ID = uuidFor('gate-pe');
const CS = uuidFor('gate-session');

function req(path: string, method: string, body?: unknown) {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-client-timezone': 'UTC', 'x-app-platform': 'ios', 'x-app-version': '1.2.0' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as any;
}
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const NOW = Date.now();
const iso = (ms: number) => new Date(NOW + ms).toISOString();

beforeEach(() => {
  db = makeWorkoutsDb({ profile: profileRow() });
  // A free member who never had a trial or store subscription (trial-eligible).
  Object.assign(db.getRows('profiles')[0], { subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null, trial_started_at: null, trial_ends_at: null, trial_converted_at: null });
  resetLibraryCache();
  requireMobileAuth.mockResolvedValue({ id: USER });
  gate.workouts_training = false;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const PLAN_SAVE_ROUTES: Array<[string, () => Promise<Response>]> = [
  ['POST /plans', () => createPlan(req('/plans', 'POST', { name: 'Mine', days: [] }))],
  ['PUT /plans/{id}', () => putPlan(req(`/plans/${PLAN_ID}`, 'PUT', { name: 'Renamed' }), params({ id: PLAN_ID }))],
  ['POST /plans/{id}/activate', () => activatePlan(req(`/plans/${PLAN_ID}/activate`, 'POST', {}), params({ id: PLAN_ID }))],
  ['POST /plans/{id}/reorder', () => reorderPlan(req(`/plans/${PLAN_ID}/reorder`, 'POST', { dayIds: [] }), params({ id: PLAN_ID }))],
  ['PATCH /plans/{id}/exercises/{pe}', () => patchExercise(req(`/plans/${PLAN_ID}/exercises/${PE_ID}`, 'PATCH', { targetSets: 4 }), params({ id: PLAN_ID, planExerciseId: PE_ID }))],
  ['POST /templates/{key}/instantiate', () => instantiate(req('/templates/full_body_3x/instantiate', 'POST', {}), params({ key: 'full_body_3x' }))],
  ['POST /today/swap', () => swapToday(req('/today/swap', 'POST', { planDayId: uuidFor('d') }))],
  ['POST /today/skip', () => skipToday(req('/today/skip', 'POST', {}))],
  ['POST /proposals/{id}/accept', () => acceptProposal(req(`/proposals/${uuidFor('p')}/accept`, 'POST', {}), params({ id: uuidFor('p') }))],
];

describe('blocked (free member, gate live)', () => {
  it.each(PLAN_SAVE_ROUTES)('%s → 403 PREMIUM_REQUIRED with the workout_plan_save paywall', async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({
      success: false,
      data: null,
      error: {
        code: 'PREMIUM_REQUIRED',
        details: { feature: 'workouts_training', access_state: 'free' },
        paywall: {
          trigger: 'workout_plan_save',
          headline: 'Save your plan with Pro',
          cta: 'Start 3-day free trial',
          trial_eligible: true,
          trial_days: 3,
        },
      },
      meta: null,
    });
    expect(body.error.paywall.bullets).toHaveLength(3);
  });

  it('PUT /sessions/{id} (new session) → 403 with the workout_start paywall; no row; a gate event is counted', async () => {
    const res = await startSession(req(`/sessions/${CS}`, 'PUT', { mode: 'freestyle', startedAt: iso(-60_000) }), params({ clientSessionId: CS }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatchObject({ code: 'PREMIUM_REQUIRED', paywall: { trigger: 'workout_start', headline: 'Start training with Pro' } });
    expect(db.getRows('exercise_logs')).toHaveLength(0);
    await vi.waitFor(() => expect(db.getRows('workout_gate_events')).toHaveLength(1));
    expect(db.getRows('workout_gate_events')[0]).toMatchObject({ user_id: USER, paywall_trigger: 'workout_start', action: 'session_start', access_state: 'free', platform: 'ios', app_version: '1.2.0' });
  });

  it('a trial that ended: trial_ended in details, no trial offered again (Subscribe)', async () => {
    db.getRows('profiles')[0].subscription_tier = 'free';
    Object.assign(db.getRows('profiles')[0], { subscription_platform: 'app_store', subscription_status: 'cancelled', trial_started_at: iso(-8 * 86_400_000), trial_ends_at: iso(-86_400_000), subscription_expires_at: iso(-86_400_000) });
    const res = await createPlan(req('/plans', 'POST', { name: 'Mine', days: [] }));
    const body = await res.json();
    expect(body.error.details.access_state).toBe('trial_ended');
    expect(body.error.paywall).toMatchObject({ cta: 'Subscribe', trial_eligible: false });
  });

  it('a session started while Pro (offline start, trial ended since) is still created', async () => {
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'free', subscription_platform: 'app_store', subscription_status: 'cancelled', trial_started_at: iso(-8 * 86_400_000), trial_ends_at: iso(-3_600_000), subscription_expires_at: iso(-3_600_000) });
    const res = await startSession(req(`/sessions/${CS}`, 'PUT', { mode: 'freestyle', startedAt: iso(-2 * 3_600_000) }), params({ clientSessionId: CS }));
    expect(res.status).toBe(201);
  });

  it('an offline whole-session finish started after the end → 403 workout_start', async () => {
    const res = await finishSession(
      req(`/sessions/${CS}/finish`, 'POST', { mode: 'freestyle', planDayId: null, startedAt: iso(-3_600_000), endedAt: iso(-60_000), activeDurationSeconds: 1800, perceivedEffort: 3, notes: null, shortenedToMinutes: null, exercises: [] }),
      params({ clientSessionId: CS })
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error.paywall.trigger).toBe('workout_start');
  });

  it('reads and DELETE stay open (a free member can see and delete their saved plan)', async () => {
    expect((await listPlans(req('/plans', 'GET'))).status).toBe(200);
    expect((await deletePlan(req(`/plans/${PLAN_ID}`, 'DELETE'), params({ id: PLAN_ID }))).status).not.toBe(403);
  });
});

describe('allowed (Pro / trial / pass, or the gate open)', () => {
  it('the gate does not answer for any route; the route runs as before', async () => {
    gate.workouts_training = true;
    for (const [, call] of PLAN_SAVE_ROUTES) {
      const res = await call();
      expect(res.status).not.toBe(403);
    }
    const res = await startSession(req(`/sessions/${CS}`, 'PUT', { mode: 'freestyle', startedAt: iso(-60_000) }), params({ clientSessionId: CS }));
    expect(res.status).toBe(201);
    expect(db.getRows('workout_gate_events')).toHaveLength(0);
  });
});

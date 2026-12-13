/**
 * Route tests for /api/mobile/workouts/today[/skip|/swap] with an in-memory Supabase
 * (docs/WORKOUTS_SPEC.md §3.6, §5). "Now" = Monday 2026-12-07 12:00 in Los Angeles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
const requireMobileAuth = vi.fn();
const pro = { workouts_unlimited_plans: false, workouts_progression: false, workouts_analytics: false, workouts_training: true };

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: (...a: unknown[]) => requireMobileAuth(...a) }));
vi.mock('@/lib/api/route-errors', () => ({ reportRouteError: vi.fn() }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: { isFeatureAllowed: async (_u: string, key: keyof typeof pro) => pro[key] ?? true },
}));
vi.mock('@/lib/remote-config/service', () => ({ RemoteConfigService: { value: async () => 3 } }));

import { USER, bySlug, makeWorkoutsDb, profileRow, seedSession, uuidFor } from '@/lib/workouts/services/__tests__/planning-fixtures';
import { resetLibraryCache } from '@/lib/workouts/services/library-service';

import type { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { POST as instantiate } from '../../templates/[key]/instantiate/route';
import { GET as getToday } from '../route';
import { POST as skipToday } from '../skip/route';
import { POST as swapToday } from '../swap/route';

const BASE = 'http://localhost/api/mobile/workouts';
const req = (path: string, method = 'GET', body?: unknown) =>
  new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-client-timezone': 'America/Los_Angeles' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as any;
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

async function today(path = '/today') {
  const res = await getToday(req(path));
  return { status: res.status, body: await res.json() };
}

async function startTemplate(key = 'full_body_3x', body: Record<string, unknown> = {}) {
  const res = await instantiate(req(`/templates/${key}/instantiate`, 'POST', body), params({ key }));
  expect(res.status).toBe(201);
  return (await res.json()).data.plan;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-07T20:00:00Z'));
  db = makeWorkoutsDb({ profile: profileRow() });
  resetLibraryCache();
  requireMobileAuth.mockResolvedValue({ id: USER });
  pro.workouts_progression = false;
  pro.workouts_analytics = false;
  pro.workouts_training = true;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GET /today kinds', () => {
  it('needs_profile when the profile flow is not finished', async () => {
    db = makeWorkoutsDb({ profile: profileRow({ completed_at: null }) });
    const { status, body } = await today();
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      date: '2026-12-07',
      kind: 'needs_profile',
      plan: null,
      day: null,
      exercises: [],
      next: null,
      active_session: null,
      recovery: null,
      auto_targets: { enabled: false, locked: true },
      actions: { can_shorten: false, can_swap: false, can_skip: false },
    });
  });

  it('no_plan with a profile but no active plan', async () => {
    expect((await today()).body.data.kind).toBe('no_plan');
  });

  it('workout: rotation day 0 with prescriptions, next day, actions', async () => {
    const plan = await startTemplate();
    const { body } = await today();
    const d = body.data;
    expect(d.kind).toBe('workout');
    expect(d.plan).toEqual({ id: plan.id, name: 'Full Body 3x', source: 'template', week_number: 1, is_deload_week: false });
    expect(d.day).toMatchObject({ id: plan.days[0].id, name: 'Full Body A', position: 0, estimated_minutes: 30, shortened_to_minutes: null });
    expect(d.day.focus_muscles[0]).toBe('quads');
    expect(d.exercises).toHaveLength(5);
    expect(d.exercises[0]).toMatchObject({
      plan_exercise_id: plan.days[0].exercises[0].id,
      is_main: true,
      dropped: false,
      last_time: null,
      load: { mode: 'calibrate', weight_kg: null, display_weight: null },
    });
    expect(d.next).toEqual({ day_id: plan.days[1].id, day_name: 'Full Body B', date: null });
    expect(d.actions).toEqual({ can_shorten: true, can_swap: true, can_skip: true });
  });

  it('free user with history sees last time, never an engine number', async () => {
    await startTemplate();
    seedSession(db, {
      logId: uuidFor('log-sq'),
      date: '2026-12-04',
      exerciseSlug: 'barbell-back-squat',
      sets: [
        { reps: 8, weight_kg: 100 },
        { reps: 8, weight_kg: 100 },
      ],
    });
    db.seed('exercise_progress', [
      {
        user_id: USER,
        exercise_id: bySlug('barbell-back-squat').id,
        rep_scheme: '6-8',
        mode: 'double',
        calibrated: true,
        working_weight_kg: 102.5,
        e1rm_kg: 126.67,
        rep_min: 6,
        rep_max: 8,
        next_target_reps: 6,
        stall_count: 0,
        linear_miss_count: 0,
        top_of_range_streak: 0,
        last_performed_at: '2026-12-04T18:00:00Z',
        last_decision: { reason: 'increase', from_kg: 100, to_kg: 102.5, log_id: uuidFor('log-sq'), before: null },
      },
    ]);
    const free = (await today()).body.data.exercises[0];
    expect(free.load).toMatchObject({ mode: 'last_time', weight_kg: 100, locked: true });
    expect(free.last_time.date).toBe('2026-12-04');

    pro.workouts_progression = true;
    const res = (await today()).body.data;
    expect(res.auto_targets).toEqual({ enabled: true, locked: false });
    expect(res.exercises[0].load).toMatchObject({ mode: 'engine', weight_kg: 102.5, reason: 'increase', locked: false });
  });

  it('recovery (Pro analytics): fatigued primary muscles warn, the exercise carries caution; free → null', async () => {
    await startTemplate();
    // 8 hard squat sets ~27 h ago: each primary 8 × 0.63 ≈ 5.0 → score 84 fatigued (§6.10).
    seedSession(db, {
      logId: uuidFor('log-heavy'),
      date: '2026-12-06',
      exerciseSlug: 'barbell-back-squat',
      sets: Array.from({ length: 8 }, () => ({ reps: 8, weight_kg: 80 })),
    });
    const free = (await today()).body.data;
    expect(free.recovery).toBeNull();
    expect(free.exercises[0].caution).toBeNull();

    pro.workouts_analytics = true;
    const d = (await today()).body.data;
    const primary = bySlug('barbell-back-squat').primary_muscle_groups as string[];
    expect(d.recovery.warnings).toEqual(primary.map((muscle) => ({ muscle, state: 'fatigued' })));
    expect(primary[0]).toBe('quads');
    const squat = d.exercises.find((e: any) => e.exercise.slug === 'barbell-back-squat');
    expect(squat.caution).toEqual({ kind: 'recovering', text: 'Your quads are still recovering.' });
    const bench = d.exercises.find((e: any) => e.exercise.slug === 'barbell-bench-press');
    expect(bench.caution).toBeNull();
  });

  it('recovery: nothing fatigued → null; a pain flag wins over recovering', async () => {
    pro.workouts_analytics = true;
    await startTemplate();
    expect((await today()).body.data.recovery).toBeNull();
    seedSession(db, {
      logId: uuidFor('log-pain'),
      date: '2026-12-06',
      exerciseSlug: 'barbell-back-squat',
      sets: Array.from({ length: 8 }, (_, i) => ({ reps: 8, weight_kg: 80, pain_flag: i === 7 })),
    });
    const d = (await today()).body.data;
    expect(d.recovery?.warnings.map((w: any) => w.muscle)).toContain('quads');
    expect(d.exercises[0].caution.kind).toBe('pain_recent');
  });

  it('?minutes=20 shortens (dropped rows stay, flagged)', async () => {
    await startTemplate();
    const { body } = await today('/today?minutes=20');
    expect(body.data.day).toMatchObject({ estimated_minutes: 20, shortened_to_minutes: 20 });
    expect(body.data.exercises.filter((e: any) => e.dropped).map((e: any) => e.exercise.slug)).toEqual([
      'seated-cable-row',
      'dumbbell-lateral-raise',
      'plank',
    ]);
    expect((await today('/today?minutes=25')).status).toBe(400);
  });

  it('in_progress: an open live session wins', async () => {
    const plan = await startTemplate();
    seedSession(db, {
      logId: uuidFor('live'),
      date: '2026-12-07',
      exerciseSlug: 'barbell-back-squat',
      sets: [],
      status: 'in_progress',
      planId: plan.id,
      planDayId: plan.days[0].id,
    });
    const { body } = await today();
    expect(body.data.kind).toBe('in_progress');
    expect(body.data.active_session).toEqual({
      client_session_id: uuidFor('client:' + uuidFor('live')),
      id: uuidFor('live'),
      started_at: '2026-12-07T17:00:00Z',
      plan_day_id: plan.days[0].id,
      day_name: 'Full Body A',
    });
    expect(body.data.exercises).toEqual([]);
  });

  it('done: a completed session for this plan today; next = advanced rotation day', async () => {
    const plan = await startTemplate();
    seedSession(db, {
      logId: uuidFor('done'),
      date: '2026-12-07',
      exerciseSlug: 'barbell-back-squat',
      sets: [{ reps: 8, weight_kg: 60 }],
      planId: plan.id,
      planDayId: plan.days[0].id,
    });
    db.getRows('workout_plans')[0].rotation_index = 1; // finish advanced it
    const { body } = await today();
    expect(body.data.kind).toBe('done');
    expect(body.data.done_session_id).toBe(uuidFor('done'));
    expect(body.data.next).toEqual({ day_id: plan.days[1].id, day_name: 'Full Body B', date: null });
  });

  it('rest on a fixed plan off-day, with next.date', async () => {
    await startTemplate('upper_lower_4x'); // Mon, Tue, Thu, Fri
    vi.setSystemTime(new Date('2026-12-09T20:00:00Z')); // Wednesday
    const { body } = await today();
    expect(body.data.kind).toBe('rest');
    expect(body.data.next).toMatchObject({ day_name: 'Upper B', date: '2026-12-10' });
    expect(body.data.actions).toEqual({ can_shorten: false, can_swap: true, can_skip: false });
  });
});

describe('POST /today/skip and /today/swap', () => {
  it('skip → skipped (rotation untouched); swap clears the skip', async () => {
    const plan = await startTemplate();
    const skipped = await skipToday(req('/today/skip', 'POST'));
    expect(skipped.status).toBe(200);
    const s = (await skipped.json()).data.today;
    expect(s.kind).toBe('skipped');
    expect(s.next).toEqual({ day_id: plan.days[0].id, day_name: 'Full Body A', date: '2026-12-08' });
    expect(db.getRows('workout_plans')[0]).toMatchObject({ skipped_on: '2026-12-07', rotation_index: 0 });

    const swapped = await swapToday(req('/today/swap', 'POST', { planDayId: plan.days[2].id }));
    const t = (await swapped.json()).data.today;
    expect(t.kind).toBe('workout');
    expect(t.day.name).toBe('Full Body C');
    expect(db.getRows('workout_plans')[0]).toMatchObject({
      skipped_on: null,
      today_override: { date: '2026-12-07', plan_day_id: plan.days[2].id },
    });

    const cleared = (await (await swapToday(req('/today/swap', 'POST', { planDayId: null }))).json()).data.today;
    expect(cleared.day.name).toBe('Full Body A');
  });

  it('swap to a day of another plan → 400; no active plan → 404', async () => {
    expect((await swapToday(req('/today/swap', 'POST', { planDayId: uuidFor('x') }))).status).toBe(404);
    await startTemplate();
    expect((await swapToday(req('/today/swap', 'POST', { planDayId: uuidFor('x') }))).status).toBe(400);
    expect((await swapToday(req('/today/swap', 'POST', {}))).status).toBe(400);
  });

  it('skip without an active plan → 404', async () => {
    expect((await skipToday(req('/today/skip', 'POST'))).status).toBe(404);
  });
});

describe('1.2.0 Pro gate (§10.4): Today for a member without workouts_training', () => {
  it('workout → locked + the trial-aware workout_start paywall; the plan is still shown', async () => {
    const plan = await startTemplate();
    pro.workouts_training = false;
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'free', subscription_platform: null, trial_started_at: null });
    const { status, body } = await today();
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ kind: 'workout', locked: true, plan: { id: plan.id }, day: { name: 'Full Body A' } });
    expect(body.data.paywall).toMatchObject({ trigger: 'workout_start', headline: 'Start training with Pro', cta: 'Start 3-day free trial', trial_eligible: true, trial_days: 3 });
  });

  it('in_progress is never locked (a session started while Pro can be finished)', async () => {
    const plan = await startTemplate();
    seedSession(db, { logId: uuidFor('live2'), date: '2026-12-07', exerciseSlug: 'barbell-back-squat', sets: [], status: 'in_progress', planId: plan.id, planDayId: plan.days[0].id });
    pro.workouts_training = false;
    const { body } = await today();
    expect(body.data).toMatchObject({ kind: 'in_progress', locked: false });
    expect(body.data).not.toHaveProperty('paywall');
  });

  it('gate open (Pro / trial / pass / no gate row): no locked field, no paywall (old shape)', async () => {
    await startTemplate();
    const { body } = await today();
    expect(body.data.kind).toBe('workout');
    expect(body.data).not.toHaveProperty('locked');
    expect(body.data).not.toHaveProperty('paywall');
  });
});

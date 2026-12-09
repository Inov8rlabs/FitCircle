/**
 * Route tests for /api/mobile/workouts/{profile,library,templates,plans} with an in-memory
 * Supabase (docs/WORKOUTS_SPEC.md §3.1, §3.3–§3.5). Auth, entitlements and remote config are
 * stubbed; everything else (services, engine, adaptation) runs for real against the seed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
const requireMobileAuth = vi.fn();
const pro = { workouts_unlimited_plans: false, workouts_progression: false };

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: (...a: unknown[]) => requireMobileAuth(...a) }));
vi.mock('@/lib/api/route-errors', () => ({ reportRouteError: vi.fn() }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: {
    isFeatureAllowed: async (_u: string, key: keyof typeof pro) => pro[key] ?? true,
  },
}));
vi.mock('@/lib/remote-config/service', () => ({ RemoteConfigService: { value: async () => 3 } }));

import {
  USER,
  bySlug,
  customExerciseRow,
  makeWorkoutsDb,
  profileRow,
  seedSession,
  uuidFor,
} from '@/lib/workouts/services/__tests__/planning-fixtures';
import { resetLibraryCache } from '@/lib/workouts/services/library-service';

import type { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { GET as getLibraryDetail } from '../../library/[idOrSlug]/route';
import { GET as getSubstitutes } from '../../library/[idOrSlug]/substitutes/route';
import { GET as getLibrary } from '../../library/route';
import { GET as getProfile, PUT as putProfile } from '../../profile/route';
import { POST as instantiate } from '../../templates/[key]/instantiate/route';
import { GET as getTemplate } from '../../templates/[key]/route';
import { GET as listTemplates } from '../../templates/route';
import { POST as activatePlan } from '../[id]/activate/route';
import { PATCH as patchExercise } from '../[id]/exercises/[planExerciseId]/route';
import { POST as reorderPlan } from '../[id]/reorder/route';
import { DELETE as deletePlan, GET as getPlan, PUT as putPlan } from '../[id]/route';
import { GET as listPlans, POST as createPlan } from '../route';

const BASE = 'http://localhost/api/mobile/workouts';

function req(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-client-timezone': 'America/Los_Angeles', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as any;
}
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

async function json(res: Response) {
  return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
}

beforeEach(() => {
  db = makeWorkoutsDb({ profile: profileRow() });
  resetLibraryCache();
  requireMobileAuth.mockResolvedValue({ id: USER });
  pro.workouts_unlimited_plans = false;
  pro.workouts_progression = false;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.WORKOUTS_ENABLED;
  vi.restoreAllMocks();
});

// ============================================================================
// Common
// ============================================================================

describe('common route behaviour', () => {
  it('401 envelope when auth fails; no-store', async () => {
    requireMobileAuth.mockRejectedValue(new Error('Unauthorized'));
    const { status, body, cache } = await json(await getProfile(req('/profile')));
    expect(status).toBe(401);
    expect(body).toMatchObject({ success: false, data: null, error: { code: 'UNAUTHORIZED' }, meta: null });
    expect(cache).toBe('no-store');
  });

  it('WORKOUTS_ENABLED=false → 503 FEATURE_DISABLED', async () => {
    process.env.WORKOUTS_ENABLED = 'false';
    const { status, body } = await json(await listTemplates(req('/templates')));
    expect(status).toBe(503);
    expect(body.error.code).toBe('FEATURE_DISABLED');
  });

  it('missing 142 tables → 503 FEATURE_DISABLED with details.code SCHEMA_PENDING', async () => {
    const real = db.from.bind(db);
    (db as any).from = (t: string) =>
      t === 'training_profiles'
        ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: '42P01', message: 'relation does not exist' } }) }) }) }
        : real(t);
    const { status, body } = await json(await getProfile(req('/profile')));
    expect(status).toBe(503);
    expect(body.error).toMatchObject({ code: 'FEATURE_DISABLED', details: { code: 'SCHEMA_PENDING' } });
  });

  it('invalid JSON → 400 VALIDATION_ERROR', async () => {
    const r = new Request(`${BASE}/profile`, { method: 'PUT', body: '{nope' }) as any;
    const { status, body } = await json(await putProfile(r));
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });
});

// ============================================================================
// Profile (§3.1)
// ============================================================================

describe('training profile', () => {
  it('GET without a row → profile null + prefill (unit, onboarding level, header tz)', async () => {
    db = makeWorkoutsDb({ profile: null, unit: 'lb' });
    const { status, body } = await json(await getProfile(req('/profile')));
    expect(status).toBe(200);
    expect(body.data).toEqual({
      profile: null,
      prefill: { goal: null, experience: 'intermediate', days_per_week: null, unit: 'lb', timezone: 'America/Los_Angeles' },
    });
  });

  it('PUT creates the row, merges PAR-Q limitations, writes the unit, completes once', async () => {
    db = makeWorkoutsDb({ profile: null });
    const res = await json(
      await putProfile(
        req('/profile', 'PUT', {
          goal: 'build_muscle',
          experience: 'beginner',
          daysPerWeek: 3,
          scheduleMode: 'fixed',
          weekdays: [5, 1, 3],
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
            pregnant: true,
          },
          clearanceAcknowledged: true,
          unit: 'lb',
          complete: true,
        })
      )
    );
    expect(res.status).toBe(200);
    const p = res.body.data.profile;
    expect(p).toMatchObject({
      goal: 'build_muscle',
      schedule_mode: 'fixed',
      weekdays: [1, 3, 5],
      preferred_time: '18:30',
      active_equipment_profile: 'home',
      limitations: ['knee', 'pregnancy'],
      unit: 'lb',
      timezone: 'America/Los_Angeles',
    });
    expect(p.parq).toMatchObject({ needs_clearance: true, answers: { bone_joint: true, pregnant: true } });
    expect(p.completed_at).toBeTruthy();
    expect(p.equipment_profiles[1]).toEqual({ key: 'home', equipment: ['dumbbell', 'band', 'bodyweight'] });
    expect(db.getRows('profiles')[0].weight_unit_preference).toBe('lb');

    const firstCompleted = p.completed_at;
    const again = await json(await putProfile(req('/profile', 'PUT', { sessionMinutes: 60, complete: true })));
    expect(again.body.data.profile.completed_at).toBe(firstCompleted);
    expect(again.body.data.profile.session_minutes).toBe(60);
    expect(again.body.data.profile.goal).toBe('build_muscle');
  });

  it('fixed schedule needs weekdays.length = daysPerWeek (merged with the stored row)', async () => {
    const { status, body } = await json(await putProfile(req('/profile', 'PUT', { scheduleMode: 'fixed', weekdays: [1, 3] })));
    expect(status).toBe(400);
    expect(body.error.details).toHaveProperty('weekdays');
  });

  it('complete requires goal, experience, daysPerWeek, sessionMinutes', async () => {
    db = makeWorkoutsDb({ profile: null });
    const { status, body } = await json(await putProfile(req('/profile', 'PUT', { goal: 'build_habit', complete: true })));
    expect(status).toBe(400);
    expect(Object.keys(body.error.details).sort()).toEqual(['daysPerWeek', 'experience', 'sessionMinutes']);
  });

  it('rejects unknown keys and bad enums', async () => {
    expect((await putProfile(req('/profile', 'PUT', { goal: 'get_huge' }))).status).toBe(400);
    expect((await putProfile(req('/profile', 'PUT', { favouriteColour: 'red' }))).status).toBe(400);
  });
});

// ============================================================================
// Library (§3.3)
// ============================================================================

describe('library', () => {
  it('lists core exercises with availability flags; customs of other users never leak', async () => {
    db.seed('exercises', [customExerciseRow('My Cable Thing'), customExerciseRow('Their Thing', '22222222-2222-4222-8222-222222222222')]);
    const { status, body } = await json(await getLibrary(req('/library?limit=10')));
    expect(status).toBe(200);
    expect(body.data.items[0]).toMatchObject({ name: 'My Cable Thing', is_custom: true, available: true, contraindicated: false });
    expect(body.data.items.some((i: any) => i.name === 'Their Thing')).toBe(false);
    expect(body.data.next_cursor).toBeTruthy();
  });

  it('search + available filter honour the active equipment profile and limitations', async () => {
    db = makeWorkoutsDb({ profile: profileRow({ active_equipment_profile: 'travel', limitations: ['wrist'] }) });
    const { body } = await json(await getLibrary(req('/library?available=1&limit=100')));
    for (const i of body.data.items) {
      expect(i.equipment_needed.every((e: string) => e === 'band' || e === 'bodyweight')).toBe(true);
      expect(i.contraindicated).toBe(false);
    }
    const search = await json(await getLibrary(req('/library?q=goblet')));
    expect(search.body.data.items[0].slug).toBe('goblet-squat');
  });

  it('400 on unknown filter values', async () => {
    expect((await getLibrary(req('/library?muscle=pecs'))).status).toBe(400);
  });

  it('detail by slug and by id; for_you from completed sessions; 404 for others\' customs', async () => {
    seedSession(db, { logId: uuidFor('log-1'), date: '2026-12-01', exerciseSlug: 'barbell-bench-press', sets: [{ reps: 5, weight_kg: 80 }] });
    seedSession(db, { logId: uuidFor('log-2'), date: '2026-12-04', exerciseSlug: 'barbell-bench-press', sets: [{ reps: 5, weight_kg: 82.5 }] });
    seedSession(db, {
      logId: uuidFor('log-3'),
      date: '2026-12-06',
      exerciseSlug: 'barbell-bench-press',
      sets: [{ reps: 5, weight_kg: 90 }],
      status: 'in_progress',
    });
    db.seed('personal_records', [
      { id: 'pr1', user_id: USER, exercise_id: bySlug('barbell-bench-press').id, kind: 'e1rm', value: 93.5, weight_kg: 80, reps: 5, achieved_at: '2026-12-01T18:00:00Z' },
      { id: 'pr2', user_id: USER, exercise_id: bySlug('barbell-bench-press').id, kind: 'e1rm', value: 96.25, weight_kg: 82.5, reps: 5, achieved_at: '2026-12-04T18:00:00Z' },
    ]);
    const bySlugRes = await json(await getLibraryDetail(req('/library/barbell-bench-press'), params({ idOrSlug: 'barbell-bench-press' })));
    expect(bySlugRes.status).toBe(200);
    expect(bySlugRes.body.data.exercise).toMatchObject({ slug: 'barbell-bench-press', media: null, substitution_group: 'horizontal_press_chest' });
    expect(bySlugRes.body.data.for_you).toMatchObject({
      available: true,
      contraindicated: false,
      session_count: 2,
      last_performed_on: '2026-12-04',
      best_e1rm_kg: 96.25,
    });
    expect(bySlugRes.body.data.for_you.records).toHaveLength(1);

    const id = bySlug('barbell-bench-press').id;
    expect((await getLibraryDetail(req(`/library/${id}`), params({ idOrSlug: id }))).status).toBe(200);

    const theirs = customExerciseRow('Theirs', '22222222-2222-4222-8222-222222222222');
    db.seed('exercises', [theirs]);
    expect((await getLibraryDetail(req(`/library/${theirs.id}`), params({ idOrSlug: theirs.id }))).status).toBe(404);
    expect((await getLibraryDetail(req('/library/nope'), params({ idOrSlug: 'nope' }))).status).toBe(404);
  });

  it('substitutes ordered by §4.3, contraindicated excluded unless asked', async () => {
    db = makeWorkoutsDb({ profile: profileRow({ limitations: ['shoulder'] }) });
    const { status, body } = await json(
      await getSubstitutes(req('/library/barbell-bench-press/substitutes?reason=equipment&limit=5'), params({ idOrSlug: 'barbell-bench-press' }))
    );
    expect(status).toBe(200);
    expect(body.data.items.length).toBeLessThanOrEqual(5);
    for (const i of body.data.items) {
      expect(i.slug).not.toBe('barbell-bench-press');
      expect(i.contraindicated).toBe(false);
      expect(['same_group', 'same_pattern']).toContain(i.rank_reason);
    }
  });
});

// ============================================================================
// Templates (§3.4)
// ============================================================================

describe('templates', () => {
  it('lists 8 templates with fits_profile', async () => {
    const { status, body } = await json(await listTemplates(req('/templates')));
    expect(status).toBe(200);
    expect(body.data.items).toHaveLength(8);
    expect(body.data.items[0].fits_profile).toBe(true);
  });

  it('detail = adapted preview + adaptations; unknown key → 404', async () => {
    db = makeWorkoutsDb({ profile: profileRow({ active_equipment_profile: 'home' }) });
    const { status, body } = await json(await getTemplate(req('/templates/full_body_3x'), params({ key: 'full_body_3x' })));
    expect(status).toBe(200);
    expect(body.data.preview.days).toHaveLength(3);
    expect(body.data.adaptations.length).toBeGreaterThan(0);
    for (const a of body.data.adaptations) expect(a.reason).toBe('equipment');
    expect((await getTemplate(req('/templates/nope'), params({ key: 'nope' }))).status).toBe(404);
  });

  it('instantiate creates + activates a template plan; adapted rows remember substituted_from', async () => {
    db = makeWorkoutsDb({ profile: profileRow({ experience: 'beginner' }) });
    const { status, body } = await json(await instantiate(req('/templates/upper_lower_4x/instantiate', 'POST', {}), params({ key: 'upper_lower_4x' })));
    expect(status).toBe(201);
    const plan = body.data.plan;
    expect(plan).toMatchObject({
      source: 'template',
      template_key: 'upper_lower_4x',
      template_version: 1,
      status: 'active',
      schedule_mode: 'fixed',
      weekdays: [1, 2, 4, 5],
      rotation_index: 0,
      started_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      week_number: 1,
      version: 1,
    });
    const upperB = plan.days[2];
    const assisted = upperB.exercises.find((e: any) => e.exercise.slug === 'assisted-pull-up');
    expect(assisted.substituted_from.slug).toBe('pull-up');
    expect(assisted.progression_rule).toBe('assisted');
    expect(db.getRows('plan_days')).toHaveLength(4);
  });

  it('instantiate with fixed weekdays on a rotation template cycles days; too few weekdays → 400', async () => {
    const ok = await json(
      await instantiate(req('/templates/strength_5x5/instantiate', 'POST', { scheduleMode: 'fixed', weekdays: [1, 3, 5], activate: false, name: 'Barbell' }), params({ key: 'strength_5x5' }))
    );
    expect(ok.status).toBe(201);
    expect(ok.body.data.plan).toMatchObject({ name: 'Barbell', status: 'inactive', schedule_mode: 'fixed', weekdays: [1, 3, 5], week_number: null });
    expect(ok.body.data.plan.days.map((d: any) => d.name)).toEqual(['Workout A', 'Workout B', 'Workout A']);
    const bad = await json(
      await instantiate(req('/templates/full_body_3x/instantiate', 'POST', { scheduleMode: 'fixed', weekdays: [1] }), params({ key: 'full_body_3x' }))
    );
    expect(bad.status).toBe(400);
  });

  it('free plan limit: 4th saved plan → 403 PREMIUM_REQUIRED with paywall; Pro unlimited; archived don\'t count', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await instantiate(req('/templates/ppl_3x/instantiate', 'POST', { activate: false }), params({ key: 'ppl_3x' }))).status).toBe(201);
    }
    const { status, body } = await json(await instantiate(req('/templates/ppl_3x/instantiate', 'POST', {}), params({ key: 'ppl_3x' })));
    expect(status).toBe(403);
    expect(body.error).toMatchObject({
      code: 'PREMIUM_REQUIRED',
      details: { feature: 'workouts_unlimited_plans', limit: 3, used: 3 },
      paywall: { trigger: 'workout_plan_limit', headline: 'Save as many plans as you like', cta: 'Unlock Fitzy Pro' },
    });
    expect(body.error.paywall.bullets).toHaveLength(3);

    const first = db.getRows('workout_plans')[0];
    expect((await deletePlan(req(`/plans/${first.id}`, 'DELETE'), params({ id: first.id }))).status).toBe(200);
    expect((await instantiate(req('/templates/ppl_3x/instantiate', 'POST', {}), params({ key: 'ppl_3x' }))).status).toBe(201);

    pro.workouts_unlimited_plans = true;
    expect((await instantiate(req('/templates/ppl_3x/instantiate', 'POST', {}), params({ key: 'ppl_3x' }))).status).toBe(201);
    const list = await json(await listPlans(req('/plans')));
    expect(list.body.data.limits).toEqual({ max_saved: null, saved: 4 });
  });
});

// ============================================================================
// Plans (§3.5)
// ============================================================================

const write = (overrides: Record<string, unknown> = {}) => ({
  name: 'Push Pull',
  goal: 'build_muscle',
  scheduleMode: 'rotation',
  days: [
    {
      name: 'Push',
      exercises: [
        { exerciseId: bySlug('barbell-bench-press').id, targetSets: 3, repMin: 6, repMax: 10, isMain: true },
        { exerciseId: bySlug('dumbbell-lateral-raise').id, repMin: 12, repMax: 15 },
      ],
    },
    { name: 'Pull', exercises: [{ exerciseId: bySlug('barbell-row').id, repMin: 6, repMax: 10, isMain: true }] },
  ],
  ...overrides,
});

async function createManual(overrides: Record<string, unknown> = {}) {
  const res = await json(await createPlan(req('/plans', 'POST', write(overrides))));
  expect(res.status).toBe(201);
  return res.body.data.plan;
}

describe('plans', () => {
  it('POST manual plan applies defaults (rest, rule) and returns the Plan DTO', async () => {
    const plan = await createManual();
    expect(plan).toMatchObject({ source: 'manual', status: 'inactive', version: 1, weekdays: [], week_number: null });
    const [bench, raise] = plan.days[0].exercises;
    expect(bench).toMatchObject({ target_rir: 2, rest_seconds: 120, progression_rule: 'double', is_main: true, position: 0 });
    expect(raise).toMatchObject({ target_sets: 3, rest_seconds: 75, progression_rule: 'double' });
    expect(plan.days[0].estimated_minutes).toBeGreaterThan(0);
    expect(plan.days[0].focus_muscles[0]).toBe('chest');
  });

  it('POST validates: unknown exercise, fixed mode without weekdays, other users\' custom exercises', async () => {
    const unknown = await json(
      await createPlan(req('/plans', 'POST', write({ days: [{ name: 'X', exercises: [{ exerciseId: uuidFor('nope'), repMin: 8 }] }] })))
    );
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.details).toHaveProperty(['days.0.exercises.0.exerciseId']);
    expect((await createPlan(req('/plans', 'POST', write({ scheduleMode: 'fixed' })))).status).toBe(400);
    const theirs = customExerciseRow('Theirs', '22222222-2222-4222-8222-222222222222');
    db.seed('exercises', [theirs]);
    expect(
      (await createPlan(req('/plans', 'POST', write({ days: [{ name: 'X', exercises: [{ exerciseId: theirs.id, repMin: 8 }] }] })))).status
    ).toBe(400);
  });

  it('own custom exercises are allowed', async () => {
    const mine = customExerciseRow('Mine');
    db.seed('exercises', [mine]);
    const plan = await createManual({ days: [{ name: 'X', exercises: [{ exerciseId: mine.id, repMin: 8, repMax: 12 }] }] });
    expect(plan.days[0].exercises[0].exercise).toMatchObject({ id: mine.id, is_custom: true });
  });

  it('GET by id; 404 for another user\'s plan', async () => {
    const plan = await createManual();
    expect((await getPlan(req(`/plans/${plan.id}`), params({ id: plan.id }))).status).toBe(200);
    requireMobileAuth.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222' });
    expect((await getPlan(req(`/plans/${plan.id}`), params({ id: plan.id }))).status).toBe(404);
  });

  it('PUT full replace: updates in place, inserts new, deletes missing; bumps version; 409 on stale version', async () => {
    const plan = await createManual();
    const [push, pull] = plan.days;
    const body = {
      version: 1,
      name: 'Renamed',
      scheduleMode: 'rotation',
      days: [
        {
          id: pull.id,
          name: 'Pull',
          exercises: [
            { id: pull.exercises[0].id, exerciseId: bySlug('barbell-row').id, repMin: 8, repMax: 12, isMain: true },
            { id: push.exercises[1].id, exerciseId: bySlug('dumbbell-lateral-raise').id, repMin: 12, repMax: 15 }, // moved
          ],
        },
        { name: 'Legs', exercises: [{ exerciseId: bySlug('leg-press').id, repMin: 10, repMax: 12, isMain: true }] },
      ],
    };
    const res = await json(await putPlan(req(`/plans/${plan.id}`, 'PUT', body), params({ id: plan.id })));
    expect(res.status).toBe(200);
    const next = res.body.data.plan;
    expect(next).toMatchObject({ name: 'Renamed', version: 2 });
    expect(next.days.map((d: any) => d.name)).toEqual(['Pull', 'Legs']);
    expect(next.days[0].id).toBe(pull.id);
    expect(next.days[0].exercises.map((e: any) => e.id)).toEqual([pull.exercises[0].id, push.exercises[1].id]);
    expect(next.days[0].exercises[0].rep_min).toBe(8);
    expect(db.getRows('plan_days').filter((d) => d.plan_id === plan.id)).toHaveLength(2);
    expect(db.getRows('plan_exercises').some((e) => e.id === push.exercises[0].id)).toBe(false);

    const stale = await json(await putPlan(req(`/plans/${plan.id}`, 'PUT', body), params({ id: plan.id })));
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(stale.body.data.plan.version).toBe(2);
  });

  it('PUT rejects ids that are not part of the plan', async () => {
    const plan = await createManual();
    const res = await json(
      await putPlan(
        req(`/plans/${plan.id}`, 'PUT', {
          version: 1,
          name: 'X',
          days: [{ id: uuidFor('foreign-day'), name: 'D', exercises: [{ exerciseId: bySlug('plank').id, targetSeconds: 30 }] }],
        }),
        params({ id: plan.id })
      )
    );
    expect(res.status).toBe(400);
  });

  it('PATCH swap always: substituted_from = old exercise, fields adapted; quick edits; version bump', async () => {
    const plan = await createManual();
    const bench = plan.days[0].exercises[0];
    const res = await json(
      await patchExercise(
        req(`/plans/${plan.id}/exercises/${bench.id}`, 'PATCH', { exerciseId: bySlug('push-up').id, restSeconds: 90 }),
        params({ id: plan.id, planExerciseId: bench.id })
      )
    );
    expect(res.status).toBe(200);
    const swapped = res.body.data.plan.days[0].exercises[0];
    expect(swapped).toMatchObject({ rest_seconds: 90, progression_rule: 'reps', rep_min: 6, rep_max: 12 });
    expect(swapped.exercise.slug).toBe('push-up');
    expect(swapped.substituted_from.slug).toBe('barbell-bench-press');
    expect(res.body.data.plan.version).toBe(2);

    const bad = await patchExercise(
      req(`/plans/${plan.id}/exercises/${bench.id}`, 'PATCH', { repMin: 12, repMax: 8 }),
      params({ id: plan.id, planExerciseId: bench.id })
    );
    expect(bad.status).toBe(400);
    const missing = await patchExercise(
      req(`/plans/${plan.id}/exercises/${uuidFor('x')}`, 'PATCH', { targetSets: 4 }),
      params({ id: plan.id, planExerciseId: uuidFor('x') })
    );
    expect(missing.status).toBe(404);
  });

  it('reorder: day order + exercise order, ids must match exactly', async () => {
    const plan = await createManual();
    const [push, pull] = plan.days;
    const res = await json(
      await reorderPlan(
        req(`/plans/${plan.id}/reorder`, 'POST', {
          days: [{ id: pull.id }, { id: push.id, exerciseIds: [push.exercises[1].id, push.exercises[0].id] }],
        }),
        params({ id: plan.id })
      )
    );
    expect(res.status).toBe(200);
    expect(res.body.data.plan.days.map((d: any) => d.name)).toEqual(['Pull', 'Push']);
    expect(res.body.data.plan.days[1].exercises[0].exercise.slug).toBe('dumbbell-lateral-raise');
    const bad = await reorderPlan(req(`/plans/${plan.id}/reorder`, 'POST', { days: [{ id: push.id }] }), params({ id: plan.id }));
    expect(bad.status).toBe(400);
  });

  it('activate: one active plan, started_on + rotation reset on first activation', async () => {
    const a = await createManual({ name: 'A' });
    const b = await createManual({ name: 'B' });
    const ra = await json(await activatePlan(req(`/plans/${a.id}/activate`, 'POST', { startOn: '2026-11-30' }), params({ id: a.id })));
    expect(ra.body.data.plan).toMatchObject({ status: 'active', started_on: '2026-11-30', rotation_index: 0 });
    const rb = await json(await activatePlan(req(`/plans/${b.id}/activate`, 'POST'), params({ id: b.id })));
    expect(rb.body.data.plan.status).toBe('active');
    const statuses = Object.fromEntries(db.getRows('workout_plans').map((p) => [p.name, p.status]));
    expect(statuses).toEqual({ A: 'inactive', B: 'active' });
    // Re-activating A keeps its started_on.
    const again = await json(await activatePlan(req(`/plans/${a.id}/activate`, 'POST', {}), params({ id: a.id })));
    expect(again.body.data.plan.started_on).toBe('2026-11-30');
  });

  it('list: active first, counts, limits; status filter', async () => {
    const a = await createManual({ name: 'A' });
    await createManual({ name: 'B' });
    await activatePlan(req(`/plans/${a.id}/activate`, 'POST'), params({ id: a.id }));
    const { body } = await json(await listPlans(req('/plans')));
    expect(body.data.items.map((p: any) => p.name)).toEqual(['A', 'B']);
    expect(body.data.items[0]).toMatchObject({ day_count: 2, exercise_count: 3 });
    expect(body.data.items[0]).not.toHaveProperty('days');
    expect(body.data.limits).toEqual({ max_saved: 3, saved: 2 });
    await deletePlan(req(`/plans/${a.id}`, 'DELETE'), params({ id: a.id }));
    const archived = await json(await listPlans(req('/plans?status=archived')));
    expect(archived.body.data.items.map((p: any) => p.name)).toEqual(['A']);
  });

  it('DELETE archives (idempotent) and keeps history links', async () => {
    const plan = await createManual();
    const r1 = await json(await deletePlan(req(`/plans/${plan.id}`, 'DELETE'), params({ id: plan.id })));
    expect(r1.body.data).toEqual({ archived: true });
    expect((await deletePlan(req(`/plans/${plan.id}`, 'DELETE'), params({ id: plan.id }))).status).toBe(200);
    expect(db.getRows('workout_plans')[0].status).toBe('archived');
    expect(db.getRows('plan_days').length).toBe(2);
  });

  it('"save last workout as a routine": one day, logged order, rep range from sets', async () => {
    const logId = uuidFor('log-hist');
    seedSession(db, {
      logId,
      date: '2026-12-05',
      exerciseSlug: 'barbell-bench-press',
      sets: [
        { reps: 5, weight_kg: 40, set_type: 'warmup' },
        { reps: 10, weight_kg: 60 },
        { reps: 8, weight_kg: 60 },
        { reps: 9, weight_kg: 60 },
      ],
    });
    const { status, body } = await json(await createPlan(req('/plans', 'POST', { fromExerciseLogId: logId, name: 'Chest day' })));
    expect(status).toBe(201);
    expect(body.data.plan).toMatchObject({ name: 'Chest day', source: 'history', schedule_mode: 'rotation' });
    expect(body.data.plan.days).toHaveLength(1);
    expect(body.data.plan.days[0].exercises[0]).toMatchObject({ target_sets: 3, rep_min: 8, rep_max: 10 });

    const other = await createPlan(req('/plans', 'POST', { fromExerciseLogId: uuidFor('missing') }));
    expect(other.status).toBe(404);
  });
});

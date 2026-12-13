/**
 * Home feed card `workouts_teaser@1` (docs/WORKOUTS_SPEC.md §10.5, HOME_FEED_SPEC §3): variants,
 * copy (no invented numbers), media (null without EXERCISE_MEDIA_BASE_URL), capability gating via
 * cards= or X-Client-Features, placement after progress, and the loader's eligibility rules.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
const rc: Record<string, unknown> = {};
const passAvailable = vi.fn(async () => false);

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/services/entitlement-service', () => ({ EntitlementService: { isFeatureAllowed: async () => false } }));
vi.mock('@/lib/remote-config/service', () => ({
  RemoteConfigService: {
    value: async (k: string) => rc[k],
    enumValue: async (k: string) => rc[k],
    listValue: async (k: string) => rc[k],
  },
}));
vi.mock('@/lib/services/trial-config', () => ({ TrialConfig: { days: async () => 5 } }));
vi.mock('@/lib/services/rewarded-pro-service', () => ({ RewardedProService: { passAvailable: (...a: unknown[]) => passAvailable(...(a as [])) } }));

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { repSchemeKey } from '../../workouts/engine';
import { workoutTodayCardProps } from '../../workouts/home-card';
import { engineTargetText, rotateSlugs, teaserMediaOf, teaserVariant, workoutsTeaserProps, type TeaserInputs } from '../../workouts/teaser-card';
import { loadWorkoutsTeaserCard } from '../../workouts/teaser-card-loader';
import type { TodayResponse, WorkoutsTeaserCardProps } from '../../workouts/types';
import { buildCandidates, parseClientCards, withFeatureDeclaredCards } from '../candidates';
import { DEFAULT_ORDER } from '../catalog';
import { composeFeed } from '../compose';
import { buildFeedContext, type ContextLoaders } from '../context';

import { IOS_CARDS, SPEC_SUPPORT, makeCtx, types } from './helpers';

const NOW = new Date('2026-12-11T15:00:00Z');
const USER = '11111111-1111-4111-8111-111111111111';
const MEDIA_ENV = 'EXERCISE_MEDIA_BASE_URL';

const noPlan = { has_plan: false, plan_name: null, next_day_name: null, week_number: null };
const savedPlan = { has_plan: true, plan_name: 'Full Body 3x', next_day_name: 'Full Body A', week_number: 2 };
const inputs = (over: Partial<TeaserInputs>): TeaserInputs => ({
  state: 'free',
  trialEligible: true,
  trialDays: 5,
  plan: noPlan,
  media: null,
  target: null,
  rewardedPassAvailable: false,
  ...over,
});
const digits = (p: WorkoutsTeaserCardProps) => [p.eyebrow, p.title, p.body, p.cta_label, p.secondary_label ?? ''].join(' ').match(/\d+/g) ?? [];

afterEach(() => {
  delete process.env[MEDIA_ENV];
  delete process.env.WORKOUTS_ENABLED;
});

// ============================================================================
// Pure props
// ============================================================================

describe('variants', () => {
  it('free / lapsed without a plan → intro; an ended Pro with a saved plan → plan_saved; Pro / trial / pass → none', () => {
    expect(teaserVariant('free', noPlan)).toBe('intro');
    expect(teaserVariant('free', savedPlan)).toBe('intro'); // never had Pro: nothing "saved" to talk about
    expect(teaserVariant('trial_ended', noPlan)).toBe('intro');
    for (const s of ['trial_ended', 'pass_ended', 'lapsed'] as const) expect(teaserVariant(s, savedPlan)).toBe('plan_saved');
    for (const s of ['pro', 'trial', 'pass'] as const) {
      expect(teaserVariant(s, savedPlan)).toBeNull();
      expect(workoutsTeaserProps(inputs({ state: s }))).toBeNull();
    }
  });
});

describe('intro copy (contract §2)', () => {
  it('trial-eligible: the cta carries the live trial length; no other number', () => {
    const p = workoutsTeaserProps(inputs({}))!;
    expect(p).toEqual({
      variant: 'intro',
      eyebrow: 'NEW · WORKOUTS',
      title: 'Guided workouts are here',
      body: 'Form demos, a plan for your equipment, and weights that go up as you do.',
      cta_label: 'Try it free for 5 days',
      cta_action: 'paywall',
      paywall_trigger: 'workouts_teaser',
      secondary_label: 'Explore',
      secondary_action: 'open_workouts',
      media: null,
      trial_eligible: true,
      trial_days: 5,
      access_state: 'free',
      plan_name: null,
      next_day_name: null,
      week_number: null,
    });
    expect(digits(p)).toEqual(['5']);
  });

  it('not trial-eligible → no trial promised', () => {
    const p = workoutsTeaserProps(inputs({ trialEligible: false, state: 'lapsed' }))!;
    expect(p.cta_label).toBe('Unlock workouts');
    expect(digits(p)).toEqual([]);
  });
});

describe('plan_saved copy', () => {
  it('week + plan name + next day + the engine target; Free Pro day only when a pass can be watched', () => {
    const p = workoutsTeaserProps(inputs({ state: 'trial_ended', trialEligible: false, plan: savedPlan, target: 'Back Squat target 60 kg', rewardedPassAvailable: true }))!;
    expect(p).toMatchObject({
      variant: 'plan_saved',
      eyebrow: 'YOUR PLAN IS SAVED',
      title: 'Week 2 of Full Body 3x is ready',
      body: 'Next up: Full Body A. Back Squat target 60 kg.',
      cta_label: 'Keep training',
      cta_action: 'paywall',
      paywall_trigger: 'workouts_trial_ended',
      secondary_label: 'Free Pro day',
      secondary_action: 'rewarded_pass',
      access_state: 'trial_ended',
      plan_name: 'Full Body 3x',
      next_day_name: 'Full Body A',
      week_number: 2,
    });
    const noPass = workoutsTeaserProps(inputs({ state: 'pass_ended', plan: savedPlan }))!;
    expect(noPass).toMatchObject({ secondary_label: null, secondary_action: null, body: 'Next up: Full Body A.' });
  });

  it('unknown facts are left out, never made up', () => {
    const noWeek = workoutsTeaserProps(inputs({ state: 'lapsed', plan: { ...savedPlan, week_number: null } }))!;
    expect(noWeek.title).toBe('Your plan is ready');
    const noDay = workoutsTeaserProps(inputs({ state: 'lapsed', plan: { ...savedPlan, next_day_name: null }, target: 'X target 50 kg' }))!;
    expect(noDay.body).toBe('Pick up where you left off.');
    expect(noDay.title).toBe('Week 2 of Full Body 3x is ready'); // the real week + the plan's own name
    expect(noDay.body).not.toMatch(/\d/); // the target is dropped with its sentence
  });

  it('engine target text: real positive weights only', () => {
    expect(engineTargetText('Back Squat', 60, 'kg')).toBe('Back Squat target 60 kg');
    expect(engineTargetText('Bench', 132.5, 'lb')).toBe('Bench target 132.5 lb');
    expect(engineTargetText('Bench', 0, 'kg')).toBeNull();
    expect(engineTargetText('Bench', Number.NaN, 'kg')).toBeNull();
  });
});

describe('media', () => {
  const stored = { provider: 'fitcircle' as const, still: { path: 'demo/still.webp', w: 400, h: 300 }, animation: { path: 'demo/anim.webp', w: 640, h: 480 } };
  it('null when EXERCISE_MEDIA_BASE_URL is unset (the app draws the muscle map)', () => {
    expect(teaserMediaOf({ slug: 'demo', name: 'Demo', media: stored })).toBeNull();
  });
  it('through resolveMedia when set: animation size when animated, else the still', () => {
    process.env[MEDIA_ENV] = 'https://media.example.test/ex/';
    expect(teaserMediaOf({ slug: 'demo', name: 'Demo', media: stored })).toEqual({
      animation_url: 'https://media.example.test/ex/demo/anim.webp',
      still_url: 'https://media.example.test/ex/demo/still.webp',
      width: 640,
      height: 480,
      exercise_name: 'Demo',
      exercise_slug: 'demo',
    });
    expect(teaserMediaOf({ slug: 'demo', name: 'Demo', media: { still: stored.still } })).toMatchObject({ animation_url: null, width: 400, height: 300 });
    expect(teaserMediaOf({ slug: 'demo', name: 'Demo', media: null })).toBeNull();
  });
  it('rotation is deterministic per user per day and keeps every slug', () => {
    const slugs = ['a-a', 'b-b', 'c-c', 'd-d'];
    expect(rotateSlugs(slugs, USER, '2026-12-11')).toEqual(rotateSlugs(slugs, USER, '2026-12-11'));
    expect([...rotateSlugs(slugs, USER, '2026-12-11')].sort()).toEqual(slugs);
    const starts = new Set(['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16'].map((d) => rotateSlugs(slugs, USER, d)[0]));
    expect(starts.size).toBeGreaterThan(1);
  });
});

describe('workout_today on a locked Today', () => {
  it('no workout_today card when Today is locked (the teaser speaks instead); in_progress still shows', () => {
    const base = { date: '2026-12-11', plan: null, day: { id: 'd', name: 'A', position: 0, focus_muscles: [], estimated_minutes: 40, shortened_to_minutes: null }, exercises: [], next: null, recovery: null, auto_targets: { enabled: false, locked: true }, actions: { can_shorten: false, can_swap: false, can_skip: false } } as unknown as TodayResponse;
    expect(workoutTodayCardProps({ ...base, kind: 'workout', active_session: null, locked: true }, { noPlanSnoozed: false })).toBeNull();
    const live = { ...base, kind: 'in_progress', active_session: { client_session_id: 'cs', id: 'l', started_at: '…', plan_day_id: 'd', day_name: 'A' }, locked: false } as TodayResponse;
    expect(workoutTodayCardProps(live, { noPlanSnoozed: false })).toMatchObject({ kind: 'in_progress' });
  });
});

// ============================================================================
// In the feed
// ============================================================================

const INTRO = workoutsTeaserProps(inputs({}))!;
const NEW_CLIENT = parseClientCards(`${IOS_CARDS},workout_today@1,workouts_teaser@1`);

describe('workouts_teaser in the feed', () => {
  it('never sent to clients that did not declare it; not in the shipped fallback order', () => {
    const { response } = composeFeed({ support: SPEC_SUPPORT, ctx: makeCtx({ workoutsTeaser: INTRO }) });
    expect(types(response.cards)).not.toContain('workouts_teaser');
    expect(DEFAULT_ORDER).not.toContain('workouts_teaser');
  });

  it('declared via X-Client-Features (workouts_teaser@1) even when cards= omits it', () => {
    const viaHeader = withFeatureDeclaredCards(parseClientCards(IOS_CARDS), 'icon_keys@1, workouts_teaser@1');
    expect(viaHeader.has('workouts_teaser')).toBe(true);
    expect(withFeatureDeclaredCards(parseClientCards(IOS_CARDS), 'icon_keys@1').has('workouts_teaser')).toBe(false);
    expect(withFeatureDeclaredCards(parseClientCards(IOS_CARDS), null).has('workouts_teaser')).toBe(false);
    // Only feature-declarable cards: a header naming another card type adds nothing.
    expect(withFeatureDeclaredCards(parseClientCards(IOS_CARDS), 'workout_today@1').has('workout_today')).toBe(false);
  });

  it('declared → right after progress, dismissible, variant on the card, props as built', () => {
    const { response } = composeFeed({ support: NEW_CLIENT, ctx: makeCtx({ workoutsTeaser: INTRO }) });
    const order = types(response.cards);
    expect(order).toContain('workouts_teaser');
    expect(order.indexOf('workouts_teaser')).toBe(order.indexOf('progress') + 1);
    expect(response.cards.find((c) => c.type === 'workouts_teaser')).toMatchObject({
      id: 'workouts_teaser',
      type: 'workouts_teaser',
      version: 1,
      variant: 'intro',
      dismissible: true,
      props: { ...INTRO },
    });
  });

  it('no props (Pro, switched off, dismissed, no context) → suppressed', () => {
    expect(buildCandidates(makeCtx({ workoutsTeaser: null }), NEW_CLIENT).suppressed.map((c) => c.type)).toContain('workouts_teaser');
    expect(buildCandidates(null, NEW_CLIENT).suppressed.map((c) => c.type)).toContain('workouts_teaser');
  });

  it('the context loads the teaser only for clients that declare it', async () => {
    const workoutsTeaser = vi.fn(async (..._a: unknown[]) => INTRO);
    const loaders: ContextLoaders = {
      campaign: async () => ({ present: false, slug: null, phase: null }),
      referralProgramEnabled: async () => false,
      subscriptionsEnabled: async () => true,
      activeCircleCount: async () => 0,
      checkedIn: async () => false,
      waterTodayMl: async () => 0,
      workoutsTeaser,
    };
    const info = { platform: 'ios' as const, appVersion: '1.2.0', appBuild: 1, clientTimezone: 'America/New_York' };
    const profile = { id: 'u1', timezone: 'America/New_York', created_at: '2026-01-01T00:00:00Z' } as never;
    const off = await buildFeedContext(profile, info, { loaders });
    expect(workoutsTeaser).not.toHaveBeenCalled();
    expect(off.workoutsTeaser).toBeUndefined();
    const on = await buildFeedContext(profile, info, { loaders, wantWorkoutsTeaser: true, rewardedSupported: true });
    expect(on.workoutsTeaser).toEqual(INTRO);
    expect(workoutsTeaser.mock.calls[0]?.[3]).toMatchObject({ rewardedSupported: true });
  });
});

// ============================================================================
// Loader (eligibility)
// ============================================================================

const PLAN = '22222222-2222-4222-8222-000000000001';
const DAY_A = '22222222-2222-4222-8222-000000000002';
const EX = '22222222-2222-4222-8222-000000000003';
const req = { platform: 'ios' as const, appVersion: '1.2.0', clientTimezone: 'UTC', rewardedSupported: true };

const freeProfile = {
  id: USER,
  subscription_tier: 'free',
  subscription_status: null,
  subscription_platform: null,
  subscription_product_id: null,
  subscription_expires_at: null,
  trial_started_at: null,
  trial_ends_at: null,
  trial_converted_at: null,
  timezone: 'UTC',
  weight_unit_preference: 'kg',
};
const trialEndedProfile = {
  ...freeProfile,
  subscription_platform: 'app_store',
  subscription_status: 'cancelled',
  trial_started_at: '2026-12-03T10:00:00Z',
  trial_ends_at: '2026-12-10T10:00:00Z',
  subscription_expires_at: '2026-12-10T10:00:00Z',
};

function seed(profile: Record<string, unknown>, opts: { plan?: boolean; gate?: string | null } = {}) {
  db = new FakeSupabase({
    profiles: { rows: [profile], uniqueKey: ['id'] },
    feature_gates: { rows: opts.gate === null ? [] : [{ feature_key: 'workouts_training', required_tier: opts.gate ?? 'premium' }] },
    workout_plans: { rows: [] },
    plan_days: { rows: [] },
    plan_exercises: { rows: [] },
    exercises: {
      rows: [
        { id: EX, slug: 'demo-squat', name: 'Back Squat', is_custom: false, created_by: null, equipment_needed: ['barbell'], load_increment_kg: 2.5, load_increment_lb: 5, media: { still: { path: 'demo/squat.webp', w: 400, h: 400 } } },
        { id: 'rot-1', slug: 'rot-one', name: 'Rotation One', is_custom: false, created_by: null, media: { still: { path: 'demo/rot.webp', w: 300, h: 300 } } },
      ],
    },
    exercise_progress: { rows: [] },
    home_feed_events: { rows: [] },
    reward_claims: { rows: [] },
    complimentary_grants: { rows: [] },
    workout_access_state: { rows: [] },
  });
  if (opts.plan) {
    db.seed('workout_plans', [{ id: PLAN, user_id: USER, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 0, started_on: '2026-12-01', updated_at: '2026-12-09T00:00:00Z' }]);
    db.seed('plan_days', [{ id: DAY_A, plan_id: PLAN, name: 'Full Body A', position: 0, weekday: null }]);
    db.seed('plan_exercises', [{ plan_day_id: DAY_A, exercise_id: EX, position: 0, is_main: true, progression_rule: 'double', rep_min: 8, rep_max: 12 }]);
    db.seed('exercise_progress', [{ user_id: USER, exercise_id: EX, rep_scheme: repSchemeKey('double', 8, 12), calibrated: true, working_weight_kg: 60 }]);
  }
}

describe('loadWorkoutsTeaserCard', () => {
  beforeEach(() => {
    Object.assign(rc, { workouts_teaser_enabled: 'true', workouts_teaser_cooldown_days: 7, workouts_teaser_media_slugs: ['rot-one'] });
    passAvailable.mockReset().mockResolvedValue(false);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('free member who never trained → intro with the live trial length; media null without the CDN env', async () => {
    seed(freeProfile);
    const p = await loadWorkoutsTeaserCard(freeProfile, req, NOW);
    expect(p).toMatchObject({ variant: 'intro', cta_label: 'Try it free for 5 days', trial_days: 5, trial_eligible: true, media: null, access_state: 'free' });
    expect(passAvailable).not.toHaveBeenCalled();
  });

  it('with the CDN env the admin rotation supplies the intro demo', async () => {
    process.env[MEDIA_ENV] = 'https://media.example.test';
    seed(freeProfile);
    const p = await loadWorkoutsTeaserCard(freeProfile, req, NOW);
    expect(p?.media).toMatchObject({ exercise_slug: 'rot-one', still_url: 'https://media.example.test/demo/rot.webp' });
  });

  it('trial ended with a saved plan → plan_saved: week, next day, engine weight, the day’s own demo, Free Pro day when a pass can be watched', async () => {
    process.env[MEDIA_ENV] = 'https://media.example.test';
    seed(trialEndedProfile, { plan: true });
    passAvailable.mockResolvedValue(true);
    const p = await loadWorkoutsTeaserCard(trialEndedProfile, req, NOW);
    expect(p).toMatchObject({
      variant: 'plan_saved',
      title: 'Week 2 of Full Body 3x is ready',
      body: 'Next up: Full Body A. Back Squat target 60 kg.',
      secondary_label: 'Free Pro day',
      access_state: 'trial_ended',
      trial_eligible: false,
      media: { exercise_slug: 'demo-squat' },
    });
    expect(passAvailable.mock.calls[0]).toEqual([USER, { platform: 'ios', appVersion: '1.2.0', timezone: 'UTC' }, 'workouts_trial_ended']);
  });

  it('no rewarded on the client → no pass lookup, no Free Pro day', async () => {
    seed(trialEndedProfile, { plan: true });
    const p = await loadWorkoutsTeaserCard(trialEndedProfile, { ...req, rewardedSupported: false }, NOW);
    expect(p).toMatchObject({ variant: 'plan_saved', secondary_label: null });
    expect(passAvailable).not.toHaveBeenCalled();
  });

  it('Pro / running trial → null without a read', async () => {
    db = new FakeSupabase({});
    const spy = vi.spyOn(db, 'from');
    const pro = { ...freeProfile, subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_expires_at: '2027-01-01T00:00:00Z' };
    expect(await loadWorkoutsTeaserCard(pro, req, NOW)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('kill switch off, gate row missing or free, or dismissed within the cooldown → null', async () => {
    seed(freeProfile);
    rc.workouts_teaser_enabled = 'false';
    expect(await loadWorkoutsTeaserCard(freeProfile, req, NOW)).toBeNull();
    rc.workouts_teaser_enabled = 'true';

    seed(freeProfile, { gate: null });
    expect(await loadWorkoutsTeaserCard(freeProfile, req, NOW)).toBeNull();
    seed(freeProfile, { gate: 'free' });
    expect(await loadWorkoutsTeaserCard(freeProfile, req, NOW)).toBeNull();

    seed(freeProfile);
    db.seed('home_feed_events', [{ id: 'e1', user_id: USER, card_type: 'workouts_teaser', event: 'dismiss', created_at: '2026-12-08T00:00:00Z' }]);
    expect(await loadWorkoutsTeaserCard(freeProfile, req, NOW)).toBeNull();
    rc.workouts_teaser_cooldown_days = 2; // the dismissal is now older than the cooldown
    expect(await loadWorkoutsTeaserCard(freeProfile, req, NOW)).toMatchObject({ variant: 'intro' });
  });

  it('WORKOUTS_ENABLED=false → null', async () => {
    seed(freeProfile);
    process.env.WORKOUTS_ENABLED = 'false';
    expect(await loadWorkoutsTeaserCard(freeProfile, req, NOW)).toBeNull();
  });
});

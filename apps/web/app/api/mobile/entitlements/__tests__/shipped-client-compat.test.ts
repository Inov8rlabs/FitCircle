/**
 * Shipped-client compatibility for the additive ONBOARDING_V2 fields on
 *   GET  /api/mobile/entitlements        (subscription.isTrial / trialEndsAt, gate, locked)
 *   POST /api/mobile/subscriptions/sync  (same `data`)
 *   GET  /api/mobile/onboarding/status   (shouldResume, resume)
 *
 * Decoders mirror the models the released apps ship:
 *  - iOS (FitCircle-iOS b7f837e, Core/Models/BodyComposition.swift): Codable, no key
 *    strategy. `Entitlements { tier: String, features: [String: FeatureEntitlement],
 *    limits: EntitlementLimits?, subscriptionsEnabled: Bool?, subscription:
 *    EntitlementSubscription? }`; every EntitlementSubscription field optional
 *    (String? / Bool?). Unknown keys are ignored by Codable.
 *  - Android (Fitcircle-Android 05909e5, core/model/BodyComposition.kt +
 *    features/onboarding/models/AssessmentModels.kt): kotlinx Json
 *    { ignoreUnknownKeys, coerceInputValues }.
 *
 * Also replays the same calls with migration 112 NOT applied (the new columns
 * error) — the response must stay decodable and fail open (gate 'none').
 *
 * iOS's OnboardingStatus model (snake_case `current_step: String`) has never
 * matched this endpoint's camelCase payload and the app never calls it
 * (APIClient.getOnboardingStatus has no call sites); iOS 1.2.0 adds a new model.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import { GET as GET_WEB_ENTITLEMENTS } from '../../../entitlements/route';
import { GET as GET_STATUS } from '../../onboarding/status/route';
import { POST as POST_SYNC } from '../../subscriptions/sync/route';
import { GET as GET_ENTITLEMENTS } from '../route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
let authedUser: Record<string, any> = {};
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: vi.fn(async () => ({ ...authedUser })) }));
// The web twin (GET /api/entitlements) signs in through the cookie session.
vi.mock('@/lib/supabase-server', () => ({
  createServerSupabase: vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: authedUser.id ? { id: authedUser.id } : null } }) } })),
}));

const USER = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-11-10T12:00:00Z');

const ISO_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
const isInt = (v: any) => typeof v === 'number' && Number.isInteger(v);
const optStr = (v: any) => v == null || typeof v === 'string';
const optBool = (v: any) => v == null || typeof v === 'boolean';

/** iOS APIResponse<Entitlements>. */
function iosEntitlements(b: any): string[] {
  const p: string[] = [];
  if (typeof b?.success !== 'boolean') p.push('success');
  const d = b?.data;
  if (!d) return [...p, 'data'];
  if (typeof d.tier !== 'string') p.push('tier');
  if (!d.features || typeof d.features !== 'object') p.push('features');
  for (const [k, f] of Object.entries<any>(d.features ?? {})) if (typeof f?.allowed !== 'boolean' || typeof f?.requiredTier !== 'string') p.push(`features.${k}`);
  if (d.limits != null) for (const k of ['foodAiParsesPerDay', 'fitzyMessagesPerDay', 'maxActiveCreatedCircles', 'historyDays']) if (d.limits[k] != null && !isInt(d.limits[k])) p.push(`limits.${k}`);
  if (!optBool(d.subscriptionsEnabled)) p.push('subscriptionsEnabled');
  const s = d.subscription;
  if (s != null) {
    for (const k of ['status', 'platform', 'productId', 'expiresAt', 'source']) if (!optStr(s[k])) p.push(`subscription.${k}`);
    if (!optBool(s.willRenew)) p.push('subscription.willRenew');
  }
  return p;
}

/** Android ApiResponse<Entitlements> (coerceInputValues: null → default for non-null fields). */
function androidEntitlements(b: any): string[] {
  const p: string[] = [];
  if (b?.success !== true || b?.data == null) p.push('success && data');
  const d = b?.data ?? {};
  if (d.tier != null && typeof d.tier !== 'string') p.push('tier');
  if (d.features != null && typeof d.features !== 'object') p.push('features');
  if (!optBool(d.subscriptionsEnabled)) p.push('subscriptionsEnabled');
  const s = d.subscription;
  if (s != null) {
    for (const k of ['status', 'platform', 'productId', 'expiresAt', 'source']) if (!optStr(s[k])) p.push(`subscription.${k}`);
    if (!optBool(s.willRenew)) p.push('subscription.willRenew');
  }
  return p;
}

/** Android OnboardingStatus. */
function androidStatus(b: any): string[] {
  const p: string[] = [];
  const d = b?.data;
  if (b?.success !== true || d == null) return ['success && data'];
  if (d.currentStep != null && !isInt(d.currentStep)) p.push('currentStep');
  if (d.completedSteps != null && !(Array.isArray(d.completedSteps) && d.completedSteps.every((x: any) => typeof x === 'string'))) p.push('completedSteps');
  if (!optBool(d.hasCompletedAssessment) || !optBool(d.hasCompletedOnboarding)) p.push('has*');
  if (d.fitnessLevel != null && !['beginner', 'intermediate', 'advanced', 'expert'].includes(String(d.fitnessLevel).toLowerCase())) p.push('fitnessLevel');
  if (d.preferredWorkoutTypes != null && !Array.isArray(d.preferredWorkoutTypes)) p.push('preferredWorkoutTypes');
  return p;
}

/** The new fields' own contract (what 1.2.0 clients decode). */
function newFields(d: any): string[] {
  const p: string[] = [];
  if (!['none', 'subscription_required'].includes(d.gate)) p.push('gate');
  if (typeof d.locked !== 'boolean') p.push('locked');
  if (typeof d.subscription?.isTrial !== 'boolean') p.push('subscription.isTrial');
  if (d.subscription?.trialEndsAt != null && !ISO_TZ.test(d.subscription.trialEndsAt)) p.push('subscription.trialEndsAt');
  return p;
}

const PROFILES = {
  free: { subscription_tier: 'free', subscription_status: null, subscription_will_renew: false, onboarding_gate: 'none', trial_ends_at: null },
  trialing: {
    subscription_tier: 'premium',
    subscription_status: 'trialing',
    subscription_platform: 'app_store',
    subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual',
    subscription_expires_at: '2026-11-13T14:05:00+00:00',
    subscription_will_renew: true,
    trial_ends_at: '2026-11-13T14:05:00+00:00',
    onboarding_gate: 'subscription_required',
  },
  locked: { subscription_tier: 'free', subscription_status: 'cancelled', subscription_will_renew: false, onboarding_gate: 'subscription_required', trial_ends_at: '2026-11-01T00:00:00Z' },
} as const;

let db: FakeSupabase;
let migrationApplied = true;
const NEW_COLUMNS = /trial_|onboarding_gate|onboarding_progress|\bflow\b|\bstep\b/;
/** Tables whose every read fails with this error (migration 153 not applied; a remote-config outage). */
let failingTables: Record<string, { code: string; message: string }> = {};
/** Tables read by the routes since the last setup(), in order. */
let tablesRead: string[] = [];

function failingQuery(error: { code: string; message: string }) {
  const err = { data: null, error };
  const failing: any = { then: (r: any, j: any) => Promise.resolve(err).then(r, j), maybeSingle: async () => err, single: async () => err };
  for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'gte', 'lte', 'gt', 'lt']) failing[m] = () => failing;
  return failing;
}

function client() {
  return {
    from(table: string) {
      tablesRead.push(table);
      if (failingTables[table]) return failingQuery(failingTables[table]);
      const q = db.from(table) as any;
      if (migrationApplied) return q;
      const select = q.select.bind(q);
      q.select = (cols?: string, opts?: any) => {
        if (cols && NEW_COLUMNS.test(cols)) {
          const err = { data: null, error: { code: '42703', message: `column does not exist: ${cols}` } };
          const failing: any = { then: (r: any, j: any) => Promise.resolve(err).then(r, j), maybeSingle: async () => err, single: async () => err };
          for (const m of ['eq', 'in', 'is', 'order', 'limit', 'gte', 'lte', 'gt', 'lt']) failing[m] = () => failing;
          return failing;
        }
        return select(cols, opts);
      };
      return q;
    },
  };
}

function setup(state: keyof typeof PROFILES, profile: Record<string, unknown> = {}) {
  authedUser = { id: USER, created_at: NOW.toISOString() };
  failingTables = {};
  tablesRead = [];
  db = new FakeSupabase({
    profiles: { uniqueKey: ['id'], rows: [{ id: USER, created_at: NOW.toISOString(), onboarding_completed: false, has_completed_assessment: false, onboarding_current_step: 0, fitness_level: null, preferred_workout_types: [], ...PROFILES[state], ...profile }] },
    feature_gates: { rows: [{ feature_key: 'food_ai_unlimited', required_tier: 'premium' }] },
    feature_flags: { rows: [{ name: 'subscriptions', is_enabled: true, rollout_percentage: 100 }] },
    onboarding_progress: { uniqueKey: ['user_id'], rows: [{ user_id: USER, flow: 'v2', step: 'v2_plan', data: { goal: 'lose_weight' }, updated_at: NOW.toISOString(), is_complete: false }] },
  });
  vi.mocked(createAdminSupabase).mockReturnValue(client() as any);
}

const get = (path: string, method = 'GET', headers: Record<string, string> = {}) =>
  new NextRequest(`https://api.test${path}`, { method, headers: { authorization: 'Bearer t', ...headers } });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  migrationApplied = true;
});

describe.each([true, false])('migration 112 applied: %s', (applied) => {
  for (const state of Object.keys(PROFILES) as (keyof typeof PROFILES)[]) {
    it(`entitlements + sync (${state}) decode on shipped iOS and Android`, async () => {
      setup(state);
      migrationApplied = applied;
      for (const res of [await GET_ENTITLEMENTS(get('/api/mobile/entitlements')), await POST_SYNC(get('/api/mobile/subscriptions/sync', 'POST'))]) {
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const body = await res.json();
        expect(iosEntitlements(body)).toEqual([]);
        expect(androidEntitlements(body)).toEqual([]);
        expect(newFields(body.data)).toEqual([]);
        if (!applied) expect(body.data).toMatchObject({ gate: 'none', locked: false });
      }
    });
  }

  it('onboarding status decodes on shipped Android', async () => {
    setup('free');
    migrationApplied = applied;
    const body = await (await GET_STATUS(get('/api/mobile/onboarding/status'))).json();
    expect(androidStatus(body)).toEqual([]);
    expect(typeof body.data.shouldResume).toBe('boolean');
    expect(applied ? body.data.resume : null).toEqual(applied ? { flow: 'v2', step: 'v2_plan', data: { goal: 'lose_weight' }, updatedAt: NOW.toISOString() } : null);
    if (!applied) expect(body.data.shouldResume).toBe(false);
  });
});

describe('field values', () => {
  it('trialing: isTrial + trialEndsAt; locked only without Pro', async () => {
    setup('trialing');
    const t = (await (await GET_ENTITLEMENTS(get('/api/mobile/entitlements'))).json()).data;
    expect(t.subscription).toMatchObject({ status: 'trialing', isTrial: true, trialEndsAt: '2026-11-13T14:05:00+00:00', willRenew: true });
    expect(t).toMatchObject({ gate: 'subscription_required', locked: false });
    setup('locked');
    const l = (await (await GET_ENTITLEMENTS(get('/api/mobile/entitlements'))).json()).data;
    expect(l.subscription).toMatchObject({ isTrial: false, trialEndsAt: null });
    expect(l).toMatchObject({ gate: 'subscription_required', locked: true, tier: 'free' });
  });
});

// ---------------------------------------------------------------------------------------------
// Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §3.3): clientConfig.conversion + proPass.keepPro
// reach only callers that declare `conversion@1`. Real key sets, not shapes: an extra key on a
// shipped client's payload fails here.
// ---------------------------------------------------------------------------------------------

/** clientConfig as every shipped app (1.1.5 to 1.2.1) gets it today, in this order. */
const SHIPPED_CLIENT_CONFIG_KEYS = ['mealSharePrompt', 'streakSaveOffer', 'wave0Q5', 'onboardingBlueprint', 'starterSquad', 'quickSave', 'webWorkouts'];
const SHIPPED_PRO_PASS_KEYS = ['active'];
const SHIPPED_ACTIVE_PRO_PASS_KEYS = ['active', 'expiresAt'];
const CONVERSION_KEYS = ['scanMeterSurfaces', 'triggerHeroes', 'firstMealResult', 'trialComeback', 'fitzyTile', 'webFunnel'];

/** What a 1.2.2 app sends (both tokens), and a shipped 1.2.1 app (no conversion@1). */
const APP_122 = { 'x-client-features': 'chat_badge, paywall_exit_save@1, conversion@1', 'x-app-platform': 'ios', 'x-app-version': '1.2.2' };
const APP_121 = { 'x-client-features': 'chat_badge, workouts@1, promo@1', 'x-app-platform': 'ios', 'x-app-version': '1.2.1' };

const PASS_EXPIRES = '2026-11-10T14:00:00.000Z'; // NOW + 2 h
const PASS_HOLDER = {
  subscription_tier: 'premium',
  subscription_status: 'active',
  subscription_platform: 'promotional',
  subscription_product_id: 'rewarded_pass',
  subscription_expires_at: PASS_EXPIRES,
  subscription_will_renew: false,
};
/** A trial that ended three days ago without a subscription. */
const LAPSED_TRIALIST = { trial_started_at: '2026-10-31T12:00:00Z', trial_ends_at: '2026-11-07T12:00:00Z' };

const OFFER_ID = '22222222-2222-4222-8222-222222222222';
function seedOffer(row: Record<string, unknown> = {}) {
  db.seed('conversion_offers', [
    {
      id: OFFER_ID,
      user_id: USER,
      kind: 'trial_comeback',
      anchor_at: LAPSED_TRIALIST.trial_ends_at,
      variant: 'saved_plan',
      status: 'open',
      created_via: 'fetch',
      open_by: '2026-11-21T12:00:00Z',
      window_hours: 48,
      opened_at: '2026-11-10T08:00:00Z',
      expires_at: '2026-11-12T08:00:00Z',
      deadline_shown_at: null,
      lockout_until: null,
      ...row,
    },
  ]);
}
const setConfig = (values: Record<string, unknown>) =>
  db.seed('remote_config_defaults', Object.entries(values).map(([config_key, value]) => ({ config_key, value, updated_by: null, updated_at: NOW.toISOString() })));

const ROUTES = [
  ['GET /api/mobile/entitlements', (headers: Record<string, string>) => GET_ENTITLEMENTS(get('/api/mobile/entitlements', 'GET', headers))],
  ['POST /api/mobile/subscriptions/sync', (headers: Record<string, string>) => POST_SYNC(get('/api/mobile/subscriptions/sync', 'POST', headers))],
] as const;

const dataOf = async (res: Response) => {
  expect(res.status).toBe(200);
  return (await res.json()).data;
};

describe('conversion@1 fields (CONVERSION_SPRINT_SPEC §3.3)', () => {
  beforeEach(() => {
    resetRemoteConfigCache();
    resetComebackStateLog();
  });
  afterEach(() => {
    resetRemoteConfigCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe.each(ROUTES)('%s', (_name, call) => {
    it.each<Record<string, string>>([{}, APP_121, { 'x-client-features': 'paywall_exit_save@1' }, { 'x-client-features': 'conversion@10, xconversion@1, conversion' }])(
      'without conversion@1 (%j): clientConfig and proPass keep today\'s exact key lists, for every profile state',
      async (headers) => {
        for (const state of Object.keys(PROFILES) as (keyof typeof PROFILES)[]) {
          setup(state);
          const d = await dataOf(await call(headers));
          expect(Object.keys(d.clientConfig)).toEqual(SHIPPED_CLIENT_CONFIG_KEYS);
          expect(Object.keys(d.proPass)).toEqual(SHIPPED_PRO_PASS_KEYS);
        }
        setup('free', PASS_HOLDER);
        const pass = await dataOf(await call(headers));
        expect(Object.keys(pass.clientConfig)).toEqual(SHIPPED_CLIENT_CONFIG_KEYS);
        expect(Object.keys(pass.proPass)).toEqual(SHIPPED_ACTIVE_PRO_PASS_KEYS);
        expect(pass.proPass).toEqual({ active: true, expiresAt: PASS_EXPIRES });
        // Nothing of the sprint is even read for a shipped client.
        expect(tablesRead).not.toContain('conversion_offers');
      }
    );

    it('with conversion@1: clientConfig gains exactly `conversion`; proPass is unchanged without a pass', async () => {
      for (const state of Object.keys(PROFILES) as (keyof typeof PROFILES)[]) {
        setup(state);
        const d = await dataOf(await call(APP_122));
        expect(Object.keys(d.clientConfig)).toEqual([...SHIPPED_CLIENT_CONFIG_KEYS, 'conversion']);
        expect(Object.keys(d.clientConfig.conversion)).toEqual(CONVERSION_KEYS);
        expect(Object.keys(d.proPass)).toEqual(SHIPPED_PRO_PASS_KEYS);
      }
    });

    it('with conversion@1, a rewarded-pass holder also gains exactly `keepPro`', async () => {
      setup('free', PASS_HOLDER);
      const d = await dataOf(await call(APP_122));
      expect(Object.keys(d.clientConfig)).toEqual([...SHIPPED_CLIENT_CONFIG_KEYS, 'conversion']);
      expect(Object.keys(d.proPass)).toEqual([...SHIPPED_ACTIVE_PRO_PASS_KEYS, 'keepPro']);
      // pass_keep_pro_hours defaults to 3: the banner shows from 3 h before the pass ends; serverTime is the server clock.
      expect(d.proPass).toEqual({ active: true, expiresAt: PASS_EXPIRES, keepPro: { showFrom: '2026-11-10T11:00:00.000Z', serverTime: NOW.toISOString() } });
    });

    it('the token changes nothing else: the rest of the payload is identical with and without it', async () => {
      for (const profile of [{}, PASS_HOLDER, LAPSED_TRIALIST]) {
        setup('free', profile);
        const shipped = await dataOf(await call(APP_121));
        setup('free', profile);
        const d = await dataOf(await call({ ...APP_122, 'x-app-version': '1.2.1' }));
        delete d.clientConfig.conversion;
        delete d.proPass.keepPro;
        expect(d).toEqual(shipped);
        expect(Object.keys(d)).toEqual(Object.keys(shipped));
      }
    });

    it('master off: no `conversion`, no `keepPro`, even for a pass holder', async () => {
      setup('free', PASS_HOLDER);
      setConfig({ conversion_sprint_enabled: 'off' });
      const d = await dataOf(await call(APP_122));
      expect(Object.keys(d.clientConfig)).toEqual(SHIPPED_CLIENT_CONFIG_KEYS);
      expect(Object.keys(d.proPass)).toEqual(SHIPPED_ACTIVE_PRO_PASS_KEYS);
    });

    it('master off, but the person holds an open, unexpired offer whose deadline sentence was shown: trialComeback only', async () => {
      setup('free', LAPSED_TRIALIST);
      setConfig({ conversion_sprint_enabled: 'off', trial_comeback: 'on', web_funnel: 'on' });
      seedOffer({ deadline_shown_at: '2026-11-10T08:00:00Z' });
      const d = await dataOf(await call(APP_122));
      expect(Object.keys(d.clientConfig)).toEqual([...SHIPPED_CLIENT_CONFIG_KEYS, 'conversion']);
      expect(d.clientConfig.conversion).toEqual({
        scanMeterSurfaces: 'legacy',
        triggerHeroes: false,
        firstMealResult: { enabled: false, waitSeconds: 20 },
        trialComeback: true,
        fitzyTile: false,
        webFunnel: false,
      });
    });

    it.each([
      ['the deadline sentence was never shown', { deadline_shown_at: null }],
      ['the window has closed', { deadline_shown_at: '2026-11-08T08:00:00Z', opened_at: '2026-11-08T08:00:00Z', expires_at: '2026-11-10T08:00:00Z' }],
      ['the offer was never opened', { status: 'ready', opened_at: null, expires_at: null, deadline_shown_at: null }],
      ['the offer was redeemed', { status: 'redeemed', deadline_shown_at: '2026-11-10T08:00:00Z' }],
      ['the offer belongs to someone else', { user_id: '33333333-3333-4333-8333-333333333333', deadline_shown_at: '2026-11-10T08:00:00Z' }],
    ])('master off and %s: `conversion` is omitted', async (_why, offer) => {
      setup('free', LAPSED_TRIALIST);
      setConfig({ conversion_sprint_enabled: 'off' });
      seedOffer(offer);
      const d = await dataOf(await call(APP_122));
      expect(Object.keys(d.clientConfig)).toEqual(SHIPPED_CLIENT_CONFIG_KEYS);
    });
  });

  describe('values (GET /api/mobile/entitlements)', () => {
    const conversionOf = async (headers: Record<string, string> = APP_122) =>
      (await dataOf(await GET_ENTITLEMENTS(get('/api/mobile/entitlements', 'GET', headers)))).clientConfig.conversion;

    it('code defaults: features that need store or Stripe setup are off; the rest are on', async () => {
      setup('free');
      expect(await conversionOf()).toEqual({
        scanMeterSurfaces: 'all',
        triggerHeroes: true,
        firstMealResult: { enabled: true, waitSeconds: 20 },
        trialComeback: false,
        // The fixture has no workouts_ai_plans gate row: Fitzy plans are not a Pro feature there, so no tile.
        fitzyTile: false,
        webFunnel: false,
      });
    });

    it('every field follows its remote-config key', async () => {
      setup('free');
      db.seed('feature_gates', [{ feature_key: 'workouts_ai_plans', required_tier: 'premium' }]);
      setConfig({
        scan_meter_surfaces: 'legacy',
        paywall_trigger_heroes: 'off',
        first_meal_result: 'off',
        first_meal_result_wait_s: 12,
        trial_comeback: 'on',
        web_funnel: 'on',
      });
      expect(await conversionOf()).toEqual({
        scanMeterSurfaces: 'legacy',
        triggerHeroes: false,
        firstMealResult: { enabled: false, waitSeconds: 12 },
        trialComeback: true,
        fitzyTile: true,
        webFunnel: true,
      });
      // trial_comeback is on: the offers table is not consulted for the flag.
      expect(tablesRead).not.toContain('conversion_offers');
    });

    it('fitzyTile: only while paywall_fitzy_tile is on, WORKOUTS_AI_ENABLED is on and the workouts_ai_plans gate is live', async () => {
      const withGate = (tier: string | null) => {
        setup('free');
        if (tier) db.seed('feature_gates', [{ feature_key: 'workouts_ai_plans', required_tier: tier }]);
      };
      withGate('premium');
      expect((await conversionOf()).fitzyTile).toBe(true);

      withGate('free');
      expect((await conversionOf()).fitzyTile).toBe(false);
      withGate(null);
      expect((await conversionOf()).fitzyTile).toBe(false);

      withGate('premium');
      setConfig({ paywall_fitzy_tile: 'off' });
      resetRemoteConfigCache();
      expect((await conversionOf()).fitzyTile).toBe(false);

      withGate('premium');
      resetRemoteConfigCache();
      vi.stubEnv('WORKOUTS_AI_ENABLED', 'false');
      expect((await conversionOf()).fitzyTile).toBe(false);
    });

    it('trialComeback soft stop: with the switch off it is true only while the person holds an open, unexpired offer', async () => {
      setup('free', LAPSED_TRIALIST);
      expect((await conversionOf()).trialComeback).toBe(false);
      expect(tablesRead).toContain('conversion_offers');

      setup('free', LAPSED_TRIALIST);
      seedOffer();
      expect((await conversionOf()).trialComeback).toBe(true);

      setup('free', LAPSED_TRIALIST);
      seedOffer({ opened_at: '2026-11-08T08:00:00Z', expires_at: '2026-11-10T08:00:00Z' });
      expect((await conversionOf()).trialComeback).toBe(false);

      setup('free', LAPSED_TRIALIST);
      seedOffer({ status: 'ready', opened_at: null, expires_at: null });
      expect((await conversionOf()).trialComeback).toBe(false);
    });

    it('the offer read is made only for a trial that ended recently enough to still have an open offer', async () => {
      // No ended trial; a trial still running; a trial that ended longer ago than open days + window can cover.
      for (const profile of [{ trial_ends_at: null }, { trial_ends_at: '2026-11-13T12:00:00Z' }, { trial_ends_at: '2026-09-01T12:00:00Z' }]) {
        setup('free', profile);
        seedOffer();
        expect((await conversionOf()).trialComeback).toBe(false);
        expect(tablesRead).not.toContain('conversion_offers');
      }
    });

    it('migration 153 not applied: a missing conversion_offers table reads as no offer (one log line), and the payload is intact', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (let i = 0; i < 2; i++) {
        setup('free', LAPSED_TRIALIST);
        failingTables = { conversion_offers: { code: '42P01', message: 'relation "public.conversion_offers" does not exist' } };
        const d = await dataOf(await GET_ENTITLEMENTS(get('/api/mobile/entitlements', 'GET', APP_122)));
        expect(d.clientConfig.conversion).toMatchObject({ trialComeback: false, scanMeterSurfaces: 'all', triggerHeroes: true });
        expect(iosEntitlements({ success: true, data: d })).toEqual([]);
      }
      expect(warn.mock.calls.filter(([m]) => String(m).includes('conversion_offers'))).toHaveLength(1);
    });

    it('a remote-config read failure resolves every key to its code default', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      setup('free', PASS_HOLDER);
      setConfig({ conversion_sprint_enabled: 'off', scan_meter_surfaces: 'legacy', pass_keep_pro_hours: 0 });
      const outage = { code: 'XX000', message: 'connection refused' };
      failingTables = { remote_config_rules: outage, remote_config_defaults: outage };
      const d = await dataOf(await GET_ENTITLEMENTS(get('/api/mobile/entitlements', 'GET', APP_122)));
      expect(d.clientConfig.conversion).toEqual({
        scanMeterSurfaces: 'all',
        triggerHeroes: true,
        firstMealResult: { enabled: true, waitSeconds: 20 },
        trialComeback: false,
        fitzyTile: false,
        webFunnel: false,
      });
      expect(d.proPass.keepPro).toEqual({ showFrom: '2026-11-10T11:00:00.000Z', serverTime: NOW.toISOString() });
    });

    it('keepPro: follows pass_keep_pro_hours; 0 switches it off', async () => {
      const keepPro = async (hours: number) => {
        setup('free', PASS_HOLDER);
        setConfig({ pass_keep_pro_hours: hours });
        resetRemoteConfigCache();
        return (await dataOf(await GET_ENTITLEMENTS(get('/api/mobile/entitlements', 'GET', APP_122)))).proPass;
      };
      expect(await keepPro(1)).toEqual({ active: true, expiresAt: PASS_EXPIRES, keepPro: { showFrom: '2026-11-10T13:00:00.000Z', serverTime: NOW.toISOString() } });
      expect(await keepPro(24)).toEqual({ active: true, expiresAt: PASS_EXPIRES, keepPro: { showFrom: '2026-11-09T14:00:00.000Z', serverTime: NOW.toISOString() } });
      expect(await keepPro(0)).toEqual({ active: true, expiresAt: PASS_EXPIRES });
    });

    it('keepPro: never for Pro that is not the rewarded pass (store trial, winner days, an ended pass)', async () => {
      for (const profile of [
        PROFILES.trialing,
        { ...PASS_HOLDER, subscription_product_id: 'winner_pro' },
        { ...PASS_HOLDER, subscription_platform: 'app_store', subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual_3999' },
        { ...PASS_HOLDER, subscription_expires_at: '2026-11-10T11:59:00.000Z' },
      ]) {
        setup('free', profile);
        const d = await dataOf(await GET_ENTITLEMENTS(get('/api/mobile/entitlements', 'GET', APP_122)));
        expect(d.proPass).toEqual({ active: false });
      }
    });
  });

  describe('GET /api/entitlements (web)', () => {
    const web = (headers: Record<string, string> = {}) => GET_WEB_ENTITLEMENTS(new NextRequest('https://app.test/api/entitlements', { headers }));

    it('always carries `conversion` (the web sends no capability header) and `keepPro` for a pass holder', async () => {
      setup('free', PASS_HOLDER);
      const d = await dataOf(await web());
      expect(Object.keys(d.clientConfig)).toEqual([...SHIPPED_CLIENT_CONFIG_KEYS, 'conversion']);
      expect(Object.keys(d.clientConfig.conversion)).toEqual(CONVERSION_KEYS);
      expect(Object.keys(d.proPass)).toEqual([...SHIPPED_ACTIVE_PRO_PASS_KEYS, 'keepPro']);
    });

    it('is resolved as platform web: a rule scoped to the web applies here and not to an app', async () => {
      const rule = {
        id: '44444444-4444-4444-8444-444444444444',
        config_key: 'web_funnel',
        name: 'Web only',
        enabled: true,
        priority: 10,
        audience: { platforms: ['web'] },
        value: 'on',
        created_by: null,
        created_at: NOW.toISOString(),
        updated_by: null,
        updated_at: NOW.toISOString(),
      };
      setup('free');
      db.seed('remote_config_rules', [rule]);
      expect((await dataOf(await web())).clientConfig.conversion.webFunnel).toBe(true);

      setup('free');
      db.seed('remote_config_rules', [rule]);
      resetRemoteConfigCache();
      expect((await dataOf(await GET_ENTITLEMENTS(get('/api/mobile/entitlements', 'GET', APP_122)))).clientConfig.conversion.webFunnel).toBe(false);
    });

    it('uses the browser time zone (x-client-timezone) for the scan allowance', async () => {
      setup('free');
      const d = await dataOf(await web({ 'x-client-timezone': 'Asia/Tokyo' }));
      expect(d.allowances.foodScans.timezone).toBe('Asia/Tokyo');
    });

    it('401 when signed out', async () => {
      setup('free');
      authedUser = {};
      expect((await web()).status).toBe(401);
    });
  });
});

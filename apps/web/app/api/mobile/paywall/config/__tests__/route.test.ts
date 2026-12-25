/**
 * GET /api/mobile/paywall/config (docs/PAYWALL_DEFAULT_PLAN.md): optional auth, only the
 * three paywall keys, no-store, never 5xx because of config.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ComebackStateModule from '@/lib/conversion/comeback-state';
import { inComebackLockout, resetComebackStateLog } from '@/lib/conversion/comeback-state';
import type * as HighlightsModule from '@/lib/conversion/highlights';
import { resolvePaywallHighlights } from '@/lib/conversion/highlights';
import { ExperimentService } from '@/lib/experiments/service';
import { verifyMobileAuth } from '@/lib/middleware/mobile-auth';
import { RemoteConfigService, resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { GET } from '../route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ verifyMobileAuth: vi.fn() }));
// Conversion sprint seam (docs/CONVERSION_SPRINT_SPEC.md §3.4, §4.2). Both helpers stay the REAL code
// unless a test stubs them, so every test in this file runs against what ships; the seam tests at
// the end stub the lockout reader (the offers service that writes its rows is a later slice).
vi.mock('@/lib/conversion/comeback-state', async (importOriginal) => {
  const actual = await importOriginal<typeof ComebackStateModule>();
  return { ...actual, inComebackLockout: vi.fn(actual.inComebackLockout) };
});
vi.mock('@/lib/conversion/highlights', async (importOriginal) => {
  const actual = await importOriginal<typeof HighlightsModule>();
  return { ...actual, resolvePaywallHighlights: vi.fn(actual.resolvePaywallHighlights) };
});

const USER = '11111111-2222-3333-4444-555555555555';
let db: FakeSupabase;
let n = 0;

const rule = (key: string, audience: Record<string, unknown>, value: unknown, priority = 1) => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  config_key: key,
  name: `rule ${n}`,
  enabled: true,
  priority,
  audience,
  value,
  created_by: null,
  created_at: '2026-11-01T00:00:00Z',
  updated_by: null,
  updated_at: '2026-11-01T00:00:00Z',
});
const def = (key: string, value: unknown) => ({ config_key: key, value, updated_by: 'a@x', updated_at: '2026-11-01T00:00:00Z' });

const call = async (headers: Record<string, string> = {}) => {
  const res = await GET(new NextRequest('https://api.test/api/mobile/paywall/config', { headers }));
  return { res, body: await res.json() };
};

beforeEach(() => {
  db = new FakeSupabase({
    remote_config_rules: {},
    remote_config_defaults: { uniqueKey: ['config_key'] },
    user_attribution: {},
    profiles: {},
    experiment_assignments: {},
  });
  vi.mocked(createAdminSupabase).mockReturnValue(db as any);
  vi.mocked(verifyMobileAuth).mockReset().mockResolvedValue(null);
  resetRemoteConfigCache();
});

describe('GET /api/mobile/paywall/config', () => {
  it('signed out, nothing configured → code defaults (annual / annual), no-store envelope', async () => {
    const { res, body } = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(body).toMatchObject({ success: true, data: { defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true }, error: null });
    expect(Object.keys(body.data).sort()).toEqual(['badgePlan', 'defaultPlan', 'trialTimeline']); // only these keys, ever
  });

  it('signed out → admin defaults and platform / version rules still apply', async () => {
    db.seed('remote_config_defaults', [def('paywall_default_plan', 'monthly'), def('paywall_badge_plan', 'none')]);
    db.seed('remote_config_rules', [rule('paywall_default_plan', { platforms: ['android'], appVersionGte: '1.1.4' }, 'annual')]);
    expect((await call()).body.data).toEqual({ defaultPlan: 'monthly', badgePlan: 'none', trialTimeline: true });
    resetRemoteConfigCache();
    const android = await call({ 'x-app-platform': 'android', 'x-app-version': '1.1.4' });
    expect(android.body.data).toEqual({ defaultPlan: 'annual', badgePlan: 'none', trialTimeline: true });
    const oldAndroid = await call({ 'x-app-platform': 'android', 'x-app-version': '1.1.3' });
    expect(oldAndroid.body.data.defaultPlan).toBe('monthly');
  });

  it('signed out → user-scoped rules (userIds, percent, experiment) never match and no per-user rows are read', async () => {
    db.seed('remote_config_rules', [
      rule('paywall_default_plan', { userIds: [USER] }, 'monthly', 3),
      rule('paywall_default_plan', { percent: 100 }, 'monthly', 2),
      rule('paywall_default_plan', { experiment: { key: 'onboarding_paywall', arms: ['hard'] } }, 'monthly', 1),
      rule('paywall_badge_plan', { channels: ['apple_ads'] }, 'none'),
    ]);
    const from = vi.spyOn(db, 'from');
    expect((await call()).body.data).toEqual({ defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true });
    const tables = from.mock.calls.map(([t]) => t);
    expect(tables).not.toContain('experiment_assignments');
    expect(tables).not.toContain('user_attribution');
  });

  it('signed in → user rules apply (rule override beats the admin default)', async () => {
    vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
    db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: USER, arm: 'hard' }]);
    db.seed('remote_config_defaults', [def('paywall_default_plan', 'annual')]);
    db.seed('remote_config_rules', [
      rule('paywall_default_plan', { experiment: { key: 'onboarding_paywall', arms: ['hard'] } }, 'monthly'),
      rule('paywall_badge_plan', { userIds: [USER] }, 'monthly'),
    ]);
    const { res, body } = await call({ authorization: 'Bearer t', 'x-app-platform': 'ios' });
    expect(res.status).toBe(200);
    expect(body.data).toEqual({ defaultPlan: 'monthly', badgePlan: 'monthly', trialTimeline: true });
  });

  it('invalid stored values fall through to the code default', async () => {
    vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
    db.seed('remote_config_defaults', [def('paywall_default_plan', 'weekly'), def('paywall_badge_plan', 42)]);
    db.seed('remote_config_rules', [rule('paywall_default_plan', {}, 'lifetime'), rule('paywall_badge_plan', {}, ['annual'])]);
    expect((await call()).body.data).toEqual({ defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true });
  });

  it('auth throwing → anonymous, still 200', async () => {
    vi.mocked(verifyMobileAuth).mockRejectedValue(new Error('boom'));
    db.seed('remote_config_defaults', [def('paywall_default_plan', 'monthly')]);
    const { res, body } = await call({ authorization: 'Bearer bad' });
    expect(res.status).toBe(200);
    expect(body.data.defaultPlan).toBe('monthly');
  });

  it('config store down → 200 with code defaults', async () => {
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no service role');
    });
    const { res, body } = await call();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, data: { defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true } });
  });

  describe('trialTimeline (paywall_trial_timeline, ENGAGEMENT_115_SPEC §14.1)', () => {
    it('admin default off → false, signed out included', async () => {
      db.seed('remote_config_defaults', [def('paywall_trial_timeline', 'off')]);
      expect((await call()).body.data.trialTimeline).toBe(false);
    });

    it('platform / version rule applies signed out; user-scoped rule only signed in', async () => {
      db.seed('remote_config_rules', [
        rule('paywall_trial_timeline', { platforms: ['android'], appVersionGte: '1.1.5' }, 'off', 2),
        rule('paywall_trial_timeline', { userIds: [USER] }, 'off', 1),
      ]);
      expect((await call({ 'x-app-platform': 'android', 'x-app-version': '1.1.5' })).body.data.trialTimeline).toBe(false);
      expect((await call({ 'x-app-platform': 'ios', 'x-app-version': '1.1.5' })).body.data.trialTimeline).toBe(true);
      resetRemoteConfigCache();
      vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
      expect((await call({ authorization: 'Bearer t', 'x-app-platform': 'ios' })).body.data.trialTimeline).toBe(false);
    });

    it('invalid stored value → code default (true)', async () => {
      db.seed('remote_config_defaults', [def('paywall_trial_timeline', true)]);
      db.seed('remote_config_rules', [rule('paywall_trial_timeline', {}, 'false')]);
      expect((await call()).body.data.trialTimeline).toBe(true);
    });
  });
  describe('Rewarded Pro (REWARDED_PRO_SPEC §3.7): rewardedOption + skipAllowed for rewarded@1 only', () => {
    const OPTION = { offer: 'pro_pass', hours: 24, available: true, cta: 'Watch a video — Pro free for 24 hours' };
    const signedIn = () => {
      vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
      db.seed('profiles', [{ id: USER, created_at: new Date().toISOString(), timezone: 'America/New_York', subscription_tier: 'free' }]);
    };

    it('old clients: exactly the three fields, even signed in', async () => {
      signedIn();
      const { body } = await call({ authorization: 'Bearer t', 'x-client-features': 'icon_keys,promo@1' });
      expect(Object.keys(body.data).sort()).toEqual(['badgePlan', 'defaultPlan', 'trialTimeline']);
    });

    it('free user, rewarded@1 → video option available, hard paywall (skipAllowed false)', async () => {
      signedIn();
      const { body } = await call({ authorization: 'Bearer t', 'x-client-features': 'icon_keys,rewarded@1' });
      expect(body.data).toEqual({ defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true, rewardedOption: OPTION, skipAllowed: false });
    });

    it('onboarding_paywall_skip_allowed = 1 → skipAllowed true', async () => {
      signedIn();
      db.seed('remote_config_defaults', [def('onboarding_paywall_skip_allowed', 1)]);
      expect((await call({ authorization: 'Bearer t', 'x-client-features': 'rewarded@1' })).body.data).toMatchObject({ rewardedOption: OPTION, skipAllowed: true });
    });

    it('rewarded ads off → option unavailable and skip allowed (never trapped)', async () => {
      signedIn();
      db.seed('remote_config_defaults', [def('rewarded_ads_enabled', 0)]);
      expect((await call({ authorization: 'Bearer t', 'x-client-features': 'rewarded@1' })).body.data).toMatchObject({
        rewardedOption: { offer: 'pro_pass', available: false, reason: 'disabled' },
        skipAllowed: true,
      });
    });

    it('signed out rewarded@1 → unavailable + skip allowed', async () => {
      expect((await call({ 'x-client-features': 'rewarded@1' })).body.data).toMatchObject({ rewardedOption: { available: false }, skipAllowed: true });
    });

    it('Pro (store) user → has_pro, skip allowed', async () => {
      vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
      db.seed('profiles', [{ id: USER, created_at: new Date().toISOString(), subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_expires_at: '2099-01-01T00:00:00Z' }]);
      expect((await call({ authorization: 'Bearer t', 'x-client-features': 'rewarded@1' })).body.data).toMatchObject({
        rewardedOption: { available: false, reason: 'has_pro' },
        skipAllowed: true,
      });
    });
  });
});

/**
 * Tiered annual pricing + exit-save offer (docs/PAYWALL_DEFAULT_PLAN.md §6): additive fields ONLY for
 * X-Client-Features paywall_exit_save@1 (1.2.2+). Every other caller keeps the payload above.
 */
describe('GET /api/mobile/paywall/config: tiered pricing + exit-save (paywall_exit_save@1)', () => {
  // The X-Client-Features strings the shipped 1.2.1 apps send, literally.
  const IOS_121 =
    'icon_keys,reactions_v2,chat_badge,chat_quiet,challenge_progress_abs,consents_v1,streak_celebration_v1,meal_drafts,rewarded@1,body_measurements,workouts@1,workouts_teaser@1,quick_save@1,starter_squad@1,meta_event_id@1';
  const ANDROID_121 =
    'icon_keys,reactions_v2,chat_badge,chat_quiet,consents_v1,streak_celebration_v1,meal_drafts,rewarded@1,body_measurements,workouts@1,workouts_teaser@1,quick_save@1,starter_squad@1,meta_event_id@1';
  const CAPABLE = 'paywall_exit_save@1';
  const BASE = { defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true };
  const EXIT = { enabled: true, offeringId: 'q5_exit_save_2999', placements: 'onboarding_and_gates', triggerOnCancel: true, cooldownDays: 30 };
  const TODAY_KEYS = ['badgePlan', 'defaultPlan', 'trialTimeline'];
  const TODAY_KEYS_REWARDED = ['badgePlan', 'defaultPlan', 'rewardedOption', 'skipAllowed', 'trialTimeline'];

  const primaryOn = () => db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d')]);
  const exitOn = (offering = 'q5_exit_save_2999') => db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', offering)]);
  const everythingOn = () => {
    primaryOn();
    exitOn();
  };
  const signedIn = (profile: Record<string, unknown> = {}) => {
    vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
    db.seed('profiles', [{ id: USER, created_at: new Date().toISOString(), timezone: 'America/New_York', subscription_tier: 'free', onboarding_completed: false, ...profile }]);
  };
  /** The user's persisted onboarding_paywall arm (variantA) with this payload. */
  const armPayload = (payload: Record<string, unknown>) => {
    db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: USER, arm: 'variantA', reason: 'bucket' }]);
    db.seed('experiments', [
      {
        key: 'onboarding_paywall',
        name: 'Onboarding paywall',
        description: null,
        status: 'running',
        salt: 's',
        arms: [
          { key: 'control', name: 'Plans + trial timeline', weight: 50, payload: { layout: 'plans', paywall: 'soft', trial_timeline: true } },
          { key: 'variantA', name: 'Arm under test', weight: 50, payload },
        ],
        traffic_pct: 100,
        audience: {},
        fallback_arm: 'control',
        winner_arm: null,
      },
    ]);
  };
  const auth = (features?: string) => ({ authorization: 'Bearer t', 'x-app-platform': 'ios', 'x-app-version': '1.2.2', ...(features === undefined ? {} : { 'x-client-features': features }) });

  describe('callers without the token', () => {
    it('(a) each shipped header set, every new key on and a tiered offering: today’s key set, no offeringId', async () => {
      everythingOn();
      db.seed('remote_config_defaults', [def('paywall_anchor_mode', 'reference_annual')]);
      for (const [features, keys] of [
        [IOS_121, TODAY_KEYS_REWARDED],
        [ANDROID_121, TODAY_KEYS_REWARDED],
        [undefined, TODAY_KEYS],
        ['icon_keys,promo@1', TODAY_KEYS],
        // Near misses are not the token.
        ['paywall_exit_save', TODAY_KEYS],
        ['paywall_exit_save@10', TODAY_KEYS],
        ['xpaywall_exit_save@1', TODAY_KEYS],
      ] as const) {
        const { body } = await call(features === undefined ? {} : { 'x-client-features': features });
        expect(Object.keys(body.data).sort()).toEqual(keys);
        expect(body.data).toMatchObject(BASE);
      }
    });

    it('(a) signed in on an arm that carries a tiered offering and an exit offering: still today’s key set', async () => {
      everythingOn();
      signedIn();
      armPayload({ layout: 'plans', paywall: 'soft', offering_id: 'q5_annual_3999_3d', exit_save_offering_id: 'q5_exit_save_2999_notrial' });
      for (const features of [IOS_121, ANDROID_121]) {
        const { body } = await call(auth(features));
        expect(Object.keys(body.data).sort()).toEqual(TODAY_KEYS_REWARDED);
      }
      expect(Object.keys((await call(auth())).body.data).sort()).toEqual(TODAY_KEYS);
    });

    it('(b) a legacy offering is served exactly as today; a tiered arm falls through to it', async () => {
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
      expect((await call()).body.data).toEqual({ ...BASE, offeringId: 'q5_trial_7d' });
      expect((await call({ 'x-client-features': 'icon_keys,promo@1' })).body.data).toEqual({ ...BASE, offeringId: 'q5_trial_7d' });
      signedIn();
      armPayload({ offering_id: 'q5_annual_3999_7d' });
      expect((await call(auth('icon_keys'))).body.data).toEqual({ ...BASE, offeringId: 'q5_trial_7d' });
      // A legacy arm value still wins over remote config, as today.
      db.getRows('experiments')[0].arms[1].payload = { offering_id: ' q5_trial_14d ' };
      expect((await call(auth('icon_keys'))).body.data).toEqual({ ...BASE, offeringId: 'q5_trial_14d' });
    });

    it('a tiered RULE above a legacy default is skipped for them: the legacy override keeps being served', async () => {
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
      const before = (await call({ 'x-client-features': IOS_121, 'x-app-platform': 'ios', 'x-app-version': '1.2.1' })).body.data;
      expect(before.offeringId).toBe('q5_trial_7d');
      // The flip as a platform rule with no version floor.
      db.seed('remote_config_rules', [rule('paywall_offering_id', { platforms: ['ios', 'android'] }, 'q5_annual_3999_7d', 9)]);
      resetRemoteConfigCache();
      for (const [platform, features] of [['ios', IOS_121], ['android', ANDROID_121]] as const) {
        const { body } = await call({ 'x-client-features': features, 'x-app-platform': platform, 'x-app-version': '1.2.1' });
        expect(body.data.offeringId).toBe('q5_trial_7d');
        expect('anchorMode' in body.data).toBe(false);
      }
      // The capable app gets the rule and its anchor.
      expect((await call({ 'x-client-features': `${IOS_121},${CAPABLE}`, 'x-app-platform': 'ios', 'x-app-version': '1.2.2' })).body.data).toMatchObject({ offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' });
    });

    it('a legacy default that was REPLACED by a tiered id is gone: no offeringId (RevenueCat current offering)', async () => {
      // Nothing can bring the old value back; the key description tells the owner to add a rule instead.
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d')]);
      const { body } = await call({ 'x-client-features': IOS_121, 'x-app-platform': 'ios', 'x-app-version': '1.2.1' });
      expect('offeringId' in body.data).toBe(false);
    });

    it('an exit-save offering in the arm payload offering_id is never served as the primary offering', async () => {
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
      signedIn();
      armPayload({ offering_id: 'q5_exit_save_2999' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect((await call(auth(IOS_121))).body.data.offeringId).toBe('q5_trial_7d');
      expect((await call(auth(`${IOS_121},${CAPABLE}`))).body.data.offeringId).toBe('q5_trial_7d');
      expect(warn.mock.calls.filter(([m]) => String(m).includes('exit-save offering'))).toHaveLength(2);
      warn.mockRestore();
    });

    it('the six new keys are not even read', async () => {
      everythingOn();
      const enumValue = vi.spyOn(RemoteConfigService, 'enumValue');
      const value = vi.spyOn(RemoteConfigService, 'value');
      await call({ 'x-client-features': IOS_121 });
      const read = [...enumValue.mock.calls, ...value.mock.calls].map(([key]) => key as string);
      expect(read).toContain('paywall_offering_id');
      expect(read.filter((k) => k === 'paywall_anchor_mode' || k.startsWith('paywall_exit_save'))).toEqual([]);
      enumValue.mockClear();
      value.mockClear();
      await call({ 'x-client-features': `${IOS_121},${CAPABLE}` });
      const capableRead = [...enumValue.mock.calls, ...value.mock.calls].map(([key]) => key as string);
      expect(capableRead.filter((k) => k === 'paywall_anchor_mode' || k.startsWith('paywall_exit_save')).sort()).toEqual([
        'paywall_anchor_mode',
        'paywall_exit_save_cooldown_days',
        'paywall_exit_save_enabled',
        'paywall_exit_save_offering_id',
        'paywall_exit_save_on_cancel',
        'paywall_exit_save_placements',
      ]);
      enumValue.mockRestore();
      value.mockRestore();
    });
  });

  describe('capable caller', () => {
    it('(c) every new key at its default: exactly today’s payload (ships dark)', async () => {
      expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual(BASE);
      expect(Object.keys((await call({ 'x-client-features': `${IOS_121},${CAPABLE}` })).body.data).sort()).toEqual(TODAY_KEYS_REWARDED);
      signedIn();
      expect((await call(auth(CAPABLE))).body.data).toEqual(BASE);
    });

    it('primary flipped, exit offer off: the tiered offering with its anchor and nothing else', async () => {
      primaryOn();
      const { body } = await call({ 'x-client-features': CAPABLE });
      expect(body.data).toEqual({ ...BASE, offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' });
      // The two new spreads sit right after offeringId.
      expect(Object.keys(body.data)).toEqual(['defaultPlan', 'badgePlan', 'trialTimeline', 'offeringId', 'anchorMode']);
    });

    it('anchorMode is the resolved paywall_anchor_mode, for each mode', async () => {
      primaryOn();
      for (const mode of ['monthly_12x', 'reference_annual', 'none']) {
        resetRemoteConfigCache();
        db.getRows('remote_config_defaults').splice(1);
        db.seed('remote_config_defaults', [def('paywall_anchor_mode', mode)]);
        expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual({ ...BASE, offeringId: 'q5_annual_3999_7d', anchorMode: mode });
      }
      // The 3-day tiered offering carries the anchor too.
      resetRemoteConfigCache();
      db.getRows('remote_config_defaults').length = 0;
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_3d')]);
      expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual({ ...BASE, offeringId: 'q5_annual_3999_3d', anchorMode: 'monthly_12x' });
    });

    it('(d) primary flipped and exit offer on: the exact contract', async () => {
      everythingOn();
      const { body } = await call({ 'x-client-features': CAPABLE });
      expect(body.data).toEqual({ ...BASE, offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: EXIT });
      expect(Object.keys(body.data)).toEqual(['defaultPlan', 'badgePlan', 'trialTimeline', 'offeringId', 'anchorMode', 'exitSave']);
      expect(Object.keys(body.data.exitSave)).toEqual(['enabled', 'offeringId', 'placements', 'triggerOnCancel', 'cooldownDays']);
      expect(body).toMatchObject({ success: true, error: null });
      expect(body.meta.degraded).toBeUndefined();
    });

    it('(e) switch off, or offering none: no exitSave key at all (never null, never enabled:false)', async () => {
      db.seed('remote_config_defaults', [def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]); // switch still at its default: off
      let data = (await call({ 'x-client-features': CAPABLE })).body.data;
      expect(data).toEqual(BASE);
      expect('exitSave' in data).toBe(false);

      resetRemoteConfigCache();
      db.getRows('remote_config_defaults').length = 0;
      db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'on')]); // offering still at its default: none
      data = (await call({ 'x-client-features': CAPABLE })).body.data;
      expect(data).toEqual(BASE);
      expect('exitSave' in data).toBe(false);

      resetRemoteConfigCache();
      db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'off'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
      expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual(BASE);
    });

    it('(f) placements, on-cancel off and cooldown 14 flow through; the no-trial offering too', async () => {
      exitOn('q5_exit_save_2999_notrial');
      db.seed('remote_config_defaults', [def('paywall_exit_save_placements', 'all_closable'), def('paywall_exit_save_on_cancel', 'off'), def('paywall_exit_save_cooldown_days', 14)]);
      expect((await call({ 'x-client-features': CAPABLE })).body.data.exitSave).toEqual({
        enabled: true,
        offeringId: 'q5_exit_save_2999_notrial',
        placements: 'all_closable',
        triggerOnCancel: false,
        cooldownDays: 14,
      });
      resetRemoteConfigCache();
      db.seed('remote_config_rules', [rule('paywall_exit_save_placements', { platforms: ['android'] }, 'onboarding_only'), rule('paywall_exit_save_cooldown_days', { platforms: ['android'] }, 90)]);
      expect((await call({ 'x-client-features': CAPABLE, 'x-app-platform': 'android' })).body.data.exitSave).toMatchObject({ placements: 'onboarding_only', cooldownDays: 90 });
      expect((await call({ 'x-client-features': CAPABLE, 'x-app-platform': 'ios' })).body.data.exitSave).toMatchObject({ placements: 'all_closable', cooldownDays: 14 });
    });

    it('(g) a stored cooldown of 0 or 91, or any invalid stored value, serves the code default', async () => {
      for (const stored of [0, 91, '14', null]) {
        resetRemoteConfigCache();
        db.getRows('remote_config_defaults').length = 0;
        exitOn();
        db.seed('remote_config_defaults', [def('paywall_exit_save_cooldown_days', stored), def('paywall_exit_save_placements', 'everywhere'), def('paywall_exit_save_on_cancel', true)]);
        expect((await call({ 'x-client-features': CAPABLE })).body.data.exitSave).toEqual(EXIT);
      }
      // An invalid stored switch or offering falls back to off / none: nothing is served.
      resetRemoteConfigCache();
      db.getRows('remote_config_defaults').length = 0;
      db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', true), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
      expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual(BASE);
      resetRemoteConfigCache();
      db.getRows('remote_config_defaults').length = 0;
      db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_typo')]);
      expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual(BASE);
    });

    it('(h) arm override: a valid id replaces remote config, also when remote config says none', async () => {
      exitOn();
      signedIn();
      armPayload({ layout: 'plans', paywall: 'soft', exit_save_offering_id: ' q5_exit_save_2999_notrial ' });
      expect((await call(auth(CAPABLE))).body.data.exitSave).toEqual({ ...EXIT, offeringId: 'q5_exit_save_2999_notrial' });
      // A caller who is not on the arm keeps the remote value.
      vi.mocked(verifyMobileAuth).mockResolvedValue({ id: '99999999-2222-3333-4444-555555555555' });
      expect((await call(auth(CAPABLE))).body.data.exitSave).toEqual(EXIT);

      vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
      resetRemoteConfigCache();
      db.getRows('remote_config_defaults').length = 0;
      db.seed('remote_config_defaults', [def('paywall_exit_save_enabled', 'on')]);
      db.getRows('experiments')[0].arms[1].payload = { exit_save_offering_id: 'q5_exit_save_2999' };
      expect((await call(auth(CAPABLE))).body.data.exitSave).toEqual(EXIT);
    });

    it('(h) arm override: none removes the offer for that arm', async () => {
      exitOn();
      signedIn();
      armPayload({ exit_save_offering_id: 'none' });
      const data = (await call(auth(CAPABLE))).body.data;
      expect(data).toEqual(BASE);
      expect('exitSave' in data).toBe(false);
    });

    it('(h) arm override: an invalid value is ignored and logged, the remote value stands', async () => {
      exitOn();
      signedIn();
      armPayload({ exit_save_offering_id: 'q5_exit_save_29999' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (const bad of ['q5_exit_save_29999', '', 'default', 42, true, ['q5_exit_save_2999']]) {
        db.getRows('experiments')[0].arms[1].payload = { exit_save_offering_id: bad };
        warn.mockClear();
        expect((await call(auth(CAPABLE))).body.data.exitSave).toEqual(EXIT);
        expect(warn.mock.calls.filter(([m]) => String(m).includes('exit_save_offering_id'))).toHaveLength(1);
      }
      warn.mockRestore();
    });

    describe('an arm that cannot be read is not "no arm" (it may say none): no exitSave for that request', () => {
      const holdout = () => {
        everythingOn();
        signedIn();
        armPayload({ exit_save_offering_id: 'none' });
      };
      const TIERED = { ...BASE, offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' };

      it('baseline: the arm says none and there is no exitSave', async () => {
        holdout();
        expect((await call(auth(CAPABLE))).body.data).toEqual(TIERED);
      });

      it('the assignment read rejects: exitSave omitted, the offering and anchor as remote config says, logged', async () => {
        holdout();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const read = vi.spyOn(ExperimentService, 'getAssignment').mockRejectedValue(new Error('experiment_assignments read failed: timeout'));
        const { res, body } = await call(auth(CAPABLE));
        expect(res.status).toBe(200);
        expect(body.meta.degraded).toBeUndefined();
        expect(body.data).toEqual(TIERED);
        expect('exitSave' in body.data).toBe(false);
        expect(warn.mock.calls.some(([m]) => String(m).includes('experiment_assignments read failed'))).toBe(true);
        expect(warn.mock.calls.some(([m]) => String(m).includes('arm could not be read'))).toBe(true);
        read.mockRestore();
        warn.mockRestore();
      });

      it('the experiment read rejects for an assigned caller: exitSave omitted', async () => {
        holdout();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const read = vi.spyOn(ExperimentService, 'get').mockRejectedValue(new Error('experiments read failed: timeout'));
        expect((await call(auth(CAPABLE))).body.data).toEqual(TIERED);
        read.mockRestore();
        warn.mockRestore();
      });

      it('a caller with no assignment keeps the offer when only the experiment read fails', async () => {
        everythingOn();
        signedIn();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const read = vi.spyOn(ExperimentService, 'get').mockRejectedValue(new Error('experiments read failed: timeout'));
        expect((await call(auth(CAPABLE))).body.data.exitSave).toEqual(EXIT);
        read.mockRestore();
        warn.mockRestore();
      });

      it('credentials that were sent but did not verify: exitSave omitted; no credentials at all: served', async () => {
        holdout();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        // An expired token: the caller is a signed-in person, but we cannot tell who.
        vi.mocked(verifyMobileAuth).mockResolvedValue(null);
        expect((await call(auth(CAPABLE))).body.data).toEqual(TIERED);
        vi.mocked(verifyMobileAuth).mockRejectedValue(new Error('jwt expired'));
        expect((await call(auth(CAPABLE))).body.data).toEqual(TIERED);
        // Signed out (no Authorization header): the offer is served; apps never show it without a user.
        vi.mocked(verifyMobileAuth).mockResolvedValue(null);
        expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual({ ...TIERED, exitSave: EXIT });
        warn.mockRestore();
      });

      it('callers without the token are untouched by any of this: today’s payload', async () => {
        holdout();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const read = vi.spyOn(ExperimentService, 'getAssignment').mockRejectedValue(new Error('experiment_assignments read failed: timeout'));
        expect((await call(auth('icon_keys'))).body.data).toEqual(BASE);
        vi.mocked(verifyMobileAuth).mockResolvedValue(null);
        expect((await call(auth('icon_keys'))).body.data).toEqual(BASE);
        read.mockRestore();
        warn.mockRestore();
      });
    });

    it('(h) the arm cannot switch the offer on while paywall_exit_save_enabled is off', async () => {
      db.seed('remote_config_defaults', [def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
      signedIn();
      armPayload({ exit_save_offering_id: 'q5_exit_save_2999' });
      expect((await call(auth(CAPABLE))).body.data).toEqual(BASE);
    });

    it('arm offering_id: a tiered arm serves the tiered offering and its anchor to a capable caller', async () => {
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d')]);
      signedIn();
      armPayload({ offering_id: 'q5_annual_3999_3d' });
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...BASE, offeringId: 'q5_annual_3999_3d', anchorMode: 'monthly_12x' });
    });

    it('(i) Wave 0 master off: no offeringId, no anchorMode, exitSave still served', async () => {
      everythingOn();
      db.seed('remote_config_defaults', [def('wave0_q5_enabled', 'off')]);
      expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual({ ...BASE, exitSave: EXIT });
      signedIn();
      armPayload({ offering_id: 'q5_annual_3999_7d', exit_save_offering_id: 'q5_exit_save_2999_notrial' });
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...BASE, exitSave: { ...EXIT, offeringId: 'q5_exit_save_2999_notrial' } });
    });

    it('(j) a legacy offering (or none): no anchorMode, exitSave unaffected', async () => {
      exitOn();
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_trial_7d'), def('paywall_anchor_mode', 'monthly_12x')]);
      expect((await call({ 'x-client-features': CAPABLE })).body.data).toEqual({ ...BASE, offeringId: 'q5_trial_7d', exitSave: EXIT });
      // A legacy arm beats a tiered remote value: still no anchor.
      resetRemoteConfigCache();
      db.getRows('remote_config_defaults').length = 0;
      everythingOn();
      signedIn();
      armPayload({ offering_id: 'q5_trial_14d' });
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...BASE, offeringId: 'q5_trial_14d', exitSave: EXIT });
    });

    it('(k) hard arm before onboarding completes: the rewarded video is suppressed, exitSave is not', async () => {
      everythingOn();
      signedIn({ onboarding_completed: false });
      armPayload({ layout: 'plans', paywall: 'hard', trial_timeline: true });
      const { body } = await call(auth(`rewarded@1,${CAPABLE}`));
      expect(body.data).toEqual({
        ...BASE,
        offeringId: 'q5_annual_3999_7d',
        anchorMode: 'monthly_12x',
        exitSave: EXIT,
        rewardedOption: { offer: 'pro_pass', hours: 24, available: false, cta: 'Watch a video', reason: 'disabled' },
        skipAllowed: true,
      });
      // After onboarding the rewarded option is computed again; exitSave is the same object.
      db.getRows('profiles')[0].onboarding_completed = true;
      const done = (await call(auth(`rewarded@1,${CAPABLE}`))).body.data;
      expect(done.exitSave).toEqual(EXIT);
      expect(done.rewardedOption.available).toBe(true);
    });

    it('(l) signed out: served from admin defaults and request rules, with no arm and no per-user reads', async () => {
      everythingOn();
      db.seed('remote_config_rules', [rule('paywall_exit_save_offering_id', { userIds: [USER] }, 'q5_exit_save_2999_notrial', 5), rule('paywall_exit_save_cooldown_days', { platforms: ['ios'], appVersionGte: '1.2.2' }, 7)]);
      armPayload({ exit_save_offering_id: 'none', offering_id: 'q5_trial_14d' });
      const from = vi.spyOn(db, 'from');
      const { body } = await call({ 'x-client-features': CAPABLE, 'x-app-platform': 'ios', 'x-app-version': '1.2.2' });
      expect(body.data).toEqual({ ...BASE, offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: { ...EXIT, cooldownDays: 7 } });
      const tables = from.mock.calls.map(([t]) => t);
      expect(tables).not.toContain('experiment_assignments');
      expect(tables).not.toContain('experiments');
      from.mockRestore();
      // Signed in, the user rule and the arm apply (internal QA by user id needs a signed-in caller).
      resetRemoteConfigCache();
      db.getRows('experiments')[0].arms[1].payload = {};
      signedIn();
      expect((await call(auth(CAPABLE))).body.data.exitSave).toEqual({ ...EXIT, offeringId: 'q5_exit_save_2999_notrial', cooldownDays: 7 });
    });

    it('(l) config store down: code defaults, so nothing new is served', async () => {
      vi.mocked(createAdminSupabase).mockImplementation(() => {
        throw new Error('no service role');
      });
      const { res, body } = await call({ 'x-client-features': CAPABLE });
      expect(res.status).toBe(200);
      expect(body.data).toEqual(BASE);
    });

    it('(l) the route’s own failure path: neither field, no tiered offering, meta.degraded', async () => {
      everythingOn();
      signedIn();
      const warm = await call(auth(CAPABLE));
      expect(warm.body.data).toEqual({ ...BASE, offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x', exitSave: EXIT });
      // The service-role client now fails while remote config still answers from its warm cache.
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(createAdminSupabase).mockImplementation(() => {
        throw new Error('no service role');
      });
      const { res, body } = await call(auth(CAPABLE));
      error.mockRestore();
      expect(res.status).toBe(200);
      expect(body.meta.degraded).toBe(true);
      expect(body.data).toEqual(BASE);
    });
  });
});

/**
 * Conversion sprint seam (docs/CONVERSION_SPRINT_SPEC.md §3.4, §4.2, §19 S1 and S2):
 *  - `highlights` for X-Client-Features conversion@1, decided by resolvePaywallHighlights, omitted
 *    when empty and absent on the degraded path;
 *  - `exitSave` omitted while the signed-in caller is inside a comeback lockout.
 * Callers without the tokens keep the payload above, byte for byte, and nothing new is read for them.
 */
describe('GET /api/mobile/paywall/config: conversion sprint seam (conversion@1 highlights, comeback lockout)', () => {
  // The X-Client-Features strings the shipped 1.2.1 apps send, literally.
  const IOS_121 =
    'icon_keys,reactions_v2,chat_badge,chat_quiet,challenge_progress_abs,consents_v1,streak_celebration_v1,meal_drafts,rewarded@1,body_measurements,workouts@1,workouts_teaser@1,quick_save@1,starter_squad@1,meta_event_id@1';
  const ANDROID_121 =
    'icon_keys,reactions_v2,chat_badge,chat_quiet,consents_v1,streak_celebration_v1,meal_drafts,rewarded@1,body_measurements,workouts@1,workouts_teaser@1,quick_save@1,starter_squad@1,meta_event_id@1';
  const CAPABLE = 'paywall_exit_save@1';
  const CONVERSION = 'conversion@1';
  // 1.2.2 appends both tokens, in this order (spec §3.1).
  const IOS_122 = `${IOS_121},${CAPABLE},${CONVERSION}`;
  const OTHER = '99999999-2222-3333-4444-555555555555';
  const BASE = { defaultPlan: 'annual', badgePlan: 'annual', trialTimeline: true };
  const TIERED = { ...BASE, offeringId: 'q5_annual_3999_7d', anchorMode: 'monthly_12x' };
  const EXIT = { enabled: true, offeringId: 'q5_exit_save_2999', placements: 'onboarding_and_gates', triggerOnCancel: true, cooldownDays: 30 };
  const HIGHLIGHTS = ['fitzy_plan_update'];
  const lockout = vi.mocked(inComebackLockout);
  const highlightsHelper = vi.mocked(resolvePaywallHighlights);

  /** feature_gates.workouts_ai_plans requires a paid tier: rebuilding a plan is something Pro adds. */
  const gateLive = (tier = 'premium') => db.seed('feature_gates', [{ feature_key: 'workouts_ai_plans', required_tier: tier }]);
  const everythingOn = () =>
    db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d'), def('paywall_exit_save_enabled', 'on'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
  const signedIn = (id = USER) => {
    vi.mocked(verifyMobileAuth).mockResolvedValue({ id });
    db.seed('profiles', [{ id, created_at: new Date().toISOString(), timezone: 'America/New_York', subscription_tier: 'free', onboarding_completed: true }]);
  };
  const auth = (features?: string) => ({ authorization: 'Bearer t', 'x-app-platform': 'ios', 'x-app-version': '1.2.2', ...(features === undefined ? {} : { 'x-client-features': features }) });
  const anon = (features?: string): Record<string, string> => (features === undefined ? {} : { 'x-client-features': features });
  const tablesRead = () => vi.spyOn(db, 'from');

  let seq = 0;
  /** A conversion_offers row as migration 153 stores it: opened, expired unredeemed, locked out. */
  const offerRow = (over: Record<string, unknown> = {}) => ({
    id: `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`,
    user_id: USER,
    kind: 'trial_comeback',
    anchor_at: '2026-12-10T12:00:00.000Z',
    variant: 'generic',
    status: 'expired',
    created_via: 'fetch',
    open_by: '2026-12-24T12:00:00.000Z',
    window_hours: 48,
    opened_at: '2026-12-11T12:00:00.000Z',
    opened_surface: 'card',
    deadline_shown_at: null,
    expires_at: '2026-12-13T12:00:00.000Z',
    lockout_until: '2027-01-12T12:00:00.000Z',
    ...over,
  });
  /** Every read of conversion_offers answers with this error; every other table is the fake database. */
  const failOffersRead = (error: { code?: string; message: string }) => {
    vi.mocked(createAdminSupabase).mockReturnValue({
      from(table: string) {
        if (table !== 'conversion_offers') return db.from(table);
        const failed = { data: null, error };
        const query: any = { then: (ok: any, no: any) => Promise.resolve(failed).then(ok, no) };
        for (const method of ['select', 'eq', 'order', 'limit']) query[method] = () => query;
        return query;
      },
    } as any);
  };

  beforeEach(() => {
    seq = 0;
    vi.stubEnv('WORKOUTS_AI_ENABLED', '');
    resetComebackStateLog();
    lockout.mockReset(); // back to the real reader
    highlightsHelper.mockReset(); // back to the real helper
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    lockout.mockReset();
    highlightsHelper.mockReset();
  });

  describe('highlights (conversion@1)', () => {
    it('the defaults with a live gate: fitzy_plan_update, as the last key', async () => {
      gateLive();
      const { res, body } = await call(anon(CONVERSION));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(body.data).toEqual({ ...BASE, highlights: HIGHLIGHTS });
      expect(Object.keys(body.data)).toEqual(['defaultPlan', 'badgePlan', 'trialTimeline', 'highlights']);
      expect(body.meta.degraded).toBeUndefined();
    });

    it('a signed-in 1.2.2 app with every key on: appended after every existing key, which keep their order', async () => {
      gateLive();
      everythingOn();
      signedIn();
      const { body } = await call(auth(IOS_122));
      expect(Object.keys(body.data)).toEqual(['defaultPlan', 'badgePlan', 'trialTimeline', 'offeringId', 'anchorMode', 'exitSave', 'rewardedOption', 'skipAllowed', 'highlights']);
      expect(body.data).toMatchObject({ ...TIERED, exitSave: EXIT, highlights: HIGHLIGHTS });
    });

    it.each([
      ['the workouts_ai_plans gate has no row', () => {}],
      ['the gate is not a paid tier', () => gateLive('free')],
      ['paywall_fitzy_tile is off', () => (gateLive(), db.seed('remote_config_defaults', [def('paywall_fitzy_tile', 'off')]))],
      ['the master conversion_sprint_enabled is off', () => (gateLive(), db.seed('remote_config_defaults', [def('conversion_sprint_enabled', 'off'), def('paywall_fitzy_tile', 'on')]))],
      ['WORKOUTS_AI_ENABLED is false', () => (gateLive(), vi.stubEnv('WORKOUTS_AI_ENABLED', 'false'))],
    ])('omitted when empty (%s): no key, never null, never an empty array', async (_label, arrange) => {
      arrange();
      for (const headers of [anon(CONVERSION), anon(`${CAPABLE},${CONVERSION}`)]) {
        const res = await GET(new NextRequest('https://api.test/api/mobile/paywall/config', { headers }));
        const text = await res.text();
        expect(text).not.toContain('highlights');
        expect(JSON.parse(text).data).toEqual(BASE);
      }
    });

    it('without the token: the same bytes as before, and nothing of it is read', async () => {
      const callers = [IOS_121, ANDROID_121, undefined, 'icon_keys,promo@1', CAPABLE, `${IOS_121},${CAPABLE}`, 'conversion', 'conversion@10', 'xconversion@1', 'conversion@1x'];
      // Before: nothing configured, no gate row.
      const before: string[] = [];
      for (const features of callers) before.push(JSON.stringify((await call(anon(features))).body.data));
      expect(before[2]).toBe(JSON.stringify(BASE));

      // After: a live gate and both switches explicitly on.
      gateLive();
      db.seed('remote_config_defaults', [def('conversion_sprint_enabled', 'on'), def('paywall_fitzy_tile', 'on')]);
      resetRemoteConfigCache();
      const from = tablesRead();
      const enumValue = vi.spyOn(RemoteConfigService, 'enumValue');
      for (const [i, features] of callers.entries()) {
        const { body } = await call(anon(features));
        expect(JSON.stringify(body.data), String(features)).toBe(before[i]);
        expect('highlights' in body.data).toBe(false);
      }
      expect(highlightsHelper).not.toHaveBeenCalled();
      expect(from.mock.calls.map(([table]) => table)).not.toContain('feature_gates');
      expect(enumValue.mock.calls.map(([key]) => key as string).filter((key) => key === 'conversion_sprint_enabled' || key === 'paywall_fitzy_tile')).toEqual([]);

      // The same requests with the token get the highlight, and only that is added.
      for (const [i, features] of [IOS_121, ANDROID_121, CAPABLE].entries()) {
        const { body } = await call(anon(`${features},${CONVERSION}`));
        expect(body.data.highlights).toEqual(HIGHLIGHTS);
        const { highlights: _added, ...rest } = body.data;
        expect(JSON.stringify(rest)).toBe([before[0], before[1], before[4]][i]);
      }
    });

    it('the two tokens are independent', async () => {
      gateLive();
      everythingOn();
      // conversion@1 alone: the highlight, and none of the tiered pricing fields.
      expect((await call(anon(CONVERSION))).body.data).toEqual({ ...BASE, highlights: HIGHLIGHTS });
      // paywall_exit_save@1 alone: the pricing fields, no highlight.
      expect((await call(anon(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
    });

    it('the caller context reaches the helper: platform rules and user rules apply', async () => {
      gateLive();
      db.seed('remote_config_rules', [rule('paywall_fitzy_tile', { platforms: ['android'] }, 'off', 2), rule('paywall_fitzy_tile', { userIds: [USER] }, 'off', 1)]);
      expect((await call({ 'x-client-features': CONVERSION, 'x-app-platform': 'ios', 'x-app-version': '1.2.2' })).body.data.highlights).toEqual(HIGHLIGHTS);
      expect('highlights' in (await call({ 'x-client-features': CONVERSION, 'x-app-platform': 'android', 'x-app-version': '1.2.2' })).body.data).toBe(false);
      // Signed in as the person the user rule names: off for them on iOS too.
      signedIn();
      expect('highlights' in (await call(auth(CONVERSION))).body.data).toBe(false);
      expect(highlightsHelper.mock.calls.at(-1)?.[0]).toEqual({ userId: USER, platform: 'ios', appVersion: '1.2.2', country: null });
      // Another signed-in person keeps it.
      signedIn(OTHER);
      expect((await call(auth(CONVERSION))).body.data.highlights).toEqual(HIGHLIGHTS);
    });

    it('degraded path: absent, even when it had already been resolved for that request', async () => {
      everythingOn();
      signedIn();
      highlightsHelper.mockResolvedValue(['fitzy_plan_update']);
      const warm = await call(auth(`${CAPABLE},${CONVERSION}`));
      expect(warm.body.data).toEqual({ ...TIERED, exitSave: EXIT, highlights: HIGHLIGHTS });
      // The service-role client now fails while remote config still answers from its warm cache.
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(createAdminSupabase).mockImplementation(() => {
        throw new Error('no service role');
      });
      const res = await GET(new NextRequest('https://api.test/api/mobile/paywall/config', { headers: auth(`${CAPABLE},${CONVERSION}`) }));
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(highlightsHelper).toHaveBeenCalledTimes(2);
      expect(text).not.toContain('highlights');
      expect(JSON.parse(text).meta.degraded).toBe(true);
      expect(JSON.parse(text).data).toEqual(BASE);
    });

    it('a helper that rejects, or answers with something that is not a list, costs the highlight and never the paywall', async () => {
      everythingOn();
      signedIn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      highlightsHelper.mockRejectedValue(new Error('gate store down'));
      const rejected = await call(auth(`${CAPABLE},${CONVERSION}`));
      expect(rejected.res.status).toBe(200);
      expect(rejected.body.meta.degraded).toBeUndefined();
      expect(rejected.body.data).toEqual({ ...TIERED, exitSave: EXIT });
      expect(warn.mock.calls.filter(([m]) => String(m).includes('highlights could not be resolved'))).toHaveLength(1);

      for (const odd of [null, undefined, 'fitzy_plan_update', {}, []]) {
        highlightsHelper.mockResolvedValue(odd as never);
        const { res, body } = await call(auth(`${CAPABLE},${CONVERSION}`));
        expect(res.status).toBe(200);
        expect(body.meta.degraded).toBeUndefined();
        expect(body.data).toEqual({ ...TIERED, exitSave: EXIT });
      }
    });
  });

  describe('comeback lockout (exitSave)', () => {
    it('reader stubbed: in a lockout exitSave is omitted and everything else is served', async () => {
      gateLive();
      everythingOn();
      signedIn();
      lockout.mockResolvedValue(true);
      const { res, body } = await call(auth(IOS_122));
      expect(res.status).toBe(200);
      expect(body.meta.degraded).toBeUndefined();
      expect(Object.keys(body.data)).toEqual(['defaultPlan', 'badgePlan', 'trialTimeline', 'offeringId', 'anchorMode', 'rewardedOption', 'skipAllowed', 'highlights']);
      expect(body.data).toMatchObject({ ...TIERED, highlights: HIGHLIGHTS });
      expect(body.data.rewardedOption.available).toBe(true);
      expect(lockout).toHaveBeenCalledTimes(1);
      expect(lockout.mock.calls[0][0]).toBe(USER);

      lockout.mockResolvedValue(false);
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
    });

    it('stored rows: omitted until lockout_until, for that person only; then it is served again', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
      everythingOn();
      signedIn();
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });

      db.seed('conversion_offers', [offerRow()]);
      const locked = await GET(new NextRequest('https://api.test/api/mobile/paywall/config', { headers: auth(CAPABLE) }));
      const text = await locked.text();
      expect(text).not.toContain('exitSave'); // no key at all: never null, never enabled:false
      expect(JSON.parse(text).data).toEqual(TIERED);
      // Another person, and a signed-out caller on the same build, are not affected.
      vi.mocked(verifyMobileAuth).mockResolvedValue({ id: OTHER });
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
      vi.mocked(verifyMobileAuth).mockResolvedValue(null);
      expect((await call(anon(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });

      vi.mocked(verifyMobileAuth).mockResolvedValue({ id: USER });
      vi.setSystemTime(new Date('2027-01-12T11:59:59.999Z'));
      resetRemoteConfigCache();
      expect((await call(auth(CAPABLE))).body.data).toEqual(TIERED);
      vi.setSystemTime(new Date('2027-01-12T12:00:00.000Z'));
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
    });

    it('an opened offer that has ended is locked out before anything stores that; with 0 lockout days it is not', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
      everythingOn();
      signedIn();
      db.seed('conversion_offers', [offerRow({ status: 'open', expires_at: '2026-12-24T11:30:00.000Z', lockout_until: null })]);
      expect((await call(auth(CAPABLE))).body.data).toEqual(TIERED);
      db.seed('remote_config_defaults', [def('trial_comeback_lockout_days', 0)]);
      resetRemoteConfigCache();
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
    });

    it('the lockout is not read when there is no exitSave to withhold', async () => {
      lockout.mockResolvedValue(true);
      const from = tablesRead();
      signedIn();
      // Every new key at its default (the state at deploy): the 1.2.2 app pays no extra read.
      expect((await call(auth(`${CAPABLE},${CONVERSION}`))).body.data).toEqual(BASE);
      // Everything on, callers that do not declare paywall_exit_save@1.
      everythingOn();
      resetRemoteConfigCache();
      for (const features of [IOS_121, ANDROID_121, CONVERSION, undefined]) {
        expect('exitSave' in (await call(auth(features))).body.data).toBe(false);
      }
      // Signed out and capable: nobody to lock out; the offer is served as before.
      vi.mocked(verifyMobileAuth).mockResolvedValue(null);
      expect((await call(anon(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
      // Credentials that did not verify: the offer is already withheld.
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect((await call(auth(CAPABLE))).body.data).toEqual(TIERED);
      expect(lockout).not.toHaveBeenCalled();
      expect(from.mock.calls.map(([table]) => table)).not.toContain('conversion_offers');
    });

    it('callers without paywall_exit_save@1 get the same bytes with and without a lockout', async () => {
      everythingOn();
      signedIn();
      const callers = [IOS_121, ANDROID_121, undefined, 'icon_keys,promo@1'];
      const before: string[] = [];
      for (const features of callers) before.push(JSON.stringify((await call(auth(features))).body.data));
      db.seed('conversion_offers', [offerRow({ lockout_until: '2099-01-01T00:00:00.000Z' })]);
      for (const [i, features] of callers.entries()) {
        expect(JSON.stringify((await call(auth(features))).body.data), String(features)).toBe(before[i]);
      }
      // The capable app of the same person is the one that loses the offer.
      expect((await call(auth(`${IOS_121},${CAPABLE}`))).body.data).not.toHaveProperty('exitSave');
    });

    it('a failed lockout read keeps the pricing decision, is logged, and does not degrade the response', async () => {
      everythingOn();
      signedIn();
      db.seed('conversion_offers', [offerRow({ lockout_until: '2099-01-01T00:00:00.000Z' })]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      // The reader itself rejects.
      lockout.mockRejectedValue(new Error('statement timeout'));
      const rejected = await call(auth(CAPABLE));
      expect(rejected.res.status).toBe(200);
      expect(rejected.body.meta.degraded).toBeUndefined();
      expect(rejected.body.data).toEqual({ ...TIERED, exitSave: EXIT });
      expect(warn.mock.calls.filter(([m]) => String(m).includes('comeback lockout read failed'))).toHaveLength(1);

      // The real reader, with the table read failing.
      lockout.mockReset();
      failOffersRead({ code: '57014', message: 'canceling statement due to statement timeout' });
      const failed = await call(auth(CAPABLE));
      expect(failed.body.meta.degraded).toBeUndefined();
      expect(failed.body.data).toEqual({ ...TIERED, exitSave: EXIT });
      expect(error.mock.calls.filter(([m]) => String(m).includes('comeback state read failed'))).toHaveLength(1);

      // Migration 153 not applied: no table, no lockout, one line per process.
      warn.mockClear();
      failOffersRead({ code: '42P01', message: 'relation "public.conversion_offers" does not exist' });
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
      expect((await call(auth(CAPABLE))).body.data).toEqual({ ...TIERED, exitSave: EXIT });
      expect(warn.mock.calls.filter(([m]) => String(m).includes('conversion_offers is not available'))).toHaveLength(1);
    });

    it('paywall_exit_save_enabled off: no exitSave whatever the offer state', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
      db.seed('remote_config_defaults', [def('paywall_offering_id', 'q5_annual_3999_7d'), def('paywall_exit_save_offering_id', 'q5_exit_save_2999')]); // switch at its default: off
      signedIn();
      const states = [
        [],
        [offerRow({ status: 'ready', opened_at: null, opened_surface: null, expires_at: null, lockout_until: null })],
        // An open offer whose deadline sentence was shown.
        [offerRow({ status: 'open', opened_at: '2026-12-24T00:00:00.000Z', expires_at: '2026-12-26T00:00:00.000Z', deadline_shown_at: '2026-12-24T00:00:00.000Z', lockout_until: null })],
        [offerRow()],
      ];
      for (const rows of states) {
        db.getRows('conversion_offers').length = 0;
        db.seed('conversion_offers', rows);
        expect((await call(auth(`${CAPABLE},${CONVERSION}`))).body.data).toEqual(TIERED);
      }
    });
  });
});

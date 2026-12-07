/**
 * GET /api/mobile/paywall/config (docs/PAYWALL_DEFAULT_PLAN.md): optional auth, only the
 * three paywall keys, no-store, never 5xx because of config.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { verifyMobileAuth } from '@/lib/middleware/mobile-auth';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { GET } from '../route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ verifyMobileAuth: vi.fn() }));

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

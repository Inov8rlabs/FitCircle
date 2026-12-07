/**
 * Rewarded Pro end to end on the fake database with the REAL store, grant, usage and
 * entitlement services (docs/REWARDED_PRO_SPEC.md §3.5):
 *  - a pass pins the profile (pinBest), entitlements show proPass + source rewarded_pass;
 *  - a downgrade path (RevenueCat sync with no store entitlement) holds a running pass;
 *  - after the end, entitlements report free BEFORE any cron and settle the profile;
 *  - Fitzy unlocks raise the free daily limit (gate + entitlements);
 *  - a missing reward_claims table changes nothing for entitlements / Fitzy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../supabase-admin', async () => {
  const { getDb } = await import('./fake-supabase-admin');
  return { createAdminSupabase: () => getDb().client() };
});

import { resetRemoteConfigCache } from '../../remote-config/service';
import { ComplimentaryGrantService } from '../complimentary-grant-service';
import { EntitlementService } from '../entitlement-service';
import { RewardedProService } from '../rewarded-pro-service';
import { UpgradeRequiredError, UsageService } from '../usage-service';

import { FakeDb, getDb, setDb } from './fake-supabase-admin';

const USER = '11111111-2222-4333-8444-555555555555';
const T0 = new Date('2026-12-05T15:00:00Z'); // 10:00 New York
const ctx = { timezone: 'America/New_York' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const db = new FakeDb();
  db.profiles.set(USER, {
    id: USER,
    created_at: '2026-12-03T12:00:00Z',
    timezone: 'America/New_York',
    subscription_tier: 'free',
    subscription_status: null,
    subscription_platform: null,
    subscription_product_id: null,
    subscription_expires_at: null,
    subscription_will_renew: false,
    onboarding_completed: true,
  });
  for (const key of ['food_ai_unlimited', 'fitzy_unlimited', 'history_extended', 'circles_unlimited']) db.feature_gates.set(key, 'premium');
  setDb(db);
  resetRemoteConfigCache();
  RewardedProService.useDeps(null);
});
afterEach(() => vi.useRealTimers());

const profile = () => getDb().profiles.get(USER)!;
const watch = async (offer: 'pro_pass' | 'fitzy_messages') => {
  const c = await RewardedProService.createClaim(USER, { offer, placement: 'feed_card' }, ctx);
  return RewardedProService.completeClaim(USER, c.claimId, { adRewarded: true, adNetwork: 'admob' }, ctx);
};

describe('pro pass through the real grant + entitlement services', () => {
  it('grant → Pro with proPass; end → free before any cron, profile settled', async () => {
    const v = await watch('pro_pass');
    expect(v).toMatchObject({ status: 'granted', proPass: { active: true, expiresAt: '2026-12-06T15:00:00.000Z' } });
    expect(profile()).toMatchObject({
      subscription_tier: 'premium',
      subscription_status: 'active',
      subscription_platform: 'promotional',
      subscription_product_id: 'rewarded_pass',
      subscription_expires_at: '2026-12-06T15:00:00.000Z',
      subscription_will_renew: false,
    });

    const during = await EntitlementService.getEntitlements(USER, { timezone: 'America/New_York' });
    expect(during.tier).toBe('premium');
    expect(during.proPass).toEqual({ active: true, expiresAt: '2026-12-06T15:00:00.000Z' });
    expect(during.subscription).toMatchObject({ source: 'rewarded_pass', isTrial: false });
    expect(await UsageService.fitzyTier(USER)).toBe('pro');

    vi.setSystemTime(new Date('2026-12-06T15:00:01Z'));
    // Every gate is free immediately (no cron has run).
    expect(await UsageService.fitzyTier(USER)).toBe('free');
    expect(await EntitlementService.isFeatureAllowed(USER, 'fitzy_unlimited')).toBe(false);
    const after = await EntitlementService.getEntitlements(USER, { timezone: 'America/New_York' });
    expect(after.tier).toBe('free');
    expect(after.proPass).toEqual({ active: false });
    expect(after.subscription?.source).toBeNull();
    // …and the entitlement read settled the profile (the hourly sweep finds nothing left).
    expect(profile()).toMatchObject({ subscription_tier: 'free', subscription_platform: null, subscription_product_id: null });
  });

  it('a running pass is held by every downgrade path (holdIfGranted → pinBest)', async () => {
    await watch('pro_pass');
    // e.g. a RevenueCat EXPIRATION for an old store sub zeroed the profile…
    Object.assign(profile(), { subscription_tier: 'free', subscription_platform: null, subscription_product_id: null });
    expect(await ComplimentaryGrantService.holdIfGranted(USER)).toBe(true);
    expect(profile()).toMatchObject({ subscription_tier: 'premium', subscription_product_id: 'rewarded_pass', subscription_expires_at: '2026-12-06T15:00:00.000Z' });

    vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
    expect(await ComplimentaryGrantService.holdIfGranted(USER)).toBe(false);
  });

  it('a longer complimentary grant wins over a shorter pass, and vice versa', async () => {
    await watch('pro_pass');
    getDb().complimentary_grants.push({ id: 'g1', user_id: USER, granted_by: 'admin', note: null, expires_at: '2026-12-31T00:00:00Z', revoked_at: null, created_at: T0.toISOString() });
    expect(await ComplimentaryGrantService.pinBest(USER)).toBe(true);
    expect(profile()).toMatchObject({ subscription_product_id: 'complimentary', subscription_expires_at: '2026-12-31T00:00:00Z' });
    getDb().complimentary_grants[0].expires_at = '2026-12-05T20:00:00Z';
    await ComplimentaryGrantService.pinBest(USER);
    expect(profile()).toMatchObject({ subscription_product_id: 'rewarded_pass', subscription_expires_at: '2026-12-06T15:00:00.000Z' });
  });
});

describe('Fitzy unlocks raise the free daily limit', () => {
  it('limit 0 → paywall; one video → 10 more today; the 11th is refused with limit 10', async () => {
    await expect(UsageService.assertFitzyQuota(USER)).rejects.toBeInstanceOf(UpgradeRequiredError);
    const v = await watch('fitzy_messages');
    expect(v.fitzy.bonusToday).toBe(10);

    const ent = await EntitlementService.getEntitlements(USER, { timezone: 'America/New_York' });
    expect(ent.limits?.fitzyMessagesPerDay).toBe(10);
    expect(ent.allowances?.fitzy).toMatchObject({ mode: 'daily', limit: 10, used: 0, remaining: 10 });

    for (let i = 0; i < 10; i++) {
      const decision = await UsageService.assertFitzyQuota(USER);
      await UsageService.recordFitzyMessage(USER, decision);
    }
    const err = await UsageService.assertFitzyQuota(USER).catch((e) => e);
    expect(err).toBeInstanceOf(UpgradeRequiredError);
    expect(err).toMatchObject({ used: 10, limit: 10 });
    expect((await EntitlementService.getEntitlements(USER, { timezone: 'America/New_York' })).allowances?.fitzy).toMatchObject({ remaining: 0, limit: 10 });

    // Next local day: the bonus is gone again.
    vi.setSystemTime(new Date('2026-12-06T15:00:00Z'));
    const next = await UsageService.assertFitzyQuota(USER).catch((e) => e);
    expect(next).toBeInstanceOf(UpgradeRequiredError);
    expect(next.limit).toBe(0);
  });
});

describe('reward_claims missing (migration 140 not applied)', () => {
  it('entitlements, the Fitzy gate and offers degrade without errors', async () => {
    const db = getDb();
    const rows = db.rows.bind(db);
    db.rows = (table: string) => {
      if (table === 'reward_claims') throw Object.assign(new Error('relation "public.reward_claims" does not exist'), { code: '42P01' });
      return rows(table);
    };
    const ent = await EntitlementService.getEntitlements(USER, { timezone: 'America/New_York' });
    expect(ent.tier).toBe('free');
    expect(ent.proPass).toEqual({ active: false });
    await expect(UsageService.assertFitzyQuota(USER)).rejects.toBeInstanceOf(UpgradeRequiredError);
    expect(await ComplimentaryGrantService.holdIfGranted(USER)).toBe(false);
  });
});

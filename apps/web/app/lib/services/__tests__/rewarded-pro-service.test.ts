/**
 * RewardedProService (docs/REWARDED_PRO_SPEC.md): offers, the claim lifecycle (create → complete
 * → SSV), idempotency, caps per user-local day, pass grant / extend / skip-for-subscribers,
 * expiry, Fitzy bonus, shields, winners and the per-surface helpers. All I/O is injected.
 */
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// No database, except in the last blocks of this file (the real expiry write, the push job and the
// hourly sweep), which set `admin.client` to an in-memory one.
const admin = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase-admin', () => ({
  createAdminSupabase: () => {
    if (!admin.client) throw new Error('no database in this test');
    return admin.client;
  },
}));

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { MemoryRewardClaimStore } from '../../rewards/__tests__/memory-store';
import { signAdMobQuery, ssvMessage, testVerifierKeys } from '../../rewards/__tests__/ssv-signer';
import { effectiveTier, proSourceOf } from '../../rewards/pro-state';
import { setVerifierKeyFetcher, ssvUserToken } from '../../rewards/ssv';
import { activeRewardPro } from '../../rewards/store';
import { RewardNotFoundError, RewardUnavailableError, type RewardedConfig } from '../../rewards/types';
import { NotificationOrchestrator } from '../notification-orchestrator';
import { defaultRewardDeps, RewardedProService, type RewardProfile } from '../rewarded-pro-service';

const U = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const LA = 'America/Los_Angeles';

const BASE_CFG: RewardedConfig = {
  enabled: true,
  proPassHours: 24,
  proPassWindowDays: 7,
  proPassMaxPerDay: 1,
  fitzyMessages: 10,
  fitzyMaxPerDay: 2,
  shieldMaxPerWeek: 1,
  requireSsv: false,
  skipAllowed: false,
  winnerProDays: 7, feedOffer: 'auto',
};

let store: MemoryRewardClaimStore;
let clock: Date;
let cfg: RewardedConfig;
let profiles: Map<string, RewardProfile>;
let shieldRoom: number | null;
let metered: boolean;
let grantExpiry: string | null | undefined;
let seq: number;
const track = vi.fn();
const creditShield = vi.fn(async () => 1);
const downgrade = vi.fn(async (userId: string) => {
  const p = profiles.get(userId)!;
  profiles.set(userId, { ...p, subscription_tier: 'free', subscription_status: 'cancelled', subscription_platform: null, subscription_product_id: null });
});

const freeProfile = (id: string, extra: Partial<RewardProfile> = {}): RewardProfile => ({
  id,
  created_at: '2026-12-03T10:00:00Z',
  timezone: LA,
  subscription_tier: 'free',
  subscription_status: null,
  subscription_platform: null,
  subscription_product_id: null,
  subscription_expires_at: null,
  ...extra,
});
const ctx = { timezone: LA };
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
const HOUR = 3_600_000;

beforeEach(() => {
  store = new MemoryRewardClaimStore();
  clock = new Date('2026-12-05T18:00:00Z'); // 10:00 in LA
  cfg = { ...BASE_CFG };
  profiles = new Map([
    [U, freeProfile(U)],
    [OTHER, freeProfile(OTHER)],
  ]);
  shieldRoom = 2;
  metered = true;
  grantExpiry = undefined;
  seq = 0;
  track.mockReset();
  creditShield.mockClear();
  downgrade.mockClear();
  setVerifierKeyFetcher(testVerifierKeys);
  RewardedProService.useDeps({
    store,
    now: () => new Date(clock),
    uuid: () => `7c9e6679-7425-40de-944b-${String(++seq).padStart(12, '0')}`,
    config: async () => ({ ...cfg }),
    adTargeting: async () => ({ keywords: ['fitness', 'gym'], contentUrl: 'https://www.fitcircle.ai/', neighboringContentUrls: [] }),
    profile: async (id) => (profiles.has(id) ? { ...profiles.get(id)! } : null),
    fitzyMetered: async () => metered,
    shieldRoom: async () => shieldRoom,
    creditShield,
    // Mirrors ComplimentaryGrantService.pinBest for rewarded time (no complimentary grants here).
    pinPro: async (userId) => {
      const r = await activeRewardPro(userId, clock, store);
      if (!r) return false;
      const p = profiles.get(userId)!;
      profiles.set(userId, {
        ...p,
        subscription_tier: 'premium',
        subscription_status: 'active',
        subscription_platform: 'promotional',
        subscription_product_id: r.product,
        subscription_expires_at: r.expiresAt,
      });
      return true;
    },
    activeGrantExpiry: async () => grantExpiry,
    downgrade,
    track,
  });
});
afterEach(() => {
  RewardedProService.useDeps(null);
  setVerifierKeyFetcher(null);
  admin.client = null;
});

const claimAndComplete = async (offer: 'pro_pass' | 'fitzy_messages' | 'streak_shield', userId = U) => {
  const c = await RewardedProService.createClaim(userId, { offer, placement: 'feed_card' }, ctx);
  return RewardedProService.completeClaim(userId, c.claimId, { adRewarded: true, adNetwork: 'admob', adUnitId: 'ca-app-pub-x/1' }, ctx);
};
const ssv = (claimId: string, transactionId: string, userId = ssvUserToken(claimId)) => signAdMobQuery(ssvMessage({ claimId, userId, transactionId }));

describe('GET /rewards', () => {
  it('new free user: all offers available, no pass, hard paywall', async () => {
    const r = await RewardedProService.getRewards(U, ctx);
    expect(r).toEqual({
      enabled: true,
      adUnit: 'rewarded',
      proPass: { active: false },
      offers: [
        { offer: 'pro_pass', available: true, reward: { type: 'pro_pass', hours: 24 }, title: 'Pro free for 24 hours', cta: 'Watch a video', remainingToday: 1 },
        { offer: 'fitzy_messages', available: true, reward: { type: 'fitzy_messages', count: 10 }, title: '10 more Fitzy messages', cta: 'Watch a video', remainingToday: 2 },
        { offer: 'streak_shield', available: true, reward: { type: 'streak_shield', count: 1 }, title: 'A free streak shield', cta: 'Watch a video', remainingToday: 1 },
      ],
      paywall: { skipAllowed: false },
      adTargeting: { keywords: ['fitness', 'gym'], contentUrl: 'https://www.fitcircle.ai/', neighboringContentUrls: [] },
    });
  });

  it('master switch off → everything disabled, skip allowed', async () => {
    cfg.enabled = false;
    const r = await RewardedProService.getRewards(U, ctx);
    expect(r.enabled).toBe(false);
    expect(r.offers.every((o) => !o.available && o.reason === 'disabled')).toBe(true);
    expect(r.paywall.skipAllowed).toBe(true);
  });

  it('migration 140 not applied → offers unavailable (disabled), claims 409, no throw', async () => {
    store.missing = true;
    const r = await RewardedProService.getRewards(U, ctx);
    expect(r.enabled).toBe(false);
    expect(r.offers.map((o) => o.reason)).toEqual(['disabled', 'disabled', 'disabled']);
    await expect(RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx)).rejects.toMatchObject({ reason: 'disabled' });
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toBeNull();
    expect(await RewardedProService.fitzyDetail(U, ctx)).toBeNull();
  });

  it('store subscriber / trial → has_pro everywhere; signup window closed → window_closed', async () => {
    profiles.set(U, freeProfile(U, { subscription_tier: 'premium', subscription_status: 'trialing', subscription_platform: 'app_store', subscription_expires_at: '2026-12-12T00:00:00Z' }));
    const r = await RewardedProService.getRewards(U, ctx);
    expect(r.offers.map((o) => o.reason)).toEqual(['has_pro', 'has_pro', 'has_pro']);
    expect(r.paywall.skipAllowed).toBe(true);

    profiles.set(U, freeProfile(U, { created_at: '2026-11-20T00:00:00Z' }));
    expect((await RewardedProService.getRewards(U, ctx)).offers[0]).toMatchObject({ available: false, reason: 'window_closed' });
  });
});

describe('claim lifecycle', () => {
  it('create → pending claim with SSV options and a 30-minute expiry, local day in the user zone', async () => {
    clock = new Date('2026-12-05T07:30:00Z'); // 23:30 Dec 4 in LA
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass', placement: 'onboarding_paywall' }, ctx);
    expect(c).toEqual({ claimId: c.claimId, ssv: { userId: ssvUserToken(c.claimId), customData: c.claimId }, expiresAt: '2026-12-05T08:00:00.000Z' });
    // Never the account id: AdMob gets an opaque per-claim token.
    expect(c.ssv.userId).not.toContain(U);
    expect(c.ssv.userId).toHaveLength(32);
    expect(store.rows[0]).toMatchObject({ status: 'pending', offer: 'pro_pass', placement: 'onboarding_paywall', local_day: '2026-12-04', reward: { type: 'pro_pass', hours: 24 } });
  });

  it('rejects unknown offers (400) and ignores unknown placements', async () => {
    await expect(RewardedProService.createClaim(U, { offer: 'gems' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await RewardedProService.createClaim(U, { offer: 'pro_pass', placement: 'Some Place!' }, ctx);
    expect(store.rows[0].placement).toBeNull();
  });

  it('require_ssv = 0: complete grants the pass now; Pro until now + 24 h; idempotent', async () => {
    const view = await claimAndComplete('pro_pass');
    expect(view).toMatchObject({
      status: 'granted',
      reward: { type: 'pro_pass', hours: 24, expiresAt: '2026-12-06T18:00:00.000Z' },
      proPass: { active: true, expiresAt: '2026-12-06T18:00:00.000Z' },
      fitzy: { bonusToday: 0 },
    });
    expect(profiles.get(U)).toMatchObject({ subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass' });
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ name: 'Rewarded Reward Granted', insertId: `reward-granted:${view.claimId}` }));
    expect(track.mock.calls[0][0].properties).toMatchObject({ offer: 'pro_pass', placement: 'feed_card', hours: 24, verified: false });

    // Same answer again, nothing extended, no second event.
    advance(60_000);
    const again = await RewardedProService.completeClaim(U, view.claimId, { adRewarded: true }, ctx);
    expect(again).toMatchObject({ status: 'granted', reward: { expiresAt: '2026-12-06T18:00:00.000Z' } });
    expect((await RewardedProService.getClaim(U, view.claimId, ctx)).status).toBe('granted');
    expect(track).toHaveBeenCalledTimes(1);
  });

  it('daily cap is per USER-LOCAL day, not UTC', async () => {
    clock = new Date('2026-12-05T07:00:00Z'); // 23:00 Dec 4 LA
    await claimAndComplete('pro_pass');
    advance(30 * 60_000); // 23:30 LA, still Dec 4 (UTC already Dec 5 for a while)
    await expect(RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx)).rejects.toEqual(new RewardUnavailableError('daily_cap'));
    advance(45 * 60_000); // 00:15 Dec 5 LA
    const next = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    expect(next.claimId).toBeTruthy();
  });

  it('a running pass is extended from its end ("Keep Pro")', async () => {
    cfg.proPassMaxPerDay = 2;
    await claimAndComplete('pro_pass');
    advance(2 * HOUR);
    const v = await claimAndComplete('pro_pass');
    expect(v.reward.expiresAt).toBe('2026-12-07T18:00:00.000Z');
    expect(profiles.get(U)!.subscription_expires_at).toBe('2026-12-07T18:00:00.000Z');
  });

  it('require_ssv = 1: complete → pending_verification; SSV grants; replay + reused transaction are no-ops', async () => {
    cfg.requireSsv = true;
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass', placement: 'paywall' }, ctx);
    const waiting = await RewardedProService.completeClaim(U, c.claimId, { adRewarded: true }, ctx);
    expect(waiting).toMatchObject({ status: 'pending_verification', proPass: { active: false } });
    expect(profiles.get(U)!.subscription_tier).toBe('free');

    expect(await RewardedProService.handleSsv(ssv(c.claimId, 'txn-1'))).toEqual({ status: 200, outcome: 'granted' });
    expect(await RewardedProService.getClaim(U, c.claimId, ctx)).toMatchObject({ status: 'granted', proPass: { active: true } });
    expect(store.rows[0]).toMatchObject({ ssv_transaction_id: 'txn-1', ad_network: '5450213213286189855' });
    expect(track.mock.calls[0][0].properties.verified).toBe(true);

    // AdMob retry of the same callback.
    expect(await RewardedProService.handleSsv(ssv(c.claimId, 'txn-1'))).toEqual({ status: 200, outcome: 'already_granted' });
    // The same transaction replayed against another claim never grants twice.
    advance(24 * HOUR + 60_000);
    const c2 = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    expect(await RewardedProService.handleSsv(ssv(c2.claimId, 'txn-1'))).toEqual({ status: 200, outcome: 'duplicate_transaction' });
    expect((await RewardedProService.getClaim(U, c2.claimId, ctx)).status).toBe('pending');
    expect(track).toHaveBeenCalledTimes(1);
  });

  it('SSV before the client completes → granted; the later complete answers granted', async () => {
    cfg.requireSsv = true;
    const c = await RewardedProService.createClaim(U, { offer: 'fitzy_messages', placement: 'fitzy_limit' }, ctx);
    expect((await RewardedProService.handleSsv(ssv(c.claimId, 'txn-9'))).outcome).toBe('granted');
    const v = await RewardedProService.completeClaim(U, c.claimId, { adRewarded: true }, ctx);
    expect(v).toMatchObject({ status: 'granted', fitzy: { bonusToday: 10 } });
  });

  it('SSV: bad signature 400, wrong user / unknown claim 200 without a grant', async () => {
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    const tampered = ssv(c.claimId, 'txn-2').replace('transaction_id=txn-2', 'transaction_id=txn-3');
    expect(await RewardedProService.handleSsv(tampered)).toEqual({ status: 400, outcome: 'bad_signature' });
    expect(await RewardedProService.handleSsv(ssv(c.claimId, 'txn-2', OTHER))).toEqual({ status: 200, outcome: 'user_mismatch' });
    // Another claim's token is not this claim's token.
    expect(await RewardedProService.handleSsv(ssv(c.claimId, 'txn-3', ssvUserToken('00000000-0000-4000-8000-000000000000')))).toEqual({ status: 200, outcome: 'user_mismatch' });
    expect(await RewardedProService.handleSsv(ssv('7c9e6679-7425-40de-944b-ffffffffffff', 'txn-4'))).toEqual({ status: 200, outcome: 'unknown_claim' });
    // Claims created by the earlier backend carried the account id: still accepted for them.
    const legacy = await RewardedProService.createClaim(U, { offer: 'fitzy_messages' }, ctx);
    expect((await RewardedProService.handleSsv(ssv(legacy.claimId, 'txn-legacy', U))).outcome).toBe('granted');
    expect(await RewardedProService.handleSsv(signAdMobQuery('ad_network=1&custom_data=&transaction_id=x&user_id=y'))).toEqual({ status: 200, outcome: 'no_claim' });
    expect(store.rows[0].status).toBe('pending');
    store.missing = true;
    expect(await RewardedProService.handleSsv(ssv(c.claimId, 'txn-2'))).toEqual({ status: 503, outcome: 'store_unavailable' });
  });

  it('a claim expires 30 minutes after creation', async () => {
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    advance(31 * 60_000);
    expect(await RewardedProService.completeClaim(U, c.claimId, { adRewarded: true }, ctx)).toMatchObject({ status: 'expired', proPass: { active: false } });
    expect((await RewardedProService.getClaim(U, c.claimId, ctx)).status).toBe('expired');
    // Did not use the daily cap.
    expect((await RewardedProService.getRewards(U, ctx)).offers[0].available).toBe(true);
  });

  it('pending_verification without SSV expires on poll after 30 minutes', async () => {
    cfg.requireSsv = true;
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    await RewardedProService.completeClaim(U, c.claimId, {}, ctx);
    advance(31 * 60_000);
    expect((await RewardedProService.getClaim(U, c.claimId, ctx)).status).toBe('expired');
  });

  it("another user's claim reads as not found", async () => {
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    await expect(RewardedProService.getClaim(OTHER, c.claimId, ctx)).rejects.toBeInstanceOf(RewardNotFoundError);
    await expect(RewardedProService.completeClaim(OTHER, c.claimId, { adRewarded: true }, ctx)).rejects.toBeInstanceOf(RewardNotFoundError);
    await expect(RewardedProService.getClaim(U, 'not-a-uuid', ctx)).rejects.toBeInstanceOf(RewardNotFoundError);
    expect(store.rows[0].status).toBe('pending');
  });

  it('adRewarded false → rejected, cap untouched; an abandoned claim is superseded by the next one', async () => {
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    expect((await RewardedProService.completeClaim(U, c.claimId, { adRewarded: false }, ctx)).status).toBe('rejected');
    const a = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    const b = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx); // user closed the ad early, tries again
    expect(store.rows.find((r) => r.id === a.claimId)!.status).toBe('expired');
    expect((await RewardedProService.completeClaim(U, b.claimId, { adRewarded: true }, ctx)).status).toBe('granted');
  });

  it('caps are re-checked at grant time (two claims raced past creation)', async () => {
    const a = await RewardedProService.createClaim(U, { offer: 'fitzy_messages' }, ctx);
    cfg.fitzyMaxPerDay = 1;
    // Second claim created by another device before the first completed (supersede only hits the same offer's pending rows).
    await RewardedProService.completeClaim(U, a.claimId, { adRewarded: true }, ctx);
    cfg.fitzyMaxPerDay = 2;
    const b = await RewardedProService.createClaim(U, { offer: 'fitzy_messages' }, ctx);
    cfg.fitzyMaxPerDay = 1;
    expect(await RewardedProService.completeClaim(U, b.claimId, { adRewarded: true }, ctx)).toMatchObject({ status: 'rejected', reward: { reason: 'daily_cap' } });
  });

  it('a user who subscribed between claim and grant is rejected (has_pro) and their profile is untouched', async () => {
    const c = await RewardedProService.createClaim(U, { offer: 'pro_pass' }, ctx);
    const store_ = { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'play_store', subscription_product_id: 'annual', subscription_expires_at: '2027-12-01T00:00:00Z' };
    profiles.set(U, freeProfile(U, store_));
    expect(await RewardedProService.completeClaim(U, c.claimId, { adRewarded: true }, ctx)).toMatchObject({ status: 'rejected', reward: { reason: 'has_pro' } });
    expect(profiles.get(U)).toMatchObject(store_);
  });
});

describe('fitzy + shield rewards', () => {
  it('each Fitzy unlock adds to today\'s bonus; daily cap', async () => {
    expect((await claimAndComplete('fitzy_messages')).fitzy.bonusToday).toBe(10);
    expect((await claimAndComplete('fitzy_messages')).fitzy.bonusToday).toBe(20);
    await expect(RewardedProService.createClaim(U, { offer: 'fitzy_messages' }, ctx)).rejects.toMatchObject({ reason: 'daily_cap' });
    // Next local day: bonus resets, offer is back.
    advance(24 * HOUR);
    expect((await RewardedProService.getRewards(U, ctx)).offers[1]).toMatchObject({ available: true, remainingToday: 2 });
  });

  it('Fitzy offer is pointless (disabled) while Fitzy is not metered', async () => {
    metered = false;
    expect((await RewardedProService.getRewards(U, ctx)).offers[1].reason).toBe('disabled');
  });

  it('shield: credited through the shield service, weekly cap, full bank', async () => {
    const v = await claimAndComplete('streak_shield');
    expect(v).toMatchObject({ status: 'granted', reward: { type: 'streak_shield', count: 1 } });
    expect(creditShield).toHaveBeenCalledWith(U);
    advance(3 * 24 * HOUR);
    await expect(RewardedProService.createClaim(U, { offer: 'streak_shield' }, ctx)).rejects.toMatchObject({ reason: 'weekly_cap' });
    advance(5 * 24 * HOUR);
    shieldRoom = 0;
    expect((await RewardedProService.getRewards(U, ctx)).offers[2]).toMatchObject({ available: false, reason: 'weekly_cap' });
  });
});

describe('surfaces', () => {
  it('feed card: free users only; Pro and a running pass get none (no reads for Pro)', async () => {
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toMatchObject({ offer: 'pro_pass', cta: 'Unlock Pro free', style: 'celebrate' });
    await claimAndComplete('pro_pass');
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toBeNull();
    const spy = vi.spyOn(store, 'list');
    const pro = freeProfile(OTHER, { subscription_tier: 'premium', subscription_platform: 'app_store', subscription_expires_at: '2027-01-01T00:00:00Z' });
    expect(await RewardedProService.feedCard(pro as any, { clientTimezone: LA })).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('feed card falls back to Fitzy, then a shield; the shield bank is read only for that fallback', async () => {
    const room = vi.fn(async () => 1);
    RewardedProService.useDeps({ ...RewardedProService.deps, shieldRoom: room });
    profiles.set(U, freeProfile(U, { created_at: '2026-10-01T00:00:00Z' })); // window closed
    expect((await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA }))?.offer).toBe('fitzy_messages');
    expect(room).not.toHaveBeenCalled();
    metered = false;
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toMatchObject({ offer: 'streak_shield', reward: { type: 'streak_shield', count: 1 } });
    expect(room).toHaveBeenCalledTimes(1);
    room.mockResolvedValue(0);
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toBeNull();
  });

  it('admin preview card (no account, no claims): pass in the window, else Fitzy, else a shield; none for Pro or when off', async () => {
    const spy = vi.spyOn(store, 'list');
    const info = { platform: 'ios' as const, appVersion: '1.1.9', clientTimezone: LA };
    expect(await RewardedProService.previewFeedCard({ created_at: '2026-12-03T10:00:00Z' }, info)).toMatchObject({ offer: 'pro_pass', title: 'Get Pro free for today', cta: 'Unlock Pro free' });
    const typical = { created_at: '2026-10-06T18:00:00Z', subscription_tier: 'free' }; // 60 days in: window closed
    expect(await RewardedProService.previewFeedCard(typical, info)).toMatchObject({ offer: 'fitzy_messages', title: '10 more Fitzy messages' });
    metered = false;
    expect(await RewardedProService.previewFeedCard(typical, info)).toMatchObject({ offer: 'streak_shield' });
    const pro = { ...typical, subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'complimentary', subscription_expires_at: '2026-12-06T18:00:00Z' };
    expect(await RewardedProService.previewFeedCard(pro, info)).toBeNull();
    cfg = { ...BASE_CFG, enabled: false };
    expect(await RewardedProService.previewFeedCard(typical, info)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('pro pass card: celebratory props with real Pro perks; older clients still get title/body/cta', async () => {
    const card = await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA });
    expect(card).toEqual({
      offer: 'pro_pass',
      title: 'Get Pro free for today',
      body: 'Watch one short video to scan every meal with AI, get weekly plans from Fitzy and remove ads for 24 hours.',
      cta: 'Unlock Pro free',
      reward: { type: 'pro_pass', hours: 24 },
      style: 'celebrate',
      eyebrow: 'FREE PRO DAY',
      perks: ['Scan every meal with AI', 'Weekly plans from Fitzy', 'No ads'],
      note: 'One short video · no purchase needed',
    });
    cfg = { ...BASE_CFG, proPassHours: 12 };
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toMatchObject({ title: 'Get Pro free for 12 hours', eyebrow: 'FREE PRO PASS' });
    // Fitzy / shield cards stay plain.
    profiles.set(U, freeProfile(U, { created_at: '2026-10-01T00:00:00Z' }));
    const fitzy = await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA });
    expect(fitzy?.offer).toBe('fitzy_messages');
    expect(fitzy).not.toHaveProperty('style');
  });

  it('rewarded_feed_offer = pro_pass: every free user gets the pass outside paywalls; paywalls keep the signup window', async () => {
    profiles.set(U, freeProfile(U, { created_at: '2026-09-01T00:00:00Z' })); // 90+ days in: window closed
    expect((await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA }))?.offer).toBe('fitzy_messages');
    await expect(RewardedProService.createClaim(U, { offer: 'pro_pass', placement: 'feed_card' }, ctx)).rejects.toMatchObject({ reason: 'window_closed' });

    cfg = { ...BASE_CFG, feedOffer: 'pro_pass' };
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toMatchObject({ offer: 'pro_pass', style: 'celebrate' });
    expect((await RewardedProService.getRewards(U, ctx)).offers[0]).toMatchObject({ offer: 'pro_pass', available: true });
    // Paywalls: still the signup window (no video option, onboarding skip rule unchanged).
    expect((await RewardedProService.paywallOption(U, ctx)).rewardedOption).toMatchObject({ available: false, reason: 'window_closed' });
    expect((await RewardedProService.getRewards(U, ctx)).paywall.skipAllowed).toBe(true);
    await expect(RewardedProService.createClaim(U, { offer: 'pro_pass', placement: 'paywall' }, ctx)).rejects.toMatchObject({ reason: 'window_closed' });
    await expect(RewardedProService.createClaim(U, { offer: 'pro_pass', placement: 'onboarding_paywall' }, ctx)).rejects.toMatchObject({ reason: 'window_closed' });
    // The feed card claim goes through, and the daily cap still holds.
    await claimAndComplete('pro_pass'); // placement feed_card
    expect(profiles.get(U)!.subscription_tier).toBe('premium');
    await expect(RewardedProService.createClaim(U, { offer: 'pro_pass', placement: 'pro_pass_chip' }, ctx)).rejects.toMatchObject({ reason: 'daily_cap' });
    // Pro (the pass) hides the card.
    expect(await RewardedProService.feedCard(profiles.get(U)! as any, { clientTimezone: LA })).toBeNull();
    // Admin preview: the typical member (60 days in) now sees the pass.
    expect(await RewardedProService.previewFeedCard({ created_at: '2026-10-06T18:00:00Z', subscription_tier: 'free' }, { platform: 'ios', appVersion: '1.1.9', clientTimezone: LA })).toMatchObject({ offer: 'pro_pass' });
  });

  it('paywall option: signed out → unavailable + skip; free → available, skip from config', async () => {
    expect(await RewardedProService.paywallOption(null, ctx)).toEqual({
      rewardedOption: { offer: 'pro_pass', hours: 24, available: false, cta: 'Watch a video — Pro free for 24 hours', reason: 'disabled' },
      skipAllowed: true,
    });
    expect(await RewardedProService.paywallOption(U, ctx)).toEqual({
      rewardedOption: { offer: 'pro_pass', hours: 24, available: true, cta: 'Watch a video — Pro free for 24 hours' },
      skipAllowed: false,
    });
    cfg.skipAllowed = true;
    expect((await RewardedProService.paywallOption(U, ctx)).skipAllowed).toBe(true);
  });

  it('fitzy detail only while the unlock is available', async () => {
    expect(await RewardedProService.fitzyDetail(U, ctx)).toEqual({ offer: 'fitzy_messages', count: 10, available: true, cta: 'Watch a video for 10 more messages' });
    cfg.fitzyMaxPerDay = 0;
    expect(await RewardedProService.fitzyDetail(U, ctx)).toBeNull();
  });
});

describe('expiry', () => {
  it('an ended pass is settled to free (downgrade + Pro Pass Expired), once', async () => {
    await claimAndComplete('pro_pass');
    advance(24 * HOUR + 1);
    expect(await RewardedProService.settleExpired(U)).toBe(true);
    expect(downgrade).toHaveBeenCalledTimes(1);
    expect(profiles.get(U)!.subscription_tier).toBe('free');
    expect(track).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Pro Pass Expired', insertId: `pro-pass-expired:${U}:2026-12-06T18:00:00.000Z` }));
    expect(await RewardedProService.settleExpired(U)).toBe(false);
    // Back to free offers (window still open, new local day).
    expect((await RewardedProService.getRewards(U, ctx)).proPass).toEqual({ active: false });
  });

  it('ended pass but winner days still running → re-pinned, not downgraded', async () => {
    await claimAndComplete('pro_pass');
    // The pass pin got stale: winner days were granted later (still running).
    await RewardedProService.grantWinners('c1', 1, [U]);
    profiles.set(U, { ...profiles.get(U)!, subscription_product_id: 'rewarded_pass', subscription_expires_at: '2026-12-05T17:00:00.000Z' });
    expect(await RewardedProService.settleExpired(U)).toBe(true);
    expect(downgrade).not.toHaveBeenCalled();
    expect(profiles.get(U)).toMatchObject({ subscription_tier: 'premium', subscription_product_id: 'winner_pro' });
  });
});

describe('circle-round winners', () => {
  it('free winner: N days of Pro, idempotent per round', async () => {
    expect(await RewardedProService.grantWinners('c1', 2, [U])).toEqual({ [U]: { days: 7, granted: true } });
    expect(profiles.get(U)).toMatchObject({ subscription_tier: 'premium', subscription_product_id: 'winner_pro', subscription_expires_at: '2026-12-12T18:00:00.000Z' });
    advance(HOUR);
    expect(await RewardedProService.grantWinners('c1', 2, [U])).toEqual({ [U]: { days: 7, granted: true } });
    expect(store.rows.filter((r) => r.offer === 'winner_pro')).toHaveLength(1);
    expect(profiles.get(U)!.subscription_expires_at).toBe('2026-12-12T18:00:00.000Z');
  });

  it('extends a running pass from its end', async () => {
    await claimAndComplete('pro_pass');
    await RewardedProService.grantWinners('c1', 1, [U]);
    expect(profiles.get(U)!.subscription_expires_at).toBe('2026-12-13T18:00:00.000Z');
  });

  it('extends a running complimentary grant; lifetime grants and subscribers get the badge only', async () => {
    grantExpiry = '2026-12-20T00:00:00.000Z';
    await RewardedProService.grantWinners('c1', 1, [U]);
    expect(store.rows[0].reward.expiresAt).toBe('2026-12-27T00:00:00.000Z');

    grantExpiry = null; // lifetime
    expect(await RewardedProService.grantWinners('c2', 1, [OTHER])).toEqual({ [OTHER]: { days: 7, granted: false } });
    grantExpiry = undefined;
    const paying = '33333333-2222-4333-8444-555555555555';
    profiles.set(paying, freeProfile(paying, { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'stripe', subscription_expires_at: '2027-01-01T00:00:00Z' }));
    expect(await RewardedProService.grantWinners('c3', 1, [paying])).toEqual({ [paying]: { days: 7, granted: false } });
    expect(profiles.get(paying)!.subscription_platform).toBe('stripe');
  });

  it('winner_pro_days = 0 → nothing; missing table → nothing, no throw', async () => {
    cfg.winnerProDays = 0;
    expect(await RewardedProService.grantWinners('c1', 1, [U])).toEqual({});
    cfg.winnerProDays = 7;
    store.missing = true;
    expect(await RewardedProService.grantWinners('c1', 1, [U])).toEqual({});
  });
});

// ---------------------------------------------------------------------------------------------
// A purchase made during a rewarded pass survives the pass expiry (docs/CONVERSION_SPRINT_SPEC.md
// §14, Billing). A pass pins the profile as promotional Pro until its end; a person who buys (or
// starts a store trial) while it runs is re-pinned to the store by the subscription service. No
// expiry path may then take that Pro away: not the lazy settle on an entitlements read, not the
// expiry write when it races the purchase, not the "pass ends soon" push, not the hourly sweep.
// ---------------------------------------------------------------------------------------------

/** The end of the 24-hour pass every test below starts with (claimed at 2026-12-05T18:00Z). */
const PASS_END = '2026-12-06T18:00:00.000Z';
const PASS_PIN = {
  subscription_tier: 'premium',
  subscription_status: 'active',
  subscription_platform: 'promotional',
  subscription_product_id: 'rewarded_pass',
  subscription_expires_at: PASS_END,
} as const;

/**
 * What a purchase writes on the profile (SubscriptionService: the store as platform, the store's
 * own product id, the paid period's end). Product ids are the ones that exist in the stores.
 */
const PURCHASES: Array<[string, Partial<RewardProfile>]> = [
  [
    'an App Store annual purchase',
    { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual_3999', subscription_expires_at: '2027-12-05T20:00:00.000Z' },
  ],
  [
    'an App Store free trial (card on file with Apple)',
    { subscription_tier: 'premium', subscription_status: 'trialing', subscription_platform: 'app_store', subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual_3999', subscription_expires_at: '2026-12-12T20:00:00.000Z' },
  ],
  [
    'a Google Play annual purchase',
    { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'play_store', subscription_product_id: 'com.inov8rlabs.fitcircle.pro.annual:annual-3999', subscription_expires_at: '2027-12-05T20:00:00.000Z' },
  ],
  [
    'a Stripe purchase (web checkout)',
    { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'stripe', subscription_product_id: 'prod_VMJ9kSPmFHVHNn', subscription_expires_at: '2027-12-05T20:00:00.000Z' },
  ],
];

describe.each(PURCHASES)('purchase during a pass: %s', (_label, purchase) => {
  it('is still Pro after the pass end; the lazy settle writes nothing', async () => {
    await claimAndComplete('pro_pass');
    expect(profiles.get(U)).toMatchObject(PASS_PIN);

    // Two hours into the pass the purchase lands (webhook or the app's own sync).
    advance(2 * HOUR);
    profiles.set(U, { ...profiles.get(U)!, ...purchase });
    const bought = { ...profiles.get(U)! };

    // Checked while the pass would still run, just after its end, and a day later.
    for (const wait of [HOUR, 22 * HOUR, HOUR, 24 * HOUR]) {
      advance(wait);
      expect(await RewardedProService.settleExpired(U)).toBe(false);
      expect(profiles.get(U)).toEqual(bought);
      expect(effectiveTier(profiles.get(U), clock)).toBe('premium');
      expect(proSourceOf(profiles.get(U), clock)).toBe('store');
    }
    expect(clock.toISOString() > PASS_END).toBe(true);
    expect(downgrade).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'Pro Pass Expired' }));

    // The reward surfaces treat them as a subscriber: no pass, nothing to watch a video for.
    const rewards = await RewardedProService.getRewards(U, ctx);
    expect(rewards.proPass).toEqual({ active: false });
    expect(rewards.offers.map((o) => o.reason)).toEqual(['has_pro', 'has_pro', 'has_pro']);
  });

  it('race: the expiry job read the ended pass, the purchase landed, then the write ran', async () => {
    // The real write (defaultRewardDeps.downgrade) against a row that already holds the purchase.
    const db = new FakeSupabase({ profiles: { uniqueKey: ['id'], rows: [{ ...freeProfile(U), ...purchase, subscription_will_renew: true }] } });
    admin.client = db;
    const before = { ...db.getRows('profiles')[0] };

    await defaultRewardDeps.downgrade(U, freeProfile(U, PASS_PIN));
    expect(db.getRows('profiles')[0]).toEqual(before);

    // The same race through settleExpired: a stale read of the ended pin, nothing else to pin.
    advance(25 * HOUR);
    RewardedProService.useDeps({ ...RewardedProService.deps, profile: async () => freeProfile(U, PASS_PIN), pinPro: async () => false, downgrade: defaultRewardDeps.downgrade });
    await RewardedProService.settleExpired(U);
    expect(db.getRows('profiles')[0]).toEqual(before);
    expect(effectiveTier(db.getRows('profiles')[0], clock)).toBe('premium');
  });
});

describe('the expiry write (defaultRewardDeps.downgrade)', () => {
  const rowOf = (db: FakeSupabase) => db.getRows('profiles')[0];
  const seed = (state: Partial<RewardProfile>) => {
    const db = new FakeSupabase({ profiles: { uniqueKey: ['id'], rows: [{ ...freeProfile(U), ...state, subscription_will_renew: false }] } });
    admin.client = db;
    return db;
  };

  it('control: it does end a pass that nobody replaced (so the guard above is not a no-op)', async () => {
    const db = seed(PASS_PIN);
    await defaultRewardDeps.downgrade(U, freeProfile(U, PASS_PIN));
    expect(rowOf(db)).toMatchObject({
      subscription_tier: 'free',
      subscription_status: 'cancelled',
      subscription_platform: null,
      subscription_product_id: null,
      subscription_will_renew: false,
    });
  });

  it('a newer pass or winner days pinned meanwhile are left alone (product and end must both match)', async () => {
    const extended = seed({ ...PASS_PIN, subscription_expires_at: '2026-12-07T18:00:00.000Z' });
    await defaultRewardDeps.downgrade(U, freeProfile(U, PASS_PIN));
    expect(rowOf(extended)).toMatchObject({ ...PASS_PIN, subscription_expires_at: '2026-12-07T18:00:00.000Z' });

    const winner = seed({ ...PASS_PIN, subscription_product_id: 'winner_pro' });
    await defaultRewardDeps.downgrade(U, freeProfile(U, PASS_PIN));
    expect(rowOf(winner)).toMatchObject({ subscription_tier: 'premium', subscription_product_id: 'winner_pro' });
  });

  it('only the named person is written', async () => {
    const db = new FakeSupabase({ profiles: { uniqueKey: ['id'], rows: [{ ...freeProfile(U), ...PASS_PIN }, { ...freeProfile(OTHER), ...PASS_PIN }] } });
    admin.client = db;
    await defaultRewardDeps.downgrade(U, freeProfile(U, PASS_PIN));
    expect(db.getRows('profiles').map((r) => r.subscription_tier)).toEqual(['free', 'premium']);
  });

  it('a failed write is reported, never swallowed', async () => {
    const failing: any = { update: () => failing, eq: () => failing, then: (resolve: (v: unknown) => unknown) => Promise.resolve({ error: { message: 'connection reset' } }).then(resolve) };
    admin.client = { from: () => failing };
    await expect(defaultRewardDeps.downgrade(U, freeProfile(U, PASS_PIN))).rejects.toThrow('downgrade failed: connection reset');
  });
});

describe('the "pass ends soon" push (runPassEndingPushes)', () => {
  it('goes to a pass holder with the corrected body, and never to a person who bought during the pass', async () => {
    await claimAndComplete('pro_pass');
    await claimAndComplete('pro_pass', OTHER);
    // OTHER subscribes two hours into the pass.
    profiles.set(OTHER, { ...profiles.get(OTHER)!, ...PURCHASES[0][1] });
    admin.client = new FakeSupabase({ profiles: { uniqueKey: ['id'], rows: [...profiles.values()].map((p) => ({ ...p })) } });
    const send = vi.spyOn(NotificationOrchestrator, 'send').mockResolvedValue({ sent: true });
    try {
      clock = new Date('2026-12-06T16:00:00Z'); // two hours before the pass ends
      const summary = await RewardedProService.runPassEndingPushes();
      expect(summary).toEqual({ candidates: 1, sent: 1, outcomes: { sent: 1 } });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(U, 'pro_pass_ending', {
        dedupeKey: `pro_pass_ending:${U}:${PASS_END}`,
        title: 'Your Pro pass ends in 2 hours',
        // CONVERSION_SPRINT_SPEC §8.6: the body that is actually sent.
        body: 'Keep Fitzy plans and scan every meal. Tap to keep Pro.',
        proEndsAt: PASS_END,
      });
      const sent = send.mock.calls[0][2] as { title: string; body: string };
      expect(`${sent.title} ${sent.body}`).not.toMatch(/unlimited/i);
    } finally {
      send.mockRestore();
    }
  });
});

describe('the hourly sweep (GET /api/cron/referrals) and a purchase made during a pass', () => {
  // The route's own code runs: its selection of ended promotional Pro and its fallback write.
  // Its collaborators are replaced for this import only (the modules above keep the real ones).
  const sweep = { synced: [] as string[], revenueCatDown: false };
  const MOCKED = [
    '@/lib/utils/api-auth',
    '@/lib/services/subscription-service',
    '@/lib/services/complimentary-grant-service',
    '@/lib/services/referral-service',
    '@/lib/services/referral-reward-service',
    '@/lib/services/referral-invite-service',
    '@/lib/services/pro-lifecycle-push-service',
  ];
  const BUYERS = PURCHASES.map(([, purchase], i) => ({ ...freeProfile(`aaaaaaa${i}-2222-4333-8444-555555555555`), ...purchase, subscription_will_renew: true }));
  let GET: (request: NextRequest) => Promise<Response>;
  let db: FakeSupabase;

  beforeAll(async () => {
    vi.doMock('@/lib/utils/api-auth', () => ({ verifyCronSecret: () => true, createAdminSupabase: () => admin.client }));
    vi.doMock('@/lib/services/subscription-service', () => ({
      SubscriptionService: {
        syncFromRevenueCat: async (userId: string) => {
          sweep.synced.push(userId);
          if (sweep.revenueCatDown) throw new Error('RevenueCat unavailable');
        },
      },
    }));
    vi.doMock('@/lib/services/complimentary-grant-service', () => ({ ComplimentaryGrantService: { holdIfGranted: async () => false } }));
    vi.doMock('@/lib/services/referral-service', () => ({ ReferralService: { evaluatePending: async () => ({}), retryUndeliveredPushes: async () => ({}) } }));
    vi.doMock('@/lib/services/referral-reward-service', () => ({ ReferralRewardService: { applyBanked: async () => ({ appliedDays: 0, lifetime: false }) } }));
    vi.doMock('@/lib/services/referral-invite-service', () => ({ ReferralInviteService: { purgeStale: async () => 0 } }));
    vi.doMock('@/lib/services/pro-lifecycle-push-service', () => ({ ProLifecyclePushService: { notifyExpired: async () => null } }));
    ({ GET } = await import('../../../api/cron/referrals/route'));
  });
  afterAll(() => {
    for (const id of MOCKED) vi.doUnmock(id);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T19:00:00Z')); // one hour after the pass end
    sweep.synced = [];
    sweep.revenueCatDown = false;
    // U let the pass end; every buyer bought during theirs.
    db = new FakeSupabase({ profiles: { uniqueKey: ['id'], rows: [{ ...freeProfile(U), ...PASS_PIN, subscription_will_renew: false }, ...BUYERS.map((b) => ({ ...b }))] } });
    admin.client = db;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => vi.useRealTimers());

  const run = async () => {
    const res = await GET(new NextRequest('https://api.test/api/cron/referrals'));
    expect(res.status).toBe(200);
    return (await res.json()) as { expired: { checked: number; ended: number } };
  };
  const buyers = () => db.getRows('profiles').filter((r) => r.id !== U);

  it('only the ended, unreplaced pass is picked up; the buyers are never offered to the expiry', async () => {
    const out = await run();
    expect(out.expired).toMatchObject({ checked: 1, ended: 1 });
    expect(sweep.synced).toEqual([U]);
    expect(buyers()).toEqual(BUYERS);
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ name: 'Pro Pass Expired', userId: U }));
    expect(track).toHaveBeenCalledTimes(1);
  });

  it('with RevenueCat unreachable the fallback write ends the pass only; every buyer is still Pro', async () => {
    sweep.revenueCatDown = true;
    const out = await run();
    expect(out.expired).toMatchObject({ checked: 1, ended: 1 });
    expect(db.getRows('profiles').find((r) => r.id === U)).toMatchObject({ subscription_tier: 'free', subscription_status: 'cancelled', subscription_platform: null });
    expect(buyers()).toEqual(BUYERS);
    for (const row of buyers()) expect(effectiveTier(row, new Date())).toBe('premium');
  });
});

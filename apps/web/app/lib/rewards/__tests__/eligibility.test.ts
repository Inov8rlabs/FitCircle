/** Rewarded offer eligibility, copy and profile Pro state (docs/REWARDED_PRO_SPEC.md §1, §3, §4). Pure. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  daysSince,
  decideOffer,
  extendedExpiry,
  feedCardProps,
  fitzyRewardedDetail,
  offerView,
  rewardedOption,
  skipAllowed,
  PAYWALL_PLACEMENTS,
  PRO_PASS_PERKS,
  type OfferFacts,
} from '../eligibility';
import { effectiveTier, hasStoreOrTrial, proPassOf, proSourceOf, rewardProExpired } from '../pro-state';
import { KNOWN_PLACEMENTS, normalizePlacement, type RewardedConfig } from '../types';

const CFG: RewardedConfig = {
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
const FACTS: OfferFacts = {
  proSource: null,
  daysSinceSignup: 2,
  usedToday: {},
  shieldsThisWeek: 0,
  fitzyMetered: true,
  shieldRoom: 2,
  storeAvailable: true,
};
const NOW = new Date('2026-12-05T12:00:00Z');

describe('decideOffer', () => {
  it('pro_pass: available inside the signup window with the daily cap left', () => {
    expect(decideOffer('pro_pass', CFG, FACTS)).toEqual({ offer: 'pro_pass', available: true, remaining: 1 });
  });

  it('pro_pass: rewarded_feed_offer = pro_pass lifts the window outside paywalls only', () => {
    const all = { ...CFG, feedOffer: 'pro_pass' as const };
    const old = { ...FACTS, daysSinceSignup: 400 };
    for (const p of [null, undefined, 'feed_card', 'pro_pass_chip', 'fitzy_limit']) expect(decideOffer('pro_pass', all, old, p)).toMatchObject({ available: true });
    for (const p of ['paywall', 'onboarding_paywall']) expect(decideOffer('pro_pass', all, old, p)).toMatchObject({ available: false, reason: 'window_closed' });
    expect(decideOffer('pro_pass', CFG, old, 'feed_card')).toMatchObject({ available: false, reason: 'window_closed' });
    // Never for subscribers / granted Pro, and the daily cap holds.
    expect(decideOffer('pro_pass', all, { ...old, proSource: 'store' }, 'feed_card').reason).toBe('has_pro');
    expect(decideOffer('pro_pass', all, { ...old, usedToday: { pro_pass: 1 } }, 'feed_card').reason).toBe('daily_cap');
  });

  it('pro_pass: window closes at window_days (days since signup >= window)', () => {
    expect(decideOffer('pro_pass', CFG, { ...FACTS, daysSinceSignup: 6 }).available).toBe(true);
    expect(decideOffer('pro_pass', CFG, { ...FACTS, daysSinceSignup: 7 })).toMatchObject({ available: false, reason: 'window_closed' });
    expect(decideOffer('pro_pass', { ...CFG, proPassWindowDays: 0 }, { ...FACTS, daysSinceSignup: 0 }).reason).toBe('window_closed');
  });

  it('pro_pass: daily cap', () => {
    expect(decideOffer('pro_pass', CFG, { ...FACTS, usedToday: { pro_pass: 1 } })).toMatchObject({ available: false, reason: 'daily_cap', remaining: 0 });
    expect(decideOffer('pro_pass', { ...CFG, proPassMaxPerDay: 3 }, { ...FACTS, usedToday: { pro_pass: 1 } })).toMatchObject({ available: true, remaining: 2 });
  });

  it('pro_pass: store / trial / complimentary Pro → has_pro; a running pass can be extended', () => {
    expect(decideOffer('pro_pass', CFG, { ...FACTS, proSource: 'store' }).reason).toBe('has_pro');
    expect(decideOffer('pro_pass', CFG, { ...FACTS, proSource: 'granted' }).reason).toBe('has_pro');
    expect(decideOffer('pro_pass', CFG, { ...FACTS, proSource: 'rewarded' }).available).toBe(true);
  });

  it('disabled: master switch off or table missing', () => {
    for (const o of ['pro_pass', 'fitzy_messages', 'streak_shield'] as const) {
      expect(decideOffer(o, { ...CFG, enabled: false }, FACTS).reason).toBe('disabled');
      expect(decideOffer(o, CFG, { ...FACTS, storeAvailable: false }).reason).toBe('disabled');
    }
  });

  it('fitzy_messages: any Pro (incl. a pass) → has_pro; unmetered Fitzy → disabled; daily cap', () => {
    expect(decideOffer('fitzy_messages', CFG, FACTS)).toMatchObject({ available: true, remaining: 2 });
    expect(decideOffer('fitzy_messages', CFG, { ...FACTS, proSource: 'rewarded' }).reason).toBe('has_pro');
    expect(decideOffer('fitzy_messages', CFG, { ...FACTS, fitzyMetered: false }).reason).toBe('disabled');
    expect(decideOffer('fitzy_messages', CFG, { ...FACTS, usedToday: { fitzy_messages: 2 } }).reason).toBe('daily_cap');
    // Window does not apply to Fitzy.
    expect(decideOffer('fitzy_messages', CFG, { ...FACTS, daysSinceSignup: 400 }).available).toBe(true);
  });

  it('streak_shield: weekly cap, full bank counts as weekly_cap, 0 = never offered', () => {
    expect(decideOffer('streak_shield', CFG, FACTS)).toMatchObject({ available: true, remaining: 1 });
    expect(decideOffer('streak_shield', CFG, { ...FACTS, shieldsThisWeek: 1 }).reason).toBe('weekly_cap');
    expect(decideOffer('streak_shield', CFG, { ...FACTS, shieldRoom: 0 }).reason).toBe('weekly_cap');
    expect(decideOffer('streak_shield', { ...CFG, shieldMaxPerWeek: 0 }, FACTS).reason).toBe('disabled');
    expect(decideOffer('streak_shield', CFG, { ...FACTS, proSource: 'store' }).reason).toBe('has_pro');
  });
});

describe('wire shapes', () => {
  it('offerView matches spec §3.1', () => {
    expect(offerView(decideOffer('pro_pass', CFG, FACTS), CFG)).toEqual({
      offer: 'pro_pass',
      available: true,
      reward: { type: 'pro_pass', hours: 24 },
      title: 'Pro free for 24 hours',
      cta: 'Watch a video',
      remainingToday: 1,
    });
    expect(offerView(decideOffer('fitzy_messages', CFG, { ...FACTS, usedToday: { fitzy_messages: 2 } }), CFG)).toEqual({
      offer: 'fitzy_messages',
      available: false,
      reward: { type: 'fitzy_messages', count: 10 },
      title: '10 more Fitzy messages',
      cta: 'Watch a video',
      remainingToday: 0,
      reason: 'daily_cap',
    });
  });

  it('skipAllowed: config when the option is available; always true when off or unavailable', () => {
    expect(skipAllowed(CFG, true)).toBe(false);
    expect(skipAllowed({ ...CFG, skipAllowed: true }, true)).toBe(true);
    expect(skipAllowed(CFG, false)).toBe(true);
    expect(skipAllowed({ ...CFG, enabled: false }, true)).toBe(true);
  });

  it('rewardedOption (spec §3.7)', () => {
    expect(rewardedOption(decideOffer('pro_pass', CFG, FACTS), CFG)).toEqual({
      offer: 'pro_pass',
      hours: 24,
      available: true,
      cta: 'Watch a video — Pro free for 24 hours',
    });
    expect(rewardedOption(decideOffer('pro_pass', CFG, { ...FACTS, proSource: 'store' }), CFG)).toMatchObject({ available: false, reason: 'has_pro' });
  });

  it('fitzyRewardedDetail (spec §3.6): only when available', () => {
    expect(fitzyRewardedDetail(decideOffer('fitzy_messages', CFG, FACTS), CFG)).toEqual({
      offer: 'fitzy_messages',
      count: 10,
      available: true,
      cta: 'Watch a video for 10 more messages',
    });
    expect(fitzyRewardedDetail(decideOffer('fitzy_messages', CFG, { ...FACTS, usedToday: { fitzy_messages: 2 } }), CFG)).toBeNull();
  });

  it('feed card (spec §4): pass in the window, else Fitzy, else shield; never for Pro', () => {
    const all = (f: OfferFacts) => (['pro_pass', 'fitzy_messages', 'streak_shield'] as const).map((o) => decideOffer(o, CFG, f));
    expect(feedCardProps(all(FACTS), CFG, null)).toEqual({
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
    const late = { ...FACTS, daysSinceSignup: 30 };
    expect(feedCardProps(all(late), CFG, null)?.offer).toBe('fitzy_messages');
    expect(feedCardProps(all({ ...late, usedToday: { fitzy_messages: 2 } }), CFG, null)?.offer).toBe('streak_shield');
    expect(feedCardProps(all({ ...late, usedToday: { fitzy_messages: 2 }, shieldsThisWeek: 1 }), CFG, null)).toBeNull();
    expect(feedCardProps(all({ ...FACTS, proSource: 'rewarded' }), CFG, 'rewarded')).toBeNull();
    expect(feedCardProps(all(FACTS), { ...CFG, enabled: false }, null)).toBeNull();
  });

  // Founder rule (ENGAGEMENT_115_SPEC §13.5, CONVERSION_SPRINT_SPEC §8.6): Pro scans have a fair-use
  // ceiling, so no string a person reads may call them "unlimited".
  it('no reward copy says "unlimited" (any pass length, every card, option and offer)', () => {
    const all = (f: OfferFacts) => (['pro_pass', 'fitzy_messages', 'streak_shield'] as const).map((o) => decideOffer(o, CFG, f));
    const late = { ...FACTS, daysSinceSignup: 30 };
    const shown: unknown[] = [PRO_PASS_PERKS];
    for (const hours of [1, 12, 24, 48]) {
      const cfg = { ...CFG, proPassHours: hours };
      shown.push(feedCardProps(all(FACTS), cfg, null), rewardedOption(decideOffer('pro_pass', cfg, FACTS, 'paywall'), cfg));
      for (const o of ['pro_pass', 'fitzy_messages', 'streak_shield'] as const) shown.push(offerView(decideOffer(o, cfg, FACTS), cfg));
    }
    shown.push(feedCardProps(all(late), CFG, null), feedCardProps(all({ ...late, usedToday: { fitzy_messages: 2 } }), CFG, null));
    shown.push(fitzyRewardedDetail(decideOffer('fitzy_messages', CFG, FACTS), CFG));
    expect(shown.every((v) => v !== null)).toBe(true);
    expect(JSON.stringify(shown)).not.toMatch(/unlimited/i);
    expect(PRO_PASS_PERKS[0]).toBe('Scan every meal with AI');
  });
});

describe('helpers', () => {
  it('extendedExpiry: max(now, current) + duration', () => {
    expect(extendedExpiry(NOW, null, 24 * 3_600_000)).toBe('2026-12-06T12:00:00.000Z');
    expect(extendedExpiry(NOW, '2026-12-05T20:00:00Z', 24 * 3_600_000)).toBe('2026-12-06T20:00:00.000Z');
    expect(extendedExpiry(NOW, '2026-12-01T00:00:00Z', 3_600_000)).toBe('2026-12-05T13:00:00.000Z');
  });

  it('daysSince', () => {
    expect(daysSince('2026-12-05T00:00:00Z', NOW)).toBe(0);
    expect(daysSince('2026-11-28T11:00:00Z', NOW)).toBe(7);
    expect(daysSince(null, NOW)).toBeNull();
  });
});

describe('pro-state', () => {
  const pass = (expires: string) => ({
    subscription_tier: 'premium',
    subscription_status: 'active',
    subscription_platform: 'promotional',
    subscription_product_id: 'rewarded_pass',
    subscription_expires_at: expires,
  });

  it('a running pass is Pro with proPass active', () => {
    const p = pass('2026-12-05T20:00:00Z');
    expect(effectiveTier(p, NOW)).toBe('premium');
    expect(proPassOf(p, NOW)).toEqual({ active: true, expiresAt: '2026-12-05T20:00:00.000Z' });
    expect(proSourceOf(p, NOW)).toBe('rewarded');
  });

  it('an ended pass is free immediately, before any cron', () => {
    const p = pass('2026-12-05T11:59:59Z');
    expect(rewardProExpired(p, NOW)).toBe(true);
    expect(effectiveTier(p, NOW)).toBe('free');
    expect(proPassOf(p, NOW)).toEqual({ active: false });
    expect(proSourceOf(p, NOW)).toBeNull();
  });

  it('winner days count as rewarded Pro but not as a pass (no chip)', () => {
    const p = { ...pass('2026-12-10T00:00:00Z'), subscription_product_id: 'winner_pro' };
    expect(effectiveTier(p, NOW)).toBe('premium');
    expect(proPassOf(p, NOW)).toEqual({ active: false });
    expect(effectiveTier({ ...p, subscription_expires_at: '2026-12-01T00:00:00Z' }, NOW)).toBe('free');
  });

  it('store subscriptions, trials and complimentary grants are untouched by the rewarded expiry rule', () => {
    const store = { subscription_tier: 'premium', subscription_status: 'trialing', subscription_platform: 'app_store', subscription_product_id: 'annual', subscription_expires_at: '2026-12-01T00:00:00Z' };
    // An app-store row past expires_at stays premium until RevenueCat says otherwise (existing behaviour).
    expect(effectiveTier(store, NOW)).toBe('premium');
    expect(hasStoreOrTrial({ ...store, subscription_expires_at: '2027-01-01T00:00:00Z' }, NOW)).toBe(true);
    const comp = { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'complimentary', subscription_expires_at: null };
    expect(effectiveTier(comp, NOW)).toBe('premium');
    expect(proSourceOf(comp, NOW)).toBe('granted');
    expect(effectiveTier({ subscription_tier: 'free' }, NOW)).toBe('free');
    expect(effectiveTier(null, NOW)).toBe('free');
  });
});

describe('placements (tracking plan rewarded_placement)', () => {
  it('every known placement is in the tracking plan enum, incl. the Workouts 1.2.0 paywall triggers', () => {
    const plan = JSON.parse(readFileSync(join(__dirname, '../../../../../../analytics/tracking-plan.json'), 'utf8')) as { enums: Record<string, string[]> };
    const tracked = new Set(plan.enums.rewarded_placement);
    for (const p of KNOWN_PLACEMENTS) expect(tracked.has(p)).toBe(true);
    for (const p of ['workout_start', 'workout_plan_save', 'workouts_teaser', 'workouts_trial_ended']) expect(KNOWN_PLACEMENTS).toContain(p);
    expect(normalizePlacement(' Workout_Plan_Save ')).toBe('workout_plan_save');
    // Not paywall placements: the feed-offer rule applies (REWARDED_PRO_SPEC §3.2).
    expect(PAYWALL_PLACEMENTS).not.toContain('workout_plan_save');
  });
});

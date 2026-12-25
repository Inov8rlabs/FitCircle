/**
 * The comeback Home card `promo:trial_comeback` (docs/CONVERSION_SPRINT_SPEC.md §4.7, §4.9):
 *  - copy: every variant inside the promo@1 wire limits, no price, percent, deadline or countdown;
 *  - audience: conversion@1 requests with a live offer the platform can sell, nobody else;
 *  - the feed: in the first four cards, the evergreen upsells step aside, the plan_saved teaser only;
 *  - the offer read: only for conversion@1 requests whose profile can have an offer, softly;
 *  - promo_user_state: one promo key without a `promos` row does not lose the rest of the batch.
 *
 * And the trial recap card `promo:trial_recap` (§7.1), in the last sections of the file:
 *  - copy: every variant inside the promo@1 wire limits, with a 60-character Circle name;
 *  - reach: conversion@1 requests, or every promo@1 request under `trial_recap = all_clients`;
 *  - the feed: at the top, never beside the `trial_expiring` lifecycle card or another utility card;
 *  - the recap read: only for a request that qualifies and a trial whose recapAt has passed, softly.
 *
 * Real: the promo engine, HomeFeedService, composeFeed, the offers service and its rules, the
 * recap service and its rules, the Pro lifecycle state rule, remote config. Fake: the database.
 * No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NOW as OFFER_NOW, OFFERS_ON, type OffersDb, USER as OFFER_USER, at, offerEventRow, offerRow, offersDb, openOfferRow, setKey } from '@/lib/conversion/offers/__tests__/fake-db';
import { resetOffersLog } from '@/lib/conversion/offers/service';
import {
  ENDS as RECAP_ENDS,
  LA as RECAP_ZONE,
  NOW as RECAP_NOW,
  RECAP_AT as RECAP_OPENS,
  STARTED as RECAP_STARTED,
  USER as RECAP_USER,
  meal as recapMeal,
  preferences as recapPreferences,
  recapDb,
  seedRows,
  trialist,
  workout as recapWorkout,
} from '@/lib/conversion/trial-recap/__tests__/fixtures';
import type { TrialRecapPlan } from '@/lib/conversion/trial-recap/rules';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { HomeFeedService, declaresConversionFeature, trialRecapYieldsTo, type PromoRoundData } from '@/lib/services/home-feed-service';
import { PromoService, comebackOfferReadWanted, defaultPromoLoaders, trialRecapReadWanted, type LifecycleRound, type PromoLoaders } from '@/lib/services/promo-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { resetWorkoutSessionColumnsProbe } from '@/lib/workouts/session-columns';

import {
  ACTION_TYPES,
  SYSTEM_PROMOS,
  TEXT_LIMITS,
  TRIAL_COMEBACK_COPY,
  TRIAL_COMEBACK_DAY_NAME_MAX,
  TRIAL_RECAP_DISMISS_COOLDOWN_HOURS,
  TRIAL_RECAP_PROMO_KEY,
  buildPromoProps,
  parseClientActions,
  parsePromoClient,
  promoPropsSchema,
  trialComeback,
  trialComebackCardCopy,
  trialComebackCreatives,
  trialRecap,
  trialRecapCreatives,
  type JourneyComebackOffer,
  type JourneyContext,
  type JourneyTrialRecap,
  type PromoMatchInput,
  type PromoUserState,
} from '..';
import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { IOS_CARDS, makeCtx, withCampaign } from '../../home-feed/__tests__/helpers';
import { COMEBACK_SUPERSEDED_PROMO_KEYS, parseClientCards } from '../../home-feed/candidates';
import { composeFeed } from '../../home-feed/compose';
import { PROMO_LOADER_TIMEOUT_MS, readRequestInfo, type ContextLoaders, type FeedRequestInfo } from '../../home-feed/context';
import { DEFAULT_MEAL_REMINDER_PREFS } from '../../journey/meal-slots';
import { DEFAULT_CONFIG } from '../../pro-lifecycle/config';
import { computeLifecycleState } from '../../pro-lifecycle/state';
import type { WorkoutsTeaserCardProps } from '../../workouts/types';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const ACTIONS = ACTION_TYPES.map((t) => `${t}@1`).join(',');
const ALL = parseClientActions(ACTIONS);
/** A 1.2.2 feed request: promo@1 with the conversion token. */
const CLIENT_122 = parsePromoClient({ cardsSupportPromo: true, actions: ACTIONS, promoLayouts: 'hero,banner,compact', features: ['promo_style@1,conversion@1'] });
/** A shipped app (1.1.5 to 1.2.1): promo@1, no conversion token. */
const CLIENT_SHIPPED = parsePromoClient({ cardsSupportPromo: true, actions: ACTIONS, promoLayouts: 'hero,banner,compact', features: ['promo_style@1'] });
const CARDS_122 = parseClientCards(`${IOS_CARDS},promo@1,rewarded_offer@1,workout_today@1,workouts_teaser@1`);

const LONG = 'W'.repeat(60);
const SAVED: JourneyComebackOffer = { id: '0ffe0000-0000-4000-a000-000000000001', status: 'ready', variant: 'saved_plan', hero: { kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Full Body A' } };
const ACTIVITY: JourneyComebackOffer = { id: SAVED.id, status: 'open', variant: 'trial_activity', hero: { kind: 'trial_activity', mealsLogged: 12, workoutsCompleted: 3 } };
const GENERIC: JourneyComebackOffer = { id: SAVED.id, status: 'ready', variant: 'generic' };

const journey = (over: Partial<JourneyContext> = {}): JourneyContext => ({
  hasLoggedMeal: true,
  loggedSlotsToday: [],
  lastMeal: { title: 'Oats', mealType: 'breakfast' },
  signupAt: '2026-09-01T00:00:00Z',
  fitzyOpenedAt: null,
  mealReminderPrefs: { ...DEFAULT_MEAL_REMINDER_PREFS },
  localMinutes: 9 * 60,
  ...over,
});
const input = (offer: JourneyComebackOffer | null, opts: { client?: boolean; ctx?: Parameters<typeof makeCtx>[0] } = {}): PromoMatchInput => ({
  ctx: makeCtx(opts.ctx),
  journey: journey({ conversion: { client: opts.client ?? true, offer, recap: null } }),
  liveProFeatures: new Set(['food_ai_unlimited']),
});

/** Wire props of the card for one offer; fails the test when the creative is not valid promo@1. */
function propsFor(offer: JourneyComebackOffer) {
  const creatives = trialComebackCreatives(offer);
  expect(creatives).toHaveLength(1);
  const props = buildPromoProps('trial_comeback', creatives[0], ALL);
  expect(props, creatives[0].id).not.toBeNull();
  expect(promoPropsSchema.safeParse(props).success).toBe(true);
  return props!;
}

describe('trial_comeback: the definition', () => {
  it('kind promo, score 968, 48 h after a dismissal, gone after conversion, needs promo state', () => {
    expect(trialComeback).toMatchObject({ key: 'trial_comeback', kind: 'promo', score: 968, requiresState: true });
    expect(trialComeback.caps).toEqual({ cooldownHoursAfterDismiss: 48, hideAfterConversion: true });
    expect(SYSTEM_PROMOS.map((p) => p.key)).toContain('trial_comeback');
  });

  it('one banner creative, an icon key, no emoji, no countdown; the button opens the offer paywall', () => {
    for (const offer of [SAVED, ACTIVITY, GENERIC]) {
      const [c] = trialComebackCreatives(offer);
      expect(c).toMatchObject({ layout: 'banner', eyebrow: 'WELCOME BACK', dismissible: true });
      expect(c.primary).toEqual({ label: 'See my offer', action: { type: 'paywall', params: { placement: 'trial_comeback' } } });
      expect(c.emoji).toBeUndefined();
      expect(c.image).toBeUndefined();
      expect(c.secondary).toBeUndefined();
      expect(typeof c.icon).toBe('string');
      expect(JSON.stringify(c)).not.toMatch(/countdown|expires|deadline/i);
    }
    expect(trialComebackCreatives(null)).toEqual([]);
    expect(trialComebackCreatives(undefined)).toEqual([]);
  });
});

describe('trial_comeback: copy (spec §4.7 table)', () => {
  it('saved_plan names the plan week and the next day', () => {
    const p = propsFor(SAVED);
    expect(p).toMatchObject({ creativeId: 'trial_comeback_saved_plan', title: 'Week 2 of Full Body 3x is ready', body: 'Pick up Full Body A where you left off.' });
  });

  it('trial_activity shows the counts inside the trial; a zero count is left out; singular for one', () => {
    expect(propsFor(ACTIVITY)).toMatchObject({ creativeId: 'trial_comeback_trial_activity', title: 'Your progress is still here', body: 'In your trial: 12 meals logged · 3 workouts done.' });
    expect(propsFor({ ...ACTIVITY, hero: { kind: 'trial_activity', mealsLogged: 1 } }).body).toBe('In your trial: 1 meal logged.');
    expect(propsFor({ ...ACTIVITY, hero: { kind: 'trial_activity', workoutsCompleted: 1 } }).body).toBe('In your trial: 1 workout done.');
  });

  it('generic says nothing about the person', () => {
    expect(propsFor(GENERIC)).toMatchObject({ creativeId: 'trial_comeback_generic', title: 'Pick up where you left off', body: 'Pro is ready when you are.' });
  });

  it('every variant passes promoPropsSchema with a 60-character plan name and day name', () => {
    const saved = propsFor({ ...SAVED, hero: { kind: 'saved_plan', planName: LONG, weekNumber: 2, nextDayName: LONG } });
    expect(saved.title).toBe('Your Week 2 plan is ready');
    expect(saved.body).toBe('Pick up where you left off.');
    // The plan name alone too long, the day name short: each half falls back on its own.
    expect(propsFor({ ...SAVED, hero: { kind: 'saved_plan', planName: LONG, weekNumber: 12, nextDayName: 'Legs' } })).toMatchObject({ title: 'Your Week 12 plan is ready', body: 'Pick up Legs where you left off.' });
    expect(propsFor({ ...SAVED, hero: { kind: 'saved_plan', planName: 'Push Pull', weekNumber: 2, nextDayName: LONG } })).toMatchObject({ title: 'Week 2 of Push Pull is ready', body: 'Pick up where you left off.' });
    expect(propsFor({ ...SAVED, hero: { kind: 'saved_plan', planName: 'Push Pull', weekNumber: 2 } }).body).toBe('Pick up where you left off.');
    // The limit on the day name is the documented one.
    expect(propsFor({ ...SAVED, hero: { kind: 'saved_plan', planName: 'P', weekNumber: 1, nextDayName: 'D'.repeat(TRIAL_COMEBACK_DAY_NAME_MAX) } }).body).toContain('D'.repeat(TRIAL_COMEBACK_DAY_NAME_MAX));
    expect(propsFor({ ...SAVED, hero: { kind: 'saved_plan', planName: 'P', weekNumber: 1, nextDayName: 'D'.repeat(TRIAL_COMEBACK_DAY_NAME_MAX + 1) } }).body).toBe('Pick up where you left off.');
    // Counts of any size, and the other two variants with nothing to shorten.
    propsFor({ ...ACTIVITY, hero: { kind: 'trial_activity', mealsLogged: 99_999, workoutsCompleted: 99_999 } });
    propsFor(GENERIC);
    for (const offer of [SAVED, ACTIVITY, GENERIC]) {
      const p = propsFor(offer);
      expect(p.title.length).toBeLessThanOrEqual(TEXT_LIMITS.title);
      expect((p.body ?? '').length).toBeLessThanOrEqual(TEXT_LIMITS.body);
    }
  });

  it('a label with markup, or facts that cannot be shown, never breaks the card', () => {
    const marked = propsFor({ ...SAVED, hero: { kind: 'saved_plan', planName: 'Plan <b>](x)`', weekNumber: 2, nextDayName: 'Day\n[A]' } });
    expect(`${marked.title} ${marked.body}`).not.toMatch(/[<>[\]`\n]/);
    // saved_plan without a usable week, trial_activity without a count: the generic card.
    expect(trialComebackCardCopy({ variant: 'saved_plan', hero: { kind: 'saved_plan', planName: 'P', weekNumber: 0 } }).variant).toBe('generic');
    expect(trialComebackCardCopy({ variant: 'saved_plan' }).variant).toBe('generic');
    expect(trialComebackCardCopy({ variant: 'trial_activity', hero: { kind: 'trial_activity' } }).variant).toBe('generic');
    expect(propsFor({ ...SAVED, hero: undefined }).title).toBe(TRIAL_COMEBACK_COPY.generic.title);
  });

  it('no price, percent, deadline or countdown in any string of any variant', () => {
    const offers: JourneyComebackOffer[] = [SAVED, ACTIVITY, GENERIC, { ...SAVED, hero: { kind: 'saved_plan', planName: LONG, weekNumber: 2, nextDayName: LONG } }];
    for (const offer of offers) {
      const p = propsFor(offer);
      const text = [p.eyebrow, p.title, p.body, p.primary.label].join(' ');
      expect(text).not.toMatch(/[%$€£¥]|\d+[.,]\d{2}|percent|discount|half price|save \d|until|\bends\b|expires|hours? left|days? left|today only|last chance|limited/i);
      expect(p).not.toHaveProperty('countdown');
      expect(p).not.toHaveProperty('emoji');
    }
  });
});

describe('trial_comeback: audience', () => {
  it('a conversion@1 request with a ready or open offer', () => {
    expect(trialComeback.audience(input(SAVED))).toBeNull();
    expect(trialComeback.audience(input(ACTIVITY))).toBeNull();
  });

  it('absent without conversion@1, with no live offer, during a platform hold, for a Pro member, with subscriptions off', () => {
    expect(trialComeback.audience(input(SAVED, { client: false }))).toBe('no_conversion_client');
    expect(trialComeback.audience({ ...input(SAVED), journey: journey() })).toBe('no_conversion_client');
    expect(trialComeback.audience(input(null))).toBe('no_offer');
    expect(trialComeback.audience(input({ ...SAVED, status: 'expired' as never }))).toBe('no_offer');
    expect(trialComeback.audience(input({ ...SAVED, platformHold: true }))).toBe('platform_hold');
    expect(trialComeback.audience(input(SAVED, { ctx: { isPro: true } }))).toBe('already_pro');
    expect(trialComeback.audience(input(SAVED, { ctx: { subscriptionsEnabled: false } }))).toBe('subscriptions_off');
  });
});

// ---------------------------------------------------------------------------------------------
// The feed
// ---------------------------------------------------------------------------------------------

const TEASER_INTRO: WorkoutsTeaserCardProps = {
  variant: 'intro',
  eyebrow: 'NEW · WORKOUTS',
  title: 'Guided workouts are here',
  body: 'Form demos, a plan for your equipment, and weights that go up as you do.',
  cta_label: 'Try it free for 7 days',
  cta_action: 'paywall',
  paywall_trigger: 'workouts_teaser',
  secondary_label: 'Explore',
  secondary_action: 'open_workouts',
  media: null,
  trial_eligible: true,
  trial_days: 7,
  access_state: 'free',
  plan_name: null,
  next_day_name: null,
  week_number: null,
};
const TEASER_PLAN_SAVED: WorkoutsTeaserCardProps = {
  ...TEASER_INTRO,
  variant: 'plan_saved',
  eyebrow: 'YOUR PLAN',
  title: 'Your plan is saved',
  body: 'Pick up Full Body A where you left off.',
  cta_label: 'Continue with Pro',
  trial_eligible: false,
  access_state: 'trial_ended',
  plan_name: 'Full Body 3x',
  next_day_name: 'Full Body A',
  week_number: 2,
};

const PROFILE = { id: 'u1', created_at: '2026-09-01T00:00:00Z', preferences: {} } as never;
/** Onboarded with a goal and a ready plan preview: promo:fitzy_recommendations is a candidate too. */
const FITZY_PROFILE = { ...(PROFILE as object), onboarding_completed: true, goals: ['lose_weight'] } as never;
const ROUND: PromoRoundData = {
  facts: { lastMeal: { title: 'Oats', meal_type: 'breakfast', logged_at: '2026-10-21T15:00:00Z' }, recentEntries: [] },
  state: new Map(),
  liveProFeatures: new Set(['food_ai_unlimited']),
  timezone: 'America/Los_Angeles',
  localDate: '2026-10-22',
  lifecycle: null,
  styles: null,
  fitzyPlanReady: null,
  trialDays: 7,
  healthSyncAway: null,
};
type Selected = ReturnType<typeof HomeFeedService.selectPromosFor>;
const keys = (r: Selected) => r.compose.promos?.map((c) => c.promoKey) ?? [];
const outcome = (r: Selected, key: string) => r.trace?.find((t) => t.key === key)?.outcome;
const feedIds = (r: Selected, ctx = makeCtx()) => composeFeed({ support: CARDS_122, ctx, ...r.compose });
/** The served cards, as sent (the response's decision id is new on every compose). */
const cardsOf = (r: Selected, ctx = makeCtx()) => JSON.stringify(feedIds(r, ctx).response.cards);
/** Positions as the guardrails count them: the offline banner is not a feed position. */
const positionOf = (ids: string[], id: string) => ids.filter((i) => i !== 'offline_banner').indexOf(id);

describe('trial_comeback in the feed (HomeFeedService.selectPromosFor + composeFeed)', () => {
  beforeEach(() => {
    process.env.PROMOS_ENABLED = 'true';
  });
  afterEach(() => {
    delete process.env.PROMOS_ENABLED;
  });

  it('the conversion token is read from the features of the request', () => {
    expect(declaresConversionFeature(CLIENT_122)).toBe(true);
    expect(declaresConversionFeature(CLIENT_SHIPPED)).toBe(false);
    expect(declaresConversionFeature(parsePromoClient({ cardsSupportPromo: true, actions: ACTIONS, promoLayouts: 'banner' }))).toBe(false);
    expect(declaresConversionFeature(parsePromoClient({ cardsSupportPromo: true, actions: ACTIONS, promoLayouts: 'banner', features: [null, 'conversion@1'] }))).toBe(true);
  });

  it('an eligible person: the card is within the first four feed cards', () => {
    const ctx = makeCtx({ rewardedOffer: { offer: 'pro_pass' } as never });
    const r = HomeFeedService.selectPromosFor(PROFILE, ctx, CLIENT_122, { ...ROUND, comebackOffer: SAVED });
    expect(keys(r)).toContain('trial_comeback');
    const ids = feedIds(r, ctx).response.cards.map((c) => c.id);
    const position = positionOf(ids, 'promo:trial_comeback');
    expect(position).toBeGreaterThanOrEqual(0);
    expect(position).toBeLessThan(4);
    // Above the rewarded offer and the time-of-day meal card.
    if (ids.includes('rewarded_offer')) expect(position).toBeLessThan(positionOf(ids, 'rewarded_offer'));
    const card = feedIds(r, ctx).response.cards.find((c) => c.id === 'promo:trial_comeback')!;
    expect(card.props).toMatchObject({ promoId: 'trial_comeback', creativeId: 'trial_comeback_saved_plan', layout: 'banner', title: 'Week 2 of Full Body 3x is ready' });
    expect(promoPropsSchema.safeParse(card.props).success).toBe(true);
  });

  it('pro_value, fitzy_recommendations and pro_upsell are not served beside it, with the reason', () => {
    expect([...COMEBACK_SUPERSEDED_PROMO_KEYS].sort()).toEqual(['fitzy_recommendations', 'pro_value']);
    const ready = { ...ROUND, fitzyPlanReady: true };
    // Without the offer these are what the person gets.
    const before = HomeFeedService.selectPromosFor(FITZY_PROFILE, makeCtx(), CLIENT_122, ready);
    expect(keys(before)).toContain('fitzy_recommendations');
    expect(keys(HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_122, ROUND))).toContain('pro_value');

    const r = HomeFeedService.selectPromosFor(FITZY_PROFILE, makeCtx(), CLIENT_122, { ...ready, comebackOffer: SAVED });
    expect(keys(r)).toContain('trial_comeback');
    expect(keys(r)).not.toContain('pro_value');
    expect(keys(r)).not.toContain('fitzy_recommendations');
    expect(outcome(r, 'fitzy_recommendations')).toBe('superseded_by_trial_comeback');
    expect(r.compose.supersededTypes?.get('pro_upsell')).toBe('superseded_by_trial_comeback');
    expect(r.compose.replacedTypes?.has('pro_upsell')).toBe(false);

    const plain = HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_122, { ...ROUND, comebackOffer: SAVED });
    expect(outcome(plain, 'pro_value')).toBe('superseded_by_trial_comeback');
    const { response, trace } = feedIds(plain);
    const ids = response.cards.map((c) => c.id);
    expect(ids).toContain('promo:trial_comeback');
    expect(ids).not.toContain('promo:pro_value');
    expect(ids).not.toContain('promo:fitzy_recommendations');
    expect(ids).not.toContain('pro_upsell');
    expect(trace.suppressedReasons.pro_upsell).toBe('superseded_by_trial_comeback');
  });

  it('workouts_teaser plan_saved is ineligible (comeback_offer_live); the intro teaser is unaffected', () => {
    const saved = makeCtx({ workoutsTeaser: TEASER_PLAN_SAVED });
    const r = HomeFeedService.selectPromosFor(PROFILE, saved, CLIENT_122, { ...ROUND, comebackOffer: SAVED });
    expect(r.compose.supersededTypes?.get('workouts_teaser')).toBe('comeback_offer_live');
    const fed = feedIds(r, saved);
    const ids = fed.response.cards.map((c) => c.id);
    expect(ids).toContain('promo:trial_comeback');
    expect(ids).not.toContain('workouts_teaser');
    expect(fed.trace.suppressedReasons.workouts_teaser).toBe('comeback_offer_live');

    const intro = makeCtx({ workoutsTeaser: TEASER_INTRO });
    const i = HomeFeedService.selectPromosFor(PROFILE, intro, CLIENT_122, { ...ROUND, comebackOffer: SAVED });
    expect(i.compose.supersededTypes?.has('workouts_teaser')).toBe(false);
    const introIds = feedIds(i, intro).response.cards.map((c) => c.id);
    expect(introIds).toEqual(expect.arrayContaining(['promo:trial_comeback', 'workouts_teaser']));
    expect(introIds).not.toContain('pro_upsell');

    // Without the offer the plan_saved teaser is served as before.
    const none = HomeFeedService.selectPromosFor(PROFILE, saved, CLIENT_122, ROUND);
    expect(none.compose.supersededTypes?.size ?? 0).toBe(0);
    expect(feedIds(none, saved).response.cards.map((c) => c.id)).toContain('workouts_teaser');
  });

  it('absent without conversion@1 even when the round holds an offer: the shipped feed is unchanged', () => {
    const base = HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_SHIPPED, ROUND);
    const withOffer = HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_SHIPPED, { ...ROUND, comebackOffer: SAVED });
    expect(keys(withOffer)).not.toContain('trial_comeback');
    expect(outcome(withOffer, 'trial_comeback')).toBe('audience:no_conversion_client');
    expect(keys(withOffer)).toEqual(keys(base));
    expect(cardsOf(withOffer)).toBe(cardsOf(base));
  });

  it('absent with no live offer and during a platform hold: the feed is the one without the card', () => {
    const base = cardsOf(HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_122, ROUND));
    const none = HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_122, { ...ROUND, comebackOffer: null });
    expect(outcome(none, 'trial_comeback')).toBe('audience:no_offer');
    expect(cardsOf(none)).toBe(base);
    const hold = HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_122, { ...ROUND, comebackOffer: { ...SAVED, platformHold: true } });
    expect(outcome(hold, 'trial_comeback')).toBe('audience:platform_hold');
    expect(keys(hold)).toContain('pro_value');
    expect(cardsOf(hold)).toBe(base);
  });

  it('a dismissal hides the card for 48 h and the evergreen upsell comes back', () => {
    const now = makeCtx().now.getTime();
    const dismissed = (hoursAgo: number): Map<string, PromoUserState> =>
      new Map([
        [
          'trial_comeback',
          { promoKey: 'trial_comeback', creativeId: null, impressionsTotal: 1, impressionsDay: 0, day: null, seenDays: [], dismissedAt: new Date(now - hoursAgo * 3_600_000).toISOString(), tappedAt: null, convertedAt: null },
        ],
      ]);
    const hidden = HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_122, { ...ROUND, comebackOffer: SAVED, state: dismissed(47) });
    expect(keys(hidden)).not.toContain('trial_comeback');
    expect(keys(hidden)).toContain('pro_value');
    expect(hidden.compose.supersededTypes?.size ?? 0).toBe(0);
    const back = HomeFeedService.selectPromosFor(PROFILE, makeCtx(), CLIENT_122, { ...ROUND, comebackOffer: SAVED, state: dismissed(49) });
    expect(keys(back)).toContain('trial_comeback');
  });

  it('under a live campaign card the card is still served (the guardrails place it)', () => {
    const ctx = makeCtx(withCampaign());
    const r = HomeFeedService.selectPromosFor(PROFILE, ctx, CLIENT_122, { ...ROUND, comebackOffer: GENERIC });
    expect(feedIds(r, ctx).response.cards.map((c) => c.id)).toContain('promo:trial_comeback');
  });
});

// ---------------------------------------------------------------------------------------------
// The offer read
// ---------------------------------------------------------------------------------------------

const INFO: FeedRequestInfo = { platform: 'ios', appVersion: '1.2.2', appBuild: 130, clientTimezone: 'America/Los_Angeles', ipCountry: 'US' };
const ROUND_NOW = new Date('2026-10-22T16:00:00Z');
const HOUR = 3_600_000;
const endedHoursAgo = (h: number) => new Date(ROUND_NOW.getTime() - h * HOUR).toISOString();

function loaders(comebackOffer?: PromoLoaders['comebackOffer']): PromoLoaders {
  return {
    journeyFacts: async () => ROUND.facts!,
    promoState: async () => new Map(),
    liveProFeatures: async () => new Set(['food_ai_unlimited']),
    ...(comebackOffer ? { comebackOffer } : {}),
  };
}

describe('the offer read in the promo round', () => {
  beforeEach(() => {
    process.env.PROMOS_ENABLED = 'true';
    vi.mocked(createAdminSupabase).mockReset();
    vi.mocked(createAdminSupabase).mockReturnValue(new FakeSupabase({}) as never);
    resetRemoteConfigCache();
  });
  afterEach(() => {
    delete process.env.PROMOS_ENABLED;
    vi.restoreAllMocks();
  });

  const lapsed = { ...(PROFILE as object), trial_ends_at: endedHoursAgo(30), country_code: 'US' } as never;

  it('a feed request without conversion@1 runs no offer read', async () => {
    const spy = vi.fn(async () => SAVED);
    const round = await HomeFeedService.promoRound(lapsed, INFO, CLIENT_SHIPPED, ROUND_NOW, loaders(spy));
    expect(spy).not.toHaveBeenCalled();
    expect(round?.comebackOffer ?? null).toBeNull();
  });

  it('with conversion@1 and a trial that ended inside the open days plus the window, the read runs with the request values', async () => {
    const spy = vi.fn(async () => SAVED);
    const round = await HomeFeedService.promoRound(lapsed, INFO, CLIENT_122, ROUND_NOW, loaders(spy));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('u1', { platform: 'ios', appVersion: '1.2.2', country: 'US', now: ROUND_NOW });
    expect(round?.comebackOffer).toEqual(SAVED);
    // No edge country on the request: none, exactly as GET /api/mobile/offers resolves it.
    await HomeFeedService.promoRound(lapsed, { ...INFO, ipCountry: undefined }, CLIENT_122, ROUND_NOW, loaders(spy));
    expect(spy).toHaveBeenLastCalledWith('u1', expect.objectContaining({ country: null }));
  });

  it('no read for a profile that cannot have an offer: no trial, a running trial, a trial that ended too long ago', async () => {
    const spy = vi.fn(async () => SAVED);
    const profiles = [
      PROFILE,
      { ...(PROFILE as object), trial_ends_at: new Date(ROUND_NOW.getTime() + HOUR).toISOString() },
      // Defaults: 14 open days + 48 h window = 16 days.
      { ...(PROFILE as object), trial_ends_at: endedHoursAgo(16 * 24 + 1) },
    ];
    for (const profile of profiles) await HomeFeedService.promoRound(profile as never, INFO, CLIENT_122, ROUND_NOW, loaders(spy));
    expect(spy).not.toHaveBeenCalled();
    await HomeFeedService.promoRound({ ...(PROFILE as object), trial_ends_at: endedHoursAgo(16 * 24 - 1) } as never, INFO, CLIENT_122, ROUND_NOW, loaders(spy));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('comebackOfferReadWanted: also the accounts an admin can issue a test offer to', async () => {
    const request = { platform: 'ios' as const, appVersion: '1.2.2', country: 'US', now: ROUND_NOW };
    expect(await comebackOfferReadWanted({ id: 'u1' }, request)).toBe(false);
    expect(await comebackOfferReadWanted({ id: 'u1', trial_ends_at: 'not a date' }, request)).toBe(false);
    expect(await comebackOfferReadWanted({ id: 'u1', is_admin: true }, request)).toBe(true);
    expect(await comebackOfferReadWanted({ id: 'u1', email: 'someone@example.test' }, request)).toBe(false);
    expect(await comebackOfferReadWanted({ id: 'u1', trial_ends_at: endedHoursAgo(1) }, request)).toBe(true);
  });

  it('a loader that times out or throws leaves the feed unchanged', async () => {
    const baseline = await HomeFeedService.promoRound(lapsed, INFO, CLIENT_122, ROUND_NOW, loaders());
    const slow = vi.fn(() => new Promise<JourneyComebackOffer>((resolve) => setTimeout(() => resolve(SAVED), PROMO_LOADER_TIMEOUT_MS + 400)));
    const timedOut = await HomeFeedService.promoRound(lapsed, INFO, CLIENT_122, ROUND_NOW, loaders(slow));
    expect(slow).toHaveBeenCalledTimes(1);
    expect(timedOut?.comebackOffer).toBeNull();
    const failed = await HomeFeedService.promoRound(lapsed, INFO, CLIENT_122, ROUND_NOW, loaders(async () => Promise.reject(new Error('offers down'))));
    expect(failed?.comebackOffer).toBeNull();

    const feed = (round: PromoRoundData | null) => cardsOf(HomeFeedService.selectPromosFor(lapsed, makeCtx(), CLIENT_122, round));
    expect(feed(timedOut)).toBe(feed(baseline));
    expect(feed(failed)).toBe(feed(baseline));
    expect(feed(timedOut)).not.toContain('trial_comeback');
  }, 10_000);
});

describe('the whole feed (HomeFeedService.getFeed) and the request it is read from', () => {
  const context: ContextLoaders = {
    campaign: () => Promise.resolve({ present: false, slug: null, phase: null }),
    referralProgramEnabled: () => Promise.resolve(true),
    subscriptionsEnabled: () => Promise.resolve(true),
    activeCircleCount: () => Promise.resolve(1),
    checkedIn: () => Promise.resolve(true),
    waterTodayMl: () => Promise.resolve(0),
  };
  const lapsed = { id: 'u1', created_at: '2026-09-01T00:00:00Z', preferences: {}, subscription_tier: 'free', trial_ends_at: endedHoursAgo(30) } as never;
  const feed = (client: typeof CLIENT_122, promoLoaders: PromoLoaders) =>
    HomeFeedService.getFeed(lapsed, INFO, CARDS_122, { loaders: context, promoLoaders, promoClient: client, now: ROUND_NOW, record: false });

  beforeEach(() => {
    process.env.PROMOS_ENABLED = 'true';
    vi.mocked(createAdminSupabase).mockReset();
    vi.mocked(createAdminSupabase).mockReturnValue(new FakeSupabase({}) as never);
    resetRemoteConfigCache();
  });
  afterEach(() => {
    delete process.env.PROMOS_ENABLED;
    vi.restoreAllMocks();
  });

  it('a 1.2.2 request of a person with a live offer gets the card in the first four; the upsells are not beside it', async () => {
    const spy = vi.fn(() => Promise.resolve(SAVED));
    const response = await feed(CLIENT_122, loaders(spy));
    const ids = response.cards.map((c) => c.id);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(positionOf(ids, 'promo:trial_comeback')).toBeGreaterThanOrEqual(0);
    expect(positionOf(ids, 'promo:trial_comeback')).toBeLessThan(4);
    expect(ids).not.toContain('promo:pro_value');
    expect(ids).not.toContain('promo:fitzy_recommendations');
    expect(ids).not.toContain('pro_upsell');
  });

  it('a shipped app gets the same cards whether or not an offer exists, and no offer read is made for it', async () => {
    const spy = vi.fn(() => Promise.resolve(SAVED));
    const withOffer = await feed(CLIENT_SHIPPED, loaders(spy));
    const without = await feed(CLIENT_SHIPPED, loaders());
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(withOffer.cards)).toBe(JSON.stringify(without.cards));
    expect(JSON.stringify(withOffer.cards)).not.toContain('trial_comeback');
  });

  it('the edge country is read from the request only when it is a country code', () => {
    const request = (headers: Record<string, string>) => ({ headers: new Headers(headers) }) as never;
    expect(readRequestInfo(request({ 'x-app-platform': 'ios', 'x-vercel-ip-country': 'ca' })).ipCountry).toBe('CA');
    expect(readRequestInfo(request({ 'x-app-platform': 'ios' }))).not.toHaveProperty('ipCountry');
    expect(readRequestInfo(request({ 'x-app-platform': 'ios', 'x-vercel-ip-country': 'Canada' }))).not.toHaveProperty('ipCountry');
  });
});

describe('the default offer loader (the real offers service over a database)', () => {
  let db: OffersDb;
  const request = { platform: 'ios' as const, appVersion: '1.2.2', country: 'US', now: new Date(OFFER_NOW) };
  const facts = { planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Full Body A' };
  const use = (next: OffersDb) => {
    db = next;
    vi.mocked(createAdminSupabase).mockReset();
    vi.mocked(createAdminSupabase).mockReturnValue(db as never);
    resetRemoteConfigCache();
    return db;
  };
  const load = () => defaultPromoLoaders.comebackOffer!(OFFER_USER, request);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(OFFER_NOW));
    resetOffersLog();
    use(offersDb());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a ready offer is read with its hero and nothing is written', async () => {
    db.seed('conversion_offers', [offerRow({ variant: 'saved_plan', facts })]);
    db.clearLog();
    const offer = await load();
    expect(offer).toMatchObject({ status: 'ready', variant: 'saved_plan', hero: { kind: 'saved_plan', ...facts } });
    expect(offer).not.toHaveProperty('offeringId');
    expect(db.writes).toEqual([]);
    expect(trialComeback.audience(input(offer))).toBeNull();
  });

  it('no row: no offer, and the read does not create one', async () => {
    db.clearLog();
    expect(await load()).toBeNull();
    expect(db.writes).toEqual([]);
    expect(db.getRows('conversion_offers')).toHaveLength(0);
  });

  it('trial_comeback off: an unopened offer is not served, an open one is honoured', async () => {
    db.seed('conversion_offers', [offerRow({ variant: 'saved_plan', facts })]);
    setKey(db, 'trial_comeback', 'off');
    resetRemoteConfigCache();
    expect(await load()).toBeNull();
    expect(trialComeback.audience(input(await load()))).toBe('no_offer');

    use(offersDb());
    db.seed('conversion_offers', [openOfferRow({ variant: 'saved_plan', facts })]);
    setKey(db, 'trial_comeback', 'off');
    resetRemoteConfigCache();
    expect(await load()).toMatchObject({ status: 'open' });
  });

  it('the master switch off, a passed window, or a Pro member: no offer', async () => {
    db.seed('conversion_offers', [offerRow({ variant: 'saved_plan', facts })]);
    setKey(db, 'conversion_sprint_enabled', 'off');
    resetRemoteConfigCache();
    expect(await load()).toBeNull();

    use(offersDb());
    db.seed('conversion_offers', [openOfferRow({ expires_at: at(0, -1) }, 49)]);
    expect(await load()).toBeNull();

    use(offersDb(OFFERS_ON, { subscription_tier: 'premium', subscription_status: 'active', subscription_expires_at: at(30) }));
    db.seed('conversion_offers', [offerRow({ variant: 'saved_plan', facts })]);
    expect(await load()).toBeNull();
  });

  it('a platform hold is carried to the card rule, which hides the card on that platform', async () => {
    const row = offerRow({ variant: 'saved_plan', facts });
    db.seed('conversion_offers', [row]);
    db.seed('conversion_offer_events', [offerEventRow({ offer_id: row.id, event: 'unavailable', reason: 'offering_missing', platform: 'ios', created_at: at(0, -2) })]);
    const offer = await load();
    expect(offer).toMatchObject({ platformHold: true });
    expect(trialComeback.audience(input(offer))).toBe('platform_hold');
    // Another platform is not held.
    expect(await defaultPromoLoaders.comebackOffer!(OFFER_USER, { ...request, platform: 'android' })).not.toHaveProperty('platformHold');
  });
});

// ---------------------------------------------------------------------------------------------
// promo_user_state: a promo key without a promos row
// ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;

/** FakeSupabase with the foreign key promo_user_state.promo_key → promos.key enforced on upsert. */
class PromoFkDb extends FakeSupabase {
  upserts: string[][] = [];
  failRetry = false;

  constructor(known: string[]) {
    super({ promos: { uniqueKey: ['key'], rows: known.map((key) => ({ key })) }, promo_user_state: { uniqueKey: ['user_id', 'promo_key'] } });
  }

  override from(table: string) {
    const query = super.from(table);
    if (table !== 'promo_user_state') return query;
    const known = () => new Set(this.getRows('promos').map((r) => r.key));
    return new Proxy(query, {
      get: (target, prop) => {
        if (prop === 'upsert') {
          return (payload: Row | Row[], opts?: { onConflict?: string }) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            this.upserts.push(rows.map((r) => String(r.promo_key)));
            const orphan = rows.find((r) => !known().has(r.promo_key));
            if (orphan) {
              return Promise.resolve({
                data: null,
                error: {
                  code: '23503',
                  message: 'insert or update on table "promo_user_state" violates foreign key constraint "promo_user_state_promo_key_fkey"',
                  details: `Key (promo_key)=(${String(orphan.promo_key)}) is not present in table "promos".`,
                },
              });
            }
            if (this.failRetry && this.upserts.length > 1) return Promise.resolve({ data: null, error: { code: 'XX000', message: 'retry failed' } });
            return target.upsert(payload, opts);
          };
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }
}

describe('PromoService.recordFeedEvents: a promo key with no promos row (§4.9)', () => {
  const NOW = new Date('2026-12-26T18:00:00Z');
  const event = (key: string, kind: 'impression' | 'dismiss' = 'impression') => ({ card_id: `promo:${key}`, event: kind, promo_id: key, creative_id: `${key}_v1`, occurredAt: NOW.toISOString() });
  let db: PromoFkDb;
  const use = (known: string[]) => {
    db = new PromoFkDb(known);
    vi.mocked(createAdminSupabase).mockReset();
    vi.mocked(createAdminSupabase).mockReturnValue(db as never);
  };
  const stored = () => db.getRows('promo_user_state').map((r) => String(r.promo_key)).sort();

  afterEach(() => vi.restoreAllMocks());

  it('every key known: one upsert, as before', async () => {
    use(['first_meal', 'pro_value', 'trial_comeback']);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await PromoService.recordFeedEvents('u1', [event('first_meal'), event('trial_comeback', 'dismiss')], 'UTC', NOW)).toBe(2);
    expect(db.upserts).toHaveLength(1);
    expect(stored()).toEqual(['first_meal', 'trial_comeback']);
    expect(error).not.toHaveBeenCalled();
  });

  it('one unknown key: the batch is retried once without it, the other promos are recorded, and it is logged', async () => {
    use(['first_meal', 'pro_value']); // migration 153's seed rows are missing
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const n = await PromoService.recordFeedEvents('u1', [event('first_meal'), event('trial_comeback'), event('pro_value', 'dismiss')], 'UTC', NOW);
    expect(n).toBe(2);
    expect(db.upserts).toEqual([
      ['first_meal', 'trial_comeback', 'pro_value'],
      ['first_meal', 'pro_value'],
    ]);
    expect(stored()).toEqual(['first_meal', 'pro_value']);
    expect(db.getRows('promo_user_state').find((r) => r.promo_key === 'pro_value')?.dismissed_at).toBeTruthy();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain('trial_comeback');
  });

  it('only the unknown key in the batch: nothing to keep, no retry, no throw', async () => {
    use(['first_meal']);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await PromoService.recordFeedEvents('u1', [event('trial_comeback')], 'UTC', NOW)).toBe(0);
    expect(db.upserts).toHaveLength(1);
    expect(stored()).toEqual([]);
  });

  it('the retry is made once: when it fails too, the error is thrown', async () => {
    use(['first_meal']);
    db.failRetry = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(PromoService.recordFeedEvents('u1', [event('first_meal'), event('trial_comeback')], 'UTC', NOW)).rejects.toMatchObject({ message: 'retry failed' });
    expect(db.upserts).toHaveLength(2);
  });

  it('another database error is thrown as before, with no retry', async () => {
    use(['first_meal']);
    const original = db.from.bind(db);
    vi.spyOn(db, 'from').mockImplementation(((table: string) => {
      const query = original(table);
      if (table !== 'promo_user_state') return query;
      return new Proxy(query, {
        get: (target, prop) => {
          if (prop === 'upsert') return () => Promise.resolve({ data: null, error: { code: '57014', message: 'statement timeout' } });
          const value = (target as unknown as Record<string | symbol, unknown>)[prop];
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    }) as never);
    await expect(PromoService.recordFeedEvents('u1', [event('first_meal')], 'UTC', NOW)).rejects.toMatchObject({ code: '57014' });
  });
});

// ---------------------------------------------------------------------------------------------
// The trial recap card `promo:trial_recap` (§7.1)
// ---------------------------------------------------------------------------------------------

const RECAP: JourneyTrialRecap = { variant: 'active', dayNumber: 5, mealsLogged: 9, workoutsCompleted: 3, streakDays: 4 };
const RECAP_KICKSTART: JourneyTrialRecap = { variant: 'kickstart', dayNumber: 5, mealsLogged: 1, workoutsCompleted: 0 };
const RECAP_RENEWAL_OFF: JourneyTrialRecap = { variant: 'renewal_off', dayNumber: 5, mealsLogged: 0, workoutsCompleted: 0, endsOn: 'January 11' };
const CIRCLE_60 = 'The Early Morning Marathon Training Circle For Friends 2027!';

/** Wire props of the recap card; fails the test when the creative is not valid promo@1. */
function recapPropsFor(recap: JourneyTrialRecap) {
  const creatives = trialRecapCreatives(recap);
  expect(creatives, JSON.stringify(recap)).toHaveLength(1);
  const props = buildPromoProps('trial_recap', creatives[0], ALL);
  expect(props, creatives[0].id).not.toBeNull();
  const parsed = promoPropsSchema.safeParse(props);
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  return props!;
}

describe('trial_recap: the definition', () => {
  it('kind utility, score 978, 336 h after a dismissal, needs promo state, last of the 8 system promos', () => {
    expect(trialRecap).toMatchObject({ key: 'trial_recap', kind: 'utility', score: 978, requiresState: true });
    expect(trialRecap.caps).toEqual({ cooldownHoursAfterDismiss: 336 });
    expect(TRIAL_RECAP_DISMISS_COOLDOWN_HOURS).toBe(14 * 24);
    expect(TRIAL_RECAP_PROMO_KEY).toBe('trial_recap');
    expect(SYSTEM_PROMOS).toHaveLength(8);
    expect(SYSTEM_PROMOS[7]).toBe(trialRecap);
    // Above the comeback card and every evergreen promo, below the other two utility cards.
    expect(trialRecap.score).toBeGreaterThan(trialComeback.score);
  });

  it('one banner creative per variant, an icon key, no emoji, no countdown; the button opens the meal logger', () => {
    const expected = { active: ['TRIAL RECAP', 'Keep it going'], kickstart: ['PRO TRIAL', 'Log a meal'], renewal_off: ['TRIAL RECAP', 'Keep it going'] } as const;
    for (const recap of [RECAP, RECAP_KICKSTART, RECAP_RENEWAL_OFF]) {
      const [c, ...rest] = trialRecapCreatives(recap);
      expect(rest).toEqual([]);
      expect(c).toMatchObject({ id: `trial_recap_${recap.variant}`, layout: 'banner', eyebrow: expected[recap.variant][0], dismissible: true });
      expect(c.primary).toEqual({ label: expected[recap.variant][1], action: { type: 'open_screen', params: { screen: 'log_meal' }, fallback: [{ type: 'open_screen', params: { screen: 'food_log' } }] } });
      expect(c.emoji).toBeUndefined();
      expect(c.image).toBeUndefined();
      expect(c.secondary).toBeUndefined();
      expect(typeof c.icon).toBe('string');
      expect(JSON.stringify(c)).not.toMatch(/countdown|expires|deadline|paywall/i);
    }
    expect(trialRecapCreatives(null)).toEqual([]);
    expect(trialRecapCreatives(undefined)).toEqual([]);
    expect(trialRecapCreatives({ ...RECAP, dayNumber: 0 })).toEqual([]);
    // A trial that will not renew, nothing logged and no end date known: nothing true to say.
    expect(trialRecapCreatives({ ...RECAP_RENEWAL_OFF, endsOn: undefined })).toEqual([]);
  });
});

describe('trial_recap: copy on the wire (spec §7.1 table)', () => {
  it('active, kickstart and renewal_off as the table gives them', () => {
    expect(recapPropsFor(RECAP)).toMatchObject({
      promoId: 'trial_recap',
      creativeId: 'trial_recap_active',
      layout: 'banner',
      eyebrow: 'TRIAL RECAP',
      title: 'Your first 5 days of Pro',
      body: '9 meals logged · 3 workouts done · 4-day streak',
    });
    expect(recapPropsFor(RECAP).primary).toMatchObject({ label: 'Keep it going', action: { type: 'open_screen', params: { screen: 'log_meal' } } });
    expect(recapPropsFor(RECAP_KICKSTART)).toMatchObject({
      creativeId: 'trial_recap_kickstart',
      eyebrow: 'PRO TRIAL',
      title: 'Day 5 of your Pro trial',
      body: 'Snap one meal today. Calories and macros are counted for you.',
    });
    expect(recapPropsFor(RECAP_KICKSTART).primary).toMatchObject({ label: 'Log a meal', action: { type: 'open_screen', params: { screen: 'log_meal' } } });
    expect(recapPropsFor(RECAP_RENEWAL_OFF)).toMatchObject({ creativeId: 'trial_recap_renewal_off', title: 'Your first 5 days of Pro', body: 'Your trial is on until January 11.' });
    expect(recapPropsFor({ ...RECAP_RENEWAL_OFF, mealsLogged: 4, workoutsCompleted: 2 }).body).toBe('4 meals logged · 2 workouts done');
  });

  it('every variant passes promoPropsSchema with a 60-character Circle name', () => {
    expect(CIRCLE_60).toHaveLength(60);
    const rank = { position: 2, circleName: CIRCLE_60 };
    const active = recapPropsFor({ ...RECAP, rank });
    expect(active.body).toBe('9 meals logged · 3 workouts done · 4-day streak · Top 2 in The Early Morning Marath…');
    expect(recapPropsFor({ ...RECAP, rank: { position: 1, circleName: CIRCLE_60 } }).body).toBe('9 meals logged · 3 workouts done · 4-day streak · 1st in The Early Morning Marath…');
    expect(recapPropsFor({ ...RECAP_RENEWAL_OFF, mealsLogged: 4, rank }).body).toBe('4 meals logged · Top 2 in The Early Morning Marath…');
    // Kickstart shows no activity line, so no Circle name.
    expect(recapPropsFor({ ...RECAP_KICKSTART, rank }).body).not.toContain('Marath');
    // A name with markup or emoji, and counts of any size.
    const marked = recapPropsFor({ ...RECAP, rank: { position: 2, circleName: 'Run <b>](x)` \u{1F525}\nClub' } });
    expect(`${marked.title} ${marked.body}`).not.toMatch(/[<>[\]`\n]|\u{1F525}/u);
    for (const recap of [
      { ...RECAP, rank },
      RECAP_KICKSTART,
      RECAP_RENEWAL_OFF,
      { ...RECAP_RENEWAL_OFF, mealsLogged: 4, rank },
      { ...RECAP, dayNumber: 14, mealsLogged: 99_999, workoutsCompleted: 99_999, streakDays: 99_999, rank: { position: 99_999, circleName: CIRCLE_60 } },
    ]) {
      const p = recapPropsFor(recap);
      expect(p.title.length).toBeLessThanOrEqual(TEXT_LIMITS.title);
      expect((p.body ?? '').length).toBeLessThanOrEqual(TEXT_LIMITS.body);
      const text = [p.eyebrow, p.title, p.body, p.primary.label].join(' ');
      expect(text).not.toMatch(/[%$€£¥]|\d+[.,]\d{2}|percent|discount|half price|save \d|expires|hours? left|days? left|today only|last chance|limited|unlimited|squad/i);
      expect(p).not.toHaveProperty('countdown');
      expect(p).not.toHaveProperty('emoji');
    }
  });
});

describe('trial_recap: audience', () => {
  const recapInput = (recap: JourneyTrialRecap | null, client: boolean): PromoMatchInput => ({
    ctx: makeCtx({ isPro: true }),
    journey: journey({ conversion: { client, offer: null, recap } }),
    liveProFeatures: new Set(['food_ai_unlimited']),
  });

  it('a conversion@1 request with a recap; any promo@1 request when the recap was read under all_clients', () => {
    expect(trialRecap.audience(recapInput(RECAP, true))).toBeNull();
    expect(trialRecap.audience(recapInput({ ...RECAP, allClients: true }, false))).toBeNull();
    expect(trialRecap.audience(recapInput({ ...RECAP, allClients: true }, true))).toBeNull();
  });

  it('absent with no recap, and for a request without the token unless the reach says every client', () => {
    expect(trialRecap.audience(recapInput(null, true))).toBe('no_recap');
    expect(trialRecap.audience(recapInput(RECAP, false))).toBe('no_conversion_client');
    expect(trialRecap.audience(recapInput({ ...RECAP, allClients: false }, false))).toBe('no_conversion_client');
    // A journey built before this sprint has no conversion facts at all.
    expect(trialRecap.audience({ ctx: makeCtx(), journey: journey(), liveProFeatures: new Set() })).toBe('no_recap');
  });
});

/** A person in a 7-day store trial at the feed fixtures' "now" (2026-10-22 16:00Z). */
const trialProfile = (endsInHours: number, willRenew: boolean | null = true): Record<string, unknown> & { id: string } => {
  const ends = new Date(makeCtx().now.getTime() + endsInHours * 3_600_000);
  return {
    id: 'u1',
    email: 'person@example.test',
    created_at: '2026-09-01T00:00:00Z',
    preferences: {},
    timezone: 'America/Los_Angeles',
    subscription_tier: 'premium',
    subscription_status: 'trialing',
    subscription_platform: 'app_store',
    subscription_will_renew: willRenew,
    subscription_expires_at: ends.toISOString(),
    trial_started_at: new Date(ends.getTime() - 7 * 24 * 3_600_000).toISOString(),
    trial_ends_at: ends.toISOString(),
  };
};
/** The published lifecycle config with the store-trial state switched on (it ships switched off). */
const TRIAL_EXPIRING_ON = { ...DEFAULT_CONFIG, states: { ...DEFAULT_CONFIG.states, trial_expiring: { ...DEFAULT_CONFIG.states.trial_expiring, enabled: true } } };
/** The lifecycle round the feed would hold for this profile: a published config and the real state rule. */
const lifecycleFor = (profile: Record<string, unknown>, pub: Partial<LifecycleRound['pub']> = {}): LifecycleRound => {
  const config = pub.config ?? TRIAL_EXPIRING_ON;
  return {
    pub: { enabled: true, source: 'database', updatedAt: null, invalidStored: false, version: 'test', ...pub, config },
    input: {
      result: computeLifecycleState({ profile: profile as never, grants: [], hasPurchased: false, hadTrial: true }, makeCtx().now, config, {}),
      usage: null,
      firstName: null,
      timezone: 'America/Los_Angeles',
    },
  };
};
const PRO_CTX = () => makeCtx({ isPro: true });
const dismissedState = (promoKey: string, hoursAgo: number): Map<string, PromoUserState> =>
  new Map([
    [
      promoKey,
      { promoKey, creativeId: null, impressionsTotal: 1, impressionsDay: 0, day: null, seenDays: [], dismissedAt: new Date(makeCtx().now.getTime() - hoursAgo * 3_600_000).toISOString(), tappedAt: null, convertedAt: null },
    ],
  ]);

describe('trial_recap in the feed (HomeFeedService.selectPromosFor + composeFeed)', () => {
  const TRIALIST = trialProfile(60) as never;

  beforeEach(() => {
    process.env.PROMOS_ENABLED = 'true';
  });
  afterEach(() => {
    delete process.env.PROMOS_ENABLED;
  });

  it('a conversion@1 request of a trialist with a live recap gets the card at the top of the feed', () => {
    const ctx = PRO_CTX();
    const r = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...ROUND, trialRecap: RECAP });
    expect(keys(r)).toContain('trial_recap');
    expect(outcome(r, 'trial_recap')).toBe('selected');
    const { cards } = feedIds(r, ctx).response;
    const position = positionOf(cards.map((c) => c.id), 'promo:trial_recap');
    expect(position).toBeGreaterThanOrEqual(0);
    expect(position).toBeLessThan(2);
    const card = cards.find((c) => c.id === 'promo:trial_recap')!;
    expect(card.props).toMatchObject({ promoId: 'trial_recap', creativeId: 'trial_recap_active', layout: 'banner', title: 'Your first 5 days of Pro', body: '9 meals logged · 3 workouts done · 4-day streak' });
    expect(promoPropsSchema.safeParse(card.props).success).toBe(true);
    // Each variant is a card.
    for (const recap of [RECAP_KICKSTART, { ...RECAP, rank: { position: 1, circleName: CIRCLE_60 } }]) {
      const served = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...ROUND, trialRecap: recap });
      const props = feedIds(served, ctx).response.cards.find((c) => c.id === 'promo:trial_recap')?.props;
      expect(promoPropsSchema.safeParse(props).success, recap.variant).toBe(true);
    }
  });

  it('trial_recap = conversion_clients: a request without conversion@1 gets the feed it gets today, whatever the round holds', () => {
    const ctx = PRO_CTX();
    const base = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_SHIPPED, ROUND);
    const withRecap = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_SHIPPED, { ...ROUND, trialRecap: RECAP });
    expect(keys(withRecap)).not.toContain('trial_recap');
    expect(outcome(withRecap, 'trial_recap')).toBe('audience:no_recap');
    expect(keys(withRecap)).toEqual(keys(base));
    expect(cardsOf(withRecap, ctx)).toBe(cardsOf(base, ctx));
    expect(cardsOf(withRecap, ctx)).not.toContain('trial_recap');
  });

  it('trial_recap = all_clients: a recap read under that reach is also served to a promo@1 request without the token', () => {
    const ctx = PRO_CTX();
    const r = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_SHIPPED, { ...ROUND, trialRecap: { ...RECAP, allClients: true } });
    expect(keys(r)).toContain('trial_recap');
    const ids = feedIds(r, ctx).response.cards.map((c) => c.id);
    expect(positionOf(ids, 'promo:trial_recap')).toBeLessThan(2);
    expect(positionOf(ids, 'promo:trial_recap')).toBeGreaterThanOrEqual(0);
    // The flag never reaches the wire.
    expect(cardsOf(r, ctx)).not.toContain('allClients');
  });

  it('no recap in the round: the feed is the one without the card', () => {
    const ctx = PRO_CTX();
    const base = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, ROUND);
    const none = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...ROUND, trialRecap: null });
    expect(outcome(none, 'trial_recap')).toBe('audience:no_recap');
    expect(cardsOf(none, ctx)).toBe(cardsOf(base, ctx));
  });

  it('not served when the trial_expiring lifecycle promo is eligible, even while that card is snoozed', () => {
    const ctx = PRO_CTX();
    // Renewal off, 20 h left: the person is in trial_expiring.
    const expiring = trialProfile(20, false);
    const lifecycle = lifecycleFor(expiring);
    expect(lifecycle.input?.result.state).toBe('trial_expiring');
    const r = HomeFeedService.selectPromosFor(expiring as never, ctx, CLIENT_122, { ...ROUND, lifecycle, trialRecap: { ...RECAP_RENEWAL_OFF, mealsLogged: 4 } });
    expect(keys(r)).not.toContain('trial_recap');
    expect(outcome(r, 'trial_recap')).toBe('superseded_by_trial_expiring');
    expect(keys(r)).toContain('trial_expiring');
    const ids = feedIds(r, ctx).response.cards.map((c) => c.id);
    expect(ids).toContain('promo:trial_expiring');
    expect(ids).not.toContain('promo:trial_recap');

    // The lifecycle card was dismissed an hour ago: it is hidden, and the recap still does not take its place.
    const snoozed = HomeFeedService.selectPromosFor(expiring as never, ctx, CLIENT_122, {
      ...ROUND,
      lifecycle,
      trialRecap: { ...RECAP_RENEWAL_OFF, mealsLogged: 4 },
      state: dismissedState('trial_expiring', 1),
    });
    expect(keys(snoozed)).not.toContain('trial_expiring');
    expect(keys(snoozed)).not.toContain('trial_recap');
    expect(outcome(snoozed, 'trial_recap')).toBe('superseded_by_trial_expiring');
  });

  it('renewal_off gets the card while trial_expiring is not eligible: too early, prompts off, or the state off', () => {
    const ctx = PRO_CTX();
    const recap = RECAP_RENEWAL_OFF;
    // 60 h left: trial_expiring starts later.
    const early = trialProfile(60, false);
    expect(lifecycleFor(early).input?.result.state).toBeNull();
    const r = HomeFeedService.selectPromosFor(early as never, ctx, CLIENT_122, { ...ROUND, lifecycle: lifecycleFor(early), trialRecap: recap });
    expect(keys(r)).toContain('trial_recap');
    const card = feedIds(r, ctx).response.cards.find((c) => c.id === 'promo:trial_recap')!;
    expect(card.props).toMatchObject({ creativeId: 'trial_recap_renewal_off', title: 'Your first 5 days of Pro', body: 'Your trial is on until January 11.' });

    // In the state, but the prompts are switched off, or this state is (as it ships): the lifecycle
    // card cannot show, so the recap does.
    const expiring = trialProfile(20, false);
    const off = HomeFeedService.selectPromosFor(expiring as never, ctx, CLIENT_122, { ...ROUND, lifecycle: lifecycleFor(expiring, { enabled: false }), trialRecap: recap });
    expect(keys(off)).toContain('trial_recap');
    expect(keys(off)).not.toContain('trial_expiring');
    expect(DEFAULT_CONFIG.states.trial_expiring.enabled).toBe(false);
    const shipped = lifecycleFor(expiring, { config: DEFAULT_CONFIG });
    expect(shipped.input?.result.state).toBe('trial_expiring');
    const disabled = HomeFeedService.selectPromosFor(expiring as never, ctx, CLIENT_122, { ...ROUND, lifecycle: shipped, trialRecap: recap });
    expect(keys(disabled)).toContain('trial_recap');
    expect(keys(disabled)).not.toContain('trial_expiring');
  });

  it('renewal_off with the lifecycle state unknown: no card (unknown never shows it); a renewing trial does not need the lifecycle state', () => {
    const ctx = PRO_CTX();
    const unknown = HomeFeedService.selectPromosFor(trialProfile(60, false) as never, ctx, CLIENT_122, { ...ROUND, lifecycle: null, trialRecap: RECAP_RENEWAL_OFF });
    expect(keys(unknown)).not.toContain('trial_recap');
    expect(outcome(unknown, 'trial_recap')).toBe('lifecycle_unknown');
    for (const recap of [RECAP, RECAP_KICKSTART]) {
      const renewing = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...ROUND, lifecycle: null, trialRecap: recap });
      expect(keys(renewing), recap.variant).toContain('trial_recap');
    }
    // A renewing trial with the lifecycle round present: served too.
    expect(keys(HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...ROUND, lifecycle: lifecycleFor(trialProfile(60)), trialRecap: RECAP }))).toContain('trial_recap');
  });

  it('first_meal steps aside for the recap; for any other utility card the recap waits, and the feed keeps its other cards', () => {
    const ctx = PRO_CTX();
    // Nothing logged yet: the first-meal card is the utility card of the day.
    const noMeal = { ...ROUND, facts: { lastMeal: null, recentEntries: [] } };
    const base = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, noMeal);
    expect(keys(base)).toContain('first_meal');
    const r = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...noMeal, trialRecap: { ...RECAP_KICKSTART, mealsLogged: 0 } });
    // The kickstart recap asks for the same thing, so it takes that card's place.
    expect(keys(r)).toContain('trial_recap');
    expect(keys(r)).not.toContain('first_meal');
    expect(outcome(r, 'first_meal')).toBe('superseded_by_trial_recap');
    // Workouts but no meal: the recap of what was done shows too.
    const active = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...noMeal, trialRecap: RECAP });
    expect(keys(active)).toContain('trial_recap');
    expect(keys(active)).not.toContain('first_meal');

    const synced = { ...ROUND, healthSyncAway: { title: 'You hit your step goal', body: '10,000 steps yesterday.', kind: 'step_goal' } };
    const s = HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, { ...synced, trialRecap: RECAP });
    expect(keys(s)).toContain('synced_while_away');
    expect(outcome(s, 'trial_recap')).toBe('superseded_by_synced_while_away');
    expect(cardsOf(s, ctx)).toBe(cardsOf(HomeFeedService.selectPromosFor(TRIALIST, ctx, CLIENT_122, synced), ctx));
  });

  it('a dismissal hides the card for 336 h: the rest of the trial', () => {
    const hidden = HomeFeedService.selectPromosFor(TRIALIST, PRO_CTX(), CLIENT_122, { ...ROUND, trialRecap: RECAP, state: dismissedState('trial_recap', 335) });
    expect(keys(hidden)).not.toContain('trial_recap');
    const back = HomeFeedService.selectPromosFor(TRIALIST, PRO_CTX(), CLIENT_122, { ...ROUND, trialRecap: RECAP, state: dismissedState('trial_recap', 337) });
    expect(keys(back)).toContain('trial_recap');
  });

  it('trialRecapYieldsTo: the rule on its own', () => {
    const recapOnly = [{ promoKey: 'trial_recap', kind: 'utility' as const }];
    const expiring = lifecycleFor(trialProfile(20, false));
    const early = lifecycleFor(trialProfile(60, false));
    expect(trialRecapYieldsTo(RECAP_RENEWAL_OFF, expiring, recapOnly)).toBe('superseded_by_trial_expiring');
    expect(trialRecapYieldsTo(RECAP_RENEWAL_OFF, early, recapOnly)).toBeNull();
    expect(trialRecapYieldsTo(RECAP_RENEWAL_OFF, { ...expiring, pub: { ...expiring.pub, enabled: false } }, recapOnly)).toBeNull();
    expect(trialRecapYieldsTo(RECAP_RENEWAL_OFF, lifecycleFor(trialProfile(20, false), { config: DEFAULT_CONFIG }), recapOnly)).toBeNull();
    expect(trialRecapYieldsTo(RECAP_RENEWAL_OFF, { ...expiring, input: null }, recapOnly)).toBeNull();
    expect(trialRecapYieldsTo(RECAP_RENEWAL_OFF, null, recapOnly)).toBe('lifecycle_unknown');
    expect(trialRecapYieldsTo(RECAP, null, recapOnly)).toBeNull();
    expect(trialRecapYieldsTo(RECAP_KICKSTART, null, recapOnly)).toBeNull();
    expect(trialRecapYieldsTo(null, null, recapOnly)).toBeNull();
    // trial_expiring wins over the utility reason; a non-utility promo is no reason at all.
    expect(trialRecapYieldsTo(RECAP, expiring, [...recapOnly, { promoKey: 'first_meal', kind: 'utility' }])).toBe('superseded_by_trial_expiring');
    expect(trialRecapYieldsTo(RECAP, early, [...recapOnly, { promoKey: 'first_meal', kind: 'utility' }])).toBeNull();
    expect(trialRecapYieldsTo(RECAP, early, [...recapOnly, { promoKey: 'synced_while_away', kind: 'utility' }])).toBe('superseded_by_synced_while_away');
    expect(trialRecapYieldsTo(RECAP, early, [...recapOnly, { promoKey: 'pro_value', kind: 'promo' }])).toBeNull();
  });
});

describe('the recap read in the promo round', () => {
  let db: OffersDb;
  const NOW_DATE = new Date(RECAP_NOW);
  const RECAP_INFO: FeedRequestInfo = { platform: 'ios', appVersion: '1.2.2', appBuild: 130, clientTimezone: RECAP_ZONE, ipCountry: 'US' };
  const person = (over: Record<string, unknown> = {}) => trialist(over) as never;
  const recapLoaders = (trialRecapLoader?: PromoLoaders['trialRecap']): PromoLoaders => ({ ...loaders(), ...(trialRecapLoader ? { trialRecap: trialRecapLoader } : {}) });
  const COUNT_TABLES = ['food_log_entries', 'exercise_logs', 'engagement_streaks', 'fitcircle_members', 'fitcircles'];
  const set = (key: string, value: unknown) => {
    setKey(db, key, value);
    resetRemoteConfigCache();
  };

  beforeEach(() => {
    process.env.PROMOS_ENABLED = 'true';
    db = recapDb();
    seedRows(db, 'notification_preferences', [recapPreferences()]);
    vi.mocked(createAdminSupabase).mockReset();
    vi.mocked(createAdminSupabase).mockReturnValue(db as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.PROMOS_ENABLED;
    vi.restoreAllMocks();
  });

  it('a qualifying request runs the read once, with the trial, the reach and the request zone', async () => {
    const spy = vi.fn(async () => RECAP);
    const round = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, NOW_DATE, recapLoaders(spy));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(RECAP_USER, { allClients: false, startedAt: new Date(RECAP_STARTED), endsAt: new Date(RECAP_ENDS), willRenew: true, timezone: RECAP_ZONE, now: NOW_DATE });
    expect(round?.trialRecap).toEqual(RECAP);
    // The request zone is the one the day number is counted in.
    await HomeFeedService.promoRound(person(), { ...RECAP_INFO, clientTimezone: 'Asia/Kolkata' }, CLIENT_122, NOW_DATE, recapLoaders(spy));
    expect(spy).toHaveBeenLastCalledWith(RECAP_USER, expect.objectContaining({ timezone: 'Asia/Kolkata' }));
  });

  it('trial_recap = conversion_clients (the default): a request without conversion@1 runs no recap read at all', async () => {
    const spy = vi.fn(async () => RECAP);
    db.clearLog();
    const round = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_SHIPPED, NOW_DATE, recapLoaders(spy));
    expect(spy).not.toHaveBeenCalled();
    expect(round?.trialRecap ?? null).toBeNull();
    expect(db.reads).not.toContain('notification_preferences');
    for (const table of COUNT_TABLES) expect(db.reads).not.toContain(table);
    expect(db.writes).toEqual([]);
  });

  it('trial_recap = all_clients: the same request qualifies, and the recap says so', async () => {
    set('trial_recap', 'all_clients');
    const spy = vi.fn(async (_userId: string, plan: TrialRecapPlan) => ({ ...RECAP, ...(plan.allClients ? { allClients: true } : {}) }));
    const round = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_SHIPPED, NOW_DATE, recapLoaders(spy));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toMatchObject({ allClients: true });
    expect(round?.trialRecap).toMatchObject({ allClients: true });
    // And the card is served to that request.
    const r = HomeFeedService.selectPromosFor(person(), makeCtx({ isPro: true, now: NOW_DATE }), CLIENT_SHIPPED, round);
    expect(keys(r)).toContain('trial_recap');
  });

  it('trial_recap = off, or the master switch off: no read for anyone', async () => {
    const spy = vi.fn(async () => RECAP);
    for (const [key, value] of [['trial_recap', 'off'], ['conversion_sprint_enabled', 'off']] as const) {
      set(key, value);
      db.clearLog();
      for (const client of [CLIENT_122, CLIENT_SHIPPED]) {
        const round = await HomeFeedService.promoRound(person(), RECAP_INFO, client, NOW_DATE, recapLoaders(spy));
        expect(round?.trialRecap ?? null).toBeNull();
      }
      expect(db.reads).not.toContain('notification_preferences');
      set(key, key === 'trial_recap' ? 'conversion_clients' : 'on');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('a profile that cannot have a live recap reads nothing: not in a trial, a short trial, the trial over, days before the end', async () => {
    const spy = vi.fn(async () => RECAP);
    const cases: Array<[string, Record<string, unknown>, string?]> = [
      ['a paying member', { subscription_status: 'active' }],
      ['a free member', { subscription_status: null, subscription_tier: 'free', trial_started_at: null, trial_ends_at: null }],
      ['a 3-day trial', { trial_started_at: '2027-01-07T17:00:00.000Z', trial_ends_at: '2027-01-10T17:00:00.000Z' }],
      ['the trial is over', {}, '2027-01-11T18:00:00.000Z'],
      ['day 3 of the trial', {}, '2027-01-06T19:00:00.000Z'],
    ];
    for (const [label, over, at] of cases) {
      db.clearLog();
      const round = await HomeFeedService.promoRound(person(over), RECAP_INFO, CLIENT_122, new Date(at ?? RECAP_NOW), recapLoaders(spy));
      expect(round?.trialRecap ?? null, label).toBeNull();
      expect(db.reads, label).toEqual([]);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('before recapAt: the gate reads the person’s zone and stops; the counts are not read', async () => {
    const spy = vi.fn(async () => RECAP);
    db.clearLog();
    const early = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, new Date(Date.parse(RECAP_OPENS) - 60_000), recapLoaders(spy));
    expect(early?.trialRecap ?? null).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    for (const table of COUNT_TABLES) expect(db.reads).not.toContain(table);
    const onTime = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, new Date(RECAP_OPENS), recapLoaders(spy));
    expect(onTime?.trialRecap).toEqual(RECAP);
    expect(db.writes).toEqual([]);
  });

  it('a read that times out or fails, or a gate that fails, leaves the feed unchanged', async () => {
    const ctx = makeCtx({ isPro: true, now: NOW_DATE });
    const feed = (round: PromoRoundData | null) => cardsOf(HomeFeedService.selectPromosFor(person(), ctx, CLIENT_122, round), ctx);
    const baseline = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, NOW_DATE, recapLoaders());
    expect(baseline?.trialRecap ?? null).toBeNull();

    const slow = vi.fn(() => new Promise<JourneyTrialRecap>((resolve) => setTimeout(() => resolve(RECAP), PROMO_LOADER_TIMEOUT_MS + 400)));
    const timedOut = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, NOW_DATE, recapLoaders(slow));
    expect(slow).toHaveBeenCalledTimes(1);
    expect(timedOut?.trialRecap).toBeNull();
    const failed = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, NOW_DATE, recapLoaders(async () => Promise.reject(new Error('counts down'))));
    expect(failed?.trialRecap).toBeNull();
    const spy = vi.fn(async () => RECAP);
    db.failOnce('notification_preferences', 'select');
    const gateFailed = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, NOW_DATE, recapLoaders(spy));
    expect(gateFailed?.trialRecap).toBeNull();
    expect(spy).not.toHaveBeenCalled();

    for (const round of [timedOut, failed, gateFailed]) {
      expect(feed(round)).toBe(feed(baseline));
      expect(feed(round)).not.toContain('trial_recap');
    }
    // The same request with a working read does get the card.
    const ok = await HomeFeedService.promoRound(person(), RECAP_INFO, CLIENT_122, NOW_DATE, recapLoaders(spy));
    expect(feed(ok)).toContain('trial_recap');
  }, 10_000);

  it('trialRecapReadWanted: the plan for a live recap, null otherwise', async () => {
    const request = { platform: 'ios' as const, appVersion: '1.2.2', country: 'US', timezone: RECAP_ZONE, now: NOW_DATE, conversionClient: true };
    expect(await trialRecapReadWanted(trialist() as never, request)).toEqual({ allClients: false, startedAt: new Date(RECAP_STARTED), endsAt: new Date(RECAP_ENDS), willRenew: true, timezone: RECAP_ZONE, now: NOW_DATE });
    expect(await trialRecapReadWanted(trialist() as never, { ...request, conversionClient: false })).toBeNull();
    expect(await trialRecapReadWanted(trialist({ subscription_status: 'active' }) as never, request)).toBeNull();
    expect(await trialRecapReadWanted({ id: RECAP_USER }, request)).toBeNull();
    expect(await trialRecapReadWanted(trialist({ subscription_will_renew: false }) as never, request)).toMatchObject({ willRenew: false });
  });
});

describe('the whole feed with the default recap loader (the real recap service over a database)', () => {
  let db: OffersDb;
  const NOW_DATE = new Date(RECAP_NOW);
  const RECAP_INFO: FeedRequestInfo = { platform: 'ios', appVersion: '1.2.2', appBuild: 130, clientTimezone: RECAP_ZONE, ipCountry: 'US' };
  const context: ContextLoaders = {
    campaign: () => Promise.resolve({ present: false, slug: null, phase: null }),
    referralProgramEnabled: () => Promise.resolve(true),
    subscriptionsEnabled: () => Promise.resolve(true),
    activeCircleCount: () => Promise.resolve(1),
    checkedIn: () => Promise.resolve(true),
    waterTodayMl: () => Promise.resolve(0),
  };
  const realRecap: PromoLoaders = { ...loaders(), trialRecap: defaultPromoLoaders.trialRecap };
  const feed = (profile: Record<string, unknown>, client: typeof CLIENT_122, promoLoaders: PromoLoaders = realRecap, now: Date = NOW_DATE) =>
    HomeFeedService.getFeed(profile as never, RECAP_INFO, CARDS_122, { loaders: context, promoLoaders, promoClient: client, now, record: false });

  beforeEach(() => {
    process.env.PROMOS_ENABLED = 'true';
    vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
    resetWorkoutSessionColumnsProbe();
    db = recapDb();
    seedRows(db, 'notification_preferences', [recapPreferences()]);
    vi.mocked(createAdminSupabase).mockReset();
    vi.mocked(createAdminSupabase).mockReturnValue(db as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.PROMOS_ENABLED;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('a 1.2.2 trialist a day before the reminder gets the recap of what they really logged, and nothing is written', async () => {
    seedRows(db, 'food_log_entries', [recapMeal(), recapMeal(), recapMeal({ entry_status: 'draft' }), recapMeal({ deleted_at: RECAP_NOW })]);
    seedRows(db, 'exercise_logs', [recapWorkout(), recapWorkout({ status: 'in_progress' })]);
    db.clearLog();
    const response = await feed(trialist(), CLIENT_122);
    const card = response.cards.find((c) => c.id === 'promo:trial_recap');
    expect(card?.props).toMatchObject({ creativeId: 'trial_recap_active', title: 'Your first 5 days of Pro', body: '2 meals logged · 1 workout done' });
    expect(promoPropsSchema.safeParse(card?.props).success).toBe(true);
    expect(positionOf(response.cards.map((c) => c.id), 'promo:trial_recap')).toBeLessThan(2);
    expect(db.writes).toEqual([]);
  });

  it('someone who logged nothing gets the kickstart card; an hour before recapAt and after the trial there is none', async () => {
    const response = await feed(trialist(), CLIENT_122);
    expect(response.cards.find((c) => c.id === 'promo:trial_recap')?.props).toMatchObject({ creativeId: 'trial_recap_kickstart', title: 'Day 5 of your Pro trial' });
    const before = await feed(trialist(), CLIENT_122, realRecap, new Date(Date.parse(RECAP_OPENS) - 3_600_000));
    expect(JSON.stringify(before.cards)).not.toContain('trial_recap');
    const after = await feed(trialist({ subscription_status: 'expired', subscription_tier: 'free' }), CLIENT_122, realRecap, new Date('2027-01-11T18:00:00.000Z'));
    expect(JSON.stringify(after.cards)).not.toContain('trial_recap');
  });

  it('a shipped app gets the same cards whether or not a recap exists, and no recap read is made for it', async () => {
    seedRows(db, 'food_log_entries', [recapMeal(), recapMeal()]);
    const spy = vi.fn<NonNullable<PromoLoaders['trialRecap']>>(async () => RECAP);
    db.clearLog();
    const withRecap = await feed(trialist(), CLIENT_SHIPPED, { ...loaders(), trialRecap: spy });
    const without = await feed(trialist(), CLIENT_SHIPPED, loaders());
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(withRecap.cards)).toBe(JSON.stringify(without.cards));
    expect(JSON.stringify(withRecap.cards)).not.toContain('trial_recap');
    expect(db.reads).not.toContain('food_log_entries');
    expect(db.reads).not.toContain('notification_preferences');
  });

  it('the default loader returns counts and labels only', async () => {
    seedRows(db, 'food_log_entries', [recapMeal(), recapMeal()]);
    const plan: TrialRecapPlan = { allClients: false, startedAt: new Date(RECAP_STARTED), endsAt: new Date(RECAP_ENDS), willRenew: true, timezone: RECAP_ZONE, now: NOW_DATE };
    expect(await defaultPromoLoaders.trialRecap!(RECAP_USER, plan)).toEqual({ variant: 'active', dayNumber: 5, mealsLogged: 2, workoutsCompleted: 0 });
    expect(await defaultPromoLoaders.trialRecap!(RECAP_USER, { ...plan, willRenew: false, allClients: true })).toEqual({
      variant: 'renewal_off',
      dayNumber: 5,
      mealsLogged: 2,
      workoutsCompleted: 0,
      endsOn: 'January 11',
      allClients: true,
    });
    expect(db.writes).toEqual([]);
  });
});

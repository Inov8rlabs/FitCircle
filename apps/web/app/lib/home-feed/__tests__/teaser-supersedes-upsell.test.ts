/**
 * One upsell at a time (docs/WORKOUTS_SPEC.md §10.5, HOME_FEED_SPEC §3), by priority: Pro lifecycle promo
 * card > workouts_teaser > promo:fitzy_recommendations / promo:pro_value / pro_upsell. While the teaser is
 * in the feed the legacy pro_upsell card is suppressed (reason superseded_by_workouts_teaser, a rule `show`
 * restores it) and the promo@1 upsells are dropped; while a lifecycle card is in the feed the teaser is
 * suppressed (reason superseded_by_lifecycle). rewarded_offer (the user's own unlock) is never superseded;
 * the teaser stays a utility card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));
// A stand-in Pro lifecycle card (key trial_expiring) whenever the round carries an input: the real
// definitions need a full lifecycle config; only "a lifecycle card is selected" matters here.
vi.mock('@/lib/pro-lifecycle', async (importOriginal) => {
  const real: Record<string, unknown> = await importOriginal();
  const { SYSTEM_PROMOS } = await import('@/lib/promos');
  const base = SYSTEM_PROMOS.find((d) => d.key === 'pro_value');
  return { ...real, lifecyclePromoDefinitions: (input: unknown) => (input && base ? [{ ...base, key: 'trial_expiring' }] : []) };
});

import { HomeFeedService, type PromoRoundData } from '@/lib/services/home-feed-service';

import { ACTION_TYPES, parsePromoClient } from '../../promos';
import type { WorkoutsTeaserCardProps } from '../../workouts/types';
import { CARD_SUPERSEDES, LIFECYCLE_SUPERSEDED_CARD_TYPES, TEASER_SUPERSEDED_PROMO_KEYS, buildCandidates, parseClientCards } from '../candidates';
import { CATALOG } from '../catalog';
import { composeFeed } from '../compose';

import { IOS_CARDS, makeCtx, rule, types } from './helpers';

const TEASER: WorkoutsTeaserCardProps = {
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
const REWARDED = { offer: 'pro_pass' } as never;

const LEGACY_120 = parseClientCards(`${IOS_CARDS},rewarded_offer@1,workout_today@1,workouts_teaser@1`);
const PROMO_120 = parseClientCards(`${IOS_CARDS},promo@1,rewarded_offer@1,workout_today@1,workouts_teaser@1`);
const PRE_120 = parseClientCards(IOS_CARDS);

describe('pro_upsell yields to workouts_teaser (candidates)', () => {
  it('teaser eligible → pro_upsell suppressed with reason superseded_by_workouts_teaser', () => {
    const set = buildCandidates(makeCtx({ workoutsTeaser: TEASER }), LEGACY_120);
    expect(set.eligible.map((c) => c.type)).toContain('workouts_teaser');
    expect(set.eligible.map((c) => c.type)).not.toContain('pro_upsell');
    expect(set.suppressed.map((c) => c.type)).toContain('pro_upsell');
    expect(set.reasons?.pro_upsell).toBe('superseded_by_workouts_teaser');
  });

  it('no teaser (Pro / switched off / dismissed / not declared) → pro_upsell as before', () => {
    expect(buildCandidates(makeCtx({ workoutsTeaser: null }), LEGACY_120).eligible.map((c) => c.type)).toContain('pro_upsell');
    // A pre-1.2.0 client never gets the teaser, so its pro_upsell is untouched even with teaser props in the context.
    const old = buildCandidates(makeCtx({ workoutsTeaser: TEASER }), PRE_120);
    expect(old.eligible.map((c) => c.type)).toContain('pro_upsell');
    expect(old.reasons?.pro_upsell).toBeUndefined();
  });

  it('no context (kill switch) → nothing superseded', () => {
    expect(buildCandidates(null, LEGACY_120).eligible.map((c) => c.type)).toContain('pro_upsell');
  });

  it('a hint or a promo replacement keeps its own reason (they win over the supersede)', () => {
    expect(buildCandidates(makeCtx({ workoutsTeaser: TEASER, subscriptionsEnabled: false }), LEGACY_120).reasons?.pro_upsell).toBe('subscriptions_off');
    expect(buildCandidates(makeCtx({ workoutsTeaser: TEASER }), PROMO_120, { replaced: new Set(['pro_upsell']) }).reasons?.pro_upsell).toBe('replaced');
  });

  it('rewarded_offer is never superseded; the teaser stays utility kind', () => {
    const set = buildCandidates(makeCtx({ workoutsTeaser: TEASER, rewardedOffer: REWARDED }), LEGACY_120);
    expect(set.eligible.map((c) => c.type)).toEqual(expect.arrayContaining(['rewarded_offer', 'workouts_teaser']));
    expect(CARD_SUPERSEDES).toEqual([{ winner: 'workouts_teaser', losers: ['pro_upsell'] }]);
    expect(CATALOG.workouts_teaser.kind).toBe('utility');
  });

  it('composed feed: teaser in, pro_upsell out, the reason in the trace', () => {
    const { response, trace } = composeFeed({ support: LEGACY_120, ctx: makeCtx({ workoutsTeaser: TEASER }) });
    expect(types(response.cards)).toContain('workouts_teaser');
    expect(types(response.cards)).not.toContain('pro_upsell');
    expect(trace.suppressed).toContain('pro_upsell');
    expect(trace.suppressedReasons.pro_upsell).toBe('superseded_by_workouts_teaser');
  });

  it('a rule `show pro_upsell` restores it next to the teaser', () => {
    const show = rule({ key: 'both', actions: [{ op: 'show', card: 'pro_upsell' }] });
    const { response } = composeFeed({ support: LEGACY_120, ctx: makeCtx({ workoutsTeaser: TEASER }), rules: [show] });
    expect(types(response.cards)).toEqual(expect.arrayContaining(['workouts_teaser', 'pro_upsell']));
  });

  it('a rule hiding the teaser does not bring pro_upsell back on its own (decided before rules)', () => {
    const hide = rule({ key: 'no_teaser', actions: [{ op: 'hide', card: 'workouts_teaser' }] });
    const { response } = composeFeed({ support: LEGACY_120, ctx: makeCtx({ workoutsTeaser: TEASER }), rules: [hide] });
    expect(types(response.cards)).not.toContain('workouts_teaser');
    expect(types(response.cards)).not.toContain('pro_upsell');
  });
});

describe('promo@1 upsells and the lifecycle card (HomeFeedService.selectPromosFor)', () => {
  const CLIENT = parsePromoClient({ cardsSupportPromo: true, actions: ACTION_TYPES.map((t) => `${t}@1`).join(','), promoLayouts: 'hero,banner,compact' });
  const profile = { id: 'u1', created_at: '2026-09-01T00:00:00Z', preferences: {} } as never;
  /** Onboarded with a goal + a ready plan preview → promo:fitzy_recommendations is a candidate. */
  const fitzyProfile = { ...(profile as object), onboarding_completed: true, goals: ['lose_weight'] } as never;
  const data: PromoRoundData = {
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
  const withLifecycle: PromoRoundData = { ...data, lifecycle: { pub: { enabled: true, config: {} }, input: {} } as never };
  const keys = (r: ReturnType<typeof HomeFeedService.selectPromosFor>) => r.compose.promos?.map((c) => c.promoKey) ?? [];
  const outcome = (r: ReturnType<typeof HomeFeedService.selectPromosFor>, key: string) => r.trace?.find((t) => t.key === key)?.outcome;

  beforeEach(() => {
    process.env.PROMOS_ENABLED = 'true';
  });
  afterEach(() => {
    delete process.env.PROMOS_ENABLED;
  });

  it('the priority sets', () => {
    expect([...TEASER_SUPERSEDED_PROMO_KEYS].sort()).toEqual(['fitzy_recommendations', 'pro_value']);
    expect(LIFECYCLE_SUPERSEDED_CARD_TYPES).toEqual(['workouts_teaser']);
  });

  it('without the teaser pro_value is selected (and replaces pro_upsell)', () => {
    const r = HomeFeedService.selectPromosFor(profile, makeCtx({ workoutsTeaser: null }), CLIENT, data);
    expect(keys(r)).toContain('pro_value');
    expect(r.compose.replacedTypes?.has('pro_upsell')).toBe(true);
    expect(r.compose.supersededTypes?.size ?? 0).toBe(0);
  });

  it('with the teaser pro_value steps aside (trace outcome superseded_by_workouts_teaser); other promos stay', () => {
    const r = HomeFeedService.selectPromosFor(profile, makeCtx({ workoutsTeaser: TEASER }), CLIENT, data);
    expect(keys(r)).not.toContain('pro_value');
    expect(outcome(r, 'pro_value')).toBe('superseded_by_workouts_teaser');
    const ctx = makeCtx({ workoutsTeaser: TEASER, rewardedOffer: REWARDED });
    const feed = composeFeed({ support: PROMO_120, ctx, ...HomeFeedService.selectPromosFor(profile, ctx, CLIENT, data).compose });
    const ids = feed.response.cards.map((c) => c.id);
    expect(ids).toContain('workouts_teaser');
    expect(ids).toContain('rewarded_offer');
    expect(ids).not.toContain('pro_upsell');
    expect(ids).not.toContain('promo:pro_value');
  });

  it('teaser > fitzy_recommendations: the Fitzy trial teaser steps aside too, and the trace names the teaser as the winner', () => {
    const ready = { ...data, fitzyPlanReady: true };
    const without = HomeFeedService.selectPromosFor(fitzyProfile, makeCtx({ workoutsTeaser: null }), CLIENT, ready);
    expect(keys(without)).toContain('fitzy_recommendations');
    expect(outcome(without, 'pro_value')).toBe('superseded_by_fitzy_recommendations');
    const r = HomeFeedService.selectPromosFor(fitzyProfile, makeCtx({ workoutsTeaser: TEASER }), CLIENT, ready);
    expect(keys(r)).not.toContain('fitzy_recommendations');
    expect(keys(r)).not.toContain('pro_value');
    expect(outcome(r, 'fitzy_recommendations')).toBe('superseded_by_workouts_teaser');
    expect(outcome(r, 'pro_value')).toBe('superseded_by_workouts_teaser');
  });

  it('lifecycle > teaser: a lifecycle card makes the teaser step aside (superseded_by_lifecycle); the evergreen upsells go as before', () => {
    const ready = { ...withLifecycle, fitzyPlanReady: true };
    const ctx = makeCtx({ workoutsTeaser: TEASER, rewardedOffer: REWARDED });
    const r = HomeFeedService.selectPromosFor(fitzyProfile, ctx, CLIENT, ready);
    expect(keys(r)).toContain('trial_expiring');
    expect(keys(r)).not.toContain('pro_value');
    expect(keys(r)).not.toContain('fitzy_recommendations');
    // The lifecycle card, not the (suppressed) teaser, is what outranked them.
    expect(outcome(r, 'fitzy_recommendations')).toBe('superseded_by_pro_lifecycle');
    expect(r.compose.supersededTypes?.get('workouts_teaser')).toBe('superseded_by_lifecycle');
    const { response, trace } = composeFeed({ support: PROMO_120, ctx, ...r.compose });
    const ids = response.cards.map((c) => c.id);
    expect(ids).toContain('promo:trial_expiring');
    expect(ids).toContain('rewarded_offer');
    expect(ids).not.toContain('workouts_teaser');
    expect(ids).not.toContain('pro_upsell');
    expect(trace.suppressedReasons.workouts_teaser).toBe('superseded_by_lifecycle');
    // pro_upsell: replaced (lifecycle / pro_value), not "superseded by the teaser" — the teaser is out.
    expect(trace.suppressedReasons.pro_upsell).toBe('replaced');
  });

  it('a rule `show workouts_teaser` restores the teaser under a lifecycle card', () => {
    const ctx = makeCtx({ workoutsTeaser: TEASER });
    const r = HomeFeedService.selectPromosFor(profile, ctx, CLIENT, withLifecycle);
    const show = rule({ key: 'teaser_too', actions: [{ op: 'show', card: 'workouts_teaser' }] });
    const ids = composeFeed({ support: PROMO_120, ctx, rules: [show], ...r.compose }).response.cards.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(['promo:trial_expiring', 'workouts_teaser']));
  });

  it('superseded types never apply without a context (kill switch)', () => {
    const set = buildCandidates(null, PROMO_120, { superseded: new Map([['workouts_teaser', 'superseded_by_lifecycle']]) });
    expect(set.reasons?.workouts_teaser).toBe('no_context');
    expect(buildCandidates(null, PROMO_120, { superseded: new Map([['pro_upsell', 'superseded_by_lifecycle']]) }).eligible.map((c) => c.type)).toContain('pro_upsell');
  });
});

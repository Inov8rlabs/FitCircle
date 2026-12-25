/**
 * ConversionOfferService over a database (docs/CONVERSION_SPRINT_SPEC.md §4.1 to §4.3, §4.9):
 * who gets a row, the lifecycle, the soft and hard stops, the platform hold, and the helpers the
 * cron, the admin routes and web checkout call.
 *
 * Real: the service, its rules, ConversionFlags, the remote-config resolver, the pricing team's
 * resolvePaywallPricing and the comeback-state leaf it reads for the lockout. Fake: the database
 * (./fake-db.ts) and, for the web cases, the Stripe client. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REVIEW_EMAILS, TEST_LAB_DOMAINS } from '@/lib/ads/test-users';
import { fakeStripe, stubPriceEnv, type FakeStripe } from '@/lib/billing/__tests__/fixtures';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
import { inComebackLockout, resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { isTieredPrimaryOffering } from '@/lib/paywall/exit-save';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { REWARDED_PASS_PRODUCT } from '@/lib/rewards/types';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { ConversionOfferService, resetOffersLog } from '../service';
import type { OfferRequestContext, OfferRow } from '../types';

import {
  EXIT_OFFERING,
  LEGACY_OFFERING,
  NOW,
  OFFERS_ON,
  OTHER_USER,
  type OffersDb,
  PRICING_ON,
  PRIMARY_OFFERING,
  TRIAL_ENDED,
  TRIAL_STARTED,
  USER,
  at,
  eventsOf,
  offerEventRow,
  offerRow,
  offersDb,
  offersOf,
  openOfferRow,
  profileRow,
  rc,
  rcRule,
  setConfig,
  setKey,
  storeEvent,
  trialStartEvent,
} from './fake-db';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const IOS: OfferRequestContext = { platform: 'ios', appVersion: '1.2.2', country: 'US' };
const ANDROID: OfferRequestContext = { platform: 'android', appVersion: '1.2.2', country: 'US' };
const WEB: OfferRequestContext = { platform: 'web', appVersion: null, country: 'US' };

let db: OffersDb;
let stripe: FakeStripe;

/** Points the service at `next` and drops the remote-config copy of the previous database. */
function withDb(next: OffersDb): OffersDb {
  db = next;
  vi.mocked(createAdminSupabase).mockReturnValue(db as never);
  resetRemoteConfigCache();
  return db;
}
/** Changes one admin default and makes the next read see it. */
function config(key: string, value: unknown): void {
  setKey(db, key, value);
  resetRemoteConfigCache();
}
/** Moves the clock. Remote config is re-read so each moment is judged afresh. */
function clock(iso: string): void {
  vi.setSystemTime(new Date(iso));
  resetRemoteConfigCache();
  resetWebPriceCache();
}

const list = (ctx: OfferRequestContext = IOS, peek = false) => ConversionOfferService.list(USER, { ...ctx, peek });
const offers = async (ctx: OfferRequestContext = IOS, peek = false) => (await list(ctx, peek)).offers;
const evaluate = (ctx: OfferRequestContext = IOS) => ConversionOfferService.evaluate(USER, ctx);
const reasonOf = async (ctx: OfferRequestContext = IOS) => {
  const result = await evaluate(ctx);
  return result.eligible ? 'eligible' : result.reason;
};
const refusal = async (call: Promise<unknown>) => {
  try {
    await call;
  } catch (error: unknown) {
    const e = error as { name?: string; code?: string; status?: number };
    return e.name === 'OfferError' ? `${e.status} ${e.code}` : `threw ${String((error as Error).message)}`;
  }
  return 'ok';
};
const stored = (id?: string) => offersOf(db).find((r) => !id || r.id === id) as unknown as OfferRow;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
  vi.stubEnv('MEAL_DRAFTS_ENABLED', 'true');
  stubPriceEnv();
  stripe = fakeStripe();
  setStripeClientForTest(stripe.client);
  resetWebPriceCache();
  resetComebackStateLog();
  resetOffersLog();
  vi.mocked(createAdminSupabase).mockReset();
  withDb(offersDb());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setStripeClientForTest(null);
  resetWebPriceCache();
  resetRemoteConfigCache();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------
// §4.1 Who gets an offer
// ---------------------------------------------------------------------------------------------

describe('rule 1: the switches', () => {
  it('a lapsed trialist with everything on gets one ready offer, created by the fetch', async () => {
    const [offer] = await offers();
    expect(offer).toMatchObject({ kind: 'trial_comeback', status: 'ready', variant: 'generic', offeringId: EXIT_OFFERING, compareOfferingId: PRIMARY_OFFERING, windowHours: 48 });
    expect(offer).toMatchObject({ openBy: at(11), openedAt: null, expiresAt: null, deadlineCopy: false, autoPresent: true });
    expect(offersOf(db)).toHaveLength(1);
    expect(stored()).toMatchObject({ user_id: USER, kind: 'trial_comeback', anchor_at: TRIAL_ENDED, status: 'ready', created_via: 'fetch', open_by: at(11), window_hours: 48, facts: {} });
    expect((await list()).serverNow).toBe(NOW);
  });

  it.each([
    ['the master off', [...PRICING_ON, rc('trial_comeback', 'on'), rc('conversion_sprint_enabled', 'off')], 'master_off'],
    ['trial_comeback off (the default)', PRICING_ON, 'comeback_off'],
    ['the pricing discount switch off', [rc('paywall_offering_id', PRIMARY_OFFERING), rc('paywall_exit_save_offering_id', EXIT_OFFERING), rc('trial_comeback', 'on')], 'discount_off'],
    ['no exit-save offering', [rc('paywall_offering_id', PRIMARY_OFFERING), rc('paywall_exit_save_enabled', 'on'), rc('trial_comeback', 'on')], 'discount_off'],
    ['the primary offering left at default', [rc('paywall_exit_save_enabled', 'on'), rc('paywall_exit_save_offering_id', EXIT_OFFERING), rc('trial_comeback', 'on')], 'no_tiered_primary'],
    ['a legacy primary offering', [rc('paywall_offering_id', LEGACY_OFFERING), rc('paywall_exit_save_enabled', 'on'), rc('paywall_exit_save_offering_id', EXIT_OFFERING), rc('trial_comeback', 'on')], 'no_tiered_primary'],
    // With the Wave 0 master off the resolver serves no primary offering, so there is nothing to compare against.
    ['the Wave 0 master off', [...OFFERS_ON, rc('wave0_q5_enabled', 'off')], 'no_tiered_primary'],
  ])('no offer and no row with %s', async (_name, rows, reason) => {
    withDb(offersDb(rows));
    expect(await reasonOf()).toBe(reason);
    expect(await offers()).toEqual([]);
    expect(offersOf(db)).toHaveLength(0);
    expect(db.writesTo('conversion_offers')).toEqual([]);
  });

  it('there is no bypass of the pricing discount switch: an existing offer is not served either', async () => {
    for (const row of [offerRow(), openOfferRow(), openOfferRow({ deadline_shown_at: at(0, -1) })]) {
      withDb(offersDb([rc('paywall_offering_id', PRIMARY_OFFERING), rc('paywall_exit_save_offering_id', EXIT_OFFERING), rc('trial_comeback', 'on')]));
      db.seed('conversion_offers', [row]);
      expect(await offers(), String(row.status)).toEqual([]);
      for (const ctx of [IOS, ANDROID, WEB]) expect(await offers(ctx)).toEqual([]);
    }
  });

  it('every served offer names a tiered primary offering to compare against', async () => {
    for (const ctx of [IOS, ANDROID, WEB]) {
      withDb(offersDb());
      const [offer] = await offers(ctx);
      expect(offer.compareOfferingId, String(ctx.platform)).toBeTruthy();
      expect(isTieredPrimaryOffering(offer.compareOfferingId)).toBe(true);
      expect(offer.offeringId).toBe(EXIT_OFFERING);
    }
  });

  it('the values of the calling request decide: an offer the cron created is not served where rule 1 fails', async () => {
    setConfig(db, OFFERS_ON, [rcRule('paywall_exit_save_enabled', { platforms: ['android'] }, 'off')]);
    resetRemoteConfigCache();
    db.seed('conversion_offers', [offerRow({ created_via: 'cron' })]);
    expect(await offers(ANDROID)).toEqual([]);
    expect(await offers(IOS)).toHaveLength(1);
    expect(await refusal(ConversionOfferService.open(USER, stored().id, { surface: 'card' }, ANDROID))).toBe('403 OFFER_UNAVAILABLE');
  });
});

describe('rule 1 on the web: the conditions W6', () => {
  it('serves the offer when the live Stripe prices allow the comparison', async () => {
    const [offer] = await offers(WEB);
    expect(offer).toMatchObject({ status: 'ready', compareOfferingId: PRIMARY_OFFERING });
  });

  it('no offer with a launch coupon, without the exit-save Price, or when it is not cheaper', async () => {
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test');
    expect(await reasonOf(WEB)).toBe('web_offer_unavailable');
    expect(await offers(WEB)).toEqual([]);
    vi.stubEnv('STRIPE_COUPON_LAUNCH', '');

    stubPriceEnv(['monthly', 'annual', 'lifetime']);
    resetWebPriceCache();
    expect(await reasonOf(WEB)).toBe('web_offer_unavailable');

    stubPriceEnv();
    stripe.prices.price_test_annual_save = { ...(stripe.prices.price_test_annual_save as Record<string, unknown>), unit_amount: 3999 };
    resetWebPriceCache();
    expect(await reasonOf(WEB)).toBe('web_offer_unavailable');
    expect(offersOf(db)).toHaveLength(0);
    // The apps are not judged by the web's prices.
    expect(await reasonOf(IOS)).toBe('eligible');
  });

  it('an existing offer is not served on the web while W6 fails, and its claim is refused', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test');
    expect(await offers(WEB)).toEqual([]);
    expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'web' }, WEB))).toBe('403 OFFER_UNAVAILABLE');
    expect(await offers(IOS)).toHaveLength(1);
  });
});

describe('rules 2 and 3: a lapsed trialist who is not Pro now', () => {
  it.each([
    ['never had a trial', { trial_started_at: null, trial_ends_at: null }, 'no_trial'],
    ['is still in the trial', { trial_ends_at: at(2) }, 'trial_running'],
    ['converted the trial', { trial_converted_at: at(-3) }, 'trial_converted'],
    ['lapsed longer ago than the open days', { trial_ends_at: at(-15) }, 'outside_open_days'],
    ['is a subscriber now', { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_expires_at: at(300) }, 'pro_now'],
    ['holds complimentary Pro', { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'complimentary', subscription_expires_at: null }, 'pro_now'],
  ])('nothing for a person who %s', async (_name, profile, reason) => {
    withDb(offersDb(OFFERS_ON, profile));
    expect(await reasonOf()).toBe(reason);
    expect(await offers()).toEqual([]);
    expect(offersOf(db)).toHaveLength(0);
  });

  it('a store purchase since the trial ended disqualifies; a grant or a plan change does not', async () => {
    db.seed('subscription_events', [trialStartEvent(), storeEvent({ type: 'RENEWAL', store: 'PLAY_STORE', event_timestamp: at(-1) })]);
    expect(await reasonOf()).toBe('purchased_since');
    expect(await offers()).toEqual([]);

    withDb(offersDb());
    db.seed('subscription_events', [
      trialStartEvent(),
      storeEvent({ store: 'PROMOTIONAL', event_timestamp: at(-1) }),
      storeEvent({ type: 'PRODUCT_CHANGE', event_timestamp: at(-1) }),
      storeEvent({ type: 'EXPIRATION', event_timestamp: at(-3) }),
    ]);
    expect(await reasonOf()).toBe('eligible');
  });

  describe('a trial that ended because its first charge failed', () => {
    const billingIssue = (over: Parameters<typeof storeEvent>[0] = {}) => storeEvent({ type: 'BILLING_ISSUE', event_timestamp: at(-3, 1), ...over });
    const billingExpiry = (over: Parameters<typeof storeEvent>[0] = {}) =>
      storeEvent({ type: 'EXPIRATION', event_timestamp: at(-3, 2), ...over, raw: { expiration_reason: 'BILLING_ERROR' } });

    it.each(['APP_STORE', 'PLAY_STORE', 'STRIPE'])('%s may still collect the payment: no offer, no row', async (store) => {
      db.seed('subscription_events', [trialStartEvent({ store }), billingIssue({ store }), billingExpiry({ store })]);
      expect(await reasonOf()).toBe('billing_retry');
      expect(await offers()).toEqual([]);
      expect(offersOf(db)).toHaveLength(0);
    });

    it('a person who ended the trial themselves is eligible, also after a failed charge', async () => {
      const cancelled = (hours: number) => storeEvent({ type: 'CANCELLATION', event_timestamp: at(-3, hours), raw: { cancel_reason: 'UNSUBSCRIBE' } });
      db.seed('subscription_events', [trialStartEvent(), cancelled(-20), storeEvent({ type: 'EXPIRATION', event_timestamp: at(-3, 1), raw: { expiration_reason: 'UNSUBSCRIBE' } })]);
      expect(await reasonOf()).toBe('eligible');
      withDb(offersDb());
      db.seed('subscription_events', [trialStartEvent(), billingIssue(), cancelled(3)]);
      expect(await reasonOf()).toBe('eligible');
    });

    it('the event arrives late: a ready offer is withheld, an open one is honoured', async () => {
      db.seed('subscription_events', [trialStartEvent()]);
      const [offer] = await offers();
      expect(offer.status).toBe('ready');
      db.seed('subscription_events', [billingIssue()]);
      expect(await offers()).toEqual([]);

      withDb(offersDb());
      db.seed('subscription_events', [trialStartEvent()]);
      db.seed('conversion_offers', [openOfferRow()]);
      db.seed('subscription_events', [billingIssue()]);
      expect(await offers()).toHaveLength(1);
    });
  });

  it('a rewarded pass after the trial: nothing while it runs, the offer once it has ended', async () => {
    withDb(offersDb(OFFERS_ON, { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: REWARDED_PASS_PRODUCT, subscription_expires_at: at(0, 5) }));
    db.seed('subscription_events', [trialStartEvent(), storeEvent({ store: 'PROMOTIONAL', event_timestamp: at(0, -19) })]);
    expect(await reasonOf()).toBe('pro_now');
    expect(await offers()).toEqual([]);
    expect(offersOf(db)).toHaveLength(0);

    // The pass has ended. The profile still says premium until the hourly sweep; the person is free.
    clock(at(0, 6));
    expect(await reasonOf()).toBe('eligible');
    expect(await offers()).toHaveLength(1);
    expect(stored()).toMatchObject({ anchor_at: TRIAL_ENDED, status: 'ready' });
  });
});

describe('rule 4: the prior price', () => {
  it('any (the default): every lapsed trialist who meets the other rules, whatever the trial was sold under', async () => {
    for (const events of [[], [trialStartEvent({ offering: LEGACY_OFFERING })], [trialStartEvent({ store: 'PLAY_STORE', offering: null })], [trialStartEvent({ store: 'STRIPE', offering: null })]]) {
      withDb(offersDb());
      db.seed('subscription_events', events);
      expect(await reasonOf()).toBe('eligible');
      expect(await offers()).toHaveLength(1);
    }
  });

  it('current_ladder: a legacy-priced or unknown trial is excluded with unknown_trial_price', async () => {
    for (const events of [[], [trialStartEvent({ offering: LEGACY_OFFERING })], [trialStartEvent({ store: 'PLAY_STORE', offering: null })], [trialStartEvent({ store: 'PLAY_STORE', offering: 'some_other_offering' })]]) {
      withDb(offersDb([...OFFERS_ON, rc('trial_comeback_prior_price', 'current_ladder')]));
      db.seed('subscription_events', events);
      expect(await reasonOf()).toBe('unknown_trial_price');
      expect(await offers()).toEqual([]);
      expect(offersOf(db)).toHaveLength(0);
    }
  });

  it('current_ladder: a trial sold under a tiered primary or an exit-save offering is eligible', async () => {
    for (const event of [trialStartEvent({ offering: PRIMARY_OFFERING }), trialStartEvent({ store: 'PLAY_STORE', offering: EXIT_OFFERING })]) {
      withDb(offersDb([...OFFERS_ON, rc('trial_comeback_prior_price', 'current_ladder')]));
      db.seed('subscription_events', [event]);
      expect(await reasonOf()).toBe('eligible');
    }
  });

  it('current_ladder, a Stripe trial: the checkout ledger decides', async () => {
    const ledger = (over: Record<string, unknown>) => ({ id: db.uuid(), user_id: USER, stripe_session_id: `cs_test_${db.uuid()}`, status: 'completed', plan: 'annual', currency: 'usd', annual_amount_at_checkout: 3999, trial_ends_at: TRIAL_ENDED, created_at: TRIAL_STARTED, ...over });
    const fresh = () => {
      withDb(offersDb([...OFFERS_ON, rc('trial_comeback_prior_price', 'current_ladder')]));
      db.seed('subscription_events', [trialStartEvent({ store: 'STRIPE', offering: null })]);
    };
    fresh();
    expect(await reasonOf(WEB)).toBe('unknown_trial_price');
    fresh();
    db.seed('web_checkout_sessions', [ledger({})]);
    expect(await reasonOf(WEB)).toBe('eligible');
    fresh();
    db.seed('web_checkout_sessions', [ledger({ plan: 'annual_save', annual_amount_at_checkout: null })]);
    expect(await reasonOf(WEB)).toBe('eligible');
    fresh();
    db.seed('web_checkout_sessions', [ledger({ annual_amount_at_checkout: 5999 })]);
    expect(await reasonOf(WEB)).toBe('unknown_trial_price');
    // Migration 154 not applied: the trial price is unknown.
    fresh();
    db.dropTable('web_checkout_sessions');
    expect(await reasonOf(WEB)).toBe('unknown_trial_price');
  });
});

describe('rule 5: store-review and robot accounts', () => {
  const robots: Array<[string, Record<string, unknown>, Array<Record<string, unknown>>]> = [
    ['the store review account', { email: REVIEW_EMAILS[0] }, OFFERS_ON],
    ['a test-lab robot', { email: `robot@${TEST_LAB_DOMAINS[0]}` }, OFFERS_ON],
    ['a Play tester account', { email: 'janedoe.12345@gmail.com' }, OFFERS_ON],
    ['an address on the reviewer list', { email: 'reviewer@example.test' }, [...OFFERS_ON, rc('integrity_reviewer_emails', ['reviewer@example.test'])]],
  ];

  it.each(robots)('%s gets no offer', async (_name, profile, rows) => {
    withDb(offersDb(rows, profile));
    expect(await reasonOf()).toBe('test_account');
    expect(await offers()).toEqual([]);
    expect(offersOf(db)).toHaveLength(0);
  });

  it.each(robots)('%s is not served a row the cron or a fetch created, and cannot open it', async (_name, profile, rows) => {
    withDb(offersDb(rows, profile));
    db.seed('conversion_offers', [offerRow()]);
    expect(await offers()).toEqual([]);
    expect(await refusal(ConversionOfferService.open(USER, stored().id, { surface: 'card' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
  });

  it.each(robots)('%s is served an admin-issued row', async (_name, profile, rows) => {
    withDb(offersDb(rows, profile));
    db.seed('conversion_offers', [offerRow({ created_via: 'admin', anchor_at: at(0, -1) })]);
    const [offer] = await offers();
    expect(offer).toMatchObject({ status: 'ready', offeringId: EXIT_OFFERING, compareOfferingId: PRIMARY_OFFERING });
    const opened = await ConversionOfferService.open(USER, offer.id, { surface: 'card' }, IOS);
    expect(opened.status).toBe('open');
    expect(await refusal(ConversionOfferService.claim(USER, offer.id, { platform: 'ios' }, IOS))).toBe('ok');
  });

  it('an admin-issued row still needs the switches and the pricing discount', async () => {
    withDb(offersDb(PRICING_ON, { email: REVIEW_EMAILS[0] }));
    db.seed('conversion_offers', [offerRow({ created_via: 'admin' })]);
    expect(await offers()).toEqual([]);
    config('trial_comeback', 'on');
    expect(await offers()).toHaveLength(1);
    config('paywall_exit_save_enabled', 'off');
    expect(await offers()).toEqual([]);
  });

  it('admin and team accounts stay eligible', async () => {
    withDb(offersDb(OFFERS_ON, { is_admin: true, email: REVIEW_EMAILS[0] }));
    expect(await reasonOf()).toBe('eligible');
    vi.stubEnv('ADS_TEST_EMAIL_DOMAINS', 'team.example.test');
    withDb(offersDb([...OFFERS_ON, rc('integrity_reviewer_emails', ['someone@team.example.test'])], { email: 'someone@team.example.test' }));
    expect(await reasonOf()).toBe('eligible');
    expect(await offers()).toHaveLength(1);
  });
});

describe('rule 6: one offer per ended trial, never re-armed', () => {
  it.each(['expired', 'void', 'redeemed'])('a %s offer for this trial is not replaced', async (status) => {
    db.seed('conversion_offers', [offerRow({ status })]);
    expect(await reasonOf()).toBe('offer_exists');
    expect(await offers()).toEqual([]);
    expect(offersOf(db)).toHaveLength(1);
    expect(db.writesTo('conversion_offers')).toEqual([]);
  });

  it('the anchor is compared as a moment, not as text', async () => {
    db.seed('conversion_offers', [offerRow({ status: 'expired', anchor_at: TRIAL_ENDED.replace('.000Z', '+00:00') })]);
    expect(await reasonOf()).toBe('offer_exists');
  });

  it('a second trial that ended later is a new anchor and gets its own offer', async () => {
    db.seed('conversion_offers', [offerRow({ status: 'expired', anchor_at: at(-200), open_by: at(-186) })]);
    const [offer] = await offers();
    expect(offer.status).toBe('ready');
    expect(offersOf(db).map((r) => r.anchor_at)).toEqual([at(-200), TRIAL_ENDED]);
  });

  it('two fetches at the same moment create one row and return the same offer', async () => {
    const [a, b] = await Promise.all([offers(IOS), offers(ANDROID)]);
    expect(offersOf(db)).toHaveLength(1);
    expect(a[0].id).toBe(b[0].id);
    expect(a[0].id).toBe(stored().id);
  });
});

describe('the hero: frozen when the row is created', () => {
  const plan = () => {
    db.seed('workout_plans', [{ id: 'plan-1', user_id: USER, name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation', rotation_index: 1, started_on: '2026-12-28', updated_at: at(-1) }]);
    db.seed('plan_days', [
      { id: 'day-a', plan_id: 'plan-1', name: 'Day A', position: 0, weekday: null },
      { id: 'day-b', plan_id: 'plan-1', name: 'Day B', position: 1, weekday: null },
    ]);
  };
  const meal = (over: Record<string, unknown> = {}) => ({ id: db.uuid(), user_id: USER, entry_type: 'food', logged_at: at(-5), deleted_at: null, entry_status: 'confirmed', ...over });
  const workout = (over: Record<string, unknown> = {}) => ({ id: db.uuid(), user_id: USER, exercise_date: '2027-01-02', is_deleted: false, status: 'completed', ...over });

  it('saved_plan: the plan name, the week and the next day, from the plan snapshot', async () => {
    plan();
    db.seed('food_log_entries', [meal()]);
    const [offer] = await offers();
    expect(offer.variant).toBe('saved_plan');
    expect(offer.hero).toEqual({ kind: 'saved_plan', planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' });
    expect(stored().facts).toEqual({ planName: 'Full Body 3x', weekNumber: 2, nextDayName: 'Day B' });
  });

  it('trial_activity: confirmed meals and completed workouts inside the trial dates only', async () => {
    db.seed('food_log_entries', [
      meal(),
      meal({ logged_at: at(-9) }),
      meal({ logged_at: at(-4) }),
      meal({ entry_status: 'draft' }), // an unconfirmed draft is not a logged meal
      meal({ deleted_at: at(-4) }),
      meal({ entry_type: 'water' }),
      meal({ logged_at: at(-20) }), // before the trial
      meal({ logged_at: at(-1) }), // after it
      meal({ user_id: OTHER_USER }),
    ]);
    db.seed('exercise_logs', [
      workout(),
      workout({ exercise_date: '2026-12-29' }),
      workout({ status: 'in_progress' }),
      workout({ status: 'abandoned' }),
      workout({ is_deleted: true }),
      workout({ exercise_date: '2026-12-20' }),
      workout({ exercise_date: '2027-01-07' }),
      workout({ user_id: OTHER_USER }),
    ]);
    const [offer] = await offers();
    expect(offer.variant).toBe('trial_activity');
    expect(offer.hero).toEqual({ kind: 'trial_activity', mealsLogged: 3, workoutsCompleted: 2 });
    expect(stored().facts).toEqual({ mealsLogged: 3, workoutsCompleted: 2 });
  });

  it('a zero count is omitted; nothing at all is generic with no hero', async () => {
    db.seed('exercise_logs', [workout()]);
    const [offer] = await offers();
    expect(offer.hero).toEqual({ kind: 'trial_activity', workoutsCompleted: 1 });

    withDb(offersDb());
    const [generic] = await offers();
    expect(generic.variant).toBe('generic');
    expect(generic).not.toHaveProperty('hero');
  });

  it('the facts do not change after the row exists', async () => {
    db.seed('food_log_entries', [meal()]);
    const [first] = await offers();
    plan();
    db.seed('food_log_entries', [meal(), meal()]);
    const [again] = await offers();
    expect(again.hero).toEqual(first.hero);
    expect(again.hero).toEqual({ kind: 'trial_activity', mealsLogged: 1 });
  });

  it('a failed plan or count read gives a generic offer, not an error', async () => {
    plan();
    db.failOn('workout_plans', 'select');
    db.failOn('food_log_entries', 'select');
    const [offer] = await offers();
    expect(offer.variant).toBe('generic');
  });

  it('with workouts switched off no plan is named', async () => {
    plan();
    vi.stubEnv('WORKOUTS_ENABLED', 'false');
    const [offer] = await offers();
    expect(offer.variant).toBe('generic');
  });
});

describe('peek', () => {
  it('never creates the row', async () => {
    expect(await offers(IOS, true)).toEqual([]);
    expect(db.writes).toEqual([]);
    expect(offersOf(db)).toHaveLength(0);
  });

  it('returns an existing offer and writes nothing', async () => {
    db.seed('conversion_offers', [offerRow()]);
    const [offer] = await offers(IOS, true);
    expect(offer.status).toBe('ready');
    expect(db.writes).toEqual([]);
  });

  it('does not persist an expiry or a reconcile; the passed window is still not served', async () => {
    db.seed('conversion_offers', [openOfferRow({ claimed_at: at(-1) }, 50)]);
    db.seed('subscription_events', [storeEvent({ offering: EXIT_OFFERING, event_timestamp: at(-1, 1) })]);
    expect(await offers(IOS, true)).toEqual([]);
    expect(db.writes).toEqual([]);
    expect(stored().status).toBe('open');
  });
});

// ---------------------------------------------------------------------------------------------
// §4.2 Lifecycle
// ---------------------------------------------------------------------------------------------

describe('open: the window starts at the first view and is never extended', () => {
  it('stamps opened_at and expires_at once and records which platform opened it', async () => {
    const [ready] = await offers();
    const opened = await ConversionOfferService.open(USER, ready.id, { surface: 'card' }, IOS);
    expect(opened).toMatchObject({ id: ready.id, status: 'open', openedAt: NOW, expiresAt: at(2), autoPresent: false, serverNow: NOW, offeringId: EXIT_OFFERING, compareOfferingId: PRIMARY_OFFERING });
    expect(stored()).toMatchObject({ status: 'open', opened_at: NOW, opened_surface: 'card', expires_at: at(2), deadline_shown_at: null });
    expect(eventsOf(db)).toEqual([expect.objectContaining({ offer_id: ready.id, user_id: USER, event: 'opened', platform: 'ios', app_version: '1.2.2', surface: 'card' })]);
  });

  it('a later open, on any device, returns the first stamps', async () => {
    const [ready] = await offers();
    await ConversionOfferService.open(USER, ready.id, { surface: 'card' }, IOS);
    clock(at(0, 10));
    config('trial_comeback_window_hours', 72);
    const again = await ConversionOfferService.open(USER, ready.id, { surface: 'push' }, ANDROID);
    expect(again).toMatchObject({ status: 'open', openedAt: NOW, expiresAt: at(2), serverNow: at(0, 10) });
    expect(stored()).toMatchObject({ opened_at: NOW, expires_at: at(2), opened_surface: 'card', window_hours: 48 });
    expect(eventsOf(db).filter((e) => e.event === 'opened')).toHaveLength(1);
    const [listed] = await offers(WEB);
    expect(listed).toMatchObject({ status: 'open', openedAt: NOW, expiresAt: at(2) });
  });

  it('two devices opening at the same moment produce one opened_at', async () => {
    const [ready] = await offers();
    db.clearLog();
    const [a, b] = await Promise.all([
      ConversionOfferService.open(USER, ready.id, { surface: 'card' }, IOS),
      ConversionOfferService.open(USER, ready.id, { surface: 'push' }, ANDROID),
    ]);
    expect(a.openedAt).toBe(NOW);
    expect(b.openedAt).toBe(a.openedAt);
    expect(b.expiresAt).toBe(a.expiresAt);
    expect(eventsOf(db).filter((e) => e.event === 'opened')).toHaveLength(1);
    expect(stored().opened_surface).toBe(eventsOf(db)[0].surface);
  });

  it('a failed stamp is an error, and no opened event is written', async () => {
    const [ready] = await offers();
    db.failOn('conversion_offers', 'update');
    expect(await refusal(ConversionOfferService.open(USER, ready.id, { surface: 'card' }, IOS))).toMatch(/^threw .*open stamp failed/);
    expect(eventsOf(db)).toEqual([]);
    expect(stored().status).toBe('ready');
  });

  it('a failed event row does not undo the window', async () => {
    const [ready] = await offers();
    db.failOn('conversion_offer_events', 'insert');
    const opened = await ConversionOfferService.open(USER, ready.id, { surface: 'card' }, IOS);
    expect(opened).toMatchObject({ status: 'open', expiresAt: at(2) });
  });
});

describe('expiry', () => {
  it('an open offer past expires_at is not served, and the read persists expired with the lockout', async () => {
    db.seed('conversion_offers', [openOfferRow({}, 49)]);
    // The price is withheld from the moment the window closes, before anything persists it.
    expect(await inComebackLockout(USER, new Date(), 30)).toBe(true);
    expect(await offers()).toEqual([]);
    expect(stored()).toMatchObject({ status: 'expired', lockout_until: at(30, -1), redeemed_at: null, void_reason: null });
    // The exit-save price is now withheld by the pricing resolver, with no cron involved.
    expect(await inComebackLockout(USER, new Date(), 30)).toBe(true);
  });

  it('a ready offer past open_by expires with no lockout', async () => {
    withDb(offersDb(OFFERS_ON, { trial_ends_at: at(-20) }));
    db.seed('conversion_offers', [offerRow({ anchor_at: at(-20), open_by: at(-6) })]);
    expect(await offers()).toEqual([]);
    expect(stored()).toMatchObject({ status: 'expired', lockout_until: null });
    expect(await inComebackLockout(USER, new Date(), 30)).toBe(false);
  });

  it('expired is never written over a purchase: a claimed purchase ends redeemed', async () => {
    db.seed('conversion_offers', [openOfferRow({ claimed_at: at(-1), claimed_platform: 'ios' }, 50)]);
    db.seed('subscription_events', [storeEvent({ id: 'buy', offering: EXIT_OFFERING, event_timestamp: at(-1, 1) })]);
    expect(await offers()).toEqual([]);
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', redeemed_event_id: 'buy', lockout_until: null });
  });

  it('expired is never written over a purchase: an unclaimed purchase ends void', async () => {
    db.seed('conversion_offers', [openOfferRow({}, 50)]);
    db.seed('subscription_events', [storeEvent({ offering: PRIMARY_OFFERING, event_timestamp: at(-1) })]);
    expect(await offers()).toEqual([]);
    expect(stored()).toMatchObject({ status: 'void', void_reason: 'purchased_other', lockout_until: null });
  });

  it('when the purchase events cannot be read, nothing is written and the offer is still not served', async () => {
    db.seed('conversion_offers', [openOfferRow({}, 50)]);
    db.failOn('subscription_events', 'select');
    expect(await offers()).toEqual([]);
    expect(stored()).toMatchObject({ status: 'open', lockout_until: null });
  });

  it('open, claim and events on a passed window answer 410 and persist the expiry', async () => {
    db.seed('conversion_offers', [openOfferRow({}, 49)]);
    const id = stored().id;
    expect(await refusal(ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS))).toBe('410 OFFER_EXPIRED');
    expect(stored()).toMatchObject({ status: 'expired', claimed_at: null });
    expect(await refusal(ConversionOfferService.open(USER, id, { surface: 'card' }, IOS))).toBe('410 OFFER_EXPIRED');
    expect(await refusal(ConversionOfferService.recordEvent(USER, id, { event: 'viewed' }, IOS))).toBe('410 OFFER_EXPIRED');
    expect(eventsOf(db)).toEqual([]);
  });

  it('a ready offer past open_by cannot be opened', async () => {
    db.seed('conversion_offers', [offerRow({ open_by: at(0, -1) })]);
    expect(await refusal(ConversionOfferService.open(USER, stored().id, { surface: 'card' }, IOS))).toBe('410 OFFER_EXPIRED');
    expect(stored()).toMatchObject({ status: 'expired', opened_at: null, lockout_until: null });
  });

  it.each(['void', 'redeemed', 'expired'])('a %s offer answers 410 to a person who is not Pro', async (status) => {
    db.seed('conversion_offers', [offerRow({ status })]);
    expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS))).toBe('410 OFFER_EXPIRED');
  });
});

describe('claim', () => {
  it('stamps claimed_at and the platform, and answers with the window end', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const id = stored().id;
    expect(await ConversionOfferService.claim(USER, id, { platform: 'android' }, ANDROID)).toEqual({ ok: true, expiresAt: at(0, 47), serverNow: NOW });
    expect(stored()).toMatchObject({ status: 'open', claimed_at: NOW, claimed_platform: 'android', expires_at: at(0, 47) });
    expect(eventsOf(db)).toEqual([expect.objectContaining({ offer_id: id, event: 'claimed', platform: 'android', app_version: '1.2.2' })]);
  });

  it('a second claim replaces the stamp and never moves the window', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const id = stored().id;
    await ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS);
    clock(at(0, 3));
    const again = await ConversionOfferService.claim(USER, id, { platform: 'web' }, WEB);
    expect(again).toEqual({ ok: true, expiresAt: at(0, 47), serverNow: at(0, 3) });
    expect(stored()).toMatchObject({ claimed_at: at(0, 3), claimed_platform: 'web', expires_at: at(0, 47) });
  });

  it('a claim with no open before it starts the window, with no deadline recorded', async () => {
    withDb(offersDb([...OFFERS_ON, rc('trial_comeback_deadline_copy', 'on'), rc('conversion_manual_checks', ['stripe_portal_no_save_switch', 'play_resubscribe_off_annual_save'])]));
    db.seed('conversion_offers', [offerRow()]);
    const claimed = await ConversionOfferService.claim(USER, stored().id, { platform: 'android' }, ANDROID);
    expect(claimed).toEqual({ ok: true, expiresAt: at(2), serverNow: NOW });
    expect(stored()).toMatchObject({ status: 'open', opened_at: NOW, expires_at: at(2), deadline_shown_at: null, claimed_at: NOW });
  });

  it('after expires_at: 410 OFFER_EXPIRED; already Pro: 409; another person or an unknown id: 404', async () => {
    db.seed('profiles', [profileRow({ id: OTHER_USER, email: 'other@example.test' })]);
    db.seed('conversion_offers', [openOfferRow({}, 49), offerRow({ user_id: OTHER_USER })]);
    const [mine, theirs] = db.getRows('conversion_offers');
    expect(await refusal(ConversionOfferService.claim(USER, String(mine.id), { platform: 'ios' }, IOS))).toBe('410 OFFER_EXPIRED');
    expect(await refusal(ConversionOfferService.claim(USER, String(theirs.id), { platform: 'ios' }, IOS))).toBe('404 OFFER_NOT_FOUND');
    expect(await refusal(ConversionOfferService.open(USER, String(theirs.id), { surface: 'card' }, IOS))).toBe('404 OFFER_NOT_FOUND');
    expect(await refusal(ConversionOfferService.recordEvent(USER, String(theirs.id), { event: 'viewed' }, IOS))).toBe('404 OFFER_NOT_FOUND');
    expect(await refusal(ConversionOfferService.claim(USER, db.uuid(), { platform: 'ios' }, IOS))).toBe('404 OFFER_NOT_FOUND');
    expect(await refusal(ConversionOfferService.claim(USER, 'not-an-id', { platform: 'ios' }, IOS))).toBe('404 OFFER_NOT_FOUND');
    expect(theirs).toMatchObject({ status: 'ready', claimed_at: null, opened_at: null });

    withDb(offersDb(OFFERS_ON, { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'play_store', subscription_expires_at: at(300) }));
    db.seed('conversion_offers', [openOfferRow()]);
    expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'android' }, ANDROID))).toBe('409 ALREADY_PRO');
    expect(await refusal(ConversionOfferService.open(USER, stored().id, { surface: 'card' }, ANDROID))).toBe('409 ALREADY_PRO');
    expect(await refusal(ConversionOfferService.recordEvent(USER, stored().id, { event: 'dismissed' }, ANDROID))).toBe('409 ALREADY_PRO');
    expect(stored().claimed_at).toBeNull();
  });

  it('two devices claiming at the same moment: both succeed, one window, one row', async () => {
    db.seed('conversion_offers', [offerRow()]);
    const id = stored().id;
    const [a, b] = await Promise.all([
      ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS),
      ConversionOfferService.claim(USER, id, { platform: 'android' }, ANDROID),
    ]);
    expect(a).toEqual({ ok: true, expiresAt: at(2), serverNow: NOW });
    expect(b).toEqual(a);
    expect(offersOf(db)).toHaveLength(1);
    expect(stored()).toMatchObject({ status: 'open', opened_at: NOW, expires_at: at(2), claimed_at: NOW });
    expect(['ios', 'android']).toContain(stored().claimed_platform);
    // The window was stamped once, by whichever call got there first.
    expect(eventsOf(db).filter((e) => e.event === 'opened')).toHaveLength(1);
    expect(eventsOf(db).filter((e) => e.event === 'claimed')).toHaveLength(2);
  });

  it('reads the switches fresh: a copy from before the switch-off does not let a claim through', async () => {
    db.seed('conversion_offers', [offerRow()]);
    await offers(); // the copy in memory says on
    // Changed in the database only, as when another server instance saved it.
    const row = db.getRows('remote_config_defaults').find((r) => r.config_key === 'trial_comeback');
    if (row) row.value = 'off';
    await expect(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS)).rejects.toMatchObject({ code: 'OFFER_UNAVAILABLE' });
    expect(stored().claimed_at).toBeNull();
  });

  it('a claim that races a close stamps nothing: the update is conditional on the offer still being open', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const row = stored();
    const from = db.from.bind(db);
    // Another request closes the offer after this claim has read it (the profile read comes next).
    vi.spyOn(db, 'from').mockImplementation((table: string) => {
      if (table === 'profiles') row.status = 'void';
      return from(table);
    });
    expect(await refusal(ConversionOfferService.claim(USER, row.id, { platform: 'ios' }, IOS))).toBe('410 OFFER_EXPIRED');
    expect(stored()).toMatchObject({ status: 'void', claimed_at: null, claimed_platform: null });
    expect(eventsOf(db)).toEqual([]);
  });

  it('a failed stamp is an error and no claimed event is written', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.failOn('conversion_offers', 'update');
    expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS))).toMatch(/^threw .*claim stamp failed/);
    expect(eventsOf(db)).toEqual([]);
  });

  it('the switches are read fresh: with remote config unreadable nothing is claimed', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    clock(at(0, 1));
    await offers(); // this instance now holds a copy of remote config
    vi.setSystemTime(new Date(at(0, 2))); // the copy is older than its fresh window
    db.failOn('remote_config_defaults', 'select');
    db.failOn('remote_config_rules', 'select');
    expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
    expect(stored().claimed_at).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// §4.9 The soft stop and the hard stop
// ---------------------------------------------------------------------------------------------

describe('switches turned off mid-window', () => {
  const seed = () => {
    db.seed('conversion_offers', [openOfferRow({ deadline_shown_at: at(0, -1) })]);
    db.seed('conversion_offer_events', [offerEventRow({ offer_id: stored().id, event: 'opened', platform: 'ios' })]);
    return stored().id;
  };

  it('trial_comeback off: an open offer is honoured until expires_at; nothing new is created; a ready one is refused', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const id = stored().id;
    config('trial_comeback', 'off');
    expect(await offers()).toHaveLength(1);
    expect(await refusal(ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS))).toBe('ok');
    clock(at(2));
    expect(await offers()).toEqual([]);
    expect(await refusal(ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS))).toBe('410 OFFER_EXPIRED');

    withDb(offersDb(PRICING_ON));
    db.seed('conversion_offers', [offerRow()]);
    expect(await offers()).toEqual([]);
    expect(await refusal(ConversionOfferService.open(USER, stored().id, { surface: 'card' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
    expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
    expect(stored()).toMatchObject({ status: 'ready', opened_at: null });

    withDb(offersDb(PRICING_ON));
    expect(await offers()).toEqual([]);
    expect(offersOf(db)).toHaveLength(0);
  });

  it.each([
    ['the master', 'conversion_sprint_enabled'],
    ['trial_comeback', 'trial_comeback'],
  ])('%s off: an open offer whose deadline was shown stays listed and claimable until expires_at', async (_name, key) => {
    const id = seed();
    config(key, 'off');
    const [offer] = await offers();
    expect(offer).toMatchObject({ id, status: 'open', deadlineCopy: true, expiresAt: at(0, 47) });
    expect(await refusal(ConversionOfferService.open(USER, id, { surface: 'card' }, IOS))).toBe('ok');
    expect(await ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS)).toMatchObject({ ok: true, expiresAt: at(0, 47) });
    expect(stored().claimed_at).toBe(NOW);
    // One minute before the end it is still claimable; at the end it is not.
    clock(at(0, 46.98));
    expect(await refusal(ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS))).toBe('ok');
    clock(at(0, 47));
    expect(await refusal(ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS))).toBe('410 OFFER_EXPIRED');
  });

  it('the master off: an offer opened without a deadline, and a ready one, stop at once', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    config('conversion_sprint_enabled', 'off');
    expect(await offers()).toEqual([]);
    expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
    expect(await refusal(ConversionOfferService.recordEvent(USER, stored().id, { event: 'viewed' }, IOS))).toBe('403 OFFER_UNAVAILABLE');

    withDb(offersDb([...OFFERS_ON, rc('conversion_sprint_enabled', 'off')]));
    db.seed('conversion_offers', [offerRow()]);
    expect(await offers()).toEqual([]);
    expect(await refusal(ConversionOfferService.open(USER, stored().id, { surface: 'card' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
  });

  it('the pricing discount switch off refuses every claim with 403, a dated one included', async () => {
    const id = seed();
    config('paywall_exit_save_enabled', 'off');
    for (const ctx of [IOS, ANDROID, WEB]) {
      expect(await refusal(ConversionOfferService.claim(USER, id, { platform: ctx.platform ?? 'ios' }, ctx)), String(ctx.platform)).toBe('403 OFFER_UNAVAILABLE');
      expect(await refusal(ConversionOfferService.open(USER, id, { surface: 'card' }, ctx))).toBe('403 OFFER_UNAVAILABLE');
      expect(await offers(ctx)).toEqual([]);
    }
    expect(stored()).toMatchObject({ status: 'open', claimed_at: null });

    for (const row of [offerRow(), openOfferRow()]) {
      withDb(offersDb([rc('paywall_offering_id', PRIMARY_OFFERING), rc('paywall_exit_save_offering_id', EXIT_OFFERING), rc('trial_comeback', 'on')]));
      db.seed('conversion_offers', [row]);
      expect(await refusal(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
      expect(stored().claimed_at).toBeNull();
    }
  });

  it('the primary offering moved off the tiered ladder: no offer is served or claimed without a comparison', async () => {
    const id = seed();
    config('paywall_offering_id', LEGACY_OFFERING);
    expect(await offers()).toEqual([]);
    expect(await refusal(ConversionOfferService.claim(USER, id, { platform: 'ios' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
  });
});

describe('the lockout', () => {
  it('a second ended trial during a lockout gets its row, and is served only when the lockout has ended', async () => {
    db.seed('conversion_offers', [offerRow({ status: 'expired', anchor_at: at(-40), open_by: at(-26), opened_at: at(-32), expires_at: at(-30), lockout_until: at(5) })]);
    expect(await reasonOf()).toBe('eligible');
    expect(await offers()).toEqual([]);
    const created = offersOf(db).find((r) => r.anchor_at === TRIAL_ENDED) as Record<string, unknown>;
    expect(created).toMatchObject({ status: 'ready', created_via: 'fetch' });
    expect(await refusal(ConversionOfferService.open(USER, String(created.id), { surface: 'card' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
    expect(await refusal(ConversionOfferService.claim(USER, String(created.id), { platform: 'ios' }, IOS))).toBe('403 OFFER_UNAVAILABLE');
    expect(created).toMatchObject({ status: 'ready', opened_at: null, claimed_at: null });

    clock(at(5, 1));
    const [offer] = await offers();
    expect(offer).toMatchObject({ id: created.id, status: 'ready' });
  });
});

// ---------------------------------------------------------------------------------------------
// Events and the platform hold
// ---------------------------------------------------------------------------------------------

describe('events', () => {
  it('appends one row per call and never changes the offer', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    const before = { ...stored() };
    await ConversionOfferService.recordEvent(USER, before.id, { event: 'viewed', surface: 'card' }, IOS);
    await ConversionOfferService.recordEvent(USER, before.id, { event: 'dismissed', surface: 'auto' }, ANDROID);
    await ConversionOfferService.recordEvent(USER, before.id, { event: 'unavailable', reason: 'not_cheaper' }, WEB);
    expect(eventsOf(db).map((e) => [e.event, e.platform, e.surface, e.reason, e.app_version])).toEqual([
      ['viewed', 'ios', 'card', null, '1.2.2'],
      ['dismissed', 'android', 'auto', null, '1.2.2'],
      ['unavailable', 'web', null, 'not_cheaper', null],
    ]);
    expect(stored()).toEqual(before);
    expect(db.writesTo('conversion_offers')).toEqual([]);
  });

  it('a reason is stored only with an unavailable report', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    await ConversionOfferService.recordEvent(USER, stored().id, { event: 'viewed', reason: 'offline' }, IOS);
    expect(eventsOf(db)[0]).toMatchObject({ event: 'viewed', reason: null });
  });

  it.each(['offering_missing', 'not_cheaper', 'currency_mismatch'] as const)('a definitive reason (%s) holds that platform only, for 24 hours', async (reason) => {
    db.seed('conversion_offers', [offerRow()]);
    const before = { ...stored() };
    await ConversionOfferService.recordEvent(USER, before.id, { event: 'unavailable', reason }, ANDROID);
    expect((await offers(ANDROID))[0]).toMatchObject({ id: before.id, platformHold: true });
    expect((await offers(IOS))[0]).not.toHaveProperty('platformHold');
    expect((await offers(WEB))[0]).not.toHaveProperty('platformHold');
    expect(stored()).toEqual(before);

    clock(at(0, 23.9));
    expect((await offers(ANDROID))[0].platformHold).toBe(true);
    clock(at(1, 0.1));
    expect((await offers(ANDROID))[0]).not.toHaveProperty('platformHold');
  });

  it.each(['store_unavailable', 'offline', 'purchases_not_allowed'] as const)('a transient reason (%s) changes nothing', async (reason) => {
    db.seed('conversion_offers', [offerRow()]);
    const before = { ...stored() };
    await ConversionOfferService.recordEvent(USER, before.id, { event: 'unavailable', reason }, ANDROID);
    for (const ctx of [ANDROID, IOS, WEB]) expect((await offers(ctx))[0]).not.toHaveProperty('platformHold');
    expect(stored()).toEqual(before);
    expect(eventsOf(db)).toHaveLength(1);
  });

  it('a hold on one offer does not hold another', async () => {
    db.seed('conversion_offers', [offerRow()]);
    db.seed('conversion_offer_events', [offerEventRow({ offer_id: db.uuid(), event: 'unavailable', platform: 'ios', reason: 'offering_missing' })]);
    expect((await offers(IOS))[0]).not.toHaveProperty('platformHold');
  });

  it('a failed insert is an error', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.failOn('conversion_offer_events', 'insert');
    expect(await refusal(ConversionOfferService.recordEvent(USER, stored().id, { event: 'viewed' }, IOS))).toMatch(/^threw .*offer event insert failed/);
  });
});

// ---------------------------------------------------------------------------------------------
// Pro now, missing relation
// ---------------------------------------------------------------------------------------------

describe('a person who is Pro now', () => {
  const pro = { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_expires_at: at(300) };

  it('gets no offers, and the fetch reconciles the live row against the stored purchase', async () => {
    withDb(offersDb(OFFERS_ON, pro));
    db.seed('conversion_offers', [openOfferRow({ claimed_at: at(0, -0.5), claimed_platform: 'ios' })]);
    db.seed('subscription_events', [storeEvent({ id: 'buy', offering: EXIT_OFFERING, event_timestamp: at(0, -0.4) })]);
    expect(await offers()).toEqual([]);
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', redeemed_event_id: 'buy', redeemed_at: at(0, -0.4) });
  });

  it('a subscription at the standard price voids the offer', async () => {
    withDb(offersDb(OFFERS_ON, pro));
    db.seed('conversion_offers', [offerRow()]);
    db.seed('subscription_events', [storeEvent({ offering: PRIMARY_OFFERING, event_timestamp: at(0, -1) })]);
    expect(await offers()).toEqual([]);
    expect(stored()).toMatchObject({ status: 'void', void_reason: 'purchased_other' });
  });

  it('Pro without a purchase (a pass, a grant): the row is left for later', async () => {
    withDb(offersDb(OFFERS_ON, { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: REWARDED_PASS_PRODUCT, subscription_expires_at: at(0, 5) }));
    db.seed('conversion_offers', [openOfferRow()]);
    db.seed('subscription_events', [storeEvent({ store: 'PROMOTIONAL', event_timestamp: at(0, -1) })]);
    expect(await offers()).toEqual([]);
    expect(stored().status).toBe('open');
    clock(at(0, 6));
    expect(await offers()).toHaveLength(1);
  });

  it('a failed reconcile does not fail the fetch', async () => {
    withDb(offersDb(OFFERS_ON, pro));
    db.seed('conversion_offers', [openOfferRow()]);
    db.failOn('subscription_events', 'select');
    expect(await offers()).toEqual([]);
    expect(stored().status).toBe('open');
  });
});

describe('migration 153 not applied', () => {
  it('a missing relation is "no offers", logged once', async () => {
    db.dropTable('conversion_offers');
    db.dropTable('conversion_offer_events');
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    expect(await offers()).toEqual([]);
    expect(await offers(ANDROID)).toEqual([]);
    expect(await offers(WEB, true)).toEqual([]);
    expect(await reasonOf()).toBe('offers_unavailable');
    expect(await ConversionOfferService.reconcilePurchases(USER)).toEqual({ checked: 0, redeemed: 0, voided: 0 });
    expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 0, expired: 0 });
    expect(await ConversionOfferService.openOfferFor(USER, db.uuid())).toEqual({ ok: false });
    expect(await refusal(ConversionOfferService.open(USER, db.uuid(), { surface: 'card' }, IOS))).toBe('404 OFFER_NOT_FOUND');
    expect(await refusal(ConversionOfferService.claim(USER, db.uuid(), { platform: 'ios' }, IOS))).toBe('404 OFFER_NOT_FOUND');
    const lines = warn.mock.calls.filter((c) => String(c[0]).includes('conversion_offers is not available'));
    expect(lines).toHaveLength(1);
    expect(vi.mocked(console.error)).not.toHaveBeenCalled();
  });

  it('PostgREST reporting the table as unknown reads the same way', async () => {
    db.failOn('conversion_offers', 'select', { code: 'PGRST205', message: "Could not find the table 'public.conversion_offers' in the schema cache" });
    expect(await offers()).toEqual([]);
    expect(await ConversionOfferService.reconcilePurchases(USER)).toEqual({ checked: 0, redeemed: 0, voided: 0 });
  });

  it('any other read failure is an error, not an empty answer', async () => {
    db.failOn('conversion_offers', 'select');
    expect(await refusal(list())).toMatch(/^threw .*offers read failed/);
  });
});

// ---------------------------------------------------------------------------------------------
// For the cron, the admin routes and web checkout
// ---------------------------------------------------------------------------------------------

describe('outside a request (the cron)', () => {
  it('resolves the rules for the ended trial store, no app version and the profile country', async () => {
    for (const [store, platform] of [['APP_STORE', 'ios'], ['MAC_APP_STORE', 'ios'], ['PLAY_STORE', 'android'], ['STRIPE', 'web']] as const) {
      withDb(offersDb(OFFERS_ON, { country_code: 'CA' }));
      db.seed('subscription_events', [trialStartEvent({ store })]);
      const ctx = await ConversionOfferService.outsideRequestContext(USER);
      expect(ctx).toMatchObject({ platform, appVersion: null, country: 'CA' });
    }
    withDb(offersDb());
    expect((await ConversionOfferService.outsideRequestContext(USER)).platform).toBeNull();
  });

  it('creates the row with created_via cron, and the fetch then serves that same row', async () => {
    db.seed('subscription_events', [trialStartEvent({ store: 'PLAY_STORE' })]);
    const ctx = await ConversionOfferService.outsideRequestContext(USER);
    const { eligibility, row } = await ConversionOfferService.create(USER, { ...ctx, createdVia: 'cron' });
    expect(eligibility.eligible).toBe(true);
    expect(row).toMatchObject({ status: 'ready', created_via: 'cron', anchor_at: TRIAL_ENDED });
    const again = await ConversionOfferService.create(USER, { ...ctx, createdVia: 'cron' });
    expect(again.eligibility).toEqual({ eligible: false, reason: 'offer_exists' });
    expect(offersOf(db)).toHaveLength(1);
    expect((await offers(IOS))[0].id).toBe(row?.id);
  });

  it('a rule for the store platform decides the cron; the fetch platform decides the fetch', async () => {
    setConfig(db, OFFERS_ON, [rcRule('trial_comeback', { platforms: ['android'] }, 'off')]);
    resetRemoteConfigCache();
    db.seed('subscription_events', [trialStartEvent({ store: 'PLAY_STORE' })]);
    const ctx = await ConversionOfferService.outsideRequestContext(USER);
    expect(await ConversionOfferService.evaluate(USER, ctx)).toEqual({ eligible: false, reason: 'comeback_off' });
    expect(await reasonOf(IOS)).toBe('eligible');
  });

  it('markPushSent stamps once', async () => {
    db.seed('conversion_offers', [offerRow()]);
    expect(await ConversionOfferService.markPushSent(stored().id)).toBe(true);
    expect(stored().push_sent_at).toBe(NOW);
    clock(at(0, 1));
    expect(await ConversionOfferService.markPushSent(stored().id)).toBe(false);
    expect(stored().push_sent_at).toBe(NOW);
  });
});

describe('sweepExpired', () => {
  const others = ['aaaaaaaa-2222-4333-8444-555555555555', 'bbbbbbbb-2222-4333-8444-555555555555', 'cccccccc-2222-4333-8444-555555555555', 'dddddddd-2222-4333-8444-555555555555'];
  const seed = () => {
    db.seed('profiles', [
      profileRow({ id: others[0] }),
      profileRow({ id: others[1] }),
      profileRow({ id: others[2] }),
      profileRow({ id: others[3], subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'app_store', subscription_expires_at: at(300) }),
    ]);
    db.seed('conversion_offers', [
      openOfferRow({ id: db.uuid() }, 50), // USER: plain expiry
      openOfferRow({ id: db.uuid(), user_id: others[0], deadline_shown_at: at(-2) }, 50), // a dated expiry
      offerRow({ id: db.uuid(), user_id: others[1], open_by: at(0, -1) }), // never opened
      openOfferRow({ id: db.uuid(), user_id: others[2], claimed_at: at(-1) }, 50), // bought after the claim
      openOfferRow({ id: db.uuid(), user_id: others[3] }, 50), // a subscriber whose purchase event is not stored yet
      openOfferRow({ id: db.uuid(), user_id: OTHER_USER }), // still inside its window
    ]);
    db.seed('subscription_events', [storeEvent({ user_id: others[2], offering: EXIT_OFFERING, event_timestamp: at(-1, 1) })]);
  };
  const statusOf = (userId: string) => offersOf(db, userId)[0];

  it('dryRun returns the decisions and writes nothing', async () => {
    seed();
    db.clearLog();
    expect(await ConversionOfferService.sweepExpired({ dryRun: true })).toEqual({ due: 5, expired: 3, redeemed: 1, voided: 0, held: 1, failed: 0, dryRun: true });
    expect(db.writes).toEqual([]);
    expect(offersOf(db).every((r) => r.status === 'open' || r.status === 'ready')).toBe(true);
  });

  it('persists each passed window after the reconcile, with the right lockout', async () => {
    seed();
    expect(await ConversionOfferService.sweepExpired()).toEqual({ due: 5, expired: 3, redeemed: 1, voided: 0, held: 1, failed: 0, dryRun: false });
    expect(statusOf(USER)).toMatchObject({ status: 'expired', lockout_until: at(30, -2) });
    expect(statusOf(others[0])).toMatchObject({ status: 'expired', lockout_until: at(90, -2) });
    expect(statusOf(others[1])).toMatchObject({ status: 'expired', lockout_until: null });
    expect(statusOf(others[2])).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', lockout_until: null });
    expect(statusOf(others[3])).toMatchObject({ status: 'open', lockout_until: null });
    expect(statusOf(OTHER_USER)).toMatchObject({ status: 'open' });
    // A second run finds only the held row.
    expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 1, expired: 0, held: 1 });
  });

  it('a row whose purchase events cannot be read is left for the next run', async () => {
    seed();
    db.failOn('subscription_events', 'select');
    expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 5, expired: 0, redeemed: 0, failed: 5 });
    expect(offersOf(db).every((r) => r.status === 'open' || r.status === 'ready')).toBe(true);
  });
});

describe('admin issue (§12.3) and web checkout (§4.8)', () => {
  it('issueAdminOffer creates a ready row with created_via admin, anchored now, and closes an earlier live row', async () => {
    withDb(offersDb(OFFERS_ON, { email: REVIEW_EMAILS[0], trial_started_at: null, trial_ends_at: null }));
    db.seed('conversion_offers', [openOfferRow({ created_via: 'admin', anchor_at: at(-1) })]);
    const earlier = stored().id;
    db.seed('subscription_events', [storeEvent({ event_timestamp: at(-30) })]);
    const row = await ConversionOfferService.issueAdminOffer(USER);
    expect(row).toMatchObject({ user_id: USER, status: 'ready', created_via: 'admin', anchor_at: NOW, open_by: at(14), window_hours: 48, variant: 'generic' });
    expect(stored(earlier)).toMatchObject({ status: 'void', void_reason: 'admin_reissued' });
    const [offer] = await offers();
    expect(offer.id).toBe(row.id);
    // A purchase from before the issue does not close it.
    expect(await ConversionOfferService.reconcilePurchases(USER)).toEqual({ checked: 1, redeemed: 0, voided: 0 });
  });

  it('a test offer can be issued again after an earlier one was opened and expired', async () => {
    withDb(offersDb(OFFERS_ON, { email: REVIEW_EMAILS[0], trial_started_at: null, trial_ends_at: null }));
    db.seed('conversion_offers', [openOfferRow({ created_via: 'admin', status: 'expired', anchor_at: at(-5), expires_at: at(-3), lockout_until: at(27) })]);
    const earlier = stored().id;
    const row = await ConversionOfferService.issueAdminOffer(USER);
    expect(stored(earlier)).toMatchObject({ status: 'expired', lockout_until: null });
    expect((await offers()).map((o) => o.id)).toEqual([row.id]);
    expect(await ConversionOfferService.open(USER, row.id, { surface: 'card' }, IOS)).toMatchObject({ status: 'open' });
  });

  it('issueAdminOffer does not insert when an earlier lockout could not be cleared', async () => {
    db.seed('conversion_offers', [openOfferRow({ status: 'expired', anchor_at: at(-5), expires_at: at(-3), lockout_until: at(27) })]);
    // The void step matches no row; the next update is the lockout.
    db.failOn('conversion_offers', 'update');
    await expect(ConversionOfferService.issueAdminOffer(USER)).rejects.toThrow();
    expect(db.writesTo('conversion_offers', 'insert')).toEqual([]);
  });

  it('issueAdminOffer does not insert when the earlier offer could not be closed', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.failOn('conversion_offers', 'update');
    await expect(ConversionOfferService.issueAdminOffer(USER)).rejects.toThrow(/closing the earlier offer/);
    expect(offersOf(db)).toHaveLength(1);
    expect(db.writesTo('conversion_offers', 'insert')).toEqual([]);
  });

  it("openOfferFor: only the caller's own open, unexpired offer", async () => {
    db.seed('conversion_offers', [openOfferRow(), offerRow({ anchor_at: at(-100), status: 'ready' }), openOfferRow({ user_id: OTHER_USER })]);
    const [open, ready, theirs] = db.getRows('conversion_offers');
    expect(await ConversionOfferService.openOfferFor(USER, String(open.id))).toEqual({ ok: true, expiresAt: at(0, 47) });
    expect(await ConversionOfferService.openOfferFor(USER, String(ready.id))).toEqual({ ok: false });
    expect(await ConversionOfferService.openOfferFor(USER, String(theirs.id))).toEqual({ ok: false });
    expect(await ConversionOfferService.openOfferFor(USER, 'nope')).toEqual({ ok: false });
    clock(at(0, 47));
    expect(await ConversionOfferService.openOfferFor(USER, String(open.id))).toEqual({ ok: false });
    expect(db.writes).toEqual([]);
  });
});

describe('what a caller with no offer costs', () => {
  it('a person who never had a trial: the offers read and the profile read, nothing else', async () => {
    withDb(offersDb(OFFERS_ON, { trial_started_at: null, trial_ends_at: null }));
    await offers(); // warms the remote-config copy
    db.clearLog();
    expect(await offers()).toEqual([]);
    expect(db.reads).toEqual(['conversion_offers', 'profiles']);
    expect(db.writes).toEqual([]);
  });

  it('reconcilePurchases for a person with no live offer is one read', async () => {
    db.seed('conversion_offers', [offerRow({ status: 'expired' })]);
    db.clearLog();
    expect(await ConversionOfferService.reconcilePurchases(USER)).toEqual({ checked: 0, redeemed: 0, voided: 0 });
    expect(db.reads).toEqual(['conversion_offers']);
    expect(db.writes).toEqual([]);
  });
});

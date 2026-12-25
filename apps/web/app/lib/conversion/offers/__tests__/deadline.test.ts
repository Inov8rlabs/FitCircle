/**
 * The deadline sentence (docs/CONVERSION_SPRINT_SPEC.md §4.6): "This price is available to you
 * until ..." is a promise that the price is refused afterwards, so the server allows it only
 * when every condition holds, decided from stored subscription_events rows and the recorded
 * manual checks. One test per condition failing alone.
 *
 * Real: the service, ConversionFlags, the remote-config resolver, the pricing resolver and the
 * comeback-state leaf. Fake: the database and the Stripe client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeStripe, stubPriceEnv } from '@/lib/billing/__tests__/fixtures';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
import { DEADLINE_SHOWN_MIN_LOCKOUT_DAYS, inComebackLockout, resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { resolvePaywallPricing } from '@/lib/paywall/exit-save';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { ConversionOfferService, resetOffersLog } from '../service';
import type { OfferRequestContext, OfferRow } from '../types';

import { EXIT_OFFERING, LEGACY_OFFERING, NOW, OFFERS_ON, type OffersDb, PRIMARY_OFFERING, USER, at, offersDb, offersOf, rc, rcRule, setConfig, setKey, storeEvent, trialStartEvent } from './fake-db';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const IOS: OfferRequestContext = { platform: 'ios', appVersion: '1.2.2', country: 'US' };
const ANDROID: OfferRequestContext = { platform: 'android', appVersion: '1.2.2', country: 'US' };
const WEB: OfferRequestContext = { platform: 'web', appVersion: null, country: 'US' };

const STRIPE_CHECK = 'stripe_portal_no_save_switch';
const PLAY_CHECK = 'play_resubscribe_off_annual_save';
const APPLE_ACCEPTED = 'd3_apple_gap_accepted';
/** Every condition of §4.6 holds for an Android or web caller with no store history. */
const DEADLINE_ON = [...OFFERS_ON, rc('trial_comeback_deadline_copy', 'on'), rc('conversion_manual_checks', [STRIPE_CHECK, PLAY_CHECK])];

let db: OffersDb;

function withDb(next: OffersDb): OffersDb {
  db = next;
  vi.mocked(createAdminSupabase).mockReturnValue(db as never);
  resetRemoteConfigCache();
  return db;
}
function config(key: string, value: unknown): void {
  setKey(db, key, value);
  resetRemoteConfigCache();
}
function clock(iso: string): void {
  vi.setSystemTime(new Date(iso));
  resetRemoteConfigCache();
  resetWebPriceCache();
}

const listed = async (ctx: OfferRequestContext) => (await ConversionOfferService.list(USER, ctx)).offers[0];
const stored = () => offersOf(db)[0] as unknown as OfferRow;
/** Lists (creating the row), then opens it. Returns what the open call answered. */
async function openOn(ctx: OfferRequestContext) {
  const offer = await listed(ctx);
  return ConversionOfferService.open(USER, offer.id, { surface: 'card' }, ctx);
}
/** What both the list and the open say about the sentence, and what the row recorded. */
async function sentenceOn(ctx: OfferRequestContext): Promise<{ listed: boolean; opened: boolean; stamped: boolean }> {
  const offer = await listed(ctx);
  const opened = await ConversionOfferService.open(USER, offer.id, { surface: 'card' }, ctx);
  return { listed: offer.deadlineCopy, opened: opened.deadlineCopy, stamped: stored().deadline_shown_at !== null };
}
const SAID = { listed: true, opened: true, stamped: true };
const NOT_SAID = { listed: false, opened: false, stamped: false };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
  stubPriceEnv();
  setStripeClientForTest(fakeStripe().client);
  resetWebPriceCache();
  resetComebackStateLog();
  resetOffersLog();
  vi.mocked(createAdminSupabase).mockReset();
  withDb(offersDb(DEADLINE_ON));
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

describe('every condition holds', () => {
  it.each([
    ['Android', ANDROID],
    ['the web', WEB],
  ])('on %s the sentence is allowed, and opening records that it was shown', async (_name, ctx) => {
    expect(await sentenceOn(ctx)).toEqual(SAID);
    expect(stored()).toMatchObject({ status: 'open', opened_at: NOW, expires_at: at(2), deadline_shown_at: NOW });
  });

  it('Play purchases that were all sold from a tiered primary offering pass', async () => {
    db.seed('subscription_events', [
      trialStartEvent({ store: 'PLAY_STORE', offering: PRIMARY_OFFERING }),
      storeEvent({ store: 'PLAY_STORE', offering: 'q5_annual_3999_3d', event_timestamp: at(-200) }),
      // Only INITIAL_PURCHASE rows are purchases for this condition.
      storeEvent({ store: 'PLAY_STORE', type: 'EXPIRATION', event_timestamp: at(-3) }),
      storeEvent({ store: 'PLAY_STORE', type: 'CANCELLATION', event_timestamp: at(-5) }),
    ]);
    expect(await sentenceOn(ANDROID)).toEqual(SAID);
  });

  it('a Stripe history passes', async () => {
    db.seed('subscription_events', [trialStartEvent({ store: 'STRIPE', offering: null })]);
    expect(await sentenceOn(WEB)).toEqual(SAID);
  });
});

describe('condition 1: the key is on for the calling platform', () => {
  it('off (the default): no sentence', async () => {
    withDb(offersDb([...OFFERS_ON, rc('conversion_manual_checks', [STRIPE_CHECK, PLAY_CHECK])]));
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
  });

  it('on for the web only: the web says it, Android does not', async () => {
    setConfig(db, [...OFFERS_ON, rc('conversion_manual_checks', [STRIPE_CHECK, PLAY_CHECK])], [rcRule('trial_comeback_deadline_copy', { platforms: ['web'] }, 'on')]);
    resetRemoteConfigCache();
    expect((await listed(ANDROID)).deadlineCopy).toBe(false);
    expect((await listed(WEB)).deadlineCopy).toBe(true);
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
  });
});

describe('condition 2: the lockout is at least 30 days', () => {
  it.each([0, 29])('%i days: no sentence', async (days) => {
    config('trial_comeback_lockout_days', days);
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
    expect(await sentenceOn(WEB)).toEqual(NOT_SAID);
  });

  it('exactly 30 days: allowed', async () => {
    config('trial_comeback_lockout_days', 30);
    expect(await sentenceOn(ANDROID)).toEqual(SAID);
  });
});

describe('condition 3: Apple', () => {
  it('an iOS caller: no sentence', async () => {
    expect(await sentenceOn(IOS)).toEqual(NOT_SAID);
  });

  it.each(['APP_STORE', 'MAC_APP_STORE'])('an Android or web caller with %s history: no sentence', async (store) => {
    db.seed('subscription_events', [trialStartEvent({ store })]);
    expect((await listed(WEB)).deadlineCopy).toBe(false);
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
  });

  it('any App Store row counts, not only a purchase', async () => {
    db.seed('subscription_events', [storeEvent({ store: 'APP_STORE', type: 'EXPIRATION', event_timestamp: at(-300) })]);
    expect(await sentenceOn(WEB)).toEqual(NOT_SAID);
  });

  it('with the owner decision recorded, iOS and App Store history are allowed', async () => {
    config('conversion_manual_checks', [STRIPE_CHECK, PLAY_CHECK, APPLE_ACCEPTED]);
    db.seed('subscription_events', [trialStartEvent({ store: 'APP_STORE' })]);
    expect((await listed(ANDROID)).deadlineCopy).toBe(true);
    expect(await sentenceOn(IOS)).toEqual(SAID);
  });

  it('the owner decision does not lift any other condition', async () => {
    config('conversion_manual_checks', [STRIPE_CHECK, PLAY_CHECK, APPLE_ACCEPTED]);
    config('trial_comeback_lockout_days', 0);
    expect(await sentenceOn(IOS)).toEqual(NOT_SAID);
  });
});

describe('condition 4: Google Play, whatever platform is calling', () => {
  it.each([
    ['Android', ANDROID],
    ['the web', WEB],
  ])('a legacy-plan Play trialist calling from %s: no sentence', async (_name, ctx) => {
    db.seed('subscription_events', [trialStartEvent({ store: 'PLAY_STORE', offering: LEGACY_OFFERING })]);
    expect(await sentenceOn(ctx)).toEqual(NOT_SAID);
  });

  it.each([
    ['an exit-save', EXIT_OFFERING],
    ['an unknown', 'some_other_offering'],
    ['a missing', null],
  ])('a Play purchase with %s presented offering: no sentence on Android or the web', async (_name, offering) => {
    db.seed('subscription_events', [trialStartEvent({ store: 'PLAY_STORE', offering })]);
    expect((await listed(WEB)).deadlineCopy).toBe(false);
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
  });

  it('one legacy Play purchase among tiered ones fails it', async () => {
    db.seed('subscription_events', [trialStartEvent({ store: 'PLAY_STORE', offering: PRIMARY_OFFERING }), storeEvent({ store: 'PLAY_STORE', offering: LEGACY_OFFERING, event_timestamp: at(-400) })]);
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
  });

  it('the same Play product id under two offerings: the offering decides, never the product', async () => {
    const raw = { product_id: 'one.shared.subscription' };
    db.seed('subscription_events', [trialStartEvent({ store: 'PLAY_STORE', offering: PRIMARY_OFFERING, raw })]);
    expect((await listed(ANDROID)).deadlineCopy).toBe(true);
    withDb(offersDb(DEADLINE_ON));
    db.seed('subscription_events', [trialStartEvent({ store: 'PLAY_STORE', offering: LEGACY_OFFERING, raw })]);
    expect((await listed(ANDROID)).deadlineCopy).toBe(false);
  });

  it('an Android caller needs the Play Console check; a web caller does not', async () => {
    config('conversion_manual_checks', [STRIPE_CHECK]);
    expect((await listed(WEB)).deadlineCopy).toBe(true);
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
  });
});

describe('condition 5: the Stripe portal check', () => {
  it.each([
    ['the web', WEB],
    ['Android', ANDROID],
  ])('not recorded: no sentence on %s', async (_name, ctx) => {
    config('conversion_manual_checks', [PLAY_CHECK]);
    expect(await sentenceOn(ctx)).toEqual(NOT_SAID);
  });

  it('no manual check recorded at all (the default): no sentence anywhere', async () => {
    withDb(offersDb([...OFFERS_ON, rc('trial_comeback_deadline_copy', 'on')]));
    for (const ctx of [ANDROID, WEB, IOS]) expect((await listed(ctx)).deadlineCopy).toBe(false);
  });
});

describe('when the history cannot vouch for the person', () => {
  it('an unreadable history: no sentence, and the offer is still served and opened', async () => {
    // Eligibility reads the events too, so the row is created first.
    const offer = await listed(ANDROID);
    db.failOn('subscription_events', 'select');
    expect((await listed(ANDROID)).deadlineCopy).toBe(false);
    const opened = await ConversionOfferService.open(USER, offer.id, { surface: 'card' }, ANDROID);
    expect(opened).toMatchObject({ status: 'open', deadlineCopy: false });
    expect(stored().deadline_shown_at).toBeNull();
  });

  it('a history too long to read whole: no sentence', async () => {
    const events = Array.from({ length: 500 }, (_unused, i) => storeEvent({ store: 'STRIPE', type: 'RENEWAL', event_timestamp: at(-400 - i) }));
    db.seed('subscription_events', events);
    expect(await sentenceOn(WEB)).toEqual(NOT_SAID);
  });
});

describe('an offer opened with the sentence', () => {
  it('keeps saying it on the platform that opened it, whatever the keys say since', async () => {
    const opened = await openOn(ANDROID);
    expect(opened.deadlineCopy).toBe(true);
    config('trial_comeback_deadline_copy', 'off');
    config('conversion_manual_checks', []);
    expect(await listed(ANDROID)).toMatchObject({ status: 'open', deadlineCopy: true, expiresAt: at(2) });
    // Another platform is judged by today's conditions.
    expect((await listed(WEB)).deadlineCopy).toBe(false);
    expect((await listed(IOS)).deadlineCopy).toBe(false);
    expect(stored().deadline_shown_at).toBe(NOW);
  });

  it('keeps it when the opened event row could not be written', async () => {
    const offer = await listed(ANDROID);
    db.failOn('conversion_offer_events', 'insert');
    expect((await ConversionOfferService.open(USER, offer.id, { surface: 'card' }, ANDROID)).deadlineCopy).toBe(true);
    config('trial_comeback_deadline_copy', 'off');
    expect(stored().opened_platform).toBe('android');
    expect((await listed(ANDROID)).deadlineCopy).toBe(true);
    expect((await listed(WEB)).deadlineCopy).toBe(false);
  });

  it('a later open elsewhere never moves or clears the stamp', async () => {
    await openOn(ANDROID);
    clock(at(0, 5));
    const again = await ConversionOfferService.open(USER, stored().id, { surface: 'push' }, IOS);
    expect(again).toMatchObject({ openedAt: NOW, expiresAt: at(2), deadlineCopy: false });
    expect(stored().deadline_shown_at).toBe(NOW);
  });

  it('after an unredeemed expiry the lockout is at least 90 days, even with the key lowered since', async () => {
    await openOn(ANDROID);
    config('trial_comeback_lockout_days', 0);
    clock(at(2, 1));
    // Before anything persists the expiry, the price is already withheld.
    expect(await inComebackLockout(USER, new Date(), 0)).toBe(true);
    expect(await ConversionOfferService.list(USER, ANDROID)).toMatchObject({ offers: [] });
    expect(stored()).toMatchObject({ status: 'expired', lockout_until: at(2 + DEADLINE_SHOWN_MIN_LOCKOUT_DAYS) });
    expect(DEADLINE_SHOWN_MIN_LOCKOUT_DAYS).toBe(90);

    // The pricing resolver refuses the exit-save price for the whole lockout, on every platform.
    for (const platform of ['android', 'ios', 'web'] as const) {
      const during = await resolvePaywallPricing({ userId: USER, platform, appVersion: '1.2.2', country: 'US', capable: true });
      expect(during.exitSave, platform).toBeNull();
      expect(during.offeringId).toBe(PRIMARY_OFFERING);
    }
    clock(at(91, 23));
    expect((await resolvePaywallPricing({ userId: USER, platform: 'android', appVersion: '1.2.2', country: 'US', capable: true })).exitSave).toBeNull();
    clock(at(92, 1));
    expect((await resolvePaywallPricing({ userId: USER, platform: 'android', appVersion: '1.2.2', country: 'US', capable: true })).exitSave).toMatchObject({ offeringId: EXIT_OFFERING });
  });

  it('a longer lockout key is used as it is', async () => {
    config('trial_comeback_lockout_days', 120);
    await openOn(WEB);
    clock(at(2, 1));
    expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 1, expired: 1 });
    expect(stored()).toMatchObject({ status: 'expired', lockout_until: at(122) });
  });

  it('stays listed and claimable until expires_at with the master or trial_comeback turned off', async () => {
    for (const key of ['conversion_sprint_enabled', 'trial_comeback']) {
      withDb(offersDb(DEADLINE_ON));
      clock(NOW);
      await openOn(ANDROID);
      config(key, 'off');
      clock(at(1, 23));
      expect(await listed(ANDROID), key).toMatchObject({ status: 'open', deadlineCopy: true, expiresAt: at(2) });
      expect(await ConversionOfferService.claim(USER, stored().id, { platform: 'android' }, ANDROID)).toMatchObject({ ok: true, expiresAt: at(2) });
      clock(at(2));
      await expect(ConversionOfferService.claim(USER, stored().id, { platform: 'android' }, ANDROID)).rejects.toMatchObject({ code: 'OFFER_EXPIRED', status: 410 });
      // Claimed minutes before the end: `expired` waits for a purchase of that claim, the price does not.
      expect(stored().status).toBe('open');
      expect(await inComebackLockout(USER, new Date(), 0)).toBe(true);
      clock(at(3, 2));
      expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 1, expired: 1 });
      expect(stored()).toMatchObject({ status: 'expired', lockout_until: at(92) });
    }
  });

  it('the pricing discount switch is the only hard stop: 403 at once', async () => {
    await openOn(ANDROID);
    config('paywall_exit_save_enabled', 'off');
    await expect(ConversionOfferService.claim(USER, stored().id, { platform: 'android' }, ANDROID)).rejects.toMatchObject({ code: 'OFFER_UNAVAILABLE', status: 403 });
    expect(await ConversionOfferService.list(USER, ANDROID)).toMatchObject({ offers: [] });
  });

  it('a redeemed offer leaves no lockout', async () => {
    await openOn(ANDROID);
    await ConversionOfferService.claim(USER, stored().id, { platform: 'android' }, ANDROID);
    db.seed('subscription_events', [storeEvent({ store: 'PLAY_STORE', offering: EXIT_OFFERING, event_timestamp: at(0, 0.1) })]);
    clock(at(0, 1));
    expect(await ConversionOfferService.reconcilePurchases(USER)).toMatchObject({ redeemed: 1 });
    expect(stored()).toMatchObject({ status: 'redeemed', lockout_until: null });
    expect(await inComebackLockout(USER, new Date(), 0)).toBe(false);
  });
});

describe('an offer opened without the sentence', () => {
  it('never gains it: the window started without the promise', async () => {
    config('trial_comeback_deadline_copy', 'off');
    expect(await sentenceOn(ANDROID)).toEqual(NOT_SAID);
    config('trial_comeback_deadline_copy', 'on');
    expect(await listed(ANDROID)).toMatchObject({ status: 'open', deadlineCopy: false });
    expect(await listed(WEB)).toMatchObject({ status: 'open', deadlineCopy: false });
    const again = await ConversionOfferService.open(USER, stored().id, { surface: 'card' }, ANDROID);
    expect(again.deadlineCopy).toBe(false);
    expect(stored().deadline_shown_at).toBeNull();
  });

  it('its lockout is the key as it is: 30 days by default, none at 0', async () => {
    await openOn(IOS);
    clock(at(2, 1));
    await ConversionOfferService.sweepExpired();
    expect(stored()).toMatchObject({ status: 'expired', deadline_shown_at: null, lockout_until: at(32) });

    withDb(offersDb([...DEADLINE_ON, rc('trial_comeback_lockout_days', 0)]));
    clock(NOW);
    await openOn(IOS);
    clock(at(2, 1));
    await ConversionOfferService.sweepExpired();
    expect(stored()).toMatchObject({ status: 'expired', lockout_until: null });
    expect(await inComebackLockout(USER, new Date(), 0)).toBe(false);
  });

  it('stops at once when the master is turned off', async () => {
    await openOn(IOS);
    config('conversion_sprint_enabled', 'off');
    expect(await ConversionOfferService.list(USER, IOS)).toMatchObject({ offers: [] });
    await expect(ConversionOfferService.claim(USER, stored().id, { platform: 'ios' }, IOS)).rejects.toMatchObject({ code: 'OFFER_UNAVAILABLE', status: 403 });
  });
});

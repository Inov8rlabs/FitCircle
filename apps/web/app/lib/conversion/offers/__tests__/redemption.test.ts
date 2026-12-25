/**
 * Redemption (docs/CONVERSION_SPRINT_SPEC.md §4.4): ConversionOfferService.reconcilePurchases
 * closes a live offer from the STORED subscription_events rows, so the answer is the same
 * whether the app's sync call or the RevenueCat webhook reached the server first.
 *
 * The webhook side (both exits of SubscriptionService.processRevenueCatEvent) is in
 * app/lib/services/__tests__/subscription-service.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inComebackLockout, resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { ConversionOfferService, resetOffersLog } from '../service';
import type { OfferRow } from '../types';

import { EXIT_OFFERING, LEGACY_OFFERING, NOW, OTHER_USER, type OffersDb, PRIMARY_OFFERING, TRIAL_ENDED, USER, at, offerRow, offersDb, offersOf, openOfferRow, storeEvent } from './fake-db';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

/** A store product id shared by two offerings (the Play case of pricing addendum §12): never a key. */
const SHARED_PRODUCT = 'one.shared.subscription';

let db: OffersDb;

const reconcile = () => ConversionOfferService.reconcilePurchases(USER);
const stored = () => offersOf(db)[0] as unknown as OfferRow;
/** An open offer claimed half an hour ago. */
const claimedRow = (over: Record<string, unknown> = {}) => openOfferRow({ claimed_at: at(0, -0.5), claimed_platform: 'ios', ...over });
/** A purchase stored a quarter of an hour ago. */
const purchase = (over: Parameters<typeof storeEvent>[0] = {}) => storeEvent({ id: 'buy', event_timestamp: at(0, -0.25), ...over });
const ledgerRow = (over: Record<string, unknown> = {}) => ({
  id: db.uuid(),
  user_id: USER,
  stripe_session_id: `cs_test_${db.uuid()}`,
  flow: 'comeback',
  plan: 'annual_save',
  offer_id: stored().id,
  status: 'completed',
  created_at: at(0, -0.4),
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  resetRemoteConfigCache();
  resetComebackStateLog();
  resetOffersLog();
  db = offersDb();
  vi.mocked(createAdminSupabase).mockReset();
  vi.mocked(createAdminSupabase).mockReturnValue(db as never);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  resetRemoteConfigCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the table of §4.4, App Store and Google Play', () => {
  const stores = ['APP_STORE', 'MAC_APP_STORE', 'PLAY_STORE'] as const;
  const types = ['INITIAL_PURCHASE', 'RENEWAL'] as const;

  it.each(stores.flatMap((store) => types.map((type) => [store, type] as const)))('%s %s of the exit-save offering, claimed within 24 hours: redeemed, match offering', async (store, type) => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ store, type, offering: EXIT_OFFERING })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_at: at(0, -0.25), redeemed_event_id: 'buy', redeemed_match: 'offering', void_reason: null, lockout_until: null, updated_at: NOW });
  });

  it.each(stores)('%s with no presented offering, claimed within 24 hours: redeemed, match claim_only', async (store) => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ store })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_event_id: 'buy', redeemed_match: 'claim_only' });
  });

  it.each([PRIMARY_OFFERING, LEGACY_OFFERING, 'some_other_offering'])('a different presented offering (%s): void purchased_other, even with a claim', async (offering) => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ store: 'PLAY_STORE', offering })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
    expect(stored()).toMatchObject({ status: 'void', void_reason: 'purchased_other', redeemed_at: null, redeemed_event_id: null, redeemed_match: null, lockout_until: null });
  });

  it('no claim: void, whatever was presented', async () => {
    for (const offering of [EXIT_OFFERING, null, PRIMARY_OFFERING]) {
      db = offersDb();
      vi.mocked(createAdminSupabase).mockReturnValue(db as never);
      db.seed('conversion_offers', [openOfferRow()]);
      db.seed('subscription_events', [purchase({ offering })]);
      expect(await reconcile(), String(offering)).toEqual({ checked: 1, redeemed: 0, voided: 1 });
      expect(stored()).toMatchObject({ status: 'void', void_reason: 'purchased_other' });
    }
  });

  it('a claim older than 24 hours at the purchase is not a claim', async () => {
    db.seed('conversion_offers', [claimedRow({ opened_at: at(-1, -6), expires_at: at(0, 18), claimed_at: at(-1, -1) })]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
    expect(stored().status).toBe('void');
  });

  it('a purchase made before the claim is not that claim', async () => {
    db.seed('conversion_offers', [claimedRow({ claimed_at: at(0, -0.1) })]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING, event_timestamp: at(0, -0.5) })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
  });

  it('a ready offer that was never opened is voided by a purchase', async () => {
    db.seed('conversion_offers', [offerRow()]);
    db.seed('subscription_events', [purchase({ offering: PRIMARY_OFFERING })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
    expect(stored()).toMatchObject({ status: 'void', void_reason: 'purchased_other', opened_at: null });
  });

  it('a sandbox purchase counts like a production one', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ environment: 'SANDBOX', offering: EXIT_OFFERING })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
  });
});

describe('the table of §4.4, lifetime', () => {
  it.each(['APP_STORE', 'PLAY_STORE', 'STRIPE'])('a NON_RENEWING_PURCHASE on %s voids the offer, claim or not', async (store) => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('web_checkout_sessions', [ledgerRow()]);
    db.seed('subscription_events', [purchase({ store, type: 'NON_RENEWING_PURCHASE', offering: EXIT_OFFERING })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
    expect(stored()).toMatchObject({ status: 'void', void_reason: 'purchased_other' });
  });
});

describe('the table of §4.4, Stripe: decided from the checkout ledger', () => {
  it('a ledger row that carries this offer: redeemed, match web_session, with or without a claim', async () => {
    for (const row of [openOfferRow(), claimedRow({ claimed_platform: 'web' })]) {
      db = offersDb();
      vi.mocked(createAdminSupabase).mockReturnValue(db as never);
      db.seed('conversion_offers', [row]);
      db.seed('web_checkout_sessions', [ledgerRow()]);
      db.seed('subscription_events', [purchase({ store: 'STRIPE' })]);
      expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
      expect(stored()).toMatchObject({ status: 'redeemed', redeemed_event_id: 'buy', redeemed_match: 'web_session', redeemed_at: at(0, -0.25) });
    }
  });

  it('a session still marked created decides nothing until the Stripe webhook completes it, then redeems', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.seed('web_checkout_sessions', [ledgerRow({ status: 'created' })]);
    db.seed('subscription_events', [purchase({ store: 'STRIPE' })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 0 });
    expect(stored().status).toBe('open');
    db.getRows('web_checkout_sessions')[0].status = 'completed';
    expect(await reconcile()).toMatchObject({ redeemed: 1 });
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_match: 'web_session' });
  });

  it('the offer checkout was left behind and another plan was bought on the web: void', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.seed('web_checkout_sessions', [ledgerRow({ status: 'created' }), ledgerRow({ id: db.uuid(), stripe_session_id: 'cs_test_other', offer_id: null, plan: 'monthly', status: 'completed' })]);
    db.seed('subscription_events', [purchase({ store: 'STRIPE' })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
    expect(stored()).toMatchObject({ status: 'void', void_reason: 'purchased_other' });
  });

  it('no ledger row for this offer: void, even with a claim', async () => {
    db.seed('conversion_offers', [claimedRow({ claimed_platform: 'web' })]);
    const mine = stored().id;
    db.seed('web_checkout_sessions', [
      ledgerRow({ offer_id: null, flow: 'upgrade', plan: 'annual' }), // a standard checkout
      ledgerRow({ offer_id: db.uuid() }), // some other offer
      ledgerRow({ user_id: OTHER_USER }), // this offer id on another person's row
      ledgerRow({ status: 'expired' }), // a session that was abandoned
    ]);
    db.seed('subscription_events', [purchase({ store: 'STRIPE' })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
    expect(stored()).toMatchObject({ id: mine, status: 'void', void_reason: 'purchased_other' });
  });

  it('the ledger table is missing (migration 154 not applied): void', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.dropTable('web_checkout_sessions');
    db.seed('subscription_events', [purchase({ store: 'STRIPE' })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 1 });
  });

  it('the ledger cannot be read: nothing is decided, and the next call decides', async () => {
    db.seed('conversion_offers', [openOfferRow()]);
    db.seed('web_checkout_sessions', [ledgerRow()]);
    db.seed('subscription_events', [purchase({ store: 'STRIPE' })]);
    db.failOn('web_checkout_sessions', 'select');
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 0 });
    expect(stored().status).toBe('open');
    db.heal();
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
  });

  it('an App Store purchase never reads the ledger', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    db.clearLog();
    await reconcile();
    expect(db.reads).toEqual(['conversion_offers', 'subscription_events']);
  });
});

describe('what never counts', () => {
  it.each([
    ['a promotional grant', { store: 'PROMOTIONAL' }],
    ['a rewarded pass written as a purchase event', { store: 'PROMOTIONAL', type: 'NON_RENEWING_PURCHASE' }],
    ['a plan change', { type: 'PRODUCT_CHANGE', offering: EXIT_OFFERING }],
    ['a resumed renewal', { type: 'UNCANCELLATION', offering: EXIT_OFFERING }],
    ['a cancellation', { type: 'CANCELLATION' }],
    ['an expiration', { type: 'EXPIRATION' }],
    ['a billing issue', { type: 'BILLING_ISSUE' }],
    ['an Amazon purchase', { store: 'AMAZON' }],
    ['a purchase from before the trial ended', { event_timestamp: at(-5), offering: EXIT_OFFERING }],
    ['the purchase event that started the ended trial', { event_timestamp: at(-10), period: 'TRIAL', offering: PRIMARY_OFFERING }],
    ["another person's purchase", { user_id: OTHER_USER, offering: EXIT_OFFERING }],
  ])('%s leaves the offer as it is', async (_name, over) => {
    db.seed('conversion_offers', [claimedRow()]);
    const before = { ...stored() };
    db.seed('subscription_events', [purchase(over)]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 0 });
    expect(stored()).toEqual(before);
    expect(db.writes).toEqual([]);
  });

  it('nothing is decided from a product id: one product, two offerings, two outcomes', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ store: 'PLAY_STORE', offering: EXIT_OFFERING, raw: { product_id: SHARED_PRODUCT } })]);
    expect(await reconcile()).toMatchObject({ redeemed: 1, voided: 0 });

    db = offersDb();
    vi.mocked(createAdminSupabase).mockReturnValue(db as never);
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ store: 'PLAY_STORE', offering: PRIMARY_OFFERING, raw: { product_id: SHARED_PRODUCT } })]);
    expect(await reconcile()).toMatchObject({ redeemed: 0, voided: 1 });
  });

  it('the profile is neither read nor written: the decision is the stored events alone', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    db.clearLog();
    await reconcile();
    expect(db.reads).not.toContain('profiles');
    expect(db.writes.map((w) => w.table)).toEqual(['conversion_offers']);
  });
});

describe('which purchase decides', () => {
  it('the first store purchase after the anchor, not a later one', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [
      purchase({ id: 'renewal', type: 'RENEWAL', offering: PRIMARY_OFFERING, event_timestamp: at(0, -0.1) }),
      purchase({ id: 'first', offering: EXIT_OFFERING, event_timestamp: at(0, -0.3) }),
      purchase({ id: 'grant', store: 'PROMOTIONAL', event_timestamp: at(0, -0.4) }),
    ]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
    expect(stored()).toMatchObject({ redeemed_event_id: 'first', redeemed_at: at(0, -0.3) });
  });

  it('an admin-issued offer is anchored at its issue: an earlier purchase does not close it, a later one does', async () => {
    db.seed('conversion_offers', [claimedRow({ created_via: 'admin', anchor_at: at(0, -2) })]);
    db.seed('subscription_events', [purchase({ id: 'old', offering: PRIMARY_OFFERING, event_timestamp: at(-2) })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 0, voided: 0 });
    db.seed('subscription_events', [purchase({ id: 'new', offering: EXIT_OFFERING })]);
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
    expect(stored().redeemed_event_id).toBe('new');
  });
});

describe('idempotent and safe', () => {
  it('a second call changes nothing', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    await reconcile();
    const after = { ...stored() };
    db.clearLog();
    vi.setSystemTime(new Date(at(0, 5)));
    expect(await reconcile()).toEqual({ checked: 0, redeemed: 0, voided: 0 });
    expect(stored()).toEqual(after);
    expect(db.writes).toEqual([]);
  });

  it('two calls at the same moment close the offer once', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    const results = await Promise.all([reconcile(), reconcile()]);
    expect(results.reduce((n, r) => n + r.redeemed, 0)).toBe(1);
    expect(stored().status).toBe('redeemed');
  });

  it('a redeemed offer is never turned into void or expired afterwards', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    await reconcile();
    db.seed('subscription_events', [purchase({ id: 'later', type: 'RENEWAL', offering: PRIMARY_OFFERING, event_timestamp: at(0, 1) })]);
    vi.setSystemTime(new Date(at(3)));
    await reconcile();
    expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 0, expired: 0 });
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_event_id: 'buy', lockout_until: null });
    // A redeemed offer does not withhold the exit-save price later.
    expect(await inComebackLockout(USER, new Date(), 30)).toBe(false);
  });

  it('never throws: a failed read is reported and the row is left', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    db.failOn('subscription_events', 'select');
    const result = await reconcile();
    expect(result).toMatchObject({ checked: 1, redeemed: 0, voided: 0 });
    expect(result.error).toMatch(/purchase events read failed/);
    expect(stored().status).toBe('open');
  });

  it('never throws: a failed write is reported, and the next call closes the offer', async () => {
    db.seed('conversion_offers', [claimedRow()]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    db.failOnce('conversion_offers', 'update');
    const failed = await reconcile();
    expect(failed).toMatchObject({ checked: 1, redeemed: 0, voided: 0 });
    expect(failed.error).toMatch(/offer redeem failed/);
    expect(stored().status).toBe('open');
    expect(await reconcile()).toEqual({ checked: 1, redeemed: 1, voided: 0 });
  });

  it('never throws: no database client', async () => {
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no service key');
    });
    expect(await reconcile()).toEqual({ checked: 0, redeemed: 0, voided: 0, error: 'no service key' });
  });

  it('a person with no offer, or only closed ones, costs one read', async () => {
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    db.clearLog();
    expect(await reconcile()).toEqual({ checked: 0, redeemed: 0, voided: 0 });
    expect(db.reads).toEqual(['conversion_offers']);
    db.seed('conversion_offers', [offerRow({ status: 'expired', lockout_until: at(20) })]);
    db.clearLog();
    expect(await reconcile()).toEqual({ checked: 0, redeemed: 0, voided: 0 });
    expect(db.reads).toEqual(['conversion_offers']);
    expect(offersOf(db)[0]).toMatchObject({ status: 'expired', lockout_until: at(20) });
  });

  it("only the person's own offers are touched", async () => {
    db.seed('conversion_offers', [claimedRow(), claimedRow({ user_id: OTHER_USER })]);
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    await reconcile();
    expect(offersOf(db, USER)[0].status).toBe('redeemed');
    expect(offersOf(db, OTHER_USER)[0].status).toBe('open');
  });
});

describe('expiry and a purchase', () => {
  it('the anchor of the default offer is the end of the trial', () => {
    expect(offerRow().anchor_at).toBe(TRIAL_ENDED);
  });

  it('the window passed and a claimed purchase is stored: redeemed, with no lockout', async () => {
    db.seed('conversion_offers', [openOfferRow({ claimed_at: at(-1), claimed_platform: 'android' }, 50)]);
    db.seed('subscription_events', [purchase({ store: 'PLAY_STORE', offering: EXIT_OFFERING, event_timestamp: at(-1, 0.5) })]);
    expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 1, expired: 0, redeemed: 1, voided: 0 });
    expect(stored()).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', lockout_until: null });
    expect(await inComebackLockout(USER, new Date(), 30)).toBe(false);
  });

  it('the window passed and an unclaimed purchase is stored: void, with no lockout', async () => {
    db.seed('conversion_offers', [openOfferRow({}, 50)]);
    db.seed('subscription_events', [purchase({ offering: PRIMARY_OFFERING, event_timestamp: at(-1) })]);
    expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 1, expired: 0, redeemed: 0, voided: 1 });
    expect(stored()).toMatchObject({ status: 'void', lockout_until: null });
    expect(await inComebackLockout(USER, new Date(), 30)).toBe(false);
  });

  describe('claimed just before the end, the purchase finishes after it', () => {
    /** Opened 48 h and 30 min ago; claimed 10 minutes before the end. */
    const lateClaim = (over: Record<string, unknown> = {}) => openOfferRow({ claimed_at: at(0, -0.5 - 1 / 6), claimed_platform: 'ios', ...over }, 48.5);
    const EXPIRES = at(0, -0.5);

    it('the row is held: nothing is served and the price is withheld, but expired is not written', async () => {
      db.seed('conversion_offers', [lateClaim()]);
      expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 1, expired: 0, held: 1 });
      expect(await ConversionOfferService.list(USER, { platform: 'ios', appVersion: '1.2.2', country: 'US' })).toMatchObject({ offers: [] });
      expect(stored().status).toBe('open');
      expect(await inComebackLockout(USER, new Date(), 30)).toBe(true);
    });

    it('a store purchase then redeems it, with no lockout', async () => {
      db.seed('conversion_offers', [lateClaim()]);
      await ConversionOfferService.sweepExpired();
      db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING, event_timestamp: NOW })]);
      expect(await reconcile()).toMatchObject({ redeemed: 1 });
      expect(stored()).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', lockout_until: null });
      expect(await inComebackLockout(USER, new Date(), 30)).toBe(false);
    });

    it('a Stripe purchase does too', async () => {
      db.seed('conversion_offers', [lateClaim({ claimed_platform: 'web' })]);
      db.seed('web_checkout_sessions', [ledgerRow({ status: 'created' })]);
      await ConversionOfferService.sweepExpired();
      db.getRows('web_checkout_sessions')[0].status = 'completed';
      db.seed('subscription_events', [purchase({ store: 'STRIPE', event_timestamp: NOW })]);
      expect(await reconcile()).toMatchObject({ redeemed: 1 });
      expect(stored()).toMatchObject({ status: 'redeemed', redeemed_match: 'web_session' });
    });

    it('no purchase within the claim period and its grace: expired, the lockout counted from expires_at', async () => {
      db.seed('conversion_offers', [lateClaim()]);
      vi.setSystemTime(new Date(at(1, 2)));
      expect(await ConversionOfferService.sweepExpired({ dryRun: true })).toMatchObject({ due: 1 });
      expect(stored().status).toBe('open');
      expect(await ConversionOfferService.sweepExpired()).toMatchObject({ due: 1, expired: 1 });
      expect(stored()).toMatchObject({ status: 'expired', lockout_until: new Date(Date.parse(EXPIRES) + 30 * 86_400_000).toISOString() });
    });
  });

  it('the purchase arrives after expired was persisted: the row stays expired (nothing is re-armed)', async () => {
    db.seed('conversion_offers', [openOfferRow({}, 50)]);
    await ConversionOfferService.sweepExpired();
    expect(stored().status).toBe('expired');
    db.seed('subscription_events', [purchase({ offering: EXIT_OFFERING })]);
    expect(await reconcile()).toEqual({ checked: 0, redeemed: 0, voided: 0 });
    expect(stored().status).toBe('expired');
  });
});

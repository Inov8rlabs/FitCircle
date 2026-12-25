import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EXIT_OFFERING, OffersDb, PRIMARY_OFFERING, offerRow, offersOf } from '../../conversion/offers/__tests__/fake-db';
import { ConversionOfferService } from '../../conversion/offers/service';
import type { OfferRow } from '../../conversion/offers/types';
import { SubscriptionService, type RevenueCatEvent } from '../subscription-service';

import { FakeDb, getDb, setDb } from './fake-supabase-admin';

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock('@sentry/nextjs', () => sentry);

vi.mock('../../supabase-admin', async () => {
  const { getDb } = await import('./fake-supabase-admin');
  return { createAdminSupabase: () => getDb().client() };
});

const USER = '11111111-2222-3333-4444-555555555555';
const T0 = Date.UTC(2026, 7, 1, 12, 0, 0); // event_timestamp base

let eventSeq = 0;
function rcEvent(overrides: Partial<RevenueCatEvent>): RevenueCatEvent {
  eventSeq += 1;
  return {
    id: `evt_${eventSeq}`,
    type: 'INITIAL_PURCHASE',
    app_user_id: USER,
    product_id: 'pro_annual_5999',
    period_type: 'NORMAL',
    event_timestamp_ms: T0 + eventSeq * 60_000, // strictly increasing unless overridden
    purchased_at_ms: T0,
    expiration_at_ms: T0 + 365 * 24 * 3600 * 1000,
    store: 'APP_STORE',
    environment: 'PRODUCTION',
    price: 59.99,
    currency: 'USD',
    ...overrides,
  };
}

function profile() {
  return getDb().profiles.get(USER)!;
}

/**
 * The billing FakeDb plus the comeback offer tables (migrations 153 and 154), which the purchase
 * follower reads after a stored purchase event. They are served by the offers suites' database, so
 * the reconcile below is the real ConversionOfferService against rows shaped like migration 153.
 */
const OFFER_TABLES = new Set(['conversion_offers', 'conversion_offer_events', 'web_checkout_sessions']);
class BillingDb extends FakeDb {
  readonly offers = new OffersDb();
  override client() {
    const billing = super.client();
    return { from: (table: string) => (OFFER_TABLES.has(table) ? this.offers.from(table) : billing.from(table)) } as ReturnType<FakeDb['client']>;
  }
}
let offers: OffersDb;

beforeEach(() => {
  const db = new BillingDb();
  offers = db.offers;
  db.profiles.set(USER, {
    id: USER,
    subscription_tier: 'free',
    subscription_status: null,
    subscription_expires_at: null,
    subscription_will_renew: false,
    subscription_synced_at: null,
  });
  setDb(db);
  eventSeq = 0;
  sentry.captureMessage.mockClear();
  vi.restoreAllMocks();
});

describe('SubscriptionService.processRevenueCatEvent — event mapping', () => {
  it('INITIAL_PURCHASE with trial → premium/trialing, will_renew, $0 payment row', async () => {
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ period_type: 'TRIAL', price: 0 })
    );
    expect(outcome).toBe('applied');
    expect(profile().subscription_tier).toBe('premium');
    expect(profile().subscription_status).toBe('trialing');
    expect(profile().subscription_will_renew).toBe(true);
    expect(profile().subscription_platform).toBe('app_store');
    expect(getDb().payments).toHaveLength(1);
    expect(getDb().payments[0].amount).toBe(0);
    expect(getDb().payments[0].type).toBe('subscription');
  });

  it('INITIAL_PURCHASE at a launch-discount price records the discounted amount', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({ price: 39.99 }));
    expect(getDb().payments[0].amount).toBe(39.99);
    expect(profile().subscription_status).toBe('active');
  });

  it('RENEWAL after intro period records full price and stays active', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({ price: 39.99 }));
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'RENEWAL', price: 59.99 }));
    expect(profile().subscription_status).toBe('active');
    expect(profile().subscription_will_renew).toBe(true);
    expect(getDb().payments).toHaveLength(2);
    expect(getDb().payments[1].amount).toBe(59.99);
  });

  it('CANCELLATION(UNSUBSCRIBE) keeps premium access, only flips will_renew', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' })
    );
    expect(profile().subscription_tier).toBe('premium');
    expect(profile().subscription_will_renew).toBe(false);
    expect(getDb().payments).toHaveLength(1); // no refund row
  });

  it('CANCELLATION(CUSTOMER_SUPPORT) downgrades immediately with a refund row', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT' })
    );
    expect(profile().subscription_tier).toBe('free');
    expect(profile().subscription_status).toBe('cancelled');
    expect(getDb().payments).toHaveLength(2);
    expect(getDb().payments[1].type).toBe('refund');
    expect(getDb().payments[1].status).toBe('refunded');
  });

  it('UNCANCELLATION restores will_renew', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' })
    );
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'UNCANCELLATION' }));
    expect(profile().subscription_will_renew).toBe(true);
    expect(profile().subscription_tier).toBe('premium');
  });

  it('EXPIRATION downgrades to free/cancelled', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'EXPIRATION' }));
    expect(profile().subscription_tier).toBe('free');
    expect(profile().subscription_status).toBe('cancelled');
    expect(profile().subscription_will_renew).toBe(false);
  });

  it('BILLING_ISSUE → past_due with the grace-period expiry, access retained', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    const grace = T0 + 16 * 24 * 3600 * 1000;
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'BILLING_ISSUE', grace_period_expiration_at_ms: grace })
    );
    expect(profile().subscription_tier).toBe('premium'); // unchanged
    expect(profile().subscription_status).toBe('past_due');
    expect(profile().subscription_expires_at).toBe(new Date(grace).toISOString());
  });

  it('NON_RENEWING_PURCHASE (lifetime) → premium forever, expires_at NULL', async () => {
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'NON_RENEWING_PURCHASE', product_id: 'pro_lifetime_149', price: 149.99, expiration_at_ms: null })
    );
    expect(profile().subscription_tier).toBe('premium');
    expect(profile().subscription_expires_at).toBeNull();
    expect(profile().subscription_will_renew).toBe(false);
    expect(getDb().payments[0].amount).toBe(149.99);
  });

  it('PRODUCT_CHANGE records the pending product without a payment row', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'PRODUCT_CHANGE', new_product_id: 'pro_monthly_999' })
    );
    expect(profile().subscription_product_id).toBe('pro_monthly_999');
    expect(getDb().payments).toHaveLength(1);
  });

  it('TRANSFER downgrades the losing account', async () => {
    getDb().profiles.get(USER)!.subscription_tier = 'premium';
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'TRANSFER', app_user_id: '$RCAnonymousID:abc', transferred_from: [USER], transferred_to: [] })
    );
    expect(outcome).toBe('applied');
    expect(profile().subscription_tier).toBe('free');
    expect(profile().subscription_status).toBe('cancelled');
  });
});

describe('SubscriptionService.processRevenueCatEvent — store extensions and recoveries', () => {
  const DAY = 24 * 3600 * 1000;

  it('SUBSCRIPTION_EXTENDED (Play deferred the trial charge) moves the expiry, stays trialing', async () => {
    const trialEnd = T0 + 7 * DAY;
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ period_type: 'TRIAL', price: 0, store: 'PLAY_STORE', expiration_at_ms: trialEnd })
    );
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'SUBSCRIPTION_EXTENDED', period_type: 'TRIAL', price: 0, store: 'PLAY_STORE', expiration_at_ms: trialEnd + DAY })
    );
    expect(outcome).toBe('applied');
    expect(profile().subscription_tier).toBe('premium');
    expect(profile().subscription_status).toBe('trialing');
    expect(profile().subscription_expires_at).toBe(new Date(trialEnd + DAY).toISOString());
    expect(profile().subscription_will_renew).toBe(true);
    expect(getDb().payments).toHaveLength(1); // no payment row for an extension
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('SUBSCRIPTION_EXTENDED on a paid period stays active', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    const newEnd = T0 + 400 * DAY;
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'SUBSCRIPTION_EXTENDED', expiration_at_ms: newEnd }));
    expect(profile().subscription_status).toBe('active');
    expect(profile().subscription_expires_at).toBe(new Date(newEnd).toISOString());
  });

  it('SUBSCRIPTION_EXTENDED then RENEWAL converts the trial', async () => {
    const trialEnd = T0 + 7 * DAY;
    await SubscriptionService.processRevenueCatEvent(rcEvent({ period_type: 'TRIAL', price: 0, expiration_at_ms: trialEnd }));
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'SUBSCRIPTION_EXTENDED', period_type: 'TRIAL', expiration_at_ms: trialEnd + DAY }));
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'RENEWAL', period_type: 'NORMAL', price: 29.99, is_trial_conversion: true, expiration_at_ms: trialEnd + 365 * DAY })
    );
    expect(profile().subscription_status).toBe('active');
    expect(getDb().payments.at(-1)?.amount).toBe(29.99);
  });

  it('SUBSCRIPTION_EXTENDED without an expiry changes nothing', async () => {
    await SubscriptionService.processRevenueCatEvent(rcEvent({}));
    const before = { ...profile() };
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'SUBSCRIPTION_EXTENDED', expiration_at_ms: null }));
    expect(profile().subscription_expires_at).toBe(before.subscription_expires_at);
  });

  it('TEMPORARY_ENTITLEMENT_GRANT gives short access with no payment row', async () => {
    const end = T0 + DAY;
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'TEMPORARY_ENTITLEMENT_GRANT', store: 'PLAY_STORE', expiration_at_ms: end })
    );
    expect(outcome).toBe('applied');
    expect(profile().subscription_tier).toBe('premium');
    expect(profile().subscription_status).toBe('active');
    expect(profile().subscription_expires_at).toBe(new Date(end).toISOString());
    expect(profile().subscription_platform).toBe('play_store');
    expect(getDb().payments).toHaveLength(0);
  });

  it('REFUND_REVERSED re-syncs the user from RevenueCat', async () => {
    const sync = vi.spyOn(SubscriptionService, 'syncFromRevenueCat').mockResolvedValue();
    const outcome = await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'REFUND_REVERSED' }));
    expect(outcome).toBe('applied');
    expect(sync).toHaveBeenCalledWith(USER);
  });

  it.each(['INVOICE_ISSUANCE', 'VIRTUAL_CURRENCY_TRANSACTION', 'EXPERIMENT_ENROLLMENT', 'TEST'])(
    '%s is a known no-op: ignored, not reported',
    async (type) => {
      expect(await SubscriptionService.processRevenueCatEvent(rcEvent({ type }))).toBe('ignored');
      expect(sentry.captureMessage).not.toHaveBeenCalled();
    }
  );

  it('an unreviewed event type is recorded and reported to Sentry', async () => {
    expect(await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'SOME_FUTURE_EVENT' }))).toBe('ignored');
    expect(getDb().subscription_events.size).toBe(1);
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'revenuecat_unhandled_event: SOME_FUTURE_EVENT',
      expect.objectContaining({ level: 'warning' })
    );
  });
});

describe('SubscriptionService.processRevenueCatEvent — safety guarantees', () => {
  it('is idempotent: the same event id applied twice is a no-op with one payment row', async () => {
    const event = rcEvent({});
    expect(await SubscriptionService.processRevenueCatEvent(event)).toBe('applied');
    expect(await SubscriptionService.processRevenueCatEvent(event)).toBe('already_processed');
    expect(getDb().payments).toHaveLength(1);
  });

  it('skips stale out-of-order events (RENEWAL@t2 then CANCELLATION@t1)', async () => {
    await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'RENEWAL', event_timestamp_ms: T0 + 2_000_000 })
    );
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', event_timestamp_ms: T0 + 1_000_000 })
    );
    expect(outcome).toBe('stale_event');
    expect(profile().subscription_will_renew).toBe(true); // cancellation NOT applied
  });

  it('an out-of-order event re-reads RevenueCat instead of being lost (BILLING_ISSUE landing after CANCELLATION)', async () => {
    const sync = vi.spyOn(SubscriptionService, 'syncFromRevenueCat').mockResolvedValue();
    await SubscriptionService.processRevenueCatEvent(rcEvent({ period_type: 'TRIAL', price: 0, store: 'PLAY_STORE' }));
    // RevenueCat emitted BILLING_ISSUE (t) then CANCELLATION(BILLING_ERROR) (t + 14 ms); the cancellation arrived first.
    const t = T0 + 5_000_000;
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'CANCELLATION', cancel_reason: 'BILLING_ERROR', store: 'PLAY_STORE', event_timestamp_ms: t + 14 }));
    expect(sync).not.toHaveBeenCalled();
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'BILLING_ISSUE', store: 'PLAY_STORE', event_timestamp_ms: t, grace_period_expiration_at_ms: t + 13 * 86_400_000 })
    );
    expect(outcome).toBe('stale_event');
    expect(sync).toHaveBeenCalledWith(USER);
  });

  it('a failed resync on a stale event is swallowed (reconcile cron is the backstop)', async () => {
    vi.spyOn(SubscriptionService, 'syncFromRevenueCat').mockRejectedValue(new Error('REVENUECAT_SECRET_API_KEY is not configured'));
    await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'RENEWAL', event_timestamp_ms: T0 + 2_000_000 }));
    await expect(
      SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', event_timestamp_ms: T0 + 1_000_000 }))
    ).resolves.toBe('stale_event');
  });

  it('records but skips events for unknown / anonymous app_user_ids', async () => {
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ app_user_id: '$RCAnonymousID:xyz' })
    );
    expect(outcome).toBe('unknown_user');
    expect(profile().subscription_tier).toBe('free');
    expect(getDb().subscription_events.size).toBe(1); // audit row still written
  });

  it('records but skips events for UUIDs with no profile', async () => {
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ app_user_id: '99999999-9999-9999-9999-999999999999' })
    );
    expect(outcome).toBe('unknown_user');
  });

  it('with apply:false (sandbox-in-prod) records the event but changes nothing', async () => {
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ environment: 'SANDBOX' }),
      { apply: false }
    );
    expect(outcome).toBe('ignored');
    expect(profile().subscription_tier).toBe('free');
    expect(getDb().subscription_events.size).toBe(1);
  });

  it('ignores TEST events', async () => {
    expect(await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'TEST' }))).toBe('ignored');
    expect(profile().subscription_tier).toBe('free');
  });

  it('ignores unrecognized event types without touching the profile', async () => {
    expect(
      await SubscriptionService.processRevenueCatEvent(rcEvent({ type: 'SOME_FUTURE_EVENT' }))
    ).toBe('ignored');
    expect(profile().subscription_tier).toBe('free');
  });
});

describe('SubscriptionService.processRevenueCatEvent — unknown users', () => {
  it("records a UUID app_user_id that has no profile with user_id = null (RevenueCat's test event)", async () => {
    const stranger = '72ac2ef4-6c0e-4949-a6db-d951f23774c4';
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ type: 'TEST', app_user_id: stranger, environment: 'SANDBOX' }),
      { apply: false }
    );
    expect(outcome).toBe('ignored');
    const row = [...getDb().subscription_events.values()][0] as any;
    expect(row.user_id).toBeNull(); // would violate subscription_events_user_id_fkey otherwise
  });

  it('a real event for a UUID with no profile is recorded and skipped', async () => {
    const outcome = await SubscriptionService.processRevenueCatEvent(
      rcEvent({ app_user_id: '72ac2ef4-6c0e-4949-a6db-d951f23774c4' })
    );
    expect(outcome).toBe('unknown_user');
    expect(getDb().subscription_events.size).toBe(1);
  });
});

describe('SubscriptionService.syncFromRevenueCat: trial dates when the app syncs before the webhook', () => {
  const DAY = 86_400_000;
  const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
  const syncTrial = async (expiresAt: string) => {
    vi.spyOn(SubscriptionService, 'fetchRevenueCatState').mockResolvedValue({ active: true, trialing: true, expiresAt, willRenew: true, platform: 'play_store', productId: 'test.pro.annual' });
    await SubscriptionService.syncFromRevenueCat(USER);
  };

  it('a second trial starts now; the start of the first one is not kept', async () => {
    Object.assign(profile(), { trial_started_at: iso(-42 * DAY), trial_ends_at: iso(-35 * DAY) });
    const ends = iso(3 * DAY);
    await syncTrial(ends);
    expect(profile().trial_ends_at).toBe(ends);
    expect(Date.now() - Date.parse(String(profile().trial_started_at))).toBeLessThan(60_000);
  });

  it('the running trial keeps its start when only its end moves', async () => {
    const started = iso(-2 * DAY);
    Object.assign(profile(), { trial_started_at: started, trial_ends_at: iso(1 * DAY) });
    const ends = iso(5 * DAY);
    await syncTrial(ends);
    expect(profile()).toMatchObject({ trial_started_at: started, trial_ends_at: ends });
  });
});

describe('SubscriptionService.processRevenueCatEvent: comeback offer follower (CONVERSION_SPRINT_SPEC §4.4)', () => {
  const HOUR = 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  /** When the store purchase happened: one hour after T0. */
  const PURCHASED = T0 + HOUR;
  const purchase = (overrides: Partial<RevenueCatEvent> = {}) =>
    rcEvent({ id: 'evt_buy', store: 'PLAY_STORE', event_timestamp_ms: PURCHASED, purchased_at_ms: PURCHASED, price: 29.99, ...overrides });
  /** An offer for a trial that ended three days before T0, opened two hours before T0. `claimedAt` null = never claimed. */
  const seedOffer = (claimedAt: number | null = T0, over: Record<string, unknown> = {}) => {
    offers.seed('conversion_offers', [
      offerRow({
        user_id: USER,
        anchor_at: iso(T0 - 72 * HOUR),
        open_by: iso(T0 + 11 * 24 * HOUR),
        status: 'open',
        opened_at: iso(T0 - 2 * HOUR),
        opened_surface: 'card',
        expires_at: iso(T0 + 46 * HOUR),
        claimed_at: claimedAt === null ? null : iso(claimedAt),
        claimed_platform: claimedAt === null ? null : 'android',
        created_at: iso(T0 - 48 * HOUR),
        updated_at: iso(T0 - 2 * HOUR),
        ...over,
      }),
    ]);
  };
  const offer = () => offersOf(offers, USER)[0] as unknown as OfferRow;
  /** The app's POST /subscriptions/sync, with RevenueCat's answer stubbed: it stamps subscription_synced_at = now. */
  const appSyncsFirst = async () => {
    vi.spyOn(SubscriptionService, 'fetchRevenueCatState').mockResolvedValue({
      active: true,
      trialing: false,
      expiresAt: iso(PURCHASED + 365 * 24 * HOUR),
      willRenew: true,
      platform: 'play_store',
      productId: 'pro_annual_5999',
    });
    await SubscriptionService.syncFromRevenueCat(USER);
    expect(profile().subscription_tier).toBe('premium');
    expect(Date.parse(String(profile().subscription_synced_at))).toBeGreaterThan(PURCHASED);
  };

  it('the app syncs first, then the webhook arrives with the earlier purchase timestamp: stale_event, and the claimed offer is redeemed', async () => {
    seedOffer();
    await appSyncsFirst();
    const outcome = await SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING }));
    expect(outcome).toBe('stale_event');
    expect(getDb().payments).toHaveLength(0); // the stale exit returns before mapEvent and the payments insert
    expect(getDb().subscription_events.has('evt_buy')).toBe(true); // but the purchase event is stored
    expect(offer()).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', redeemed_event_id: 'evt_buy', redeemed_at: iso(PURCHASED), lockout_until: null });
  });

  it('the webhook arrives first: applied, the payments row exists, and the claimed offer is redeemed', async () => {
    seedOffer();
    const outcome = await SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING }));
    expect(outcome).toBe('applied');
    expect(getDb().payments).toHaveLength(1);
    expect(profile().subscription_tier).toBe('premium');
    expect(offer()).toMatchObject({ status: 'redeemed', redeemed_match: 'offering', redeemed_event_id: 'evt_buy' });
  });

  it('both orders give the same answer for every row of the table', async () => {
    const cases: Array<{ name: string; claimedAt: number | null; event: Partial<RevenueCatEvent>; expected: Record<string, unknown> }> = [
      { name: 'no presented offering, claimed', claimedAt: T0, event: {}, expected: { status: 'redeemed', redeemed_match: 'claim_only' } },
      { name: 'another offering, claimed', claimedAt: T0, event: { presented_offering_id: PRIMARY_OFFERING }, expected: { status: 'void', void_reason: 'purchased_other' } },
      { name: 'the exit-save offering, never claimed', claimedAt: null, event: { presented_offering_id: EXIT_OFFERING }, expected: { status: 'void', void_reason: 'purchased_other' } },
      { name: 'a claim older than 24 hours', claimedAt: PURCHASED - 25 * HOUR, event: { presented_offering_id: EXIT_OFFERING }, expected: { status: 'void', void_reason: 'purchased_other' } },
      { name: 'lifetime', claimedAt: T0, event: { type: 'NON_RENEWING_PURCHASE', presented_offering_id: EXIT_OFFERING }, expected: { status: 'void', void_reason: 'purchased_other' } },
      { name: 'a renewal of the exit-save offering, claimed', claimedAt: T0, event: { type: 'RENEWAL', store: 'APP_STORE', presented_offering_id: EXIT_OFFERING }, expected: { status: 'redeemed', redeemed_match: 'offering' } },
    ];
    for (const syncFirst of [true, false]) {
      for (const c of cases) {
        const db = new BillingDb();
        db.profiles.set(USER, { id: USER, subscription_tier: 'free', subscription_status: null, subscription_expires_at: null, subscription_will_renew: false, subscription_synced_at: null });
        setDb(db);
        offers = db.offers;
        vi.restoreAllMocks();
        seedOffer(c.claimedAt);
        if (syncFirst) await appSyncsFirst();
        const outcome = await SubscriptionService.processRevenueCatEvent(purchase(c.event));
        expect(outcome, `${c.name}, sync first ${syncFirst}`).toBe(syncFirst ? 'stale_event' : 'applied');
        expect(offer(), `${c.name}, sync first ${syncFirst}`).toMatchObject(c.expected);
      }
    }
  });

  it('nothing keys on a product id: one product under two offerings gives two outcomes', async () => {
    seedOffer();
    await SubscriptionService.processRevenueCatEvent(purchase({ product_id: 'one.shared.subscription', presented_offering_id: PRIMARY_OFFERING }));
    expect(offer().status).toBe('void');

    const db = new BillingDb();
    db.profiles.set(USER, { id: USER, subscription_tier: 'free', subscription_status: null, subscription_expires_at: null, subscription_will_renew: false, subscription_synced_at: null });
    setDb(db);
    offers = db.offers;
    seedOffer();
    await SubscriptionService.processRevenueCatEvent(purchase({ product_id: 'one.shared.subscription', presented_offering_id: EXIT_OFFERING }));
    expect(offer().status).toBe('redeemed');
  });

  it('when the reconcile rejects on the applied path, the outcome is still applied and the payments row exists', async () => {
    seedOffer();
    const reconcile = vi.spyOn(ConversionOfferService, 'reconcilePurchases').mockRejectedValue(new Error('offers service down'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const outcome = await SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING }));
    expect(outcome).toBe('applied');
    expect(reconcile).toHaveBeenCalledWith(USER);
    expect(getDb().payments).toHaveLength(1);
    expect(getDb().payments[0]).toMatchObject({ metadata: { rc_event_id: 'evt_buy' } });
    expect(profile().subscription_tier).toBe('premium');
    expect(profile().subscription_status).toBe('active');
    expect(offer().status).toBe('open'); // left for the next reconcile (the offers fetch, the cron)
    expect(logged).toHaveBeenCalledWith('[SubscriptionService] comeback offer reconcile failed:', 'offers service down');
  });

  it('when the reconcile rejects on the stale path, the outcome is still stale_event', async () => {
    seedOffer();
    await appSyncsFirst();
    vi.spyOn(ConversionOfferService, 'reconcilePurchases').mockRejectedValue(new Error('offers service down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING }))).resolves.toBe('stale_event');
    expect(profile().subscription_tier).toBe('premium');
  });

  it('a database failure inside the reconcile changes nothing either: applied, payments row, offer left open', async () => {
    seedOffer();
    offers.failOn('conversion_offers', 'update');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const outcome = await SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING }));
    expect(outcome).toBe('applied');
    expect(getDb().payments).toHaveLength(1);
    expect(offer().status).toBe('open');
    // The next stored-row reconcile closes it.
    offers.heal();
    expect(await ConversionOfferService.reconcilePurchases(USER)).toMatchObject({ redeemed: 1 });
  });

  it('migration 153 not applied: the webhook is unaffected', async () => {
    offers.dropTable('conversion_offers');
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await SubscriptionService.processRevenueCatEvent(purchase())).toBe('applied');
    expect(getDb().payments).toHaveLength(1);
    // A missing table is "no offers": one warning at most, and no error from the follower.
    const about = (calls: unknown[][]) => calls.filter((c) => /comeback offer|conversion\/offers|conversion_offers/.test(String(c[0])));
    expect(about(errors.mock.calls)).toEqual([]);
    expect(about(warnings.mock.calls).length).toBeLessThanOrEqual(1);
  });

  it('runs after the payments insert, once, for the person of the event', async () => {
    let paymentsAtCall = -1;
    const reconcile = vi.spyOn(ConversionOfferService, 'reconcilePurchases').mockImplementation(() => {
      paymentsAtCall = getDb().payments.length;
      return Promise.resolve({ checked: 0, redeemed: 0, voided: 0 });
    });
    await SubscriptionService.processRevenueCatEvent(purchase());
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(USER);
    expect(paymentsAtCall).toBe(1);
  });

  it('a purchase by a person with no live offer costs one read of conversion_offers and writes nothing there', async () => {
    offers.clearLog();
    expect(await SubscriptionService.processRevenueCatEvent(purchase())).toBe('applied');
    expect(offers.reads).toEqual(['conversion_offers']);
    expect(offers.writes).toEqual([]);
  });

  it.each([
    ['a promotional grant', { store: 'PROMOTIONAL', price: 0 }],
    ['a plan change', { type: 'PRODUCT_CHANGE', new_product_id: 'pro_monthly_999' }],
    ['a resumed renewal', { type: 'UNCANCELLATION' }],
    ['a cancellation', { type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' }],
    ['an expiration', { type: 'EXPIRATION' }],
    ['a billing issue', { type: 'BILLING_ISSUE' }],
    ['a test event', { type: 'TEST' }],
    ['an Amazon purchase', { store: 'AMAZON' }],
  ] as Array<[string, Partial<RevenueCatEvent>]>)('%s never runs the reconcile and leaves a claimed offer as it is', async (_name, overrides) => {
    seedOffer();
    const before = { ...offer() };
    const reconcile = vi.spyOn(ConversionOfferService, 'reconcilePurchases');
    await SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING, ...overrides }));
    expect(reconcile).not.toHaveBeenCalled();
    expect(offer()).toEqual(before);
  });

  it('a promotional grant never counts, even when the reconcile runs later for another reason', async () => {
    seedOffer();
    await SubscriptionService.processRevenueCatEvent(purchase({ store: 'PROMOTIONAL', price: 0, presented_offering_id: EXIT_OFFERING }));
    expect(await ConversionOfferService.reconcilePurchases(USER)).toEqual({ checked: 1, redeemed: 0, voided: 0 });
    expect(offer().status).toBe('open');
  });

  it('an event that is recorded but not applied (unknown person, sandbox in production, a duplicate) never runs it', async () => {
    seedOffer();
    const reconcile = vi.spyOn(ConversionOfferService, 'reconcilePurchases');
    expect(await SubscriptionService.processRevenueCatEvent(purchase({ id: 'evt_anon', app_user_id: '$RCAnonymousID:xyz' }))).toBe('unknown_user');
    expect(await SubscriptionService.processRevenueCatEvent(purchase({ id: 'evt_sandbox', environment: 'SANDBOX' }), { apply: false })).toBe('ignored');
    expect(reconcile).not.toHaveBeenCalled();
    expect(await SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING }))).toBe('applied');
    expect(await SubscriptionService.processRevenueCatEvent(purchase({ presented_offering_id: EXIT_OFFERING }))).toBe('already_processed');
    expect(reconcile).toHaveBeenCalledTimes(1);
  });
});

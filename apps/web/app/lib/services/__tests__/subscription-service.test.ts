import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeDb, getDb, setDb } from './fake-supabase-admin';

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock('@sentry/nextjs', () => sentry);

vi.mock('../../supabase-admin', async () => {
  const { getDb } = await import('./fake-supabase-admin');
  return { createAdminSupabase: () => getDb().client() };
});

import { SubscriptionService, type RevenueCatEvent } from '../subscription-service';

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

beforeEach(() => {
  const db = new FakeDb();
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

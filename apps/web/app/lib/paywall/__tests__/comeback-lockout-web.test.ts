/**
 * Comeback lockout on the web (docs/CONVERSION_SPRINT_SPEC.md §4.2, seam S1), through the two real
 * routes that share resolvePaywallPricing:
 *
 *  - GET /api/billing/offer omits `exitSave` while the person is inside the lockout,
 *  - POST /api/billing/checkout refuses `annual_save` with 403 OFFER_UNAVAILABLE,
 *  - both come back at `lockout_until`,
 *  - nothing else on the page or at checkout changes, and nobody else is affected.
 *
 * Neither route was edited for this: the lockout lives inside resolvePaywallPricing
 * (lib/paywall/exit-save.ts), which both reach through lib/billing/web-offer.ts.
 *
 * The lockout reader is the real leaf module (lib/conversion/comeback-state.ts) over seeded
 * conversion_offers rows (migration 153 columns); one block stubs it to fail. Stripe and the
 * database are fakes; no network.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as checkout } from '@/api/billing/checkout/route';
import { GET as offerRoute } from '@/api/billing/offer/route';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
import type * as ComebackStateModule from '@/lib/conversion/comeback-state';
import { inComebackLockout, resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';

import type { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { billingDb, EXIT_SAVE_ON, fakeStripe, rcDefault, stubPriceEnv, TEST_PRICE_IDS, TEST_USER, TIERED_ON, type FakeStripe } from '../../billing/__tests__/fixtures';

const mocks = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  db: null as unknown as { from: (table: string) => unknown },
}));

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({
  createServerSupabase: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user } }) },
    from: (table: string) => mocks.db.from(table),
  }),
}));
// The real reader unless a test stubs it.
vi.mock('@/lib/conversion/comeback-state', async (importOriginal) => {
  const actual = await importOriginal<typeof ComebackStateModule>();
  return { ...actual, inComebackLockout: vi.fn(actual.inComebackLockout) };
});

const OTHER_USER = '99999999-2222-4333-8444-555555555555';
const NOW = '2026-12-24T12:00:00.000Z';
const LOCKOUT_UNTIL = '2027-01-12T12:00:00.000Z';
const lockout = vi.mocked(inComebackLockout);

/** The exit offer at the fixture prices: 2999 against 3999, the approved 3-day exit trial. */
const EXIT_OFFER = {
  amount: 2999,
  interval: 'year',
  trialDays: 3,
  perMonthAmount: 249,
  referenceAmount: 3999,
  savedAmount: 1000,
  percent: 25,
  triggerOnCancel: true,
  cooldownDays: 30,
};
const SAVE_EXPECT = { amount: 2999, currency: 'usd', trialDays: 3 };
const OFFER_UNAVAILABLE = { error: 'OFFER_UNAVAILABLE', message: 'This offer is not available.' };

let db: FakeSupabase;
let stripe: FakeStripe;
let seq = 0;

/** A conversion_offers row as migration 153 stores it: opened, expired unredeemed, locked out. */
const offerRow = (over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-a000-${String(++seq).padStart(12, '0')}`,
  user_id: TEST_USER,
  kind: 'trial_comeback',
  anchor_at: '2026-12-10T12:00:00.000Z',
  variant: 'generic',
  status: 'expired',
  created_via: 'fetch',
  open_by: '2026-12-24T12:00:00.000Z',
  window_hours: 48,
  opened_at: '2026-12-11T12:00:00.000Z',
  opened_surface: 'card',
  deadline_shown_at: null,
  expires_at: '2026-12-13T12:00:00.000Z',
  lockout_until: LOCKOUT_UNTIL,
  ...over,
});

const seedConfig = (rows: Array<Record<string, unknown>>) => {
  db.getRows('remote_config_defaults').length = 0;
  db.seed('remote_config_defaults', rows);
  resetRemoteConfigCache();
};
/** Moves the clock. Price and remote-config caches are dropped so each state is read afresh. */
const at = (iso: string) => {
  vi.setSystemTime(new Date(iso));
  resetWebPriceCache();
  resetRemoteConfigCache();
};
const signInAs = (id: string) => {
  mocks.user = { id, email: 'person@example.test' };
};

const offer = async () => {
  const res = await offerRoute();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return (await res.json()) as Record<string, any>;
};
const post = (body: Record<string, unknown>) =>
  checkout(
    new NextRequest('https://fitcircle.ai/api/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://fitcircle.ai' },
      body: JSON.stringify(body),
    })
  );
const sessionsCreated = () => stripe.client.checkout.sessions.create.mock.calls.length;
const lastSession = () => stripe.client.checkout.sessions.create.mock.calls.at(-1)?.[0] as Record<string, any>;

beforeEach(() => {
  seq = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_TRIAL_DAYS', '7'); // any value above zero switches the web trial on
  vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
  vi.stubEnv('NEXT_PUBLIC_LIFETIME_OFFER', '');
  stubPriceEnv();
  db = billingDb();
  // A second free-tier person, to show the lockout is per person.
  db.seed('profiles', [{ id: OTHER_USER, email: 'other@example.test', subscription_tier: 'free', subscription_platform: null, stripe_customer_id: null, trial_started_at: null }]);
  mocks.db = db;
  signInAs(TEST_USER);
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as never);
  stripe = fakeStripe();
  setStripeClientForTest(stripe.client);
  resetWebPriceCache();
  seedConfig([...TIERED_ON, ...EXIT_SAVE_ON]);
  resetComebackStateLog();
  lockout.mockReset(); // back to the real reader
  vi.spyOn(EntitlementService, 'areSubscriptionsEnabled').mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  setStripeClientForTest(null);
  resetWebPriceCache();
  resetRemoteConfigCache();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  lockout.mockReset();
});

describe('before any comeback offer', () => {
  it('the exit plan is shown and sold (the pricing behaviour)', async () => {
    expect((await offer()).exitSave).toEqual(EXIT_OFFER);
    const res = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
    expect(res.status).toBe(200);
    expect(lastSession().line_items[0].price).toBe(TEST_PRICE_IDS.annual_save);
  });
});

describe('an opened offer whose window has passed and which nothing has marked expired yet', () => {
  beforeEach(() => {
    db.seed('conversion_offers', [offerRow({ status: 'open', expires_at: '2026-12-24T11:30:00.000Z', lockout_until: null })]);
  });

  it('the exit plan is neither shown nor sold', async () => {
    expect(await offer()).not.toHaveProperty('exitSave');
    const res = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
    expect(sessionsCreated()).toBe(0);
  });

  it('with a lockout of 0 days it still is', async () => {
    seedConfig([...TIERED_ON, ...EXIT_SAVE_ON, rcDefault('trial_comeback_lockout_days', 0)]);
    expect((await offer()).exitSave).toEqual(EXIT_OFFER);
    expect((await post({ plan: 'annual_save', expect: SAVE_EXPECT })).status).toBe(200);
  });
});

describe('during a lockout', () => {
  beforeEach(() => {
    db.seed('conversion_offers', [offerRow()]);
  });

  it('GET /api/billing/offer omits exitSave and changes nothing else on the page', async () => {
    const locked = await offer();
    expect(locked).not.toHaveProperty('exitSave');
    // The same person without the row: only the exit plan differs.
    db.getRows('conversion_offers').length = 0;
    const { exitSave, ...unlocked } = await offer();
    expect(exitSave).toEqual(EXIT_OFFER);
    expect(locked).toEqual(unlocked);
    expect(locked).toMatchObject({ currency: 'usd', defaultPlan: 'annual', anchor: { mode: 'monthly_12x' } });
    expect(locked.plans.annual.amount).toBe(3999);
  });

  it('POST /api/billing/checkout refuses annual_save with 403 OFFER_UNAVAILABLE and creates no session', async () => {
    const res = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
    expect(sessionsCreated()).toBe(0);
  });

  it('the standard plans are still sold at the price the page shows', async () => {
    const page = await offer();
    for (const plan of ['monthly', 'annual'] as const) {
      const res = await post({ plan, expect: { amount: page.plans[plan].amount, currency: page.currency, trialDays: page.plans[plan].trialDays } });
      expect(res.status, plan).toBe(200);
      expect(lastSession().line_items[0].price, plan).toBe(TEST_PRICE_IDS[plan]);
    }
  });

  it('another person is not affected', async () => {
    signInAs(OTHER_USER);
    expect((await offer()).exitSave).toEqual(EXIT_OFFER);
    const res = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
    expect(res.status).toBe(200);
    expect(lastSession().line_items[0].price).toBe(TEST_PRICE_IDS.annual_save);
  });

  it('both come back at lockout_until, not a moment earlier', async () => {
    at('2027-01-12T11:59:59.999Z');
    expect(await offer()).not.toHaveProperty('exitSave');
    const early = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
    expect(early.status).toBe(403);
    expect(await early.json()).toEqual(OFFER_UNAVAILABLE);
    expect(sessionsCreated()).toBe(0);

    at(LOCKOUT_UNTIL);
    const page = await offer();
    expect(page.exitSave).toEqual(EXIT_OFFER);
    const res = await post({ plan: 'annual_save', expect: { amount: page.exitSave.amount, currency: page.currency, trialDays: page.exitSave.trialDays } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s' });
    expect(lastSession().line_items[0].price).toBe(TEST_PRICE_IDS.annual_save);
    expect(sessionsCreated()).toBe(1);
  });

  it('a row whose deadline sentence was shown, not yet persisted as expired, is locked out as well', async () => {
    // The window closed an hour ago; the cron has not written `expired` or `lockout_until` yet.
    db.getRows('conversion_offers').length = 0;
    db.seed('conversion_offers', [
      offerRow({ status: 'open', opened_at: '2026-12-22T11:00:00.000Z', expires_at: '2026-12-24T11:00:00.000Z', deadline_shown_at: '2026-12-22T11:00:00.000Z', lockout_until: null }),
    ]);
    expect(await offer()).not.toHaveProperty('exitSave');
    const res = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
  });
});

describe('the discount switch is the hard stop', () => {
  it('paywall_exit_save_enabled off: annual_save is refused even with a live comeback offer', async () => {
    seedConfig([...TIERED_ON, rcDefault('paywall_exit_save_enabled', 'off'), rcDefault('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
    const states = [
      [offerRow({ status: 'ready', opened_at: null, opened_surface: null, expires_at: null, lockout_until: null })],
      // Open, inside its window, with the deadline sentence shown.
      [offerRow({ status: 'open', opened_at: '2026-12-24T00:00:00.000Z', expires_at: '2026-12-26T00:00:00.000Z', deadline_shown_at: '2026-12-24T00:00:00.000Z', lockout_until: null })],
    ];
    for (const rows of states) {
      db.getRows('conversion_offers').length = 0;
      db.seed('conversion_offers', rows);
      expect(await offer()).not.toHaveProperty('exitSave');
      const res = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
    }
    expect(sessionsCreated()).toBe(0);
  });
});

describe('a failed lockout read', () => {
  it('falls back to the pricing behaviour on both routes and is logged', async () => {
    db.seed('conversion_offers', [offerRow()]);
    lockout.mockRejectedValue(new Error('statement timeout'));
    expect((await offer()).exitSave).toEqual(EXIT_OFFER);
    const res = await post({ plan: 'annual_save', expect: SAVE_EXPECT });
    expect(res.status).toBe(200);
    expect(lastSession().line_items[0].price).toBe(TEST_PRICE_IDS.annual_save);
    const logged = vi.mocked(console.warn).mock.calls.filter(([m]) => String(m).includes('comeback lockout read failed'));
    expect(logged).toHaveLength(2); // once per route
  });
});

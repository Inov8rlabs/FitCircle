/**
 * POST /api/billing/checkout (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * - The exit-save plan (`annual_save`) is sold only while the server would show it: otherwise
 *   403 OFFER_UNAVAILABLE, and nothing is created in Stripe.
 * - Every plan must echo the amount, currency and trial days the page showed (`expect`); a session
 *   is built only from the server's own quote of the live Stripe Price.
 * - Everything the route answered before keeps its exact body.
 *
 * Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §5.6, §4.8), in the blocks at the end of this
 * file: everything new is behind remote-config key web_billing_v2. Off: the pricing build's session,
 * exactly, and the new request fields are refused. On (the default): returnTo, offerId, the new
 * session parameters, the narrowed 409 and the web_checkout_sessions row.
 *
 * Stripe and the database are fakes; no network.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetCheckoutLedgerLog } from '@/lib/billing/checkout-ledger';
import { TERMS_OF_SERVICE_URL } from '@/lib/billing/disclosure';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
import { resetComebackStateLog } from '@/lib/conversion/comeback-state';
import { ConversionOfferService, resetOffersLog } from '@/lib/conversion/offers/service';
import { ExperimentService } from '@/lib/experiments/service';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';

import type { FakeSupabase } from '../../../../../__tests__/helpers/fake-supabase';
import {
  assignPaywallArm,
  billingDb,
  EXIT_SAVE_ON,
  fakeStripe,
  rcDefault,
  rcRule,
  stripePrice,
  stubPriceEnv,
  TEST_PRICE_IDS,
  TEST_USER,
  TIERED_ON,
  type FakeStripe,
} from '../../../../lib/billing/__tests__/fixtures';
import { POST } from '../route';

import { LEDGER, LedgerDb } from './ledger-db';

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

let db: FakeSupabase;
let stripe: FakeStripe;

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_TRIAL_DAYS', '7'); // any value above zero switches the web trial on
  vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
  stubPriceEnv();
  db = billingDb();
  mocks.db = db;
  mocks.user = { id: TEST_USER, email: 'person@example.test' };
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as never);
  stripe = fakeStripe();
  setStripeClientForTest(stripe.client);
  resetWebPriceCache();
  resetRemoteConfigCache();
  vi.spyOn(EntitlementService, 'areSubscriptionsEnabled').mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  setStripeClientForTest(null);
  resetWebPriceCache();
  resetRemoteConfigCache();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Body = Record<string, unknown> | string | undefined;
const post = (body: Body, headers: Record<string, string> = {}) =>
  POST(
    new NextRequest('https://fitcircle.ai/api/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://fitcircle.ai', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
  );

/** What the page would have shown for each plan in the default fake state (trial 7, capped at 3 for the exit plan). */
const SHOWN = {
  monthly: { amount: 999, currency: 'usd', trialDays: 7 },
  annual: { amount: 3999, currency: 'usd', trialDays: 7 },
  annual_save: { amount: 2999, currency: 'usd', trialDays: 3 },
  lifetime: { amount: 17999, currency: 'usd', trialDays: 0 },
} as const;
type PlanName = keyof typeof SHOWN;

const sessionParams = () => stripe.client.checkout.sessions.create.mock.calls.at(-1)?.[0] as Record<string, any>;
const nothingCreated = () => {
  expect(stripe.client.checkout.sessions.create).not.toHaveBeenCalled();
  expect(stripe.client.customers.create).not.toHaveBeenCalled();
};
const seedConfig = (rows: Array<Record<string, unknown>>) => {
  db.seed('remote_config_defaults', rows);
  resetRemoteConfigCache();
};
const OFFER_UNAVAILABLE = { error: 'OFFER_UNAVAILABLE', message: 'This offer is not available.' };
/** Makes the route's own profile read answer with `error` (the service reads through the admin client keep working). */
const failProfileRead = (error: { code: string; message: string }) => {
  mocks.db = {
    from: (table: string) => {
      if (table !== 'profiles') return db.from(table);
      const query: Record<string, unknown> = {};
      query.select = () => query;
      query.eq = () => query;
      query.single = async () => ({ data: null, error });
      return query;
    },
  };
};
const READ_FAILED = { code: '08006', message: 'connection failure' };
const NO_ROW = { code: 'PGRST116', message: 'no rows' };
const PRICE_CHANGED = { error: 'PRICE_CHANGED', message: 'Prices were updated. Reload this page to continue.' };

describe('answers that existed before keep their exact bodies', () => {
  it('403 for a restricted region, before anything else', async () => {
    mocks.user = null;
    const res = await post({ plan: 'annual', expect: SHOWN.annual }, { 'x-vercel-ip-country': 'DE' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ success: false, error: { code: 'REGION_NOT_AVAILABLE' } });
    nothingCreated();
  });

  it('401 when signed out', async () => {
    mocks.user = null;
    const res = await post({ plan: 'annual', expect: SHOWN.annual });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Not authenticated' });
  });

  it('403 SUBSCRIPTIONS_DISABLED while the master flag is off (the exit-save plan included)', async () => {
    seedConfig([...TIERED_ON, ...EXIT_SAVE_ON]);
    vi.mocked(EntitlementService.areSubscriptionsEnabled).mockResolvedValue(false);
    for (const plan of ['annual', 'annual_save'] as const) {
      const res = await post({ plan, expect: SHOWN[plan] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'SUBSCRIPTIONS_DISABLED', message: 'Subscriptions are not available yet.' });
    }
    nothingCreated();
  });

  it('400 for a missing or unknown plan and for a body that is not JSON', async () => {
    for (const body of [{}, { plan: 'weekly' }, { plan: 'annual_save_2' }, { plan: 'ANNUAL' }, { plan: 7 }, 'not json', undefined]) {
      const res = await post(body as Body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid plan' });
    }
    nothingCreated();
  });

  it('409 for someone who already has Pro on the web', async () => {
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'stripe' });
    const res = await post({ plan: 'annual', expect: SHOWN.annual });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Already subscribed',
      platform: 'stripe',
      message: 'You already have FitCircle Pro. Manage it from Settings → Billing.',
    });
    nothingCreated();
  });

  it('409 for someone who already has Pro from a store', async () => {
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'app_store' });
    const res = await post({ plan: 'monthly', expect: SHOWN.monthly });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Already subscribed',
      platform: 'app_store',
      message: 'You already have FitCircle Pro via the App Store or Google Play. Manage it there.',
    });
  });

  it('500 when Stripe cannot create the session', async () => {
    stripe.client.checkout.sessions.create.mockRejectedValueOnce(new Error('stripe down'));
    const res = await post({ plan: 'monthly', expect: SHOWN.monthly });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not start checkout' });
  });

  it('500 when the plan has no sellable Price (env unset, or Stripe cannot be read)', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO_MONTHLY', '');
    const unset = await post({ plan: 'monthly', expect: SHOWN.monthly });
    expect(unset.status).toBe(500);
    expect(await unset.json()).toEqual({ error: 'Could not start checkout' });

    stripe.prices[TEST_PRICE_IDS.annual] = new Error('stripe down');
    const down = await post({ plan: 'annual', expect: SHOWN.annual });
    expect(down.status).toBe(500);
    nothingCreated();
  });

  it('500 and no session when the tier cannot be read: an outage never skips the "already subscribed" guard', async () => {
    // The person may be a subscriber; a failed read is not "free tier".
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'app_store' });
    failProfileRead(READ_FAILED);
    for (const plan of ['monthly', 'annual', 'lifetime'] as const) {
      const res = await post({ plan, expect: SHOWN[plan] });
      expect(res.status, plan).toBe(500);
      expect(await res.json()).toEqual({ error: 'Could not start checkout' });
    }
    nothingCreated();
    expect(stripe.client.prices.retrieve).not.toHaveBeenCalled();
  });

  it('no profile row still counts as the free tier for monthly, annual and lifetime (as before)', async () => {
    failProfileRead(NO_ROW);
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect((await post({ plan: 'monthly', expect: SHOWN.monthly })).status).toBe(200);
  });

  it('a successful checkout answers { url }', async () => {
    const res = await post({ plan: 'monthly', expect: SHOWN.monthly });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s' });
  });
});

describe('monthly, annual and lifetime sessions are built as before', () => {
  it('monthly: the monthly Price, the trial, promotion codes allowed', async () => {
    expect((await post({ plan: 'monthly', expect: SHOWN.monthly })).status).toBe(200);
    const params = sessionParams();
    expect(params).toMatchObject({
      mode: 'subscription',
      customer: 'cus_new',
      client_reference_id: TEST_USER,
      line_items: [{ price: TEST_PRICE_IDS.monthly, quantity: 1 }],
      metadata: { app_user_id: TEST_USER, plan: 'monthly' },
      subscription_data: { trial_period_days: 7, metadata: { app_user_id: TEST_USER, plan: 'monthly' } },
      allow_promotion_codes: true,
      success_url: 'https://fitcircle.ai/upgrade/success?session_id={CHECKOUT_SESSION_ID}&plan=monthly',
      cancel_url: 'https://fitcircle.ai/upgrade?checkout=cancelled&plan=monthly',
    });
    expect(params.discounts).toBeUndefined();
  });

  it('annual without a launch coupon: promotion codes allowed, cancel_url carries plan=annual', async () => {
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    const params = sessionParams();
    expect(params.line_items).toEqual([{ price: TEST_PRICE_IDS.annual, quantity: 1 }]);
    expect(params.allow_promotion_codes).toBe(true);
    expect(params.discounts).toBeUndefined();
    expect(params.cancel_url).toBe('https://fitcircle.ai/upgrade?checkout=cancelled&plan=annual');
  });

  it('annual still attaches the launch coupon while STRIPE_COUPON_LAUNCH is set; monthly never does', async () => {
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect(sessionParams().discounts).toEqual([{ coupon: 'coupon_test_launch' }]);
    expect(sessionParams().allow_promotion_codes).toBeUndefined();

    expect((await post({ plan: 'monthly', expect: SHOWN.monthly })).status).toBe(200);
    expect(sessionParams().discounts).toBeUndefined();
    expect(sessionParams().allow_promotion_codes).toBe(true);
  });

  it('lifetime: a one-time payment with no trial', async () => {
    expect((await post({ plan: 'lifetime', expect: SHOWN.lifetime })).status).toBe(200);
    const params = sessionParams();
    expect(params.mode).toBe('payment');
    expect(params.line_items).toEqual([{ price: TEST_PRICE_IDS.lifetime, quantity: 1 }]);
    expect(params.subscription_data).toBeUndefined();
    expect(params.allow_promotion_codes).toBeUndefined();
    expect(params.discounts).toBeUndefined();
  });

  it('no trial for someone who has trialed before', async () => {
    db.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    expect((await post({ plan: 'annual', expect: { ...SHOWN.annual, trialDays: 0 } })).status).toBe(200);
    expect(sessionParams().subscription_data.trial_period_days).toBeUndefined();
  });

  it('uses the request origin for the return URLs', async () => {
    await post({ plan: 'monthly', expect: SHOWN.monthly }, { origin: 'https://preview.fitcircle.test' });
    expect(sessionParams().cancel_url).toBe('https://preview.fitcircle.test/upgrade?checkout=cancelled&plan=monthly');
  });
});

describe('expect: nobody is sent to a checkout whose price or trial is not what the page showed', () => {
  it.each(['monthly', 'annual', 'lifetime'] as const)('%s without expect is 409 PRICE_CHANGED', async (plan) => {
    const res = await post({ plan });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PRICE_CHANGED);
    nothingCreated();
  });

  it('annual_save without expect is 409 PRICE_CHANGED too (while the offer is on)', async () => {
    seedConfig(EXIT_SAVE_ON);
    const res = await post({ plan: 'annual_save' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PRICE_CHANGED);
    nothingCreated();
  });

  it.each([
    ['a different amount', { ...SHOWN.annual, amount: 2999 }],
    ['a different currency', { ...SHOWN.annual, currency: 'cad' }],
    ['different trial days', { ...SHOWN.annual, trialDays: 3 }],
    ['no trial shown when one applies', { ...SHOWN.annual, trialDays: 0 }],
    ['an amount sent as text', { ...SHOWN.annual, amount: '3999' }],
    ['an amount that is not a whole number', { ...SHOWN.annual, amount: 39.99 }],
    ['a missing currency', { amount: 3999, trialDays: 7 }],
    ['missing trial days', { amount: 3999, currency: 'usd' }],
    ['negative trial days', { ...SHOWN.annual, trialDays: -1 }],
    ['expect that is not an object', 'usd 3999'],
    ['expect null', null],
  ])('%s is 409 PRICE_CHANGED', async (_label, expectation) => {
    const res = await post({ plan: 'annual', expect: expectation });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PRICE_CHANGED);
    nothingCreated();
  });

  it('a matching echo succeeds for every plan; the currency is compared without regard to case', async () => {
    seedConfig(EXIT_SAVE_ON);
    for (const plan of Object.keys(SHOWN) as PlanName[]) {
      const res = await post({ plan, expect: { ...SHOWN[plan], currency: 'USD' } });
      expect(res.status, plan).toBe(200);
    }
    expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(4);
  });

  it('a stale tab: the owner repoints the annual Price, the old figure is refused and the new one accepted', async () => {
    stripe.prices.price_test_annual_v2 = stripePrice('annual', { id: 'price_test_annual_v2', unit_amount: 4999 });
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL', 'price_test_annual_v2');
    const stale = await post({ plan: 'annual', expect: SHOWN.annual });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual(PRICE_CHANGED);
    nothingCreated();

    const fresh = await post({ plan: 'annual', expect: { ...SHOWN.annual, amount: 4999 } });
    expect(fresh.status).toBe(200);
    expect(sessionParams().line_items).toEqual([{ price: 'price_test_annual_v2', quantity: 1 }]);
  });

  it('a trial that ended between page load and click is refused, not silently dropped', async () => {
    db.getRows('profiles')[0].trial_started_at = '2026-12-24T00:00:00Z';
    const res = await post({ plan: 'monthly', expect: SHOWN.monthly });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PRICE_CHANGED);
  });

  it('a changed trial length (remote config) is refused until the page shows it', async () => {
    seedConfig([rcDefault('trial_days', 14)]);
    expect((await post({ plan: 'monthly', expect: SHOWN.monthly })).status).toBe(409);
    expect((await post({ plan: 'monthly', expect: { ...SHOWN.monthly, trialDays: 14 } })).status).toBe(200);
    expect(sessionParams().subscription_data.trial_period_days).toBe(14);
  });
});

describe('annual_save: 403 OFFER_UNAVAILABLE unless the server would show the offer', () => {
  const refused = async () => {
    const res = await post({ plan: 'annual_save', expect: SHOWN.annual_save });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
    nothingCreated();
  };

  it('with every key at its default (the switch is off)', async () => {
    await refused();
  });

  it('the tiered presentation alone does not open it', async () => {
    seedConfig(TIERED_ON);
    await refused();
  });

  it('switch on but the offering is none', async () => {
    seedConfig([rcDefault('paywall_exit_save_enabled', 'on')]);
    await refused();
  });

  it('offering set but the switch is off', async () => {
    seedConfig([rcDefault('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
    await refused();
  });

  it("the person's experiment arm says none while the switch is on", async () => {
    seedConfig(EXIT_SAVE_ON);
    assignPaywallArm(db, { layout: 'plans', paywall: 'hard', exit_save_offering_id: 'none' });
    await refused();
  });

  it('an experiment arm cannot open it while the switch is off', async () => {
    assignPaywallArm(db, { exit_save_offering_id: 'q5_exit_save_2999' });
    await refused();
  });

  it('switched on for the apps only (platform rules): the web stays closed', async () => {
    db.seed('remote_config_rules', [
      rcRule('1', 'paywall_exit_save_enabled', { platforms: ['ios', 'android'] }, 'on'),
      rcRule('2', 'paywall_exit_save_offering_id', { platforms: ['ios', 'android'] }, 'q5_exit_save_2999'),
    ]);
    resetRemoteConfigCache();
    await refused();
  });

  it('STRIPE_PRICE_PRO_ANNUAL_SAVE unset: 403, not 500', async () => {
    seedConfig(EXIT_SAVE_ON);
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL_SAVE', '');
    await refused();
    expect(stripe.client.prices.retrieve).not.toHaveBeenCalled();
  });

  it('a launch coupon is configured (the annual price on the page is not what annual checkout charges)', async () => {
    seedConfig(EXIT_SAVE_ON);
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
    await refused();
  });

  it('the exit price is not at least 5 percent below the annual price', async () => {
    seedConfig(EXIT_SAVE_ON);
    stripe.prices[TEST_PRICE_IDS.annual_save] = stripePrice('annual_save', { unit_amount: 3800 }); // 4.98 percent
    const res = await post({ plan: 'annual_save', expect: { amount: 3800, currency: 'usd', trialDays: 3 } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
    nothingCreated();
  });

  it('the exit price equals or exceeds the annual price', async () => {
    seedConfig(EXIT_SAVE_ON);
    stripe.prices[TEST_PRICE_IDS.annual] = stripePrice('annual', { unit_amount: 2999 });
    await refused();
  });

  it('the two Prices are in different currencies', async () => {
    seedConfig(EXIT_SAVE_ON);
    stripe.prices[TEST_PRICE_IDS.annual_save] = stripePrice('annual_save', { currency: 'cad' });
    const res = await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, currency: 'cad' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
  });

  it('the exit-save Price is archived, or is not a yearly price', async () => {
    seedConfig(EXIT_SAVE_ON);
    stripe.prices[TEST_PRICE_IDS.annual_save] = stripePrice('annual_save', { active: false });
    await refused();
    resetWebPriceCache();
    stripe.prices[TEST_PRICE_IDS.annual_save] = stripePrice('annual_save', { recurring: { interval: 'month', interval_count: 1 } });
    await refused();
  });

  it('the annual Price cannot be read (nothing to compare with)', async () => {
    seedConfig(EXIT_SAVE_ON);
    stripe.prices[TEST_PRICE_IDS.annual] = new Error('stripe down');
    await refused();
  });

  it('remote config cannot be read', async () => {
    seedConfig(EXIT_SAVE_ON);
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no service role');
    });
    await refused();
  });

  it("the person's experiment arm cannot be read while the switch is on (their arm may say none)", async () => {
    seedConfig(EXIT_SAVE_ON);
    assignPaywallArm(db, { exit_save_offering_id: 'none' });
    await refused(); // baseline: the arm says none
    vi.spyOn(ExperimentService, 'getAssignment').mockRejectedValue(new Error('experiment_assignments read failed: timeout'));
    await refused();
    vi.mocked(ExperimentService.getAssignment).mockRestore();
    vi.spyOn(ExperimentService, 'get').mockRejectedValue(new Error('experiments read failed: timeout'));
    await refused();
  });

  it('the tier cannot be read while the offer is open: 403 (the offer route shows no offer then), nothing created', async () => {
    seedConfig(EXIT_SAVE_ON);
    for (const error of [READ_FAILED, NO_ROW]) {
      failProfileRead(error);
      await refused();
    }
  });

  describe('the kill switch is read fresh for this request', () => {
    const flip = (value: 'on' | 'off') => {
      const rows = db.getRows('remote_config_defaults');
      // A new row object: the instance's cached snapshot keeps the row it read.
      rows.splice(rows.findIndex((r) => r.config_key === 'paywall_exit_save_enabled'), 1, rcDefault('paywall_exit_save_enabled', value));
    };

    it('switched off 5 minutes ago on another instance: refused at once, not after one more sale', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
      seedConfig(EXIT_SAVE_ON);
      expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save })).status).toBe(200); // this instance holds "on"
      stripe.client.checkout.sessions.create.mockClear();
      stripe.client.customers.create.mockClear();
      flip('off');
      vi.setSystemTime(new Date('2026-12-24T10:05:00Z'));
      await refused();
    });

    it('switched on: accepted without waiting for a second request', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
      seedConfig([rcDefault('paywall_exit_save_enabled', 'off'), rcDefault('paywall_exit_save_offering_id', 'q5_exit_save_2999')]);
      await refused();
      flip('on');
      vi.setSystemTime(new Date('2026-12-24T10:05:00Z'));
      expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save })).status).toBe(200);
    });

    it('remote config cannot be reloaded although an older copy says on: refused', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
      seedConfig(EXIT_SAVE_ON);
      expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save })).status).toBe(200);
      stripe.client.checkout.sessions.create.mockClear();
      stripe.client.customers.create.mockClear();
      vi.setSystemTime(new Date('2026-12-24T10:02:00Z'));
      vi.mocked(createAdminSupabase).mockImplementation(() => {
        throw new Error('no service role');
      });
      await refused();
    });
  });

  it('the gate runs before the profile read: a subscriber asking for a closed offer gets 403', async () => {
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'stripe' });
    await refused();
  });

  it('someone who already has Pro still gets the existing 409 while the offer is open', async () => {
    seedConfig(EXIT_SAVE_ON);
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'play_store' });
    const res = await post({ plan: 'annual_save', expect: SHOWN.annual_save });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'Already subscribed', platform: 'play_store' });
    nothingCreated();
  });

  it('the other plans are not affected by the gate', async () => {
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
  });
});

describe('annual_save: the session when the offer is open', () => {
  beforeEach(() => seedConfig(EXIT_SAVE_ON));

  it('uses the save Price, a trial capped at 3 days, no coupon, no promotion codes, and plan=annual_save on both return URLs', async () => {
    const res = await post({ plan: 'annual_save', expect: SHOWN.annual_save });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s' });
    const params = sessionParams();
    expect(params).toMatchObject({
      mode: 'subscription',
      customer: 'cus_new',
      client_reference_id: TEST_USER,
      line_items: [{ price: TEST_PRICE_IDS.annual_save, quantity: 1 }],
      metadata: { app_user_id: TEST_USER, plan: 'annual_save' },
      subscription_data: { trial_period_days: 3, metadata: { app_user_id: TEST_USER, plan: 'annual_save' } },
      success_url: 'https://fitcircle.ai/upgrade/success?session_id={CHECKOUT_SESSION_ID}&plan=annual_save',
      cancel_url: 'https://fitcircle.ai/upgrade?checkout=cancelled&plan=annual_save',
    });
    expect(params).not.toHaveProperty('discounts');
    expect(params).not.toHaveProperty('allow_promotion_codes');
  });

  it('the trial is min(web days, 3): a shorter web trial is kept', async () => {
    seedConfig([rcDefault('trial_days', 2)]);
    expect((await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, trialDays: 2 } })).status).toBe(200);
    expect(sessionParams().subscription_data.trial_period_days).toBe(2);
  });

  it('a longer web trial is still capped at 3', async () => {
    seedConfig([rcDefault('trial_days', 14)]);
    expect((await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, trialDays: 14 } })).status).toBe(409);
    expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save })).status).toBe(200);
    expect(sessionParams().subscription_data.trial_period_days).toBe(3);
  });

  it('no trial at all for someone who is not eligible (trialed before)', async () => {
    db.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    expect((await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, trialDays: 0 } })).status).toBe(200);
    const params = sessionParams();
    expect(params.subscription_data).toEqual({ metadata: { app_user_id: TEST_USER, plan: 'annual_save' } });
    expect(params).not.toHaveProperty('discounts');
    expect(params).not.toHaveProperty('allow_promotion_codes');
  });

  it('no trial when the web trial is switched off', async () => {
    vi.stubEnv('STRIPE_TRIAL_DAYS', '');
    expect((await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, trialDays: 0 } })).status).toBe(200);
    expect(sessionParams().subscription_data.trial_period_days).toBeUndefined();
  });

  it('a wrong echo is refused with 409 and nothing is created', async () => {
    const res = await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, amount: 1999 } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PRICE_CHANGED);
    nothingCreated();
  });

  it("the person's arm may name the no-trial exit offering: the web sells its one save Price with no trial", async () => {
    assignPaywallArm(db, { exit_save_offering_id: 'q5_exit_save_2999_notrial' });
    // A page that showed the 3-day trial is refused; nothing is created.
    const stale = await post({ plan: 'annual_save', expect: SHOWN.annual_save });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual(PRICE_CHANGED);
    nothingCreated();
    expect((await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, trialDays: 0 } })).status).toBe(200);
    const params = sessionParams();
    expect(params.line_items).toEqual([{ price: TEST_PRICE_IDS.annual_save, quantity: 1 }]);
    expect(params.subscription_data).toEqual({ metadata: { app_user_id: TEST_USER, plan: 'annual_save' } });
    expect(params).not.toHaveProperty('discounts');
    expect(params).not.toHaveProperty('allow_promotion_codes');
  });

  it('remote config selects the no-trial exit offering: no trial_period_days, whatever trial_days says', async () => {
    seedConfig([rcDefault('paywall_exit_save_enabled', 'on'), rcDefault('paywall_exit_save_offering_id', 'q5_exit_save_2999_notrial'), rcDefault('trial_days', 14)]);
    expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save })).status).toBe(409);
    expect((await post({ plan: 'annual_save', expect: { ...SHOWN.annual_save, trialDays: 0 } })).status).toBe(200);
    expect(sessionParams().subscription_data.trial_period_days).toBeUndefined();
    // The other plans keep their trial.
    expect((await post({ plan: 'annual', expect: { ...SHOWN.annual, trialDays: 14 } })).status).toBe(200);
    expect(sessionParams().subscription_data.trial_period_days).toBe(14);
  });
});

// =============================================================================================
// Conversion sprint: web_billing_v2 (docs/CONVERSION_SPRINT_SPEC.md §5.6, §4.8)
// =============================================================================================

const CHECKOUT_UNAVAILABLE = { error: 'CHECKOUT_UNAVAILABLE', message: 'Checkout is not available right now. Please try again later.' };
const OFFER_EXPIRED = { error: 'OFFER_EXPIRED', message: 'This offer has ended.' };
const NEW_SESSION = 'cs_test_new_1';
const OFFER_ID = '0ffe0000-0000-4000-a000-0000000000aa';
const OTHER_PERSON = '99999999-2222-4333-8444-555555555555';
const HOUR = 3_600_000;
const V2_OFF = [rcDefault('web_billing_v2', 'off')];
const CONSENT_ON = [rcDefault('web_checkout_terms_consent', 'on')];
/** Everything the paid step of the funnel needs, with the default country list (US). */
const FUNNEL_ON = [...CONSENT_ON, rcDefault('web_funnel', 'on')];
const FROM_US = { 'x-vercel-ip-country': 'US' };
/** A checkout from the funnel page, from the US, with the funnel's switches on. */
const funnelPost = (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
  for (const row of FUNNEL_ON) {
    const rows = ledgerDb.getRows('remote_config_defaults');
    if (!rows.some((r) => r.config_key === row.config_key)) ledgerDb.seed('remote_config_defaults', [row]);
  }
  resetRemoteConfigCache();
  return post(body, { ...FROM_US, ...headers });
};
/** Pro that comes only from a rewarded pass (lib/rewards/pro-state.ts). */
const PASS = { subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass' };
/** The moment the disclosure dates below are written from. */
const CLOCK = new Date('2026-12-31T15:00:00.000Z');

let ledgerDb: LedgerDb;
let expire: ReturnType<typeof vi.fn>;

/**
 * Swaps in a database with the ledger's column defaults and a log of every write, and makes the
 * fake Stripe answer the way Stripe does: a session has an id, and can be expired.
 */
function useLedger(profile: Record<string, unknown> = {}): void {
  ledgerDb = new LedgerDb();
  ledgerDb.seed('profiles', [
    {
      id: TEST_USER,
      email: 'person@example.test',
      subscription_tier: 'free',
      subscription_platform: null,
      subscription_product_id: null,
      stripe_customer_id: null,
      trial_started_at: null,
      timezone: null,
      ...profile,
    },
  ]);
  db = ledgerDb;
  mocks.db = ledgerDb;
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(ledgerDb as never);
  // Every session has its own id, as at Stripe; the first one of a test is NEW_SESSION.
  let created = 0;
  stripe.client.checkout.sessions.create.mockImplementation((async () => ({ id: `cs_test_new_${++created}`, url: 'https://checkout.stripe.test/s' })) as never);
  expire = vi.fn(async (id: string) => ({ id, status: 'expired' }));
  Object.assign(stripe.client.checkout.sessions, { expire });
  resetRemoteConfigCache();
  resetCheckoutLedgerLog();
  resetComebackStateLog();
  resetOffersLog();
}

const ledgerRows = () => ledgerDb.getRows(LEDGER);
const freezeClock = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(CLOCK);
};

/** A conversion_offers row (migration 153): the caller's own, opened an hour ago, 47 hours left. */
const offerRow = (over: Record<string, unknown> = {}) => ({
  id: OFFER_ID,
  user_id: TEST_USER,
  kind: 'trial_comeback',
  anchor_at: new Date(Date.now() - 72 * HOUR).toISOString(),
  variant: 'generic',
  status: 'open',
  created_via: 'fetch',
  open_by: new Date(Date.now() + 240 * HOUR).toISOString(),
  window_hours: 48,
  opened_at: new Date(Date.now() - HOUR).toISOString(),
  opened_surface: 'card',
  deadline_shown_at: null,
  expires_at: new Date(Date.now() + 47 * HOUR).toISOString(),
  claimed_at: null,
  claimed_platform: null,
  redeemed_at: null,
  redeemed_event_id: null,
  redeemed_match: null,
  lockout_until: null,
  void_reason: null,
  push_sent_at: null,
  facts: {},
  created_at: new Date(Date.now() - 48 * HOUR).toISOString(),
  updated_at: new Date(Date.now() - HOUR).toISOString(),
  ...over,
});

describe("web_billing_v2 off: the checkout is the pricing build's, and the new request fields are refused", () => {
  beforeEach(() => {
    useLedger();
    seedConfig(V2_OFF);
  });

  /** The session the pricing build creates, written out key for key (lib/services/billing-service.ts before the sprint). */
  const pricingBuildSession = (plan: PlanName, opts: { trialDays: number; coupon?: string }) => ({
    mode: plan === 'lifetime' ? 'payment' : 'subscription',
    customer: 'cus_new',
    client_reference_id: TEST_USER,
    line_items: [{ price: TEST_PRICE_IDS[plan], quantity: 1 }],
    metadata: { app_user_id: TEST_USER, plan },
    ...(plan === 'lifetime'
      ? {}
      : {
          subscription_data: {
            ...(opts.trialDays > 0 ? { trial_period_days: opts.trialDays } : {}),
            metadata: { app_user_id: TEST_USER, plan },
          },
          ...(plan === 'annual_save' ? {} : opts.coupon ? { discounts: [{ coupon: opts.coupon }] } : { allow_promotion_codes: true }),
        }),
    success_url: `https://fitcircle.ai/upgrade/success?session_id={CHECKOUT_SESSION_ID}&plan=${plan}`,
    cancel_url: `https://fitcircle.ai/upgrade?checkout=cancelled&plan=${plan}`,
  });

  it.each([
    ['monthly', 7],
    ['annual', 7],
    ['lifetime', 0],
  ] as const)('%s: every session parameter is the pricing build\'s, and there is no other', async (plan, trialDays) => {
    const res = await post({ plan, expect: SHOWN[plan] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s' });
    expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
    expect(stripe.client.checkout.sessions.create.mock.calls[0]).toHaveLength(1);
    expect(sessionParams()).toEqual(pricingBuildSession(plan, { trialDays }));
  });

  it('annual with the launch coupon, annual_save, and a person without a trial: still key for key', async () => {
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect(sessionParams()).toEqual(pricingBuildSession('annual', { trialDays: 7, coupon: 'coupon_test_launch' }));

    vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
    seedConfig(EXIT_SAVE_ON);
    expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save })).status).toBe(200);
    expect(sessionParams()).toEqual(pricingBuildSession('annual_save', { trialDays: 3 }));

    ledgerDb.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    expect((await post({ plan: 'monthly', expect: { ...SHOWN.monthly, trialDays: 0 } })).status).toBe(200);
    expect(sessionParams()).toEqual(pricingBuildSession('monthly', { trialDays: 0 }));
  });

  it('the Terms checkbox key changes nothing while web_billing_v2 is off', async () => {
    seedConfig(CONSENT_ON);
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect(sessionParams()).toEqual(pricingBuildSession('annual', { trialDays: 7 }));
  });

  it('no ledger row is written, and the ledger is not read', async () => {
    for (const plan of ['monthly', 'annual', 'lifetime'] as const) expect((await post({ plan, expect: SHOWN[plan] })).status).toBe(200);
    expect(ledgerDb.writesTo(LEDGER)).toEqual([]);
    expect(ledgerDb.reads).not.toContain(LEDGER);
    expect(ledgerRows()).toEqual([]);
    expect(expire).not.toHaveBeenCalled();
  });

  it.each(['monthly', 'annual', 'lifetime'] as const)("returnTo 'funnel' with %s: 503 CHECKOUT_UNAVAILABLE, nothing created", async (plan) => {
    const res = await post({ plan, expect: SHOWN[plan], returnTo: 'funnel' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(CHECKOUT_UNAVAILABLE);
    nothingCreated();
  });

  it('offerId: 503 CHECKOUT_UNAVAILABLE, even for the caller’s own open offer; nothing created', async () => {
    seedConfig(EXIT_SAVE_ON);
    ledgerDb.seed('conversion_offers', [offerRow()]);
    const own = await post({ plan: 'annual_save', expect: SHOWN.annual_save, offerId: OFFER_ID });
    expect(own.status).toBe(503);
    expect(await own.json()).toEqual(CHECKOUT_UNAVAILABLE);
    const other = await post({ plan: 'annual', expect: SHOWN.annual, offerId: OFFER_ID });
    expect(other.status).toBe(503);
    nothingCreated();
  });

  it('annual_save while the discount switch is off: 403 OFFER_UNAVAILABLE, with or without offerId', async () => {
    ledgerDb.seed('conversion_offers', [offerRow()]);
    for (const body of [{}, { offerId: OFFER_ID }, { offerId: OFFER_ID, returnTo: 'funnel' }]) {
      const res = await post({ plan: 'annual_save', expect: SHOWN.annual_save, ...body });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
    }
    nothingCreated();
  });

  it("returnTo 'upgrade', or a value the pricing build never knew, is ignored like any unknown field", async () => {
    for (const returnTo of ['upgrade', 'somewhere', 'https://example.test/x', 7, null]) {
      expect((await post({ plan: 'annual', expect: SHOWN.annual, returnTo })).status).toBe(200);
      expect(sessionParams()).toEqual(pricingBuildSession('annual', { trialDays: 7 }));
    }
  });

  it('a rewarded-pass holder gets the 409 again', async () => {
    Object.assign(ledgerDb.getRows('profiles')[0], PASS);
    for (const plan of ['monthly', 'annual', 'lifetime'] as const) {
      const res = await post({ plan, expect: SHOWN[plan] });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'Already subscribed', platform: 'promotional' });
    }
    nothingCreated();
  });
});

describe('web_billing_v2 on (the default): session parameters', () => {
  beforeEach(() => useLedger());

  it('a subscription with a trial always collects a card and cancels a trial that ends without one', async () => {
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    const params = sessionParams();
    expect(params.mode).toBe('subscription');
    expect(params.payment_method_collection).toBe('always');
    expect(params.subscription_data).toEqual({
      trial_period_days: 7,
      trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      metadata: { app_user_id: TEST_USER, plan: 'annual' },
    });
  });

  it('a subscription without a trial: a card is collected, and there are no trial settings', async () => {
    ledgerDb.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    expect((await post({ plan: 'monthly', expect: { ...SHOWN.monthly, trialDays: 0 } })).status).toBe(200);
    const params = sessionParams();
    expect(params.payment_method_collection).toBe('always');
    expect(params.subscription_data).toEqual({ metadata: { app_user_id: TEST_USER, plan: 'monthly' } });
  });

  it('lifetime stays mode payment and has no payment_method_collection', async () => {
    expect((await post({ plan: 'lifetime', expect: SHOWN.lifetime })).status).toBe(200);
    const params = sessionParams();
    expect(params.mode).toBe('payment');
    expect(params).not.toHaveProperty('payment_method_collection');
    expect(params).not.toHaveProperty('subscription_data');
    expect(params).not.toHaveProperty('allow_promotion_codes');
    expect(params).not.toHaveProperty('discounts');
    expect(params.custom_text).toEqual({ submit: { message: 'You will be charged $179.99 today. This is a single payment and it does not renew.' } });
    expect(params.metadata).toEqual({ app_user_id: TEST_USER, plan: 'lifetime', flow: 'upgrade' });
  });

  it.each(['monthly', 'annual', 'lifetime'] as const)('%s: no Terms checkbox while web_checkout_terms_consent is off (its default)', async (plan) => {
    expect((await post({ plan, expect: SHOWN[plan] })).status).toBe(200);
    const params = sessionParams();
    expect(params).not.toHaveProperty('consent_collection');
    expect(params.custom_text).not.toHaveProperty('terms_of_service_acceptance');
    expect(Object.keys(params.custom_text)).toEqual(['submit']);
    expect(ledgerRows().at(-1)).toMatchObject({ terms_consent_required: false, terms_consent_text: null, terms_consent_accepted: null });
  });

  it('web_checkout_terms_consent on: the checkbox is required and its sentence is the Terms link plus the same disclosure', async () => {
    freezeClock();
    seedConfig(CONSENT_ON);
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' }, { 'x-client-timezone': 'America/New_York' })).status).toBe(200);
    const params = sessionParams();
    const disclosure =
      '$0 today. Your 7-day free trial ends on January 7, 2027. On January 7, 2027 you will be charged $39.99, and then $39.99 every year until you cancel. Cancel before January 7, 2027 in Settings, Billing and you will not be charged.';
    expect(params.consent_collection).toEqual({ terms_of_service: 'required' });
    expect(params.custom_text).toEqual({
      submit: { message: disclosure },
      terms_of_service_acceptance: { message: `I agree to the [Terms of Service](${TERMS_OF_SERVICE_URL}) and to this subscription: ${disclosure}` },
    });
    // The ledger holds the sentence exactly as it went to Stripe.
    expect(ledgerRows()).toHaveLength(1);
    expect(ledgerRows()[0]).toMatchObject({
      terms_consent_required: true,
      terms_consent_text: params.custom_text.terms_of_service_acceptance.message,
      terms_consent_accepted: null,
      disclosure_text: disclosure,
      disclosure_version: 'web-checkout-1:full',
    });
  });

  it('the checkbox on a single payment speaks of a purchase, not a subscription', async () => {
    seedConfig(CONSENT_ON);
    expect((await post({ plan: 'lifetime', expect: SHOWN.lifetime })).status).toBe(200);
    const params = sessionParams();
    expect(params.consent_collection).toEqual({ terms_of_service: 'required' });
    expect(params.custom_text.terms_of_service_acceptance.message).toBe(
      `I agree to the [Terms of Service](${TERMS_OF_SERVICE_URL}) and to this purchase: You will be charged $179.99 today. This is a single payment and it does not renew.`
    );
  });

  describe('promotion codes', () => {
    it('/upgrade keeps them for monthly and for annual without the launch coupon, with the amount-free disclosure', async () => {
      for (const plan of ['monthly', 'annual'] as const) {
        expect((await post({ plan, expect: SHOWN[plan] })).status).toBe(200);
        const params = sessionParams();
        expect(params.allow_promotion_codes).toBe(true);
        expect(params).not.toHaveProperty('discounts');
        expect(params.custom_text.submit.message).toBe(
          `The total shown above is charged when your 7-day free trial ends. The plan then renews every ${plan === 'annual' ? 'year' : 'month'} until you cancel. Cancel anytime in Settings, Billing.`
        );
        expect(ledgerRows().at(-1)).toMatchObject({ plan, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' });
      }
    });

    it('/upgrade annual with the launch coupon and a trial: the coupon, no codes, no discount promised and no amount stated', async () => {
      freezeClock();
      vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
      expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
      const params = sessionParams();
      expect(params.discounts).toEqual([{ coupon: 'coupon_test_launch' }]);
      expect(params).not.toHaveProperty('allow_promotion_codes');
      expect(params.custom_text.submit.message).toBe(
        'The total shown above is charged when your 7-day free trial ends. The plan then renews every year until you cancel. Cancel anytime in Settings, Billing.'
      );
      expect(ledgerRows()[0]).toMatchObject({ promotion_codes_allowed: false, disclosure_version: 'web-checkout-1:amount_free' });
    });

    it('/upgrade annual with the launch coupon and no trial: the launch caption', async () => {
      vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
      ledgerDb.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
      expect((await post({ plan: 'annual', expect: { ...SHOWN.annual, trialDays: 0 } })).status).toBe(200);
      expect(sessionParams().discounts).toEqual([{ coupon: 'coupon_test_launch' }]);
      expect(sessionParams().custom_text.submit.message).toMatch(/A launch discount is applied at checkout\./);
      expect(ledgerRows()[0]).toMatchObject({ disclosure_version: 'web-checkout-1:launch_discount' });
    });

    it.each(['monthly', 'annual'] as const)('a funnel session for %s does not set allow_promotion_codes, and states the amount', async (plan) => {
      freezeClock();
      expect((await funnelPost({ plan, expect: SHOWN[plan], returnTo: 'funnel' }, { 'x-client-timezone': 'Europe/London' })).status).toBe(200);
      const params = sessionParams();
      expect(params).not.toHaveProperty('allow_promotion_codes');
      expect(params).not.toHaveProperty('discounts');
      const amount = plan === 'annual' ? '$39.99' : '$9.99';
      expect(params.custom_text.submit.message).toBe(
        `$0 today. Your 7-day free trial ends on January 7, 2027. On January 7, 2027 you will be charged ${amount}, and then ${amount} every ${plan === 'annual' ? 'year' : 'month'} until you cancel. Cancel before January 7, 2027 in Settings, Billing and you will not be charged.`
      );
      expect(ledgerRows()[0]).toMatchObject({ flow: 'funnel', promotion_codes_allowed: false, disclosure_version: 'web-checkout-1:full' });
    });

    it('an offer session does not set allow_promotion_codes either (and never did for annual_save)', async () => {
      seedConfig(EXIT_SAVE_ON);
      ledgerDb.seed('conversion_offers', [offerRow()]);
      expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save, offerId: OFFER_ID })).status).toBe(200);
      expect(sessionParams()).not.toHaveProperty('allow_promotion_codes');
      expect(sessionParams()).not.toHaveProperty('discounts');
      expect((await post({ plan: 'annual_save', expect: SHOWN.annual_save })).status).toBe(200);
      expect(sessionParams()).not.toHaveProperty('allow_promotion_codes');
    });
  });

  describe('the date in the disclosure', () => {
    const endsOn = () => /ends on ([^.]+)\./.exec(sessionParams().custom_text.submit.message)?.[1];

    it('is written in the browser zone, else in the person’s own zone, else in UTC and labelled', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-31T23:30:00.000Z'));
      const funnel = { plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' };

      expect((await funnelPost(funnel, { 'x-client-timezone': 'America/Los_Angeles' })).status).toBe(200);
      expect(endsOn()).toBe('January 7, 2027');

      ledgerDb.getRows('profiles')[0].timezone = 'Pacific/Auckland';
      expect((await funnelPost(funnel)).status).toBe(200);
      expect(endsOn()).toBe('January 8, 2027');
      // A header that is not a zone is ignored, not trusted.
      expect((await funnelPost(funnel, { 'x-client-timezone': 'Mars/Olympus' })).status).toBe(200);
      expect(endsOn()).toBe('January 8, 2027');
      // Both known: the browser's zone wins, because the page wrote its date in it.
      expect((await funnelPost(funnel, { 'x-client-timezone': 'America/Los_Angeles' })).status).toBe(200);
      expect(endsOn()).toBe('January 7, 2027');

      ledgerDb.getRows('profiles')[0].timezone = null;
      expect((await funnelPost(funnel)).status).toBe(200);
      expect(endsOn()).toBe('January 7, 2027 (UTC)');
    });
  });
});

describe('web_billing_v2 on: returnTo', () => {
  beforeEach(() => useLedger());

  it("'funnel': the funnel's two return pages, chosen by the server", async () => {
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(200);
    const params = sessionParams();
    expect(params.success_url).toBe('https://fitcircle.ai/start/done?session_id={CHECKOUT_SESSION_ID}');
    expect(params.cancel_url).toBe('https://fitcircle.ai/start/checkout?checkout=cancelled');
    expect(params.metadata).toEqual({ app_user_id: TEST_USER, plan: 'annual', flow: 'funnel' });
  });

  it("'upgrade' and no value: the /upgrade return pages, as before", async () => {
    for (const body of [{ returnTo: 'upgrade' }, { returnTo: null }, {}]) {
      expect((await post({ plan: 'monthly', expect: SHOWN.monthly, ...body })).status).toBe(200);
      const params = sessionParams();
      expect(params.success_url).toBe('https://fitcircle.ai/upgrade/success?session_id={CHECKOUT_SESSION_ID}&plan=monthly');
      expect(params.cancel_url).toBe('https://fitcircle.ai/upgrade?checkout=cancelled&plan=monthly');
      expect(params.metadata).toEqual({ app_user_id: TEST_USER, plan: 'monthly', flow: 'upgrade' });
    }
  });

  it.each([['somewhere'], ['https://example.test/after'], ['/start/done'], ['FUNNEL'], [7], [true], [{ url: 'https://example.test' }], [['funnel']]])(
    'anything else (%j) is 400 and nothing is created',
    async (returnTo) => {
      const res = await post({ plan: 'annual', expect: SHOWN.annual, returnTo });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid returnTo' });
      nothingCreated();
      expect(ledgerRows()).toEqual([]);
    }
  );

  it('a URL sent by the client never reaches Stripe', async () => {
    const res = await funnelPost({
      plan: 'annual',
      expect: SHOWN.annual,
      returnTo: 'funnel',
      success_url: 'https://example.test/took',
      cancel_url: 'https://example.test/took',
      successUrl: 'https://example.test/took',
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(sessionParams())).not.toContain('example.test');
  });
});

describe('web_billing_v2 on: offerId (the comeback offer, §4.8)', () => {
  beforeEach(() => {
    useLedger();
    seedConfig(EXIT_SAVE_ON);
  });

  const withOffer = (body: Record<string, unknown> = {}) => post({ plan: 'annual_save', expect: SHOWN.annual_save, offerId: OFFER_ID, ...body });
  const expectExpired = async (res: Response) => {
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual(OFFER_EXPIRED);
    nothingCreated();
    expect(ledgerRows()).toEqual([]);
  };

  it('the caller’s own open, unexpired offer: the exit-save session, tied to the offer', async () => {
    freezeClock();
    ledgerDb.seed('conversion_offers', [offerRow()]);
    const res = await withOffer();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s' });
    const params = sessionParams();
    expect(params.line_items).toEqual([{ price: TEST_PRICE_IDS.annual_save, quantity: 1 }]);
    expect(params.metadata).toEqual({ app_user_id: TEST_USER, plan: 'annual_save', flow: 'comeback', offer_id: OFFER_ID });
    expect(params.subscription_data).toEqual({
      trial_period_days: 3,
      trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      metadata: { app_user_id: TEST_USER, plan: 'annual_save' },
    });
    expect(params.custom_text.submit.message).toBe(
      '$0 today. Your 3-day free trial ends on January 3, 2027 (UTC). On January 3, 2027 (UTC) you will be charged $29.99, and then $29.99 every year until you cancel. Cancel before January 3, 2027 (UTC) in Settings, Billing and you will not be charged.'
    );
    expect(ledgerRows()).toHaveLength(1);
    expect(ledgerRows()[0]).toMatchObject({ flow: 'comeback', plan: 'annual_save', offer_id: OFFER_ID, stripe_session_id: NEW_SESSION, promotion_codes_allowed: false });
  });

  it('an upper-case id is the same offer', async () => {
    ledgerDb.seed('conversion_offers', [offerRow()]);
    expect((await withOffer({ offerId: OFFER_ID.toUpperCase() })).status).toBe(200);
    expect(sessionParams().metadata.offer_id).toBe(OFFER_ID);
    expect(ledgerRows()[0].offer_id).toBe(OFFER_ID);
  });

  it('the window has passed: 403 while the lockout withholds the plan, 410 OFFER_EXPIRED with a lockout of 0 days', async () => {
    ledgerDb.seed('conversion_offers', [offerRow({ expires_at: new Date(Date.now() - 1000).toISOString() })]);
    const res = await withOffer();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
    nothingCreated();
    seedConfig([rcDefault('trial_comeback_lockout_days', 0)]);
    await expectExpired(await withOffer());
  });

  describe('the session does not outlive the offer', () => {
    const minutes = (n: number) => new Date(CLOCK.getTime() + n * 60_000);
    const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
    beforeEach(() => freezeClock());

    it.each([
      ['5 hours left: it ends with the offer', 300, 300],
      // Stripe takes no less than 30 minutes; a person is never refused before the date they were shown.
      ['5 minutes left: the shortest session Stripe allows', 5, 31],
    ])('%s', async (_name, left, sessionMinutes) => {
      ledgerDb.seed('conversion_offers', [offerRow({ expires_at: minutes(left).toISOString() })]);
      expect((await withOffer()).status).toBe(200);
      expect(sessionParams().expires_at).toBe(seconds(minutes(sessionMinutes)));
    });

    it('40 hours left: Stripe’s own 24 hours end first, so nothing is set', async () => {
      ledgerDb.seed('conversion_offers', [offerRow({ expires_at: minutes(40 * 60).toISOString() })]);
      expect((await withOffer()).status).toBe(200);
      expect(sessionParams()).not.toHaveProperty('expires_at');
    });

    it('a session without an offer has no expires_at', async () => {
      expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
      expect(sessionParams()).not.toHaveProperty('expires_at');
    });
  });

  it.each([
    ['never opened (ready)', { status: 'ready', opened_at: null, expires_at: null }],
    ['already redeemed', { status: 'redeemed' }],
    ['void', { status: 'void' }],
    ['expired', { status: 'expired' }],
    ['open with no end stored', { expires_at: null }],
  ])('410 OFFER_EXPIRED: %s', async (_name, over) => {
    ledgerDb.seed('conversion_offers', [offerRow(over)]);
    await expectExpired(await withOffer());
  });

  it("410 OFFER_EXPIRED: another person's offer, an unknown id, and a value that is not a uuid", async () => {
    ledgerDb.seed('conversion_offers', [offerRow({ user_id: OTHER_PERSON })]);
    await expectExpired(await withOffer());
    await expectExpired(await withOffer({ offerId: '0ffe0000-0000-4000-a000-0000000000bb' }));
    for (const offerId of ['abc', '', 12, true, { id: OFFER_ID }, [OFFER_ID]]) await expectExpired(await withOffer({ offerId }));
  });

  it.each(['monthly', 'annual', 'lifetime'] as const)('410 OFFER_EXPIRED: offerId with plan %s (it is valid with annual_save only)', async (plan) => {
    ledgerDb.seed('conversion_offers', [offerRow()]);
    await expectExpired(await post({ plan, expect: SHOWN[plan], offerId: OFFER_ID }));
  });

  it('410 when migration 153 is not applied (no offers table, so no offer)', async () => {
    ledgerDb.dropTable('conversion_offers');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expectExpired(await withOffer());
  });

  it('an offer that cannot be read creates nothing (500, as for any failure)', async () => {
    ledgerDb.seed('conversion_offers', [offerRow()]);
    vi.spyOn(ConversionOfferService, 'openOfferFor').mockRejectedValue(new Error('offer read failed'));
    const res = await withOffer();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not start checkout' });
    nothingCreated();
  });

  describe('the pricing gate still runs first: 403 OFFER_UNAVAILABLE with or without offerId', () => {
    const bodies = [{}, { offerId: OFFER_ID }, { offerId: 'not-a-uuid' }];

    it('while the discount switch is off', async () => {
      ledgerDb.getRows('remote_config_defaults').length = 0;
      resetRemoteConfigCache();
      ledgerDb.seed('conversion_offers', [offerRow()]);
      const opened = vi.spyOn(ConversionOfferService, 'openOfferFor');
      for (const body of bodies) {
        const res = await post({ plan: 'annual_save', expect: SHOWN.annual_save, ...body });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
      }
      expect(opened).not.toHaveBeenCalled();
      nothingCreated();
    });

    it('while the person is in a comeback lockout', async () => {
      ledgerDb.seed('conversion_offers', [
        offerRow({ status: 'expired', expires_at: new Date(Date.now() - 24 * HOUR).toISOString(), lockout_until: new Date(Date.now() + 240 * HOUR).toISOString() }),
      ]);
      for (const body of bodies) {
        const res = await post({ plan: 'annual_save', expect: SHOWN.annual_save, ...body });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual(OFFER_UNAVAILABLE);
      }
      nothingCreated();
    });
  });

  it('then the offer check, then the existing 409, then 409 PRICE_CHANGED', async () => {
    // An ended offer and a subscriber: the offer check answers first (no lockout, so the plan itself is on sale).
    seedConfig([rcDefault('trial_comeback_lockout_days', 0)]);
    ledgerDb.seed('conversion_offers', [offerRow({ expires_at: new Date(Date.now() - 1000).toISOString() })]);
    Object.assign(ledgerDb.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'app_store' });
    await expectExpired(await withOffer());

    // A live offer and a subscriber: the existing 409.
    ledgerDb.getRows('conversion_offers')[0].expires_at = new Date(Date.now() + 47 * HOUR).toISOString();
    const subscribed = await withOffer();
    expect(subscribed.status).toBe(409);
    expect(await subscribed.json()).toMatchObject({ error: 'Already subscribed', platform: 'app_store' });

    // A live offer, the free tier, a stale page: 409 PRICE_CHANGED.
    Object.assign(ledgerDb.getRows('profiles')[0], { subscription_tier: 'free', subscription_platform: null });
    const stale = await withOffer({ expect: { ...SHOWN.annual_save, amount: 1999 } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual(PRICE_CHANGED);
    nothingCreated();
  });
});

describe('web_billing_v2 on: the 409 narrows by one case (Keep Pro, §8.3)', () => {
  beforeEach(() => useLedger());

  it.each(['monthly', 'annual'] as const)('a rewarded-pass holder can check out %s', async (plan) => {
    Object.assign(ledgerDb.getRows('profiles')[0], PASS);
    const res = await post({ plan, expect: SHOWN[plan] });
    expect(res.status).toBe(200);
    expect(sessionParams().metadata).toEqual({ app_user_id: TEST_USER, plan, flow: 'keep_pro' });
    expect(ledgerRows()[0]).toMatchObject({ flow: 'keep_pro', plan });
  });

  it('from the funnel the session is a funnel session', async () => {
    Object.assign(ledgerDb.getRows('profiles')[0], PASS);
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(200);
    expect(ledgerRows()[0].flow).toBe('funnel');
  });

  it('a pass holder is not sold lifetime, and never the exit-save plan', async () => {
    Object.assign(ledgerDb.getRows('profiles')[0], PASS);
    const lifetime = await post({ plan: 'lifetime', expect: SHOWN.lifetime });
    expect(lifetime.status).toBe(409);
    expect(await lifetime.json()).toMatchObject({ error: 'Already subscribed', platform: 'promotional' });

    seedConfig(EXIT_SAVE_ON);
    ledgerDb.seed('conversion_offers', [offerRow()]);
    // The exit-save gate is open and the offer is live: the existing 409 still refuses a pass holder.
    for (const body of [{}, { offerId: OFFER_ID }]) {
      const res = await post({ plan: 'annual_save', expect: SHOWN.annual_save, ...body });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'Already subscribed', platform: 'promotional' });
    }
    nothingCreated();
  });

  it.each([
    ['referral Pro', { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'referral_pro' }],
    ['complimentary Pro', { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'complimentary' }],
    ['promotional Pro with no product', { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: null }],
    ['winner days', { subscription_tier: 'premium', subscription_platform: 'promotional', subscription_product_id: 'winner_pro' }],
    ['an App Store subscription', { subscription_tier: 'premium', subscription_platform: 'app_store', subscription_product_id: 'store_product' }],
    ['a Stripe subscription', { subscription_tier: 'pro', subscription_platform: 'stripe', subscription_product_id: 'prod_test' }],
    ['a store row that carries the pass product id', { subscription_tier: 'premium', subscription_platform: 'play_store', subscription_product_id: 'rewarded_pass' }],
  ])('%s still gets 409 for every plan', async (_name, profile) => {
    Object.assign(ledgerDb.getRows('profiles')[0], profile);
    for (const plan of ['monthly', 'annual', 'lifetime'] as const) {
      const res = await post({ plan, expect: SHOWN[plan] });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'Already subscribed' });
    }
    nothingCreated();
  });
});

describe('the funnel sells only behind all of its switches, whatever page is still open', () => {
  beforeEach(() => useLedger());
  const buy = (headers: Record<string, string> = FROM_US) => post({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' }, headers);

  it.each([
    ['web_funnel off', CONSENT_ON],
    ['the Terms checkbox off', [rcDefault('web_funnel', 'on')]],
    ['the master switch off', [...FUNNEL_ON, rcDefault('conversion_sprint_enabled', 'off')]],
    ['a country list without this country', [...FUNNEL_ON, rcDefault('web_funnel_trial_countries', ['CA'])]],
  ])('%s: 503, no session, no ledger row', async (_name, rows) => {
    seedConfig(rows);
    expect((await buy()).status).toBe(503);
    nothingCreated();
    expect(ledgerRows()).toEqual([]);
  });

  it('a country not on the list, or none known: 503', async () => {
    seedConfig(FUNNEL_ON);
    expect((await buy({ 'x-vercel-ip-country': 'AU' })).status).toBe(503);
    expect((await buy({})).status).toBe(503);
    nothingCreated();
    expect((await buy()).status).toBe(200);
  });

  it('/upgrade is not affected', async () => {
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
  });
});

describe('409 CHECKOUT_PROCESSING: a finished checkout that Pro has not followed yet', () => {
  const OLD = 'cs_test_paid_before';
  const answer = (over: Record<string, unknown>) => stripe.client.checkout.sessions.retrieve.mockResolvedValue({ status: 'open', payment_status: 'unpaid', subscription: null, ...over } as never);
  const earlier = (over: Record<string, unknown> = {}) => ({
    id: 1,
    user_id: TEST_USER,
    stripe_session_id: OLD,
    flow: 'funnel',
    plan: 'annual',
    status: 'created',
    created_at: new Date(Date.now() - 60_000).toISOString(),
    completed_at: null,
    ...over,
  });
  const buy = () => post({ plan: 'annual', expect: SHOWN.annual });
  beforeEach(() => useLedger());

  it('complete at Stripe, webhook not in: refused, nothing created', async () => {
    ledgerDb.seed(LEDGER, [earlier()]);
    answer({ status: 'complete', payment_status: 'no_payment_required', subscription: 'sub_1' });
    const res = await buy();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'CHECKOUT_PROCESSING', message: expect.stringContaining('We are still confirming your plan') });
    expect(stripe.client.checkout.sessions.retrieve).toHaveBeenCalledWith(OLD);
    nothingCreated();
  });

  it('completed a minute ago and still on the free tier: refused; completed an hour ago: not', async () => {
    ledgerDb.seed(LEDGER, [earlier({ status: 'completed', completed_at: new Date(Date.now() - 60_000).toISOString() })]);
    expect((await buy()).status).toBe(409);
    ledgerDb.getRows(LEDGER)[0].completed_at = new Date(Date.now() - HOUR).toISOString();
    expect((await buy()).status).toBe(200);
  });

  it.each([
    ['left open', { status: 'open' }],
    ['expired', { status: 'expired' }],
    ['complete but never paid', { status: 'complete', payment_status: 'unpaid', subscription: null }],
  ])('an earlier session that was %s does not block', async (_name, over) => {
    ledgerDb.seed(LEDGER, [earlier()]);
    answer(over);
    expect((await buy()).status).toBe(200);
  });

  it('Stripe or the ledger cannot answer, or the session is another person’s: checkout continues', async () => {
    ledgerDb.seed(LEDGER, [earlier({ user_id: OTHER_PERSON })]);
    expect((await buy()).status).toBe(200);
    expect(stripe.client.checkout.sessions.retrieve).not.toHaveBeenCalled();
    ledgerDb.getRows(LEDGER)[0].user_id = TEST_USER;
    stripe.client.checkout.sessions.retrieve.mockRejectedValue(new Error('stripe unreachable'));
    expect((await buy()).status).toBe(200);
  });
});

describe('web_billing_v2 on: the web_checkout_sessions row', () => {
  beforeEach(() => useLedger());

  it('records what was quoted and what was shown, right after Stripe created the session', async () => {
    freezeClock();
    expect((await funnelPost({ plan: 'monthly', expect: SHOWN.monthly, returnTo: 'funnel' }, { 'x-client-timezone': 'America/Chicago' })).status).toBe(200);
    expect(ledgerDb.writesTo(LEDGER, 'insert')).toHaveLength(1);
    expect(ledgerDb.writesTo(LEDGER, 'insert')[0].rows).toEqual([
      {
        user_id: TEST_USER,
        stripe_session_id: NEW_SESSION,
        flow: 'funnel',
        plan: 'monthly',
        offer_id: null,
        price_id: TEST_PRICE_IDS.monthly,
        currency: 'usd',
        unit_amount: 999,
        quoted_first_amount: 999,
        annual_amount_at_checkout: 3999,
        trial_days: 7,
        disclosure_version: 'web-checkout-1:full',
        disclosure_text: sessionParams().custom_text.submit.message,
        promotion_codes_allowed: false,
        terms_consent_required: true,
        terms_consent_text: sessionParams().custom_text.terms_of_service_acceptance.message,
      },
    ]);
    expect(ledgerRows()[0]).toMatchObject({ status: 'created', completed_at: null, first_amount: null });
  });

  it('the row is inserted only after Stripe has created the session', async () => {
    const order: string[] = [];
    stripe.client.checkout.sessions.create.mockImplementation((async () => {
      order.push(`stripe:create (ledger rows: ${ledgerRows().length})`);
      return { id: NEW_SESSION, url: 'https://checkout.stripe.test/s' };
    }) as never);
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(200);
    expect(order).toEqual(['stripe:create (ledger rows: 0)']);
    expect(ledgerRows()).toHaveLength(1);
  });

  it('two checkouts are two rows', async () => {
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(200);
    expect((await funnelPost({ plan: 'monthly', expect: SHOWN.monthly, returnTo: 'funnel' })).status).toBe(200);
    expect(ledgerRows().map((r) => [r.stripe_session_id, r.plan])).toEqual([
      ['cs_test_new_1', 'annual'],
      ['cs_test_new_2', 'monthly'],
    ]);
  });

  it('annual records its own amount as the annual amount; lifetime records the live annual amount and no trial', async () => {
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect(ledgerRows().at(-1)).toMatchObject({ plan: 'annual', unit_amount: 3999, annual_amount_at_checkout: 3999, trial_days: 7 });
    expect((await post({ plan: 'lifetime', expect: SHOWN.lifetime })).status).toBe(200);
    expect(ledgerRows().at(-1)).toMatchObject({ plan: 'lifetime', unit_amount: 17999, quoted_first_amount: 17999, annual_amount_at_checkout: 3999, trial_days: 0 });
  });

  it('the annual amount is left empty when the annual Price is in another currency', async () => {
    stripe.prices[TEST_PRICE_IDS.annual] = stripePrice('annual', { currency: 'eur' });
    resetWebPriceCache();
    expect((await post({ plan: 'monthly', expect: SHOWN.monthly })).status).toBe(200);
    expect(ledgerRows()[0]).toMatchObject({ plan: 'monthly', currency: 'usd', annual_amount_at_checkout: null });
  });

  describe('the row is required for a funnel session and for an offer session', () => {
    const cases = [
      ['a funnel session', () => funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })],
      ['an offer session', () => post({ plan: 'annual_save', expect: SHOWN.annual_save, offerId: OFFER_ID })],
    ] as const;

    beforeEach(() => {
      seedConfig(EXIT_SAVE_ON);
      ledgerDb.seed('conversion_offers', [offerRow()]);
    });

    it.each(cases)('%s whose insert fails: the Stripe session is expired, no URL is returned, 503', async (_name, send) => {
      ledgerDb.failOn(LEDGER, 'insert', { code: '23503', message: 'insert or update violates foreign key constraint' });
      const res = await send();
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body).toEqual(CHECKOUT_UNAVAILABLE);
      expect(JSON.stringify(body)).not.toContain('checkout.stripe.test');
      expect(stripe.client.checkout.sessions.create).toHaveBeenCalledTimes(1);
      expect(expire).toHaveBeenCalledTimes(1);
      expect(expire).toHaveBeenCalledWith(NEW_SESSION);
      expect(ledgerRows()).toEqual([]);
    });

    it.each(cases)('%s while migration 154 is not applied: the same', async (_name, send) => {
      ledgerDb.dropTable(LEDGER);
      const res = await send();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual(CHECKOUT_UNAVAILABLE);
      expect(expire).toHaveBeenCalledWith(NEW_SESSION);
    });

    it.each(cases)('%s: still 503 and no URL when Stripe cannot expire the session', async (_name, send) => {
      ledgerDb.failOn(LEDGER, 'insert');
      expire.mockRejectedValue(new Error('stripe unreachable'));
      const res = await send();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual(CHECKOUT_UNAVAILABLE);
      expect(expire).toHaveBeenCalledTimes(1);
    });

    it.each(cases)('%s: 503 when Stripe returns no session id (the row cannot be written)', async (_name, send) => {
      stripe.client.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout.stripe.test/s' } as never);
      const res = await send();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual(CHECKOUT_UNAVAILABLE);
      expect(expire).not.toHaveBeenCalled();
      expect(ledgerRows()).toEqual([]);
    });
  });

  describe('for the /upgrade flow a failed insert is logged and checkout continues', () => {
    it.each(['monthly', 'annual', 'lifetime'] as const)('%s', async (plan) => {
      ledgerDb.failOn(LEDGER, 'insert', { code: 'XX000', message: 'ledger insert failed' });
      const res = await post({ plan, expect: SHOWN[plan] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s' });
      expect(expire).not.toHaveBeenCalled();
      expect(vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes('checkout ledger row not written') && c[1] === 'ledger insert failed')).toBe(true);
    });

    it('a Keep Pro checkout continues too', async () => {
      Object.assign(ledgerDb.getRows('profiles')[0], PASS);
      ledgerDb.failOn(LEDGER, 'insert');
      expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
      expect(expire).not.toHaveBeenCalled();
    });

    it('migration 154 not applied: checkout continues, and the missing table is logged once', async () => {
      ledgerDb.dropTable(LEDGER);
      for (const plan of ['monthly', 'annual', 'lifetime'] as const) expect((await post({ plan, expect: SHOWN[plan] })).status).toBe(200);
      expect(expire).not.toHaveBeenCalled();
      expect(vi.mocked(console.warn).mock.calls.filter((c) => String(c[0]).includes('migration 154'))).toHaveLength(1);
    });
  });

  it('nothing is written when no session is created (409 PRICE_CHANGED, 409 Already subscribed, Stripe failing)', async () => {
    expect((await funnelPost({ plan: 'annual', expect: { ...SHOWN.annual, amount: 1 }, returnTo: 'funnel' })).status).toBe(409);
    stripe.client.checkout.sessions.create.mockRejectedValueOnce(new Error('stripe down'));
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(500);
    Object.assign(ledgerDb.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'stripe' });
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(409);
    expect(ledgerDb.writesTo(LEDGER)).toEqual([]);
    expect(expire).not.toHaveBeenCalled();
  });
});

describe('web_billing_v2 is read for this request', () => {
  it('switched off on another instance: the next checkout is the pricing build’s again, without a deploy', async () => {
    useLedger();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect(sessionParams()).toHaveProperty('custom_text');
    expect(ledgerRows()).toHaveLength(1);

    ledgerDb.seed('remote_config_defaults', V2_OFF);
    vi.setSystemTime(new Date('2026-12-24T10:01:00Z'));
    expect((await post({ plan: 'annual', expect: SHOWN.annual })).status).toBe(200);
    expect(sessionParams()).not.toHaveProperty('custom_text');
    expect(sessionParams()).not.toHaveProperty('payment_method_collection');
    expect(sessionParams().metadata).toEqual({ app_user_id: TEST_USER, plan: 'annual' });
    expect(ledgerRows()).toHaveLength(1);
    expect((await funnelPost({ plan: 'annual', expect: SHOWN.annual, returnTo: 'funnel' })).status).toBe(503);
  });

  it('remote config cannot be read at all: the code default (on) applies', async () => {
    useLedger();
    ledgerDb.failOn('remote_config_defaults', 'select');
    ledgerDb.failOn('remote_config_rules', 'select');
    resetRemoteConfigCache();
    expect((await post({ plan: 'monthly', expect: SHOWN.monthly })).status).toBe(200);
    expect(sessionParams()).toHaveProperty('custom_text');
    expect(sessionParams().metadata.flow).toBe('upgrade');
  });
});

/** Web checkout gives a free trial only to people who never trialed or subscribed on any store. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetWebPriceCache } from '@/lib/billing/web-prices';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import { stripePrice } from '../../billing/__tests__/fixtures';
import { BillingService, EXIT_SAVE_MAX_TRIAL_DAYS, setStripeClientForTest, type WebPlan } from '../billing-service';
import { TrialConfig } from '../trial-config';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));

const USER = '11111111-1111-4111-8111-111111111111';
let db: FakeSupabase;
let stripeSubs: Record<string, unknown[]>;
let stripe: any;

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_TRIAL_DAYS', '3');
  vi.stubEnv('STRIPE_PRICE_PRO_MONTHLY', 'price_m');
  vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL', 'price_a');
  vi.stubEnv('STRIPE_PRICE_PRO_LIFETIME', 'price_l');
  vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL_SAVE', 'price_s');
  vi.stubEnv('STRIPE_COUPON_LAUNCH', '');
  db = new FakeSupabase({
    profiles: { uniqueKey: ['id'], rows: [{ id: USER, email: 'a@b.co', stripe_customer_id: null, trial_started_at: null }] },
    subscription_events: { uniqueKey: ['id'] },
  });
  vi.mocked(createAdminSupabase).mockReturnValue(db as any);
  stripeSubs = {};
  // The session is built from the live Price behind each env id (lib/billing/web-prices.ts).
  const prices: Record<string, unknown> = {
    price_m: stripePrice('monthly', { id: 'price_m' }),
    price_a: stripePrice('annual', { id: 'price_a' }),
    price_l: stripePrice('lifetime', { id: 'price_l' }),
    price_s: stripePrice('annual_save', { id: 'price_s' }),
  };
  resetWebPriceCache();
  stripe = {
    prices: {
      retrieve: vi.fn(async (id: string) => {
        if (!prices[id]) throw new Error('No such price');
        return prices[id];
      }),
    },
    customers: { create: vi.fn(async () => ({ id: 'cus_new' })) },
    subscriptions: { list: vi.fn(async ({ customer }: { customer: string }) => ({ data: stripeSubs[customer] ?? [] })) },
    checkout: { sessions: { create: vi.fn(async () => ({ url: 'https://checkout.stripe.test/s' })) } },
  };
  setStripeClientForTest(stripe);
});
afterEach(() => {
  setStripeClientForTest(null);
  resetWebPriceCache();
  vi.unstubAllEnvs();
});

const checkout = (plan: WebPlan = 'annual') =>
  BillingService.createCheckoutSession({ userId: USER, email: 'a@b.co', plan, origin: 'https://fitcircle.ai' });
const trialDaysSent = () => stripe.checkout.sessions.create.mock.calls.at(-1)[0].subscription_data?.trial_period_days;
const profile = () => db.getRows('profiles')[0];

describe('web checkout trial eligibility', () => {
  it('a brand-new customer gets the trial (trial_days, default 7) on monthly and annual; no Stripe history lookup for a fresh customer', async () => {
    await checkout('annual');
    expect(trialDaysSent()).toBe(7);
    expect(stripe.subscriptions.list).not.toHaveBeenCalled();
    await checkout('monthly');
    expect(trialDaysSent()).toBe(7);
  });

  it('the length comes from remote config trial_days (platform web), not the STRIPE_TRIAL_DAYS value', async () => {
    vi.stubEnv('STRIPE_TRIAL_DAYS', '3'); // legacy value: only switches the trial on
    const spy = vi.spyOn(TrialConfig, 'webDays').mockResolvedValue(10);
    await checkout('monthly');
    expect(trialDaysSent()).toBe(10);
    expect(spy).toHaveBeenCalledWith(USER);
    spy.mockRestore();
  });

  it('lifetime never has a trial', async () => {
    await checkout('lifetime');
    expect(stripe.checkout.sessions.create.mock.calls.at(-1)[0].subscription_data).toBeUndefined();
  });

  it('no trial when profiles.trial_started_at is set (trial on any store)', async () => {
    profile().trial_started_at = '2026-10-01T00:00:00Z';
    await checkout();
    expect(trialDaysSent()).toBeUndefined();
  });

  it('no trial when there is any real subscription_events row (past purchase or trial)', async () => {
    db.seed('subscription_events', [{ id: 'e1', user_id: USER, type: 'EXPIRATION', environment: 'PRODUCTION' }]);
    await checkout();
    expect(trialDaysSent()).toBeUndefined();
  });

  it("RevenueCat TEST and SANDBOX events don't count", async () => {
    db.seed('subscription_events', [
      { id: 't', user_id: USER, type: 'TEST', environment: 'PRODUCTION' },
      { id: 's', user_id: USER, type: 'INITIAL_PURCHASE', environment: 'SANDBOX' },
    ]);
    await checkout();
    expect(trialDaysSent()).toBe(7);
  });

  it('no trial when the existing Stripe customer has any past subscription (any status)', async () => {
    profile().stripe_customer_id = 'cus_old';
    stripeSubs.cus_old = [{ id: 'sub_1', status: 'canceled' }];
    await checkout();
    expect(stripe.subscriptions.list).toHaveBeenCalledWith({ customer: 'cus_old', status: 'all', limit: 1 });
    expect(trialDaysSent()).toBeUndefined();
  });

  it('an existing customer with no subscriptions is still eligible', async () => {
    profile().stripe_customer_id = 'cus_empty';
    await checkout();
    expect(trialDaysSent()).toBe(7);
  });

  it('fails closed: a Stripe or database error means no trial (checkout still works)', async () => {
    profile().stripe_customer_id = 'cus_old';
    stripe.subscriptions.list.mockRejectedValueOnce(new Error('stripe down'));
    const res = await checkout();
    expect(res.url).toContain('checkout.stripe.test');
    expect(trialDaysSent()).toBeUndefined();
    expect(await BillingService.isWebTrialEligible(USER, null)).toBe(true);
    vi.mocked(createAdminSupabase).mockReturnValueOnce({ from: () => { throw new Error('db down'); } } as any);
    expect(await BillingService.isWebTrialEligible(USER, null)).toBe(false);
  });

  it('before migration 112 (no trial_started_at column) the other checks still decide', async () => {
    const real = db.from.bind(db);
    vi.mocked(createAdminSupabase).mockReturnValue({
      from: (t: string) => {
        const q: any = real(t);
        if (t !== 'profiles') return q;
        const select = q.select.bind(q);
        q.select = (cols: string) => {
          if (!cols.includes('trial_started_at')) return select(cols);
          const err = { data: null, error: { code: '42703', message: 'column does not exist' } };
          const f: any = { eq: () => f, maybeSingle: async () => err };
          return f;
        };
        return q;
      },
    } as any);
    expect(await BillingService.isWebTrialEligible(USER, null)).toBe(true);
    db.seed('subscription_events', [{ id: 'e1', user_id: USER, type: 'INITIAL_PURCHASE', environment: 'PRODUCTION' }]);
    expect(await BillingService.isWebTrialEligible(USER, null)).toBe(false);
  });

  it('STRIPE_TRIAL_DAYS unset → no trial and no eligibility work', async () => {
    vi.stubEnv('STRIPE_TRIAL_DAYS', '');
    const spy = vi.spyOn(BillingService, 'isWebTrialEligible');
    await checkout();
    expect(trialDaysSent()).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('the session is built from the live Stripe Price of the plan', () => {
  const sent = () => stripe.checkout.sessions.create.mock.calls.at(-1)[0];

  it('each plan uses the Price id its env var names', async () => {
    await checkout('monthly');
    expect(sent().line_items).toEqual([{ price: 'price_m', quantity: 1 }]);
    await checkout('annual');
    expect(sent().line_items).toEqual([{ price: 'price_a', quantity: 1 }]);
    await checkout('lifetime');
    expect(sent().line_items).toEqual([{ price: 'price_l', quantity: 1 }]);
    await checkout('annual_save');
    expect(sent().line_items).toEqual([{ price: 'price_s', quantity: 1 }]);
  });

  it('no session and no customer when the plan has no sellable Price', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL', '');
    await expect(checkout('annual')).rejects.toThrow(/No sellable Stripe price/);
    stripe.prices.retrieve.mockRejectedValueOnce(new Error('stripe down'));
    resetWebPriceCache();
    await expect(checkout('monthly')).rejects.toThrow(/No sellable Stripe price/);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it('quote: the amount, currency and trial the page shows are the ones the session will carry', async () => {
    expect(await BillingService.quote({ userId: USER, plan: 'annual' })).toEqual({
      plan: 'annual',
      priceId: 'price_a',
      currency: 'usd',
      amount: 3999,
      interval: 'year',
      trialDays: 7,
      couponId: null,
    });
    expect(await BillingService.quote({ userId: USER, plan: 'lifetime' })).toMatchObject({ amount: 17999, interval: null, trialDays: 0 });
  });

  it('a quote for another plan is refused', async () => {
    const quote = await BillingService.quote({ userId: USER, plan: 'annual' });
    await expect(
      BillingService.createCheckoutSession({ userId: USER, email: null, plan: 'annual_save', origin: 'https://fitcircle.ai', quote })
    ).rejects.toThrow(/Quote is for plan/);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe('the exit-save plan (annual_save)', () => {
  const sent = () => stripe.checkout.sessions.create.mock.calls.at(-1)[0];

  it('carries min(trial_days, 3) free-trial days for an eligible person', async () => {
    expect(EXIT_SAVE_MAX_TRIAL_DAYS).toBe(3);
    await checkout('annual_save'); // trial_days default 7
    expect(trialDaysSent()).toBe(3);

    const spy = vi.spyOn(TrialConfig, 'webDays').mockResolvedValue(2);
    await checkout('annual_save');
    expect(trialDaysSent()).toBe(2);
    spy.mockResolvedValue(14);
    await checkout('annual_save');
    expect(trialDaysSent()).toBe(3);
    spy.mockRestore();
  });

  it('no trial for someone who is not eligible, or while the web trial is off', async () => {
    profile().trial_started_at = '2026-10-01T00:00:00Z';
    await checkout('annual_save');
    expect(trialDaysSent()).toBeUndefined();

    profile().trial_started_at = null;
    vi.stubEnv('STRIPE_TRIAL_DAYS', '');
    await checkout('annual_save');
    expect(trialDaysSent()).toBeUndefined();
  });

  it('never stacks a coupon or promotion codes, even while the launch coupon is set', async () => {
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
    await checkout('annual_save');
    expect(sent()).not.toHaveProperty('discounts');
    expect(sent()).not.toHaveProperty('allow_promotion_codes');
    expect((await BillingService.quote({ userId: USER, plan: 'annual_save' })).couponId).toBeNull();

    // The other plans are as before: annual takes the coupon, monthly allows promotion codes.
    await checkout('annual');
    expect(sent().discounts).toEqual([{ coupon: 'coupon_test_launch' }]);
    expect(sent()).not.toHaveProperty('allow_promotion_codes');
    await checkout('monthly');
    expect(sent().allow_promotion_codes).toBe(true);
    expect(sent()).not.toHaveProperty('discounts');
  });

  it('cancel_url and success_url carry plan=annual_save, and so does the metadata', async () => {
    await checkout('annual_save');
    expect(sent().cancel_url).toBe('https://fitcircle.ai/upgrade?checkout=cancelled&plan=annual_save');
    expect(sent().success_url).toBe('https://fitcircle.ai/upgrade/success?session_id={CHECKOUT_SESSION_ID}&plan=annual_save');
    expect(sent().metadata).toEqual({ app_user_id: USER, plan: 'annual_save' });
    expect(sent().subscription_data.metadata).toEqual({ app_user_id: USER, plan: 'annual_save' });
    expect(sent().mode).toBe('subscription');
  });
});

describe('webTrialDays', () => {
  it('is the number every plan on the page is quoted with', async () => {
    expect(await BillingService.webTrialDays(USER)).toBe(7);
    profile().trial_started_at = '2026-10-01T00:00:00Z';
    expect(await BillingService.webTrialDays(USER)).toBe(0);
  });

  it('a caller that quotes several plans passes it in, and no eligibility work is repeated', async () => {
    const spy = vi.spyOn(BillingService, 'isWebTrialEligible');
    expect((await BillingService.quote({ userId: USER, plan: 'monthly', baseTrialDays: 5 })).trialDays).toBe(5);
    expect((await BillingService.quote({ userId: USER, plan: 'annual_save', baseTrialDays: 5 })).trialDays).toBe(3);
    expect((await BillingService.quote({ userId: USER, plan: 'lifetime', baseTrialDays: 5 })).trialDays).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

/**
 * Live web prices: every figure a web page shows is read from the Stripe Price that Checkout will
 * charge. A Price that cannot be read, or that has the wrong shape for its plan, is "unavailable"
 * (null) and nothing ever throws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setStripeClientForTest } from '../stripe-client';
import { livePrice, priceIdFor, publicWebPrices, resetWebPriceCache, WEB_PLANS, type WebPlan } from '../web-prices';

import { fakeStripe, stripePrice, stubPriceEnv, TEST_AMOUNTS, TEST_PRICE_IDS, type FakeStripe } from './fixtures';

let stripe: FakeStripe;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  stubPriceEnv();
  stripe = fakeStripe();
  setStripeClientForTest(stripe.client);
  resetWebPriceCache();
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  setStripeClientForTest(null);
  resetWebPriceCache();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const logged = () => errorLog.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');

describe('priceIdFor', () => {
  it('reads each plan from its own env var and trims it', () => {
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL_SAVE', '  price_test_annual_save  ');
    expect(WEB_PLANS.map((plan) => priceIdFor(plan))).toEqual([
      TEST_PRICE_IDS.monthly,
      TEST_PRICE_IDS.annual,
      TEST_PRICE_IDS.annual_save,
      TEST_PRICE_IDS.lifetime,
    ]);
  });

  it('is null (and does not throw) when the env var is unset or blank', () => {
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL_SAVE', '');
    vi.stubEnv('STRIPE_PRICE_PRO_LIFETIME', '   ');
    expect(priceIdFor('annual_save')).toBeNull();
    expect(priceIdFor('lifetime')).toBeNull();
  });
});

describe('livePrice: a valid Price of each plan', () => {
  it.each([
    ['monthly', 'month'],
    ['annual', 'year'],
    ['annual_save', 'year'],
    ['lifetime', null],
  ] as const)('%s', async (plan, interval) => {
    expect(await livePrice(plan)).toEqual({
      plan,
      priceId: TEST_PRICE_IDS[plan],
      currency: 'usd',
      unitAmount: TEST_AMOUNTS[plan],
      interval,
    });
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('asks Stripe with a short timeout and one retry', async () => {
    await livePrice('annual');
    expect(stripe.client.prices.retrieve).toHaveBeenCalledWith(TEST_PRICE_IDS.annual, undefined, { timeout: 2500, maxNetworkRetries: 1 });
  });

  it('returns the currency in lower case and the amount as Stripe holds it (zero-decimal currencies included)', async () => {
    stripe.prices[TEST_PRICE_IDS.annual] = stripePrice('annual', { currency: 'JPY', unit_amount: 5800 });
    expect(await livePrice('annual')).toMatchObject({ currency: 'jpy', unitAmount: 5800 });
  });
});

describe('livePrice: a Price of the wrong shape is unavailable (W2)', () => {
  const cases: Array<[string, WebPlan, Record<string, unknown>]> = [
    ['archived (active false)', 'annual', { active: false }],
    ['tiered billing', 'annual', { billing_scheme: 'tiered' }],
    ['no unit amount', 'annual', { unit_amount: null }],
    ['a zero amount', 'annual', { unit_amount: 0 }],
    ['a negative amount', 'annual', { unit_amount: -100 }],
    ['an amount that is not a whole number', 'annual', { unit_amount: 39.99 }],
    ['an amount sent as text', 'annual', { unit_amount: '3999' }],
    ['no currency', 'annual', { currency: null }],
    ['a currency that is not three letters', 'annual', { currency: 'us' }],
    ['a currency whose Stripe amount is not in its minor unit (ISK)', 'annual', { currency: 'isk' }],
    ['a currency whose Stripe amount is not in its minor unit (UGX)', 'monthly', { currency: 'ugx' }],
    ['a one-time price on the monthly plan', 'monthly', { type: 'one_time', recurring: null }],
    ['a yearly price on the monthly plan', 'monthly', { recurring: { interval: 'year', interval_count: 1 } }],
    ['a monthly price on the annual plan', 'annual', { recurring: { interval: 'month', interval_count: 1 } }],
    ['a price billed every 12 months on the annual plan', 'annual', { recurring: { interval: 'month', interval_count: 12 } }],
    ['a price billed every 2 years on the annual plan', 'annual', { recurring: { interval: 'year', interval_count: 2 } }],
    ['a weekly price on the exit-save plan', 'annual_save', { recurring: { interval: 'week', interval_count: 1 } }],
    ['a one-time price on the exit-save plan', 'annual_save', { type: 'one_time', recurring: null }],
    ['a recurring price on the lifetime plan', 'lifetime', { type: 'recurring', recurring: { interval: 'year', interval_count: 1 } }],
    ['recurring with no recurring block', 'monthly', { recurring: null }],
  ];

  it.each(cases)('%s', async (_label, plan, overrides) => {
    stripe.prices[TEST_PRICE_IDS[plan]] = stripePrice(plan, overrides);
    await expect(livePrice(plan)).resolves.toBeNull();
    // The reason is logged with the env var NAME; the Price id is never printed.
    expect(logged()).toContain('STRIPE_PRICE_PRO_');
    expect(logged()).not.toContain(TEST_PRICE_IDS[plan]);
  });

  it.each(['usd', 'cad', 'eur', 'gbp', 'jpy', 'kwd'])('a Price in %s is sold: its amount prints exactly', async (currency) => {
    stripe.prices[TEST_PRICE_IDS.annual] = stripePrice('annual', { currency });
    await expect(livePrice('annual')).resolves.toMatchObject({ currency, unitAmount: TEST_AMOUNTS.annual });
  });

  it('a currency this runtime prints with a different minor unit than Stripe writes is not sold', async () => {
    // Whatever currency data the runtime ships: here it claims the currency has no minor unit,
    // while Stripe writes its amounts in hundredths. A figure could be off by a factor of 100.
    const RealNumberFormat = Intl.NumberFormat;
    const spy = vi.spyOn(Intl, 'NumberFormat').mockImplementation(((locale?: string, options?: Intl.NumberFormatOptions) => {
      const real = new RealNumberFormat(locale, options);
      return { resolvedOptions: () => ({ ...real.resolvedOptions(), maximumFractionDigits: 0 }) };
    }) as unknown as typeof Intl.NumberFormat);
    try {
      stripe.prices[TEST_PRICE_IDS.annual] = stripePrice('annual', { currency: 'cad' });
      await expect(livePrice('annual')).resolves.toBeNull();
      expect(logged()).toContain('STRIPE_PRICE_PRO_ANNUAL cannot be sold: its currency cannot be shown exactly');
    } finally {
      spy.mockRestore();
    }
  });

  it('Stripe answering with nothing is unavailable', async () => {
    stripe.client.prices.retrieve.mockResolvedValueOnce(null as never);
    await expect(livePrice('annual')).resolves.toBeNull();
  });

  it('one Price id behind two plans is judged per plan (a yearly Price is fine for annual, wrong for monthly)', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO_MONTHLY', TEST_PRICE_IDS.annual);
    expect(await livePrice('annual')).toMatchObject({ unitAmount: TEST_AMOUNTS.annual, interval: 'year' });
    expect(await livePrice('monthly')).toBeNull();
    expect(await livePrice('annual')).toMatchObject({ unitAmount: TEST_AMOUNTS.annual });
    expect(stripe.client.prices.retrieve).toHaveBeenCalledTimes(1);
  });
});

describe('livePrice: cache', () => {
  it('reads Stripe once within five minutes, and again after that', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
    expect(await livePrice('annual')).toMatchObject({ unitAmount: 3999 });
    // The owner edits nothing; a later read inside the window is served from memory.
    stripe.prices[TEST_PRICE_IDS.annual] = stripePrice('annual', { unit_amount: 4999 });
    vi.setSystemTime(new Date('2026-12-24T12:04:59Z'));
    expect(await livePrice('annual')).toMatchObject({ unitAmount: 3999 });
    expect(stripe.client.prices.retrieve).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-24T12:05:01Z'));
    expect(await livePrice('annual')).toMatchObject({ unitAmount: 4999 });
    expect(stripe.client.prices.retrieve).toHaveBeenCalledTimes(2);
  });

  it('a repointed env var is a new Price id and is never answered from the old entry', async () => {
    expect(await livePrice('annual')).toMatchObject({ unitAmount: 3999 });
    stripe.prices.price_test_annual_v2 = stripePrice('annual', { id: 'price_test_annual_v2', unit_amount: 2999 });
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL', 'price_test_annual_v2');
    expect(await livePrice('annual')).toMatchObject({ priceId: 'price_test_annual_v2', unitAmount: 2999 });
  });

  it('two reads at the same moment share one Stripe request', async () => {
    const [a, b] = await Promise.all([livePrice('monthly'), livePrice('monthly')]);
    expect(a).toEqual(b);
    expect(stripe.client.prices.retrieve).toHaveBeenCalledTimes(1);
  });

  it('a Stripe error is not remembered: the next read asks again', async () => {
    stripe.client.prices.retrieve.mockRejectedValueOnce(new Error('stripe is down'));
    await expect(livePrice('annual')).resolves.toBeNull();
    expect(await livePrice('annual')).toMatchObject({ unitAmount: 3999 });
    expect(stripe.client.prices.retrieve).toHaveBeenCalledTimes(2);
  });
});

describe('livePrice: failures give null and never throw', () => {
  it('unset env id: null without asking Stripe', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL_SAVE', '');
    await expect(livePrice('annual_save')).resolves.toBeNull();
    expect(stripe.client.prices.retrieve).not.toHaveBeenCalled();
  });

  it('a Price id Stripe does not know', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL', 'price_test_missing');
    await expect(livePrice('annual')).resolves.toBeNull();
    expect(logged()).toContain('STRIPE_PRICE_PRO_ANNUAL');
    expect(logged()).not.toContain('price_test_missing');
  });

  it('Stripe never answering: null once the deadline passes', async () => {
    vi.useFakeTimers();
    stripe.client.prices.retrieve.mockImplementationOnce(() => new Promise<never>(() => {}));
    const pending = livePrice('annual');
    let settled: unknown = 'pending';
    void pending.then((value) => {
      settled = value;
    });
    await vi.advanceTimersByTimeAsync(5999);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toBeNull();
    expect(logged()).toContain('timed out');
  });

  it('no Stripe key at all: null, and the failure is not remembered once the key exists', async () => {
    setStripeClientForTest(null);
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    await expect(livePrice('annual')).resolves.toBeNull();
    await expect(livePrice('annual')).resolves.toBeNull();

    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
    setStripeClientForTest(stripe.client);
    expect(await livePrice('annual')).toMatchObject({ unitAmount: 3999 });
  });
});

describe('publicWebPrices (signed-out pages)', () => {
  it('returns the monthly and annual amounts and their shared currency, and nothing else', async () => {
    expect(await publicWebPrices()).toEqual({ currency: 'usd', monthlyAmount: 999, annualAmount: 3999 });
  });

  it('null when either Price is unavailable', async () => {
    stripe.prices[TEST_PRICE_IDS.monthly] = stripePrice('monthly', { active: false });
    await expect(publicWebPrices()).resolves.toBeNull();
  });

  it('null when the two Prices are in different currencies', async () => {
    stripe.prices[TEST_PRICE_IDS.annual] = stripePrice('annual', { currency: 'cad' });
    await expect(publicWebPrices()).resolves.toBeNull();
  });

  it('null when Stripe is slower than the page will wait; the read still fills the cache', async () => {
    vi.useFakeTimers();
    let release: (value: unknown) => void = () => {};
    stripe.client.prices.retrieve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }) as never
    );
    const pending = publicWebPrices({ timeoutMs: 1500 });
    await vi.advanceTimersByTimeAsync(1501);
    await expect(pending).resolves.toBeNull();

    release(stripePrice('monthly'));
    await vi.advanceTimersByTimeAsync(1);
    expect(await publicWebPrices()).toEqual({ currency: 'usd', monthlyAmount: 999, annualAmount: 3999 });
  });

  it('null when no Price id is configured', async () => {
    stubPriceEnv([]);
    await expect(publicWebPrices()).resolves.toBeNull();
    expect(stripe.client.prices.retrieve).not.toHaveBeenCalled();
  });
});

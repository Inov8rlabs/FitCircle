/**
 * GET /api/billing/offer: everything the web pricing page may show (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * - Amounts come from the live Stripe Prices; no Stripe id leaves the server.
 * - With every key at its default the page is told what it showed before (monthly pre-selected,
 *   no comparison, no exit offer).
 * - `exitSave` is present only when a checkout of `annual_save` would be accepted right now; the
 *   last block proves that against the real checkout route.
 *
 * Stripe and the database are fakes; no network.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { resetWebPriceCache } from '@/lib/billing/web-prices';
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
import { POST as checkout } from '../../checkout/route';
import { GET } from '../route';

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
  vi.stubEnv('NEXT_PUBLIC_LIFETIME_OFFER', '');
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
  setStripeClientForTest(null);
  resetWebPriceCache();
  resetRemoteConfigCache();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const UNAVAILABLE = { currency: null, defaultPlan: 'monthly', plans: null, anchor: null };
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

const seedConfig = (rows: Array<Record<string, unknown>>) => {
  db.seed('remote_config_defaults', rows);
  resetRemoteConfigCache();
};
const setPrice = (plan: keyof typeof TEST_PRICE_IDS, overrides: Record<string, unknown>) => {
  stripe.prices[TEST_PRICE_IDS[plan]] = stripePrice(plan, overrides);
  resetWebPriceCache();
};
const offer = async () => {
  const res = await GET();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return (await res.json()) as Record<string, any>;
};

describe('signed out', () => {
  it('401, never cached', async () => {
    mocks.user = null;
    const res = await GET();
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Not authenticated' });
    expect(stripe.client.prices.retrieve).not.toHaveBeenCalled();
  });
});

describe('with every key at its default', () => {
  it("is exactly the documented default body at today's prices: monthly pre-selected, no comparison, no exit offer", async () => {
    setPrice('annual', { unit_amount: 2999 });
    const res = await GET();
    const text = await res.text();
    expect(text).toBe(
      JSON.stringify({
        currency: 'usd',
        defaultPlan: 'monthly',
        plans: {
          monthly: { amount: 999, interval: 'month', trialDays: 7 },
          annual: { amount: 2999, interval: 'year', trialDays: 7, perMonthAmount: 249, launchDiscount: false },
        },
        anchor: null,
      })
    );
  });

  it('stays dark even when the annual-save Price exists and is cheaper', async () => {
    const body = await offer();
    expect(body.defaultPlan).toBe('monthly');
    expect(body.anchor).toBeNull();
    expect(body).not.toHaveProperty('exitSave');
  });

  it('never returns a Stripe id', async () => {
    seedConfig([...TIERED_ON, ...EXIT_SAVE_ON]);
    vi.stubEnv('NEXT_PUBLIC_LIFETIME_OFFER', 'true');
    const text = await (await GET()).text();
    expect(text).not.toMatch(/price_|cus_|prod_|sk_test/);
  });
});

describe('trial days are what a checkout started now would carry', () => {
  it('0 while the web trial is switched off', async () => {
    vi.stubEnv('STRIPE_TRIAL_DAYS', '');
    const body = await offer();
    expect(body.plans.monthly.trialDays).toBe(0);
    expect(body.plans.annual.trialDays).toBe(0);
  });

  it('0 for someone who has trialed or subscribed before', async () => {
    db.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    const body = await offer();
    expect(body.plans.monthly.trialDays).toBe(0);
    expect(body.plans.annual.trialDays).toBe(0);
  });

  it('the length is remote config trial_days for platform web', async () => {
    seedConfig([rcDefault('trial_days', 14)]);
    const body = await offer();
    expect(body.plans.monthly.trialDays).toBe(14);
    expect(body.plans.annual.trialDays).toBe(14);
  });
});

describe('tiered presentation on', () => {
  it('is exactly the documented body with the exit offer on', async () => {
    seedConfig([...TIERED_ON, ...EXIT_SAVE_ON]);
    const text = await (await GET()).text();
    expect(text).toBe(
      JSON.stringify({
        currency: 'usd',
        defaultPlan: 'annual',
        plans: {
          monthly: { amount: 999, interval: 'month', trialDays: 7 },
          annual: { amount: 3999, interval: 'year', trialDays: 7, perMonthAmount: 333, launchDiscount: false },
        },
        anchor: { mode: 'monthly_12x', referenceAmount: 11988, savedAmount: 7989, percent: 66 },
        exitSave: EXIT_OFFER,
      })
    );
  });

  it('defaultPlan follows paywall_default_plan for platform web', async () => {
    seedConfig([...TIERED_ON, rcDefault('paywall_default_plan', 'monthly')]);
    expect((await offer()).defaultPlan).toBe('monthly');
  });

  it('a rule for the web wins over the default for defaultPlan', async () => {
    seedConfig([...TIERED_ON, rcDefault('paywall_default_plan', 'monthly')]);
    db.seed('remote_config_rules', [rcRule('1', 'paywall_default_plan', { platforms: ['web'] }, 'annual')]);
    resetRemoteConfigCache();
    expect((await offer()).defaultPlan).toBe('annual');
  });

  it('paywall_default_plan does nothing while the tiered presentation is off', async () => {
    seedConfig([rcDefault('paywall_default_plan', 'annual')]);
    const body = await offer();
    expect(body.defaultPlan).toBe('monthly');
    expect(body.anchor).toBeNull();
  });

  it('flipped for the apps only (platform rules): the web is told nothing new', async () => {
    db.seed('remote_config_rules', [
      rcRule('1', 'paywall_offering_id', { platforms: ['ios', 'android'] }, 'q5_annual_3999_7d'),
      rcRule('2', 'paywall_exit_save_enabled', { platforms: ['ios', 'android'] }, 'on'),
      rcRule('3', 'paywall_exit_save_offering_id', { platforms: ['ios', 'android'] }, 'q5_exit_save_2999'),
    ]);
    resetRemoteConfigCache();
    const body = await offer();
    expect(body.defaultPlan).toBe('monthly');
    expect(body.anchor).toBeNull();
    expect(body).not.toHaveProperty('exitSave');
  });

  it("at today's annual price the comparison is computed from that price (74 percent), never a constant", async () => {
    seedConfig(TIERED_ON);
    setPrice('annual', { unit_amount: 2999 });
    expect((await offer()).anchor).toEqual({ mode: 'monthly_12x', referenceAmount: 11988, savedAmount: 8989, percent: 74 });
  });

  it('mode reference_annual renders as the monthly comparison on the web', async () => {
    seedConfig([...TIERED_ON, rcDefault('paywall_anchor_mode', 'reference_annual')]);
    expect((await offer()).anchor).toEqual({ mode: 'monthly_12x', referenceAmount: 11988, savedAmount: 7989, percent: 66 });
  });

  it('anchor is null when the mode is none (annual is still pre-selected)', async () => {
    seedConfig([...TIERED_ON, rcDefault('paywall_anchor_mode', 'none')]);
    const body = await offer();
    expect(body.anchor).toBeNull();
    expect(body.defaultPlan).toBe('annual');
  });

  it('anchor is null while a launch coupon is configured', async () => {
    seedConfig(TIERED_ON);
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
    expect((await offer()).anchor).toBeNull();
  });

  it('anchor is null when a year of monthly is not dearer than annual', async () => {
    seedConfig(TIERED_ON);
    setPrice('annual', { unit_amount: 11988 });
    expect((await offer()).anchor).toBeNull();
    setPrice('annual', { unit_amount: 11900 }); // 0.73 percent: under the 1 percent gate
    expect((await offer()).anchor).toBeNull();
  });
});

describe('launch coupon caption flag', () => {
  it('false without a coupon', async () => {
    db.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    expect((await offer()).plans.annual.launchDiscount).toBe(false);
  });

  it('true only when the coupon is set and the annual checkout carries no trial', async () => {
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
    expect((await offer()).plans.annual.launchDiscount).toBe(false); // trial: the first invoice is zero

    db.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    const body = await offer();
    expect(body.plans.annual).toEqual({ amount: 3999, interval: 'year', trialDays: 0, perMonthAmount: 333, launchDiscount: true });
    // No discounted amount is computed anywhere.
    expect(JSON.stringify(body)).not.toMatch(/discounted|couponAmount|amountOff/i);
  });
});

describe('exit offer: present only when every condition holds', () => {
  beforeEach(() => seedConfig(EXIT_SAVE_ON));

  it('present with the documented figures, independent of the tiered presentation', async () => {
    const body = await offer();
    expect(body.exitSave).toEqual(EXIT_OFFER);
    expect(body.defaultPlan).toBe('monthly');
    expect(body.anchor).toBeNull();
  });

  it('carries the cooldown and the on-cancel switch from remote config', async () => {
    seedConfig([rcDefault('paywall_exit_save_cooldown_days', 14), rcDefault('paywall_exit_save_on_cancel', 'off')]);
    expect((await offer()).exitSave).toEqual({ ...EXIT_OFFER, cooldownDays: 14, triggerOnCancel: false });
  });

  it('the web ignores placements', async () => {
    seedConfig([rcDefault('paywall_exit_save_placements', 'onboarding_only')]);
    expect((await offer()).exitSave).toEqual(EXIT_OFFER);
  });

  it('its trial is min(web days, 3)', async () => {
    seedConfig([rcDefault('trial_days', 2)]);
    expect((await offer()).exitSave.trialDays).toBe(2);
  });

  it('its trial is 0 for someone who is not eligible', async () => {
    db.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
    expect((await offer()).exitSave).toEqual({ ...EXIT_OFFER, trialDays: 0 });
  });

  it('its trial is 0 when the no-trial exit offering is selected (remote config, or the person’s arm); the plans keep theirs', async () => {
    db.getRows('remote_config_defaults').find((row) => row.config_key === 'paywall_exit_save_offering_id')!.value = 'q5_exit_save_2999_notrial';
    resetRemoteConfigCache();
    const body = await offer();
    expect(body.exitSave).toEqual({ ...EXIT_OFFER, trialDays: 0 });
    expect(body.plans.annual.trialDays).toBe(7);
    expect(body.plans.monthly.trialDays).toBe(7);

    db.getRows('remote_config_defaults').find((row) => row.config_key === 'paywall_exit_save_offering_id')!.value = 'q5_exit_save_2999';
    resetRemoteConfigCache();
    expect((await offer()).exitSave.trialDays).toBe(3);
    assignPaywallArm(db, { exit_save_offering_id: 'q5_exit_save_2999_notrial' });
    expect((await offer()).exitSave).toEqual({ ...EXIT_OFFER, trialDays: 0 });
  });

  it("omitted: the person's experiment arm cannot be read (it may say none)", async () => {
    assignPaywallArm(db, { exit_save_offering_id: 'none' });
    vi.spyOn(ExperimentService, 'getAssignment').mockRejectedValue(new Error('experiment_assignments read failed: timeout'));
    const body = await offer();
    expect(body).not.toHaveProperty('exitSave');
    expect(body.plans).not.toBeNull(); // the page itself is unaffected
  });

  it('omitted: the switch is off', async () => {
    db.getRows('remote_config_defaults').find((row) => row.config_key === 'paywall_exit_save_enabled')!.value = 'off';
    resetRemoteConfigCache();
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it('omitted: the offering is none', async () => {
    db.getRows('remote_config_defaults').find((row) => row.config_key === 'paywall_exit_save_offering_id')!.value = 'none';
    resetRemoteConfigCache();
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it("omitted: the person's experiment arm says none", async () => {
    assignPaywallArm(db, { exit_save_offering_id: 'none' });
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it('omitted: STRIPE_PRICE_PRO_ANNUAL_SAVE is unset (the plans are still returned)', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL_SAVE', '');
    const body = await offer();
    expect(body).not.toHaveProperty('exitSave');
    expect(body.plans.annual.amount).toBe(3999);
  });

  it('omitted: the save Price is not valid', async () => {
    setPrice('annual_save', { active: false });
    expect(await offer()).not.toHaveProperty('exitSave');
    setPrice('annual_save', { recurring: { interval: 'month', interval_count: 1 } });
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it('omitted: Stripe cannot read the save Price', async () => {
    stripe.prices[TEST_PRICE_IDS.annual_save] = new Error('stripe down');
    const body = await offer();
    expect(body).not.toHaveProperty('exitSave');
    expect(body.plans).not.toBeNull();
  });

  it('omitted: a launch coupon is configured', async () => {
    vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it('omitted: the person is not on the free tier', async () => {
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'stripe' });
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it('omitted: the tier could not be read', async () => {
    db.getRows('profiles').length = 0;
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it('omitted: the exit price is not at least 5 percent below the annual price', async () => {
    setPrice('annual_save', { unit_amount: 3800 }); // 4.98 percent
    expect(await offer()).not.toHaveProperty('exitSave');
    setPrice('annual_save', { unit_amount: 3799 }); // 5.001 percent
    expect((await offer()).exitSave).toMatchObject({ amount: 3799, savedAmount: 200, percent: 5 });
  });

  it("omitted at today's prices: the save Price equals the annual Price", async () => {
    setPrice('annual', { unit_amount: 2999 });
    expect(await offer()).not.toHaveProperty('exitSave');
  });

  it('omitted: the save Price is in another currency', async () => {
    setPrice('annual_save', { currency: 'cad' });
    expect(await offer()).not.toHaveProperty('exitSave');
  });
});

describe('pricing unavailable: the documented body with status 200', () => {
  it('Stripe fails', async () => {
    stripe.client.prices.retrieve.mockRejectedValue(new Error('stripe down'));
    expect(await offer()).toEqual(UNAVAILABLE);
  });

  it('only the monthly Price fails', async () => {
    stripe.prices[TEST_PRICE_IDS.monthly] = new Error('stripe down');
    expect(await offer()).toEqual(UNAVAILABLE);
  });

  it('an env id is unset', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO_ANNUAL', '');
    expect(await offer()).toEqual(UNAVAILABLE);
  });

  it('a Price is not valid', async () => {
    setPrice('annual', { recurring: { interval: 'month', interval_count: 12 } });
    expect(await offer()).toEqual(UNAVAILABLE);
  });

  it('monthly and annual are in different currencies', async () => {
    setPrice('monthly', { currency: 'cad' });
    expect(await offer()).toEqual(UNAVAILABLE);
  });

  it('subscriptions are disabled for the person (no Stripe read at all)', async () => {
    vi.mocked(EntitlementService.areSubscriptionsEnabled).mockResolvedValue(false);
    seedConfig([...TIERED_ON, ...EXIT_SAVE_ON]);
    expect(await offer()).toEqual(UNAVAILABLE);
    expect(stripe.client.prices.retrieve).not.toHaveBeenCalled();
  });

  it('the database cannot be reached', async () => {
    vi.mocked(createAdminSupabase).mockImplementation(() => {
      throw new Error('no service role');
    });
    expect(await offer()).toEqual(UNAVAILABLE);
  });

  it('the session cannot be read', async () => {
    mocks.db = {
      from: () => {
        throw new Error('session store down');
      },
    };
    expect(await offer()).toEqual(UNAVAILABLE);
  });
});

describe('lifetime', () => {
  it('is absent without its env flag, even though the Price exists', async () => {
    expect((await offer()).plans).not.toHaveProperty('lifetime');
  });

  it('appears with the flag: amount from its Price, no interval, no trial', async () => {
    vi.stubEnv('NEXT_PUBLIC_LIFETIME_OFFER', 'true');
    expect((await offer()).plans.lifetime).toEqual({ amount: 17999, interval: null, trialDays: 0 });
  });

  it('is absent when its Price is invalid or in another currency; the other plans stay', async () => {
    vi.stubEnv('NEXT_PUBLIC_LIFETIME_OFFER', 'true');
    setPrice('lifetime', { type: 'recurring', recurring: { interval: 'year', interval_count: 1 } });
    expect((await offer()).plans).not.toHaveProperty('lifetime');
    setPrice('lifetime', { currency: 'cad' });
    const body = await offer();
    expect(body.plans).not.toHaveProperty('lifetime');
    expect(body.plans.monthly.amount).toBe(999);
  });
});

describe('cross-check with POST /api/billing/checkout', () => {
  const post = (body: Record<string, unknown>) =>
    checkout(
      new NextRequest('https://fitcircle.ai/api/billing/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://fitcircle.ai' },
        body: JSON.stringify(body),
      })
    );

  const states: Array<[string, () => void]> = [
    ['every key at its default', () => {}],
    ['tiered and exit offer on', () => seedConfig([...TIERED_ON, ...EXIT_SAVE_ON])],
    [
      'exit offer on, lifetime offered, a shorter web trial',
      () => {
        seedConfig([...EXIT_SAVE_ON, rcDefault('trial_days', 2)]);
        vi.stubEnv('NEXT_PUBLIC_LIFETIME_OFFER', 'true');
      },
    ],
    [
      'exit offer on, person not eligible for a trial',
      () => {
        seedConfig(EXIT_SAVE_ON);
        db.getRows('profiles')[0].trial_started_at = '2026-10-01T00:00:00Z';
      },
    ],
    [
      'exit offer on with the no-trial exit offering selected',
      () => seedConfig([rcDefault('paywall_exit_save_enabled', 'on'), rcDefault('paywall_exit_save_offering_id', 'q5_exit_save_2999_notrial')]),
    ],
    [
      'exit offer on but a launch coupon is configured',
      () => {
        seedConfig([...TIERED_ON, ...EXIT_SAVE_ON]);
        vi.stubEnv('STRIPE_COUPON_LAUNCH', 'coupon_test_launch');
      },
    ],
    [
      'exit offer on but the save Price is under 5 percent cheaper',
      () => {
        seedConfig(EXIT_SAVE_ON);
        setPrice('annual_save', { unit_amount: 3800 });
      },
    ],
    [
      'exit offer on, prices in another currency',
      () => {
        seedConfig([...TIERED_ON, ...EXIT_SAVE_ON]);
        setPrice('monthly', { currency: 'cad', unit_amount: 1299 });
        setPrice('annual', { currency: 'cad', unit_amount: 5499 });
        setPrice('annual_save', { currency: 'cad', unit_amount: 3999 });
      },
    ],
  ];

  it.each(states)('%s: what the offer shows is what checkout accepts, and nothing else', async (_label, arrange) => {
    arrange();
    const body = await offer();
    expect(body.plans).not.toBeNull();

    const shown: Array<[string, { amount: number; trialDays: number }]> = [
      ['monthly', body.plans.monthly],
      ['annual', body.plans.annual],
      ...(body.plans.lifetime ? ([['lifetime', body.plans.lifetime]] as Array<[string, { amount: number; trialDays: number }]>) : []),
      ...(body.exitSave ? ([['annual_save', body.exitSave]] as Array<[string, { amount: number; trialDays: number }]>) : []),
    ];
    for (const [plan, quoted] of shown) {
      const res = await post({ plan, expect: { amount: quoted.amount, currency: body.currency, trialDays: quoted.trialDays } });
      expect(res.status, `${plan} as shown`).toBe(200);
      const params = stripe.client.checkout.sessions.create.mock.calls.at(-1)?.[0] as Record<string, any>;
      expect(params.line_items[0].price, plan).toBe(TEST_PRICE_IDS[plan as keyof typeof TEST_PRICE_IDS]);
      expect(params.subscription_data?.trial_period_days ?? 0, `${plan} trial`).toBe(quoted.trialDays);
    }

    if (!body.exitSave) {
      const res = await post({ plan: 'annual_save', expect: { amount: 2999, currency: body.currency, trialDays: 3 } });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'OFFER_UNAVAILABLE', message: 'This offer is not available.' });
    }
  });

  it('a subscriber is shown no exit offer and checkout answers its existing 409', async () => {
    seedConfig(EXIT_SAVE_ON);
    Object.assign(db.getRows('profiles')[0], { subscription_tier: 'pro', subscription_platform: 'stripe' });
    expect(await offer()).not.toHaveProperty('exitSave');
    const res = await post({ plan: 'annual_save', expect: { amount: 2999, currency: 'usd', trialDays: 3 } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'Already subscribed' });
  });
});

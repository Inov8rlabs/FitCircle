/**
 * Test fixtures for web billing: placeholder Stripe Price ids, a builder for Stripe Price objects
 * and a fake Stripe client. Nothing here is a real id or a real store price; the amounts are the
 * test inputs the pricing spec's examples use. Tests never reach Stripe.
 */
import { vi } from 'vitest';

import { FakeSupabase } from '../../../../__tests__/helpers/fake-supabase';
import type { WebPlan } from '../web-prices';

/** Placeholder Price ids, in one place. */
export const TEST_PRICE_IDS: Record<WebPlan, string> = {
  monthly: 'price_test_monthly',
  annual: 'price_test_annual',
  annual_save: 'price_test_annual_save',
  lifetime: 'price_test_lifetime',
};

/** Minor units (cents). Test inputs, not store prices. */
export const TEST_AMOUNTS: Record<WebPlan, number> = {
  monthly: 999,
  annual: 3999,
  annual_save: 2999,
  lifetime: 17999,
};

const PRICE_ENV: Record<WebPlan, string> = {
  monthly: 'STRIPE_PRICE_PRO_MONTHLY',
  annual: 'STRIPE_PRICE_PRO_ANNUAL',
  annual_save: 'STRIPE_PRICE_PRO_ANNUAL_SAVE',
  lifetime: 'STRIPE_PRICE_PRO_LIFETIME',
};

export type FakeStripePrice = Record<string, unknown>;

/** A Stripe Price object of the shape the plan needs; `overrides` replace top-level fields. */
export function stripePrice(plan: WebPlan, overrides: FakeStripePrice = {}): FakeStripePrice {
  const recurring = plan === 'lifetime' ? null : { interval: plan === 'monthly' ? 'month' : 'year', interval_count: 1 };
  return {
    id: TEST_PRICE_IDS[plan],
    object: 'price',
    active: true,
    billing_scheme: 'per_unit',
    currency: 'usd',
    unit_amount: TEST_AMOUNTS[plan],
    type: recurring ? 'recurring' : 'one_time',
    recurring,
    ...overrides,
  };
}

/** Points the four price env vars at the placeholder ids (pass `only` to set fewer). */
export function stubPriceEnv(only: readonly WebPlan[] = ['monthly', 'annual', 'annual_save', 'lifetime']): void {
  for (const plan of Object.keys(PRICE_ENV) as WebPlan[]) {
    vi.stubEnv(PRICE_ENV[plan], only.includes(plan) ? TEST_PRICE_IDS[plan] : '');
  }
}

/**
 * A stand-in Stripe client. `prices` maps a Price id to the object `prices.retrieve` answers with
 * (an Error is thrown instead). Change the map between calls to simulate edits in Stripe.
 */
export function fakeStripe(initial?: Record<string, FakeStripePrice | Error>) {
  const prices: Record<string, FakeStripePrice | Error> = initial ?? {
    [TEST_PRICE_IDS.monthly]: stripePrice('monthly'),
    [TEST_PRICE_IDS.annual]: stripePrice('annual'),
    [TEST_PRICE_IDS.annual_save]: stripePrice('annual_save'),
    [TEST_PRICE_IDS.lifetime]: stripePrice('lifetime'),
  };
  const subscriptions: Record<string, unknown[]> = {};
  const client = {
    prices: {
      retrieve: vi.fn(async (id: string, _params?: unknown, _options?: unknown) => {
        const found = prices[id];
        if (!found) throw new Error('No such price');
        if (found instanceof Error) throw found;
        return found;
      }),
    },
    customers: { create: vi.fn(async (_params?: unknown) => ({ id: 'cus_new' })) },
    subscriptions: {
      list: vi.fn(async ({ customer }: { customer: string }) => ({ data: subscriptions[customer] ?? [] })),
    },
    checkout: {
      sessions: {
        create: vi.fn(async (_params?: unknown) => ({ url: 'https://checkout.stripe.test/s' })),
        // An earlier session of the person: still open at Stripe unless a test says otherwise.
        retrieve: vi.fn(async (id: string): Promise<{ id: string; status: string; payment_status: string; subscription: string | null }> => ({ id, status: 'open', payment_status: 'unpaid', subscription: null })),
      },
    },
  };
  return { client, prices, subscriptions };
}

export type FakeStripe = ReturnType<typeof fakeStripe>;

// ---------------------------------------------------------------- database and remote config


export const TEST_USER = '11111111-2222-4333-8444-555555555555';

/** A fake database with the tables the offer and checkout routes read, and one free-tier profile. */
export function billingDb(profile: Record<string, unknown> = {}): FakeSupabase {
  return new FakeSupabase({
    profiles: {
      uniqueKey: ['id'],
      rows: [
        {
          id: TEST_USER,
          email: 'person@example.test',
          subscription_tier: 'free',
          subscription_platform: null,
          stripe_customer_id: null,
          trial_started_at: null,
          ...profile,
        },
      ],
    },
    subscription_events: { uniqueKey: ['id'] },
    remote_config_rules: {},
    remote_config_defaults: { uniqueKey: ['config_key'] },
    experiments: { uniqueKey: ['key'] },
    experiment_assignments: { uniqueKey: ['experiment_key', 'user_id'] },
    user_attribution: {},
  });
}

/** A remote_config_defaults row. */
export const rcDefault = (key: string, value: unknown) => ({
  config_key: key,
  value,
  updated_by: 'test',
  updated_at: '2026-12-24T00:00:00Z',
});

/** A remote_config_rules row. */
export const rcRule = (id: string, key: string, audience: Record<string, unknown>, value: unknown) => ({
  id: `00000000-0000-4000-8000-${id.padStart(12, '0')}`,
  config_key: key,
  name: `rule ${id}`,
  enabled: true,
  priority: 1,
  audience,
  value,
  created_by: null,
  created_at: '2026-12-24T00:00:00Z',
  updated_by: null,
  updated_at: '2026-12-24T00:00:00Z',
});

/** The tiered presentation for every platform (annual pre-selected, labelled monthly comparison). */
export const TIERED_ON = [rcDefault('paywall_offering_id', 'q5_annual_3999_7d')];
/** The exit-save offer for every platform. */
export const EXIT_SAVE_ON = [rcDefault('paywall_exit_save_enabled', 'on'), rcDefault('paywall_exit_save_offering_id', 'q5_exit_save_2999')];

/** Puts TEST_USER on an arm of the onboarding paywall experiment whose payload is `payload`. */
export function assignPaywallArm(db: FakeSupabase, payload: Record<string, unknown>): void {
  db.seed('experiment_assignments', [{ experiment_key: 'onboarding_paywall', user_id: TEST_USER, arm: 'variantA', reason: 'bucket' }]);
  db.seed('experiments', [
    {
      key: 'onboarding_paywall',
      name: 'Onboarding paywall',
      description: null,
      status: 'running',
      salt: 's',
      arms: [
        { key: 'control', name: 'Plans', weight: 50, payload: { layout: 'plans', paywall: 'soft' } },
        { key: 'variantA', name: 'Test arm', weight: 50, payload },
      ],
      traffic_pct: 100,
      audience: {},
      fallback_arm: 'control',
      winner_arm: null,
    },
  ]);
}

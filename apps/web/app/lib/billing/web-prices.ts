/**
 * Live web prices: the Stripe Price objects that Checkout will charge.
 *
 * Every price a web page shows comes from here (docs/PAYWALL_DEFAULT_PLAN.md §6), never from a
 * constant: the env var names the Price, this module reads its amount, and both the page and the
 * checkout session are built from the same read (BillingService.quote).
 *
 * Fail closed: an unset env var, an unreadable Price or a Price of the wrong shape is "unavailable"
 * (null). Nothing here throws, and no Stripe id or env value is ever logged or returned to a page.
 *
 * Server only: never import this from a 'use client' file (use the types in offer-dto.ts there).
 */
import type Stripe from 'stripe';

import { currencyPrintsExactly } from '../config/pricing';

import { getStripe } from './stripe-client';

export type WebPlan = 'monthly' | 'annual' | 'annual_save' | 'lifetime';

export const WEB_PLANS: readonly WebPlan[] = ['monthly', 'annual', 'annual_save', 'lifetime'];

/** The env var that names each plan's Stripe Price. Unset = the plan is not sold on the web. */
const PRICE_ENV: Record<WebPlan, string> = {
  monthly: 'STRIPE_PRICE_PRO_MONTHLY',
  annual: 'STRIPE_PRICE_PRO_ANNUAL',
  annual_save: 'STRIPE_PRICE_PRO_ANNUAL_SAVE',
  lifetime: 'STRIPE_PRICE_PRO_LIFETIME',
};

const PLAN_INTERVAL: Record<WebPlan, 'month' | 'year' | null> = {
  monthly: 'month',
  annual: 'year',
  annual_save: 'year',
  lifetime: null,
};

const FRESH_MS = 5 * 60 * 1000;
const STRIPE_TIMEOUT_MS = 2500;
const STRIPE_RETRIES = 1;
/** Backstop for a client that ignores the request timeout: both attempts plus slack. */
const HARD_DEADLINE_MS = STRIPE_TIMEOUT_MS * (STRIPE_RETRIES + 1) + 1000;

export interface LivePrice {
  plan: WebPlan;
  /** Stripe Price id. Server only: never put it in a response body. */
  priceId: string;
  /** Lower-case ISO 4217 code. */
  currency: string;
  /** Integer, in the currency's minor unit. What every period (or the one payment) costs. */
  unitAmount: number;
  interval: 'month' | 'year' | null;
}

interface CacheEntry {
  at: number;
  /** The Price as Stripe returned it. Whether a plan may sell it is checked on every read. */
  price: Stripe.Price;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<Stripe.Price>>();

/** Test hook. */
export function resetWebPriceCache(): void {
  cache.clear();
  inFlight.clear();
}

/** The Stripe Price id configured for a plan, or null when its env var is unset. Never throws. */
export function priceIdFor(plan: WebPlan): string | null {
  const name = PRICE_ENV[plan];
  const id = name ? process.env[name]?.trim() : undefined;
  return id ? id : null;
}

function after<T>(ms: number, value: T): { promise: Promise<T>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(value), ms);
  });
  return { promise, cancel: () => timer !== undefined && clearTimeout(timer) };
}

/** Is this Price something the given plan can honestly show and sell (rule W2)? */
function shapeProblem(plan: WebPlan, price: Stripe.Price): string | null {
  if (price.active !== true) return 'it is not active';
  if (price.billing_scheme !== 'per_unit') return 'it is not a per-unit price';
  if (typeof price.unit_amount !== 'number' || !Number.isInteger(price.unit_amount) || price.unit_amount <= 0) return 'it has no positive whole unit amount';
  if (typeof price.currency !== 'string' || !/^[a-z]{3}$/i.test(price.currency)) return 'it has no three-letter currency';
  // A figure off by a factor of 100 is worse than no figure: see currencyPrintsExactly.
  if (!currencyPrintsExactly(price.currency)) return 'its currency cannot be shown exactly';
  const interval = PLAN_INTERVAL[plan];
  if (interval === null) {
    if (price.type !== 'one_time') return 'it is not a one-time price';
    return null;
  }
  if (price.type !== 'recurring' || !price.recurring) return 'it is not a recurring price';
  if (price.recurring.interval_count !== 1) return 'it does not bill every single period';
  if (price.recurring.interval !== interval) return `it does not bill every ${interval}`;
  return null;
}

async function retrievePrice(priceId: string): Promise<Stripe.Price> {
  const deadline = after<'timeout'>(HARD_DEADLINE_MS, 'timeout');
  try {
    const result = await Promise.race([
      getStripe().prices.retrieve(priceId, undefined, { timeout: STRIPE_TIMEOUT_MS, maxNetworkRetries: STRIPE_RETRIES }),
      deadline.promise,
    ]);
    if (result === 'timeout') throw new Error('timed out');
    if (!result || typeof result !== 'object') throw new Error('Stripe returned no price');
    return result;
  } finally {
    deadline.cancel();
  }
}

/** One Stripe read per price id at a time; a failed read is forgotten so the next call tries again. */
function fetchPrice(priceId: string): Promise<Stripe.Price> {
  const existing = inFlight.get(priceId);
  if (existing) return existing;
  // `.finally` runs after this function has stored the request, also when the read fails at once.
  const request: Promise<Stripe.Price> = retrievePrice(priceId).finally(() => {
    if (inFlight.get(priceId) === request) inFlight.delete(priceId);
  });
  inFlight.set(priceId, request);
  return request;
}

/**
 * The live Price behind a plan, validated. null = not sellable right now (env unset, Stripe
 * unreachable or slow, or the Price has the wrong shape). Cached per price id for five minutes; a
 * new env value is a new id, so a repointed variable is never answered from the old entry. Stripe
 * errors are not cached. Never throws.
 */
export async function livePrice(plan: WebPlan): Promise<LivePrice | null> {
  const priceId = priceIdFor(plan);
  if (!priceId) return null;
  try {
    const hit = cache.get(priceId);
    let price: Stripe.Price;
    if (hit && Date.now() - hit.at < FRESH_MS) {
      price = hit.price;
    } else {
      price = await fetchPrice(priceId);
      cache.set(priceId, { at: Date.now(), price });
    }
    const problem = shapeProblem(plan, price);
    if (problem) {
      console.error(`[web-prices] ${PRICE_ENV[plan]} cannot be sold: ${problem}`);
      return null;
    }
    return {
      plan,
      priceId,
      currency: price.currency.toLowerCase(),
      unitAmount: price.unit_amount as number,
      interval: PLAN_INTERVAL[plan],
    };
  } catch (error: unknown) {
    console.error(`[web-prices] ${PRICE_ENV[plan]} could not be read:`, error instanceof Error ? error.message : 'unknown error');
    return null;
  }
}

export interface PublicWebPrices {
  /** Lower-case ISO 4217 code shared by both amounts. */
  currency: string;
  monthlyAmount: number;
  annualAmount: number;
}

/**
 * List prices for signed-out pages (landing, FAQ): the monthly and annual amounts and nothing else.
 * null when either is unavailable, when their currencies differ, or when Stripe has not answered
 * within `timeoutMs` (the read keeps going and fills the cache for the next request). Never throws.
 */
export async function publicWebPrices(opts: { timeoutMs?: number } = {}): Promise<PublicWebPrices | null> {
  const timeoutMs = opts.timeoutMs ?? 1500;
  const deadline = after<null>(timeoutMs, null);
  try {
    const both = Promise.all([livePrice('monthly'), livePrice('annual')]);
    const result = await Promise.race([both, deadline.promise]);
    if (!result) return null;
    const [monthly, annual] = result;
    if (!monthly || !annual || monthly.currency !== annual.currency) return null;
    return { currency: monthly.currency, monthlyAmount: monthly.unitAmount, annualAmount: annual.unitAmount };
  } catch (error: unknown) {
    console.error('[web-prices] public prices could not be read:', error instanceof Error ? error.message : 'unknown error');
    return null;
  } finally {
    deadline.cancel();
  }
}

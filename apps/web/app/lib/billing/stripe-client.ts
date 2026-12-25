/**
 * The one Stripe client for the server. Lives here (not in billing-service.ts) so the price loader
 * (web-prices.ts) and the billing service can both use it without an import cycle.
 * billing-service.ts re-exports both functions; existing imports keep working.
 *
 * Server only: never import this from a 'use client' file.
 */
import Stripe from 'stripe';

let stripeClient: Stripe | null = null;

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || key.startsWith('sk_test_your')) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }
  if (!stripeClient) stripeClient = new Stripe(key);
  return stripeClient;
}

/** Test hook: inject a Stripe stand-in (null restores the real client). */
export function setStripeClientForTest(client: unknown): void {
  stripeClient = client as Stripe | null;
}

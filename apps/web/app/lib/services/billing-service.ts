import { CheckoutLedger, type CheckoutFlow } from '../billing/checkout-ledger';
import { checkoutDisclosure, termsConsentMessage, type DisclosureForm } from '../billing/disclosure';
import { getStripe, setStripeClientForTest } from '../billing/stripe-client';
import { livePrice, type WebPlan } from '../billing/web-prices';
import { webTrialEnabled } from '../config/trial';
import { codeDefault, RemoteConfigService } from '../remote-config';
import { createAdminSupabase } from '../supabase-admin';

import { TrialConfig } from './trial-config';

/**
 * BillingService — web (Stripe) purchase plumbing.
 *
 * Stripe handles web checkout and self-serve management ONLY. It never writes
 * entitlement state: after checkout completes, the Stripe webhook forwards the
 * subscription to RevenueCat (`forwardReceiptToRevenueCat`), RevenueCat begins
 * tracking the Stripe subscription lifecycle, and its webhook (the single
 * entitlement writer — see subscription-service.ts) updates profiles.
 *
 * Prices: nothing here (or anywhere on the web) holds a price. `quote` reads the live Stripe Price
 * behind the plan's env var, and both the pricing page (GET /api/billing/offer) and the checkout
 * session are built from that one quote, so the page cannot show an amount or a trial that
 * Checkout does not charge (docs/PAYWALL_DEFAULT_PLAN.md §6).
 */

// The Stripe client lives in lib/billing/stripe-client.ts; re-exported for existing imports.
export { getStripe, setStripeClientForTest };
export type { WebPlan };

/**
 * The exit-save plan (`annual_save`) carries at most this many free-trial days, whatever
 * `trial_days` says: the approved exit-save trial, the same length the store products carry.
 */
export const EXIT_SAVE_MAX_TRIAL_DAYS = 3;

/** What a checkout of one plan, started now by one person, would charge. Server only (holds Stripe ids). */
export interface WebQuote {
  plan: WebPlan;
  /** The Stripe Price the session will use. */
  priceId: string;
  /** Lower-case ISO 4217 code. */
  currency: string;
  /** The Price's unit amount in minor units: every renewal (or the one payment for lifetime). */
  amount: number;
  interval: 'month' | 'year' | null;
  /** Free-trial days the session will carry (0 = none). */
  trialDays: number;
  /** The launch coupon the session will attach (annual only, while STRIPE_COUPON_LAUNCH is set). */
  couponId: string | null;
}

/** The launch coupon (STRIPE_COUPON_LAUNCH), or null when unset. Applies to the `annual` plan only. */
export function launchCouponId(): string | null {
  return process.env.STRIPE_COUPON_LAUNCH?.trim() || null;
}

/** The web billing switches of the conversion sprint (remote config; none is under the sprint's master). */
export type WebBillingSwitch = 'web_billing_v2' | 'web_billing_emails' | 'web_checkout_terms_consent';

/**
 * One web billing switch for one person, resolved for platform web. `web_billing_v2` and
 * `web_billing_emails` are on unless set to off; `web_checkout_terms_consent` is off unless set to
 * on. A read that fails resolves to the key's code default. Never throws.
 */
export async function webBillingSwitch(key: WebBillingSwitch, userId: string | null): Promise<boolean> {
  const fallback = codeDefault(key) as string;
  const value = await RemoteConfigService.enumValue(key, { userId, platform: 'web', appVersion: null, country: null }).catch(() => fallback);
  return key === 'web_checkout_terms_consent' ? value === 'on' : value !== 'off';
}

/**
 * What POST /api/billing/checkout passes while `web_billing_v2` is on
 * (docs/CONVERSION_SPRINT_SPEC.md §5.6). Without it the session is the pricing build's, unchanged.
 */
export interface CheckoutV2Options {
  /** What the session is for; stored in the session metadata and in the ledger. */
  flow: CheckoutFlow;
  /** Which pair of server-chosen return URLs the session gets. Never a client URL. */
  returnTo: 'upgrade' | 'funnel';
  /** The comeback offer the session is created for (plan annual_save only), or null. */
  offerId: string | null;
  /** When that offer ends (ISO). The session does not outlive it: `offerSessionExpiry`. */
  offerExpiresAt?: string | null;
  /** `web_checkout_terms_consent` is on: Stripe's Terms checkbox is required. */
  termsConsent: boolean;
  /** IANA zone the trial end date of the disclosure is written in; null = UTC, labelled. */
  timeZone: string | null;
  /** The moment the disclosure is written. Default: now. */
  now?: Date;
}

/**
 * A v2 checkout that cannot be sold right now: the disclosure could not be written, or the ledger
 * row a funnel or offer session requires could not be stored (its Stripe session was then expired).
 * The route answers 503 CHECKOUT_UNAVAILABLE and returns no URL.
 */
export class CheckoutUnavailableError extends Error {
  constructor(public readonly reason: 'disclosure' | 'terms_consent' | 'ledger') {
    super(`Checkout unavailable: ${reason}`);
    this.name = 'CheckoutUnavailableError';
  }
}

/** Stripe accepts a session lifetime of 30 minutes to 24 hours; one minute more covers clock skew. */
const MIN_SESSION_MS = 31 * 60_000;
/** Stripe's default lifetime, and its maximum. */
const DEFAULT_SESSION_MS = 24 * 3_600_000;

/** How far back, and how many of, the person's own sessions are looked at before a new one is sold. */
const UNCONFIRMED_LOOKBACK_MS = 24 * 3_600_000;
const UNCONFIRMED_MAX_SESSIONS = 5;
/** After the webhook completed a session, RevenueCat's own event needs a moment to set the tier. */
const TIER_LAG_MS = 5 * 60_000;

/**
 * `expires_at` (epoch seconds) for the session of a comeback offer: the offer's end, so the price
 * is refused after the date the person was shown (§4.6). Null when Stripe's own 24 hours end
 * first. With less than Stripe's minimum left the session gets that minimum: nobody is refused
 * before the date (§4.9), and the price can then be paid for at most about 30 minutes after it.
 */
export function offerSessionExpiry(offerExpiresAt: string | null | undefined, now: Date): number | null {
  const end = offerExpiresAt ? Date.parse(offerExpiresAt) : Number.NaN;
  if (!Number.isFinite(end)) return null;
  const nowMs = now.getTime();
  if (end - nowMs >= DEFAULT_SESSION_MS) return null;
  return Math.floor(Math.max(end, nowMs + MIN_SESSION_MS) / 1000);
}

/** Flows whose session must have its ledger row: the funnel and a comeback offer. */
const LEDGER_REQUIRED_FLOWS: readonly CheckoutFlow[] = ['funnel', 'comeback'];

/** Postgres "undefined column" — profiles.trial_started_at before migration 112. */
const UNDEFINED_COLUMN = '42703';

export class BillingService {
  /** Find the user's Stripe customer or create one, persisting the id on the profile. */
  static async findOrCreateCustomer(userId: string, email: string | null): Promise<string> {
    const supabase = createAdminSupabase();
    const { data: profile } = await supabase
      .from('profiles')
      .select('stripe_customer_id')
      .eq('id', userId)
      .maybeSingle();
    if (profile?.stripe_customer_id) return profile.stripe_customer_id;

    const customer = await getStripe().customers.create({
      email: email ?? undefined,
      metadata: { app_user_id: userId },
    });
    await supabase
      .from('profiles')
      .update({ stripe_customer_id: customer.id })
      .eq('id', userId);
    return customer.id;
  }

  /**
   * Web free trial eligibility: one trial per person, across every store
   * (ONBOARDING_V2_EXPERIMENT_SPEC §3.1 — Apple and Google enforce this for
   * their own stores; Stripe does not). Eligible only when the user has never
   * trialed or subscribed anywhere:
   *  - profiles.trial_started_at is null (a missing column before migration
   *    112 is treated as "no data"; the next two checks still apply),
   *  - no real subscription_events rows (RevenueCat's TEST events and SANDBOX
   *    events are ignored — they are not a real trial or purchase),
   *  - the existing Stripe customer, if any, has no subscriptions of any status.
   * Fail-closed: any other read error means no trial (the plan's normal price
   * is still offered).
   */
  static async isWebTrialEligible(userId: string, existingCustomerId: string | null): Promise<boolean> {
    try {
      const supabase = createAdminSupabase();
      const [trial, events] = await Promise.all([
        supabase.from('profiles').select('trial_started_at').eq('id', userId).maybeSingle(),
        supabase.from('subscription_events').select('id, type, environment').eq('user_id', userId).limit(50),
      ]);
      if (trial.error && trial.error.code !== UNDEFINED_COLUMN) throw new Error(trial.error.message);
      if (trial.data?.trial_started_at) return false;
      if (events.error) throw new Error(events.error.message);
      const real = ((events.data ?? []) as { type?: string; environment?: string | null }[]).filter(
        (e) => e.type !== 'TEST' && e.environment !== 'SANDBOX'
      );
      if (real.length > 0) return false;
      if (existingCustomerId) {
        const subs = await getStripe().subscriptions.list({ customer: existingCustomerId, status: 'all', limit: 1 });
        if ((subs.data ?? []).length > 0) return false;
      }
      return true;
    } catch (err: any) {
      console.warn('[BillingService] trial eligibility check failed; no trial offered:', err?.message);
      return false;
    }
  }

  /**
   * Free-trial days a web checkout started now would carry for this person, before any per-plan
   * cap: 0 when the web trial is off (STRIPE_TRIAL_DAYS) or the person is not eligible, else remote
   * config `trial_days` for platform web. Eligibility is judged against the Stripe customer that
   * exists BEFORE this checkout (a fresh one has no history).
   */
  static async webTrialDays(userId: string): Promise<number> {
    if (!webTrialEnabled()) return 0;
    const { data: before } = await createAdminSupabase()
      .from('profiles')
      .select('stripe_customer_id')
      .eq('id', userId)
      .maybeSingle();
    if (!(await this.isWebTrialEligible(userId, before?.stripe_customer_id ?? null))) return 0;
    const days = await TrialConfig.webDays(userId);
    return Number.isInteger(days) && days > 0 ? days : 0;
  }

  /**
   * The single source for what the page shows and what Checkout charges: the live Stripe Price of
   * the plan, the trial this person would get and the coupon the session would attach.
   * `baseTrialDays` lets a caller that quotes several plans do the eligibility work once.
   * `exitSaveNoTrial` (read for `annual_save` only) is true when the exit offering selected for this
   * person is the no-trial variant (WebExitSaveTerms.noTrial): the quote then carries no trial, as
   * the store product of that offering carries none. Both routes pass the same value.
   * Throws when the plan has no sellable Price right now (env unset, Stripe unreachable, wrong shape).
   */
  static async quote(params: { userId: string; plan: WebPlan; baseTrialDays?: number; exitSaveNoTrial?: boolean }): Promise<WebQuote> {
    const { userId, plan } = params;
    const price = await livePrice(plan);
    if (!price) throw new Error(`No sellable Stripe price for plan '${plan}'`);
    const noTrial = plan === 'lifetime' || (plan === 'annual_save' && params.exitSaveNoTrial === true);
    // No trial (lifetime is a one-time payment; the no-trial exit offering): no eligibility work.
    const base = noTrial ? 0 : (params.baseTrialDays ?? (await this.webTrialDays(userId)));
    const whole = Number.isInteger(base) && base > 0 ? base : 0;
    const trialDays = plan === 'annual_save' ? Math.min(whole, EXIT_SAVE_MAX_TRIAL_DAYS) : whole;
    return {
      plan,
      priceId: price.priceId,
      currency: price.currency,
      amount: price.unitAmount,
      interval: price.interval,
      trialDays,
      // The exit-save price is never discounted further; monthly and lifetime never had the coupon.
      couponId: plan === 'annual' ? launchCouponId() : null,
    };
  }

  /**
   * Create a Checkout Session for a plan, built ONLY from its quote (pass the quote the request was
   * checked against; without one it is computed here). Subscriptions carry the quote's free trial
   * and, for annual while STRIPE_COUPON_LAUNCH is set, the launch first-period discount (renewals
   * bill at list price — coupons with duration 'once' only touch the first invoice).
   * The exit-save plan sends neither a coupon nor promotion codes: the amount on the offer is the
   * amount charged.
   */
  static async createCheckoutSession(params: {
    userId: string;
    email: string | null;
    plan: WebPlan;
    origin: string;
    quote?: WebQuote;
    /** Present while `web_billing_v2` is on (the route decides). Absent: the pricing build's session. */
    v2?: CheckoutV2Options;
  }): Promise<{ url: string }> {
    const { userId, email, plan, origin } = params;
    const stripe = getStripe();
    const isSubscription = plan !== 'lifetime';
    // Quote first: trial eligibility looks at the customer that existed BEFORE this checkout.
    const quote = params.quote ?? (await this.quote({ userId, plan }));
    if (quote.plan !== plan) throw new Error(`Quote is for plan '${quote.plan}', not '${plan}'`);
    if (params.v2) return this.createCheckoutSessionV2({ userId, email, plan, origin, quote, v2: params.v2 });
    const customerId = await this.findOrCreateCustomer(userId, email);

    const session = await stripe.checkout.sessions.create({
      mode: isSubscription ? 'subscription' : 'payment',
      customer: customerId,
      client_reference_id: userId,
      line_items: [{ price: quote.priceId, quantity: 1 }],
      metadata: { app_user_id: userId, plan },
      ...(isSubscription
        ? {
            subscription_data: {
              // trial_days (remote config, platform web) — only for users who have
              // never trialed or subscribed on any store (isWebTrialEligible).
              ...(quote.trialDays > 0 ? { trial_period_days: quote.trialDays } : {}),
              metadata: { app_user_id: userId, plan },
            },
            ...(plan === 'annual_save'
              ? {}
              : quote.couponId
                ? { discounts: [{ coupon: quote.couponId }] }
                : { allow_promotion_codes: true }),
          }
        : {}),
      // `plan` / `checkout` let the return pages report the purchase funnel
      // (Purchase Completed / Cancelled) without another Stripe lookup, and tell /upgrade which
      // plan's checkout was cancelled (only a cancelled `annual` may show the exit-save offer).
      success_url: `${origin}/upgrade/success?session_id={CHECKOUT_SESSION_ID}&plan=${plan}`,
      cancel_url: `${origin}/upgrade?checkout=cancelled&plan=${plan}`,
    });

    if (!session.url) throw new Error('Stripe did not return a checkout URL');
    return { url: session.url };
  }

  /**
   * The session of docs/CONVERSION_SPRINT_SPEC.md §5.6 (`web_billing_v2` on). Built from the same
   * quote as the pricing build's session, plus:
   *  - subscription mode only: a card is always collected, and a trial that reaches its end without
   *    one is cancelled instead of becoming an unpaid subscription;
   *  - promotion codes only where /upgrade had them (monthly, and annual without the launch
   *    coupon), never on a funnel or offer session, so the amounts the person agreed to cannot
   *    change on Stripe's page;
   *  - the disclosure beside the pay button, and Stripe's required Terms checkbox with the same
   *    disclosure while `web_checkout_terms_consent` is on;
   *  - `flow` and `offer_id` in the session metadata, and server-chosen return URLs.
   * The ledger row (web_checkout_sessions) is written right after Stripe creates the session. A
   * funnel or offer session whose row cannot be written is expired at Stripe and never returned
   * (CheckoutUnavailableError); for the other flows the failure is logged and checkout continues.
   */
  private static async createCheckoutSessionV2(params: {
    userId: string;
    email: string | null;
    plan: WebPlan;
    origin: string;
    quote: WebQuote;
    v2: CheckoutV2Options;
  }): Promise<{ url: string }> {
    const { userId, email, plan, origin, quote, v2 } = params;
    const stripe = getStripe();
    const isSubscription = plan !== 'lifetime';
    const ledgerRequired = LEDGER_REQUIRED_FLOWS.includes(v2.flow);
    const hasTrial = isSubscription && quote.trialDays > 0;
    // The exit-save price is never discounted further (no coupon, no codes), as in the pricing build.
    const couponId = isSubscription && plan !== 'annual_save' ? quote.couponId : null;
    const promotionCodes = isSubscription && plan !== 'annual_save' && !couponId && !ledgerRequired;

    // The amount-stating disclosure only where nothing can change the amount on Stripe's page.
    // With a free trial the first invoice is zero, so no launch discount is promised (pricing
    // addendum W7): the coupon stays attached and the text names no amount.
    const form: DisclosureForm = promotionCodes || (couponId && hasTrial) ? 'amount_free' : couponId ? 'launch_discount' : 'full';
    const disclosure = checkoutDisclosure({
      amount: quote.amount,
      currency: quote.currency,
      interval: quote.interval,
      trialDays: hasTrial ? quote.trialDays : 0,
      form,
      now: v2.now,
      timeZone: v2.timeZone,
    });
    if (!disclosure) {
      console.error('[BillingService] no checkout disclosure could be written; no session created for plan:', plan);
      throw new CheckoutUnavailableError('disclosure');
    }
    const termsConsentText = v2.termsConsent ? termsConsentMessage({ disclosure, interval: quote.interval }) : null;
    if (v2.termsConsent && !termsConsentText) {
      console.error('[BillingService] no Terms consent text could be written; no session created for plan:', plan);
      throw new CheckoutUnavailableError('terms_consent');
    }

    // Read before the session exists, so nothing slow sits between Stripe's create and the ledger row.
    const annualAmountAtCheckout = await this.annualAmountAtCheckout(quote);
    const customerId = await this.findOrCreateCustomer(userId, email);
    const funnel = v2.returnTo === 'funnel';

    const expiresAt = v2.offerId ? offerSessionExpiry(v2.offerExpiresAt, v2.now ?? new Date()) : null;
    const session = await stripe.checkout.sessions.create({
      ...(expiresAt !== null ? { expires_at: expiresAt } : {}),
      mode: isSubscription ? 'subscription' : 'payment',
      customer: customerId,
      client_reference_id: userId,
      line_items: [{ price: quote.priceId, quantity: 1 }],
      metadata: { app_user_id: userId, plan, flow: v2.flow, ...(v2.offerId ? { offer_id: v2.offerId } : {}) },
      ...(isSubscription
        ? {
            payment_method_collection: 'always' as const,
            subscription_data: {
              ...(hasTrial
                ? {
                    trial_period_days: quote.trialDays,
                    trial_settings: { end_behavior: { missing_payment_method: 'cancel' as const } },
                  }
                : {}),
              metadata: { app_user_id: userId, plan },
            },
            ...(couponId ? { discounts: [{ coupon: couponId }] } : promotionCodes ? { allow_promotion_codes: true } : {}),
          }
        : {}),
      custom_text: {
        submit: { message: disclosure.text },
        ...(termsConsentText ? { terms_of_service_acceptance: { message: termsConsentText } } : {}),
      },
      ...(termsConsentText ? { consent_collection: { terms_of_service: 'required' as const } } : {}),
      success_url: funnel
        ? `${origin}/start/done?session_id={CHECKOUT_SESSION_ID}`
        : `${origin}/upgrade/success?session_id={CHECKOUT_SESSION_ID}&plan=${plan}`,
      cancel_url: funnel ? `${origin}/start/checkout?checkout=cancelled` : `${origin}/upgrade?checkout=cancelled&plan=${plan}`,
    });

    const sessionId = typeof session.id === 'string' && session.id ? session.id : null;
    const written = sessionId
      ? await CheckoutLedger.record({
          userId,
          stripeSessionId: sessionId,
          flow: v2.flow,
          plan,
          offerId: v2.offerId,
          priceId: quote.priceId,
          currency: quote.currency,
          unitAmount: quote.amount,
          quotedFirstAmount: quote.amount,
          annualAmountAtCheckout,
          trialDays: hasTrial ? quote.trialDays : 0,
          disclosureVersion: disclosure.version,
          disclosureText: disclosure.text,
          promotionCodesAllowed: promotionCodes,
          termsConsentRequired: termsConsentText !== null,
          termsConsentText,
        })
      : ({ ok: false, reason: 'error', message: 'Stripe returned no session id' } as const);

    if (!written.ok) {
      if (ledgerRequired) {
        console.error(`[BillingService] checkout ledger row not written (${written.reason}); expiring the ${v2.flow} session:`, written.message);
        if (sessionId) {
          try {
            await stripe.checkout.sessions.expire(sessionId);
          } catch (error: unknown) {
            // Its URL is never returned, and an unused session expires on its own at Stripe.
            console.error('[BillingService] could not expire the checkout session:', error instanceof Error ? error.message : 'unknown error');
          }
        }
        throw new CheckoutUnavailableError('ledger');
      }
      // The /upgrade checkout does not depend on the ledger. A missing table was already logged once.
      if (written.reason !== 'missing_table') {
        console.error('[BillingService] checkout ledger row not written; checkout continues:', written.message);
      }
    }

    if (!session.url) throw new Error('Stripe did not return a checkout URL');
    return { url: session.url };
  }

  /**
   * Did this person finish a checkout that has not reached their profile yet? True when one of
   * their recent sessions is complete at Stripe while its ledger row still waits for the webhook,
   * or when the webhook completed a row in the last minutes (RevenueCat sets the tier after that).
   * An open, expired or never-paid session is not one. Best effort: when the ledger or Stripe
   * cannot be read the answer is false and logged, as before this check existed.
   */
  static async hasUnconfirmedCheckout(userId: string, now: Date = new Date()): Promise<boolean> {
    try {
      const rows = await CheckoutLedger.recent(userId, new Date(now.getTime() - UNCONFIRMED_LOOKBACK_MS), UNCONFIRMED_MAX_SESSIONS);
      const settledSince = now.getTime() - TIER_LAG_MS;
      if (rows.some((r) => r.status === 'completed' && r.completed_at !== null && Date.parse(r.completed_at) >= settledSince)) return true;
      const waiting = rows.filter((r) => r.status === 'created');
      const sessions = await Promise.all(waiting.map((r) => getStripe().checkout.sessions.retrieve(r.stripe_session_id)));
      return sessions.some((s) => s.status === 'complete' && !(s.payment_status === 'unpaid' && !s.subscription));
    } catch (error: unknown) {
      console.warn('[BillingService] unconfirmed-checkout check failed; checkout continues:', error instanceof Error ? error.message : 'unknown error');
      return false;
    }
  }

  /**
   * The live annual Price amount in the quote's currency, stored with every session so a later
   * check can tell which annual price was current when the session was created. null when it is
   * not known. Never throws.
   */
  private static async annualAmountAtCheckout(quote: WebQuote): Promise<number | null> {
    if (quote.plan === 'annual') return quote.amount;
    try {
      const annual = await livePrice('annual');
      return annual && annual.currency.toLowerCase() === quote.currency.toLowerCase() ? annual.unitAmount : null;
    } catch {
      return null;
    }
  }

  /** Stripe Billing Portal session for self-serve manage/cancel (web subscribers only). */
  static async createPortalSession(customerId: string, origin: string): Promise<{ url: string }> {
    const session = await getStripe().billingPortal.sessions.create({
      customer: customerId,
      return_url: `${origin}/settings/billing`,
    });
    return { url: session.url };
  }

  /**
   * Hand a completed Stripe purchase to RevenueCat so it becomes the tracked
   * source of truth. fetch_token is the Stripe subscription id for subscriptions,
   * or the Checkout Session id for one-time (lifetime) purchases.
   * Throws on failure — the Stripe webhook returns 500 so Stripe retries;
   * this forward is the critical hop.
   */
  static async forwardReceiptToRevenueCat(appUserId: string, fetchToken: string): Promise<void> {
    // The v1 receipts endpoint takes the Stripe app's PUBLIC key (strp_…); a v2
    // secret key is rejected there, so never fall back to it.
    const apiKey = process.env.REVENUECAT_STRIPE_PUBLIC_API_KEY;
    if (!apiKey) throw new Error('REVENUECAT_STRIPE_PUBLIC_API_KEY is not configured');

    const res = await fetch('https://api.revenuecat.com/v1/receipts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Platform': 'stripe',
      },
      body: JSON.stringify({ app_user_id: appUserId, fetch_token: fetchToken }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`RevenueCat receipt forward failed: ${res.status} ${text.slice(0, 300)}`);
    }
  }
}

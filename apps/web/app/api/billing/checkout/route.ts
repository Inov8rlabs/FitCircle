import { type NextRequest, NextResponse } from 'next/server';

import type { CheckoutFlow } from '@/lib/billing/checkout-ledger';
import type { CheckoutExpectation } from '@/lib/billing/offer-dto';
import { hasPaidTier, webExitSaveTerms, type WebExitSaveTerms } from '@/lib/billing/web-offer';
import { ConversionOfferService } from '@/lib/conversion/offers/service';
import { funnelPaidStepFor, webFunnelOn } from '@/lib/funnel/server';
import { isRegionRestricted, regionNotAvailableBody } from '@/lib/geo/region-restriction';
import { RemoteConfigService } from '@/lib/remote-config';
import { REWARDED_PASS_PRODUCT } from '@/lib/rewards/types';
import { BillingService, CheckoutUnavailableError, webBillingSwitch, type WebPlan, type WebQuote } from '@/lib/services/billing-service';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createServerSupabase } from '@/lib/supabase-server';

export const dynamic = 'force-dynamic';

const PLANS: WebPlan[] = ['monthly', 'annual', 'annual_save', 'lifetime'];

/** The two places a checkout may return to. The URLs themselves are chosen by the server. */
const RETURN_TARGETS = ['upgrade', 'funnel'] as const;
type ReturnTarget = (typeof RETURN_TARGETS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The browser's IANA zone from `x-client-timezone`, when it is one. */
function clientTimeZone(request: NextRequest): string | null {
  const raw = request.headers.get('x-client-timezone')?.trim();
  return raw && isTimeZone(raw) ? raw : null;
}

const isTimeZone = (zone: unknown): zone is string => typeof zone === 'string' && zone.length <= 64 && isValidTimezone(zone);

/** The echo of what the page showed: whole numbers and a currency code, nothing else. */
function readExpectation(raw: unknown): CheckoutExpectation | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { amount, currency, trialDays } = raw as Record<string, unknown>;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) return null;
  if (typeof currency !== 'string' || !currency.trim()) return null;
  if (typeof trialDays !== 'number' || !Number.isInteger(trialDays) || trialDays < 0) return null;
  return { amount, currency: currency.trim().toLowerCase(), trialDays };
}

const matchesQuote = (expect: CheckoutExpectation, quote: WebQuote) =>
  expect.amount === quote.amount && expect.currency === quote.currency.toLowerCase() && expect.trialDays === quote.trialDays;

/**
 * POST /api/billing/checkout {plan: 'monthly'|'annual'|'annual_save'|'lifetime', expect: {amount, currency, trialDays}}
 * Web-session authenticated. Returns {url} — the client redirects to Stripe Checkout.
 * Already-Pro users get 409 (manage instead; cross-platform double-subscription guard).
 *
 * - `annual_save` (the exit-save offer) is sold only while GET /api/billing/offer would show it:
 *   otherwise 403 OFFER_UNAVAILABLE (fail closed — a client cannot self-grant the lower price).
 *   The switch is read from remote config no older than 30 s here (the offer route may answer from
 *   an older copy), and a tier that cannot be read counts as "not on the free tier", as it does there.
 * - A profile read that fails creates no session for any plan: the "already subscribed" guard
 *   cannot be skipped by an outage (annual_save: 403 OFFER_UNAVAILABLE; other plans: the 500 below).
 * - `expect` echoes the amount (minor units), currency and trial days the page showed for the
 *   plan. The session is built from the server's own quote; when the echo is missing or differs,
 *   nothing is created and the answer is 409 PRICE_CHANGED, so nobody is sent to a checkout whose
 *   price or trial is not what they were shown.
 *
 * Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §5.6, §4.8), all of it behind remote-config key
 * `web_billing_v2` (default on). The checks above keep their order.
 * - Two optional body fields. `returnTo`: 'upgrade' (default) or 'funnel', which only selects one
 *   of two server-chosen pairs of return URLs. `offerId`: the caller's comeback offer, with plan
 *   `annual_save` only; it must be their own, open and unexpired, else 410 OFFER_EXPIRED. That check
 *   runs after the 403 OFFER_UNAVAILABLE gate, so the discount switch and a lockout refuse the
 *   exit-save plan with or without an offer id.
 * - `returnTo: 'funnel'` is refused with 503 CHECKOUT_UNAVAILABLE unless the funnel is on and its page
 *   would show the paid step to this person now (`funnelPaidStepFor`: Terms checkbox, ledger, region,
 *   country). A page left open across a rollback therefore cannot sell without the checkbox.
 * - A checkout of this person that Stripe completed but our webhook has not confirmed yet refuses a
 *   second one: 409 CHECKOUT_PROCESSING. Open, expired and never-paid sessions do not.
 * - The 409 narrows by one case: Pro from a rewarded pass may check out monthly or annual (Keep
 *   Pro). Referral and complimentary Pro, and every store or Stripe subscription, still get 409.
 * - Session parameters, the disclosure, the Terms checkbox (`web_checkout_terms_consent`) and the
 *   web_checkout_sessions row: BillingService.createCheckoutSession. A funnel or offer session whose
 *   ledger row cannot be written is expired and answered with 503 CHECKOUT_UNAVAILABLE, no URL.
 * - `web_billing_v2` off: the session is exactly the pricing build's, no ledger row is written, a
 *   rewarded-pass holder gets the 409 again, and a request carrying `returnTo: 'funnel'` or
 *   `offerId` is refused with 503 CHECKOUT_UNAVAILABLE.
 */
export async function POST(request: NextRequest) {
  // EU/EEA restriction (WEB_EU_SIGNUP_BLOCK, default on; lib/geo/region-restriction.ts).
  if (isRegionRestricted(request)) return NextResponse.json(regionNotAvailableBody(), { status: 403 });
  try {
    const supabase = await createServerSupabase();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    // Master feature flag: the whole subscription surface is dark until the
    // 'subscriptions' feature_flags row is enabled (fail-closed).
    if (!(await EntitlementService.areSubscriptionsEnabled(user.id))) {
      return NextResponse.json(
        { error: 'SUBSCRIPTIONS_DISABLED', message: 'Subscriptions are not available yet.' },
        { status: 403 }
      );
    }

    let plan: WebPlan | undefined;
    let expect: CheckoutExpectation | null = null;
    let returnToRaw: unknown;
    let offerIdRaw: unknown;
    try {
      const body = await request.json();
      plan = body?.plan;
      expect = readExpectation(body?.expect);
      returnToRaw = body?.returnTo;
      offerIdRaw = body?.offerId;
    } catch {
      /* fall through to validation */
    }
    if (!plan || !PLANS.includes(plan)) {
      return NextResponse.json({ error: 'Invalid plan' }, { status: 400 });
    }

    // Everything new in this route is behind web_billing_v2. The request takes money, so the
    // switch is read from a copy no older than 30 s when that reload works (best effort: a failed
    // reload leaves the last copy, and a failed read the code default, which is on).
    await RemoteConfigService.ensureFresh();
    const billingV2 = await webBillingSwitch('web_billing_v2', user.id);
    const hasOfferId = offerIdRaw !== undefined && offerIdRaw !== null;
    if (billingV2 && returnToRaw !== undefined && returnToRaw !== null && !(RETURN_TARGETS as readonly unknown[]).includes(returnToRaw)) {
      return NextResponse.json({ error: 'Invalid returnTo' }, { status: 400 });
    }
    const returnTo: ReturnTarget = returnToRaw === 'funnel' ? 'funnel' : 'upgrade';

    const offerUnavailable = () =>
      NextResponse.json({ error: 'OFFER_UNAVAILABLE', message: 'This offer is not available.' }, { status: 403 });
    const checkoutUnavailable = () =>
      NextResponse.json({ error: 'CHECKOUT_UNAVAILABLE', message: 'Checkout is not available right now. Please try again later.' }, { status: 503 });

    // The exit-save price: only while the offer route would show it (same function, platform web).
    // `fresh`: this request takes money, so the kill switch is never read from a stale copy.
    let exitSaveTerms: WebExitSaveTerms | null = null;
    if (plan === 'annual_save') {
      exitSaveTerms = await webExitSaveTerms(user.id, { fresh: true });
      if (!exitSaveTerms) return offerUnavailable();
    }

    // web_billing_v2 off: the new request fields are refused; everything else is the pricing build's.
    if (!billingV2 && (returnTo === 'funnel' || hasOfferId)) return checkoutUnavailable();

    // The funnel never sells without the Terms checkbox and the ledger (§5.5), whatever the page
    // that sent this request was rendered with.
    if (returnTo === 'funnel' && !((await webFunnelOn()) && (await funnelPaidStepFor({ userId: user.id, request })).allowed)) {
      return checkoutUnavailable();
    }

    // A comeback offer (§4.8): the caller's own, open and unexpired, and only for the exit-save plan.
    let offerId: string | null = null;
    let offerExpiresAt: string | null = null;
    if (billingV2 && hasOfferId) {
      const candidate = typeof offerIdRaw === 'string' && UUID.test(offerIdRaw) ? offerIdRaw.toLowerCase() : null;
      const open = plan === 'annual_save' && candidate ? await ConversionOfferService.openOfferFor(user.id, candidate) : { ok: false as const };
      if (!open.ok || !candidate) {
        return NextResponse.json({ error: 'OFFER_EXPIRED', message: 'This offer has ended.' }, { status: 410 });
      }
      offerId = candidate;
      offerExpiresAt = open.expiresAt;
    }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('subscription_tier, subscription_platform, subscription_product_id, timezone')
      .eq('id', user.id)
      .single();
    if (profileError) {
      // The offer route shows no exit offer when the tier cannot be read (a missing row included),
      // so the exit-save plan is not sold either.
      if (plan === 'annual_save') {
        console.warn('[billing/checkout] profile tier read failed; exit-save plan not sold:', profileError.message);
        return offerUnavailable();
      }
      // No profile row (PGRST116) has always counted as the free tier for the other plans. Any other
      // error is an unknown tier: selling now could give a subscriber a second subscription.
      if (profileError.code !== 'PGRST116') {
        console.error('[billing/checkout] profile tier read failed; no session created:', profileError.message);
        return NextResponse.json({ error: 'Could not start checkout' }, { status: 500 });
      }
    }
    // Keep Pro (§8.3): Pro that comes only from a rewarded pass does not block the monthly and annual
    // plans. The exit-save gate above still requires the free tier, so a pass holder is never sold it.
    const passHolder =
      billingV2 &&
      hasPaidTier(profile) &&
      profile?.subscription_platform === 'promotional' &&
      profile?.subscription_product_id === REWARDED_PASS_PRODUCT;
    if (hasPaidTier(profile) && !(passHolder && (plan === 'monthly' || plan === 'annual'))) {
      return NextResponse.json(
        {
          error: 'Already subscribed',
          platform: profile?.subscription_platform ?? null,
          message:
            profile?.subscription_platform === 'stripe'
              ? 'You already have FitCircle Pro. Manage it from Settings → Billing.'
              : 'You already have FitCircle Pro via the App Store or Google Play. Manage it there.',
        },
        { status: 409 }
      );
    }

    // The tier above changes only after the webhooks. Someone who has just paid must not pay twice.
    if (billingV2 && (await BillingService.hasUnconfirmedCheckout(user.id))) {
      return NextResponse.json(
        { error: 'CHECKOUT_PROCESSING', message: 'We are still confirming your plan. This can take a minute.' },
        { status: 409 }
      );
    }

    // What this checkout would charge, from the live Stripe Price. The page must have shown exactly this.
    const quote = await BillingService.quote({ userId: user.id, plan, exitSaveNoTrial: exitSaveTerms?.noTrial === true });
    if (!expect || !matchesQuote(expect, quote)) {
      return NextResponse.json(
        { error: 'PRICE_CHANGED', message: 'Prices were updated. Reload this page to continue.' },
        { status: 409 }
      );
    }

    const origin = request.headers.get('origin') ?? new URL(request.url).origin;
    if (!billingV2) {
      const { url } = await BillingService.createCheckoutSession({
        userId: user.id,
        email: user.email ?? null,
        plan,
        origin,
        quote,
      });
      return NextResponse.json({ url });
    }

    const flow: CheckoutFlow = offerId ? 'comeback' : returnTo === 'funnel' ? 'funnel' : passHolder ? 'keep_pro' : 'upgrade';
    // For the funnel the gate above already required the checkbox; it is not decided a second time.
    const termsConsent = returnTo === 'funnel' || (await webBillingSwitch('web_checkout_terms_consent', user.id));
    try {
      const { url } = await BillingService.createCheckoutSession({
        userId: user.id,
        email: user.email ?? null,
        plan,
        origin,
        quote,
        v2: {
          flow,
          returnTo,
          offerId,
          offerExpiresAt,
          termsConsent,
          // The zone the page wrote its date in; else the person's own; else UTC, labelled.
          timeZone: clientTimeZone(request) ?? (isTimeZone(profile?.timezone) ? profile.timezone : null),
        },
      });
      return NextResponse.json({ url });
    } catch (error: unknown) {
      // The disclosure could not be written, or a funnel or offer session has no ledger row (its
      // Stripe session was expired). No URL is returned.
      if (error instanceof CheckoutUnavailableError) return checkoutUnavailable();
      throw error;
    }
  } catch (error: any) {
    console.error('[billing/checkout] failed:', error?.message);
    return NextResponse.json({ error: 'Could not start checkout' }, { status: 500 });
  }
}

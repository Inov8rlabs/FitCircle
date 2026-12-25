/**
 * The web pricing offer: what /upgrade may show to one signed-in person, and whether the exit-save
 * plan may be sold to them (docs/PAYWALL_DEFAULT_PLAN.md §6).
 *
 * Two routes use this file and nothing else, so they cannot disagree:
 *  - GET /api/billing/offer returns buildWebOffer(...),
 *  - POST /api/billing/checkout gates `annual_save` with webExitSaveTerms(...).
 * Both resolve remote config for platform 'web' through the same resolver the mobile paywall
 * route uses, and both take amounts and trial days from BillingService.quote.
 *
 * Everything fails closed: a switch that is off, an unset env var, an unreadable Price or a
 * comparison that is not at least 5 percent in the buyer's favour means "no offer"; a missing
 * monthly or annual Price means "pricing unavailable". Nothing here throws.
 *
 * Server only: never import this from a 'use client' file.
 */
import { perMonthAmount, priceComparison } from '../config/pricing';
import { EXIT_SAVE_NO_TRIAL_OFFERING_ID, resolvePaywallPricing, type PaywallPricingDecision } from '../paywall/exit-save';
import { RemoteConfigService } from '../remote-config/service';
import { BillingService, launchCouponId, type WebQuote } from '../services/billing-service';
import { EntitlementService } from '../services/entitlement-service';

import { UNAVAILABLE_WEB_OFFER, type WebExitSaveOffer, type WebOfferAnchor, type WebOfferDto, type WebOfferPlans } from './offer-dto';
import { livePrice, priceIdFor, type WebPlan } from './web-prices';

/** The exit-save plan must be at least this many percent cheaper than the annual plan (exact test). */
export const EXIT_SAVE_MIN_PERCENT = 5;
/** The "if paid monthly" comparison needs at least this saving to be worth showing. */
const ANCHOR_MIN_PERCENT = 1;

/** The exit-save offer without the per-person trial: what both routes agree on. */
export interface WebExitSaveTerms {
  currency: string;
  /** The exit-save Price. */
  amount: number;
  perMonthAmount: number;
  /** The annual Price it is compared with. */
  referenceAmount: number;
  savedAmount: number;
  percent: number;
  triggerOnCancel: boolean;
  cooldownDays: number;
  /**
   * The exit offering selected for this person (remote config or their experiment arm) is the
   * no-trial variant: the plan is sold with no free trial, like that offering's store product.
   * Pass it to BillingService.quote as `exitSaveNoTrial`.
   */
  noTrial: boolean;
}

/**
 * Already on a paid tier? The test POST /api/billing/checkout uses for its 409: a profile row with
 * any tier other than 'free'. (No row, or no tier, counts as free there too.)
 */
export function hasPaidTier(profile: { subscription_tier?: string | null } | null | undefined): boolean {
  return Boolean(profile?.subscription_tier) && profile?.subscription_tier !== 'free';
}

const message = (error: unknown) => (error instanceof Error ? error.message : 'unknown error');

/**
 * Remote config for the web, through the shared resolver. Never throws. `fresh` (the checkout gate)
 * reloads remote config when this instance's copy is older than its fresh window, and decides
 * nothing when that reload fails.
 */
async function resolveWebPricing(userId: string, fresh = false): Promise<PaywallPricingDecision> {
  const decision = await resolvePaywallPricing({ userId, platform: 'web', capable: true, fresh });
  for (const warning of decision.warnings) console.warn(`[billing/offer] ${warning}`);
  return decision;
}

/**
 * May the exit-save plan be sold on the web to this person's audience right now, and on what terms?
 * null unless ALL hold: the exit-save switch and offering are on for platform web (the person's
 * experiment arm included); STRIPE_PRICE_PRO_ANNUAL_SAVE is set; no launch coupon is configured
 * (the annual price on the page would not be what annual checkout charges); both Prices are valid,
 * yearly and in one currency; and the exit price is at least 5 percent below the annual price.
 * The person's tier is NOT checked here (checkout answers its own 409 for subscribers).
 *
 * `fresh: true` is for the request that takes money (POST /api/billing/checkout): the kill switch
 * is then read from remote config no older than its 30 s fresh window, never from the copy an idle
 * instance may still hold for up to 10 minutes; if it cannot be reloaded there is no offer.
 */
export async function webExitSaveTerms(
  userId: string,
  known: { pricing?: PaywallPricingDecision; fresh?: boolean } = {}
): Promise<WebExitSaveTerms | null> {
  try {
    if (launchCouponId()) return null;
    if (!priceIdFor('annual_save')) return null;
    const pricing = known.pricing ?? (await resolveWebPricing(userId, known.fresh === true));
    if (!pricing.exitSave) return null;
    const [annual, save] = await Promise.all([livePrice('annual'), livePrice('annual_save')]);
    if (!annual || !save) return null;
    const comparison = priceComparison({
      kind: 'plan',
      offerAmount: save.unitAmount,
      offerCurrency: save.currency,
      referenceAmount: annual.unitAmount,
      referenceCurrency: annual.currency,
      minPercent: EXIT_SAVE_MIN_PERCENT,
    });
    if (!comparison) return null;
    return {
      currency: comparison.currency,
      amount: comparison.offer,
      perMonthAmount: comparison.perMonth,
      referenceAmount: comparison.referenceTotal,
      savedAmount: comparison.saved,
      percent: comparison.percent,
      triggerOnCancel: pricing.exitSave.triggerOnCancel,
      cooldownDays: pricing.exitSave.cooldownDays,
      noTrial: pricing.exitSave.offeringId === EXIT_SAVE_NO_TRIAL_OFFERING_ID,
    };
  } catch (error: unknown) {
    console.error('[billing/offer] exit-save terms could not be resolved:', message(error));
    return null;
  }
}

/**
 * The body of GET /api/billing/offer for one signed-in person. `onFreeTier` is the caller's read of
 * the person's tier (false also when that read failed: then no exit offer is shown).
 */
export async function buildWebOffer(params: { userId: string; onFreeTier: boolean }): Promise<WebOfferDto> {
  const { userId } = params;
  try {
    if (!(await EntitlementService.areSubscriptionsEnabled(userId))) return UNAVAILABLE_WEB_OFFER;

    // Eligibility once; every plan's trial comes from the same number through the same quote.
    const baseTrialDays = await BillingService.webTrialDays(userId);
    // A plan without a sellable Price is simply not quoted (web-prices has logged why).
    const quote = (plan: WebPlan): Promise<WebQuote | null> => BillingService.quote({ userId, plan, baseTrialDays }).catch(() => null);
    const lifetimeOffered = process.env.NEXT_PUBLIC_LIFETIME_OFFER === 'true';
    const [monthly, annual, lifetime, pricing] = await Promise.all([
      quote('monthly'),
      quote('annual'),
      lifetimeOffered ? quote('lifetime') : Promise.resolve(null),
      resolveWebPricing(userId),
    ]);
    if (!monthly || !annual || monthly.currency !== annual.currency) return UNAVAILABLE_WEB_OFFER;
    const currency = annual.currency;
    const couponSet = launchCouponId() !== null;

    const plans: WebOfferPlans = {
      monthly: { amount: monthly.amount, interval: 'month', trialDays: monthly.trialDays },
      annual: {
        amount: annual.amount,
        interval: 'year',
        trialDays: annual.trialDays,
        perMonthAmount: perMonthAmount(annual.amount),
        // With a trial the first invoice is zero, so no discount is promised on this page.
        launchDiscount: couponSet && annual.trialDays === 0,
      },
      ...(lifetime && lifetime.currency === currency ? { lifetime: { amount: lifetime.amount, interval: null, trialDays: 0 } } : {}),
    };

    // The tiered presentation (annual pre-selected, labelled monthly comparison) is on for the web
    // only when the resolver serves an anchor for platform web. Off = the page as it always was.
    const tiered = pricing.anchorMode !== null;
    const defaultPlan = tiered && (await RemoteConfigService.enumValue('paywall_default_plan', { userId, platform: 'web' })) !== 'monthly' ? 'annual' : 'monthly';

    // 'reference_annual' renders as the monthly comparison on the web: no web surface sells a
    // reference annual price, so none is ever struck through here.
    let anchor: WebOfferAnchor | null = null;
    if (tiered && pricing.anchorMode !== 'none' && !couponSet) {
      const comparison = priceComparison({
        kind: 'monthly_12x',
        offerAmount: annual.amount,
        offerCurrency: annual.currency,
        referenceAmount: monthly.amount,
        referenceCurrency: monthly.currency,
        minPercent: ANCHOR_MIN_PERCENT,
      });
      if (comparison) anchor = { mode: 'monthly_12x', referenceAmount: comparison.referenceTotal, savedAmount: comparison.saved, percent: comparison.percent };
    }

    let exitSave: WebExitSaveOffer | undefined;
    if (params.onFreeTier) {
      const terms = await webExitSaveTerms(userId, { pricing });
      // The offer is compared with the annual price printed on this very page.
      if (terms && terms.currency === currency && terms.referenceAmount === annual.amount) {
        // The no-trial exit offering carries no trial on the web either (the same flag checkout uses).
        const saveQuote = await BillingService.quote({ userId, plan: 'annual_save', baseTrialDays, exitSaveNoTrial: terms.noTrial }).catch(() => null);
        if (saveQuote && saveQuote.amount === terms.amount && saveQuote.currency === currency) {
          exitSave = {
            amount: terms.amount,
            interval: 'year',
            trialDays: saveQuote.trialDays,
            perMonthAmount: terms.perMonthAmount,
            referenceAmount: terms.referenceAmount,
            savedAmount: terms.savedAmount,
            percent: terms.percent,
            triggerOnCancel: terms.triggerOnCancel,
            cooldownDays: terms.cooldownDays,
          };
        }
      }
    }

    return { currency, defaultPlan, plans, anchor, ...(exitSave ? { exitSave } : {}) };
  } catch (error: unknown) {
    console.error('[billing/offer] offer could not be built:', message(error));
    return UNAVAILABLE_WEB_OFFER;
  }
}

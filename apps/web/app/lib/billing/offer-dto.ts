/**
 * GET /api/billing/offer: what the web pricing page may show (docs/PAYWALL_DEFAULT_PLAN.md §6).
 * Types and a strict reader only, so client components can import this file.
 *
 * Every amount is an integer in the currency's minor unit, taken from the live Stripe Price that
 * Checkout will charge. The body never carries a Stripe id.
 */

export interface WebPlanOffer {
  amount: number;
  interval: 'month' | 'year' | null;
  /** Free-trial days a checkout started now would carry for this person. 0 = no trial. */
  trialDays: number;
}

export interface WebAnnualPlanOffer extends WebPlanOffer {
  interval: 'year';
  /** amount / 12, rounded down. */
  perMonthAmount: number;
  /** A launch coupon is attached at checkout (and no trial applies). Drives one neutral caption. */
  launchDiscount: boolean;
}

export interface WebOfferPlans {
  monthly: WebPlanOffer & { interval: 'month' };
  annual: WebAnnualPlanOffer;
  lifetime?: WebPlanOffer & { interval: null };
}

/** The labelled "if paid monthly" comparison on the annual plan. */
export interface WebOfferAnchor {
  mode: 'monthly_12x';
  /** 12 x the monthly amount. */
  referenceAmount: number;
  savedAmount: number;
  /** Whole percent, rounded down. */
  percent: number;
}

/** The exit-save offer. Present only when the server would sell it to this person right now. */
export interface WebExitSaveOffer extends WebPlanOffer {
  interval: 'year';
  perMonthAmount: number;
  /** The annual plan's amount on the same page. */
  referenceAmount: number;
  savedAmount: number;
  /** Whole percent, rounded down. */
  percent: number;
  triggerOnCancel: boolean;
  cooldownDays: number;
}

export interface WebOfferDto {
  /** Lower-case ISO 4217 code of every amount; null when pricing is unavailable. */
  currency: string | null;
  defaultPlan: 'annual' | 'monthly';
  /** null = pricing is unavailable: show no figure and no checkout button. */
  plans: WebOfferPlans | null;
  anchor: WebOfferAnchor | null;
  /** Omitted (never null, never disabled) when there is no offer. */
  exitSave?: WebExitSaveOffer;
}

/** What a checkout request must echo so the server can refuse a price the page did not show. */
export interface CheckoutExpectation {
  amount: number;
  currency: string;
  trialDays: number;
}

export const UNAVAILABLE_WEB_OFFER: WebOfferDto = { currency: null, defaultPlan: 'monthly', plans: null, anchor: null };

const wholeAtLeast = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readPlan<I extends 'month' | 'year' | null>(raw: unknown, interval: I): (WebPlanOffer & { interval: I }) | null {
  if (!isObject(raw) || !wholeAtLeast(raw.amount, 1) || !wholeAtLeast(raw.trialDays, 0) || raw.interval !== interval) return null;
  return { amount: raw.amount, interval, trialDays: raw.trialDays };
}

/**
 * Reads a response body strictly. Anything that is not exactly the documented shape is dropped:
 * a malformed plan makes pricing unavailable, a malformed anchor or exit offer is simply absent.
 * Nothing is ever filled in locally.
 */
export function readWebOffer(body: unknown): WebOfferDto {
  if (!isObject(body)) return UNAVAILABLE_WEB_OFFER;
  const currency = typeof body.currency === 'string' && /^[a-z]{3}$/i.test(body.currency) ? body.currency.toLowerCase() : null;
  const rawPlans = isObject(body.plans) ? body.plans : null;
  const monthly = rawPlans ? readPlan(rawPlans.monthly, 'month') : null;
  const annualBase = rawPlans ? readPlan(rawPlans.annual, 'year') : null;
  const rawAnnual = rawPlans && isObject(rawPlans.annual) ? rawPlans.annual : null;
  if (!currency || !monthly || !annualBase || !rawAnnual || !wholeAtLeast(rawAnnual.perMonthAmount, 0)) return UNAVAILABLE_WEB_OFFER;

  const annual: WebAnnualPlanOffer = { ...annualBase, perMonthAmount: rawAnnual.perMonthAmount, launchDiscount: rawAnnual.launchDiscount === true };
  const lifetime = rawPlans ? readPlan(rawPlans.lifetime, null) : null;
  const plans: WebOfferPlans = { monthly, annual, ...(lifetime ? { lifetime } : {}) };
  const defaultPlan = body.defaultPlan === 'annual' ? 'annual' : 'monthly';

  let anchor: WebOfferAnchor | null = null;
  const a = body.anchor;
  if (isObject(a) && a.mode === 'monthly_12x' && wholeAtLeast(a.referenceAmount, 1) && wholeAtLeast(a.savedAmount, 1) && wholeAtLeast(a.percent, 1)) {
    anchor = { mode: 'monthly_12x', referenceAmount: a.referenceAmount, savedAmount: a.savedAmount, percent: a.percent };
  }

  let exitSave: WebExitSaveOffer | undefined;
  const e = body.exitSave;
  const exitBase = readPlan(e, 'year');
  if (
    isObject(e) &&
    exitBase &&
    wholeAtLeast(e.perMonthAmount, 0) &&
    wholeAtLeast(e.referenceAmount, 1) &&
    wholeAtLeast(e.savedAmount, 1) &&
    wholeAtLeast(e.percent, 1) &&
    typeof e.triggerOnCancel === 'boolean' &&
    wholeAtLeast(e.cooldownDays, 1) &&
    // The reference shown in the offer must be the annual price on the page behind it.
    e.referenceAmount === annual.amount &&
    exitBase.amount < annual.amount
  ) {
    exitSave = {
      ...exitBase,
      perMonthAmount: e.perMonthAmount,
      referenceAmount: e.referenceAmount,
      savedAmount: e.savedAmount,
      percent: e.percent,
      triggerOnCancel: e.triggerOnCancel,
      cooldownDays: e.cooldownDays,
    };
  }

  return { currency, defaultPlan, plans, anchor, ...(exitSave ? { exitSave } : {}) };
}

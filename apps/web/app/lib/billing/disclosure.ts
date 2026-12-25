/**
 * The checkout disclosure: what a person is told, right before they pay on the web, about what
 * they will be charged, when, and how to cancel (docs/CONVERSION_SPRINT_SPEC.md §5.5, §5.6).
 *
 * ONE function writes it, for three places that must agree:
 *  - the plan-choice page, directly above the pay button (§5.5),
 *  - Stripe Checkout, beside the pay button (`custom_text.submit.message`),
 *  - Stripe's Terms checkbox (`custom_text.terms_of_service_acceptance.message`), when it is on.
 * The text sent to Stripe is stored word for word in web_checkout_sessions (disclosure_text,
 * terms_consent_text), with `disclosure_version` naming the wording and the form.
 *
 * There is no price, percent or trial length in this file. Every figure is an argument: an amount
 * in the currency's minor unit from the live Stripe Price, and the trial days of the quote.
 *
 * Three forms:
 *  - `full`            states the amount. Only for a session whose amount cannot change on Stripe's
 *                      page (no promotion codes, no coupon).
 *  - `amount_free`     for a session where a promotion code or a coupon may change the total: it
 *                      points at the total Stripe shows and states no figure.
 *  - `launch_discount` the annual plan while the launch coupon is attached: the amount sentence
 *                      is replaced by the pricing page's caption, which states the renewal amount
 *                      and not the discounted first charge.
 *
 * Pure and client-safe: a 'use client' component may import this file.
 */
import { formatMinor, formatZero } from '../config/pricing';

/** Names this wording. Change it whenever a sentence below changes. */
export const CHECKOUT_DISCLOSURE_WORDING = 'web-checkout-1';

export const DISCLOSURE_FORMS = ['full', 'amount_free', 'launch_discount'] as const;
export type DisclosureForm = (typeof DISCLOSURE_FORMS)[number];

/** `month` or `year` for a subscription; null for a one-time payment (lifetime). */
export type DisclosureInterval = 'month' | 'year' | null;

/** Stripe accepts at most this many characters in each custom text. */
export const STRIPE_CUSTOM_TEXT_MAX = 1200;

/** The public Terms of Service, linked from the consent sentence. */
export const TERMS_OF_SERVICE_URL = 'https://www.fitcircle.ai/terms';

const DAY_MS = 86_400_000;

export interface CheckoutDisclosureInput {
  /** The plan's amount in the currency's minor unit (the live Stripe Price). */
  amount: number;
  /** ISO 4217 code of `amount`. */
  currency: string;
  interval: DisclosureInterval;
  /** Free-trial days the session carries. 0 = no trial. */
  trialDays: number;
  /** Default `full`. */
  form?: DisclosureForm;
  /** The moment the text is written (the trial end date counts from it). Default: now. */
  now?: Date;
  /**
   * IANA zone the trial end date is written in: the browser's zone on a page, the person's zone on
   * the server. Missing or unknown: the date is written in UTC and says so.
   */
  timeZone?: string | null;
}

export interface CheckoutDisclosure {
  /** `<wording>:<form>`, stored in web_checkout_sessions.disclosure_version. */
  version: string;
  form: DisclosureForm;
  text: string;
}

export function disclosureVersion(form: DisclosureForm): string {
  return `${CHECKOUT_DISCLOSURE_WORDING}:${form}`;
}

/** The form a stored `disclosure_version` names, or null when it names none. */
export function disclosureFormOf(version: string | null | undefined): DisclosureForm | null {
  if (typeof version !== 'string') return null;
  const form = version.slice(version.lastIndexOf(':') + 1);
  return version.includes(':') && (DISCLOSURE_FORMS as readonly string[]).includes(form) ? (form as DisclosureForm) : null;
}

const wholeAtLeast = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;

function validZone(timeZone: string | null | undefined): string | null {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() });
    return timeZone.trim();
  } catch {
    return null;
  }
}

/**
 * The calendar date a trial of `trialDays` days started at `now` ends on, e.g. "January 7, 2027".
 * Stripe ends a trial exactly `trialDays` x 24 hours after it starts, so the date is that moment
 * read in `timeZone`. Without a usable zone the date is the UTC one and is labelled "(UTC)", so
 * the sentence stays true for a reader in any zone. Empty when the inputs are unusable.
 */
export function trialEndDateLabel(now: Date, trialDays: number, timeZone?: string | null): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime()) || !wholeAtLeast(trialDays, 1)) return '';
  const end = new Date(now.getTime() + trialDays * DAY_MS);
  const zone = validZone(timeZone);
  try {
    const label = new Intl.DateTimeFormat('en-US', { timeZone: zone ?? 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(end);
    return zone ? label : `${label} (UTC)`;
  } catch {
    return '';
  }
}

const periodWord = (interval: 'month' | 'year'): string => (interval === 'year' ? 'year' : 'month');

/**
 * The disclosure for one plan, or null when it cannot be written truthfully (an amount that cannot
 * be printed, a trial without a date, a form that does not fit the plan). The caller then shows no
 * pay button and creates no session: nothing is ever filled in.
 */
export function checkoutDisclosure(input: CheckoutDisclosureInput): CheckoutDisclosure | null {
  const form: DisclosureForm = input.form ?? 'full';
  const { interval } = input;
  if (!(DISCLOSURE_FORMS as readonly string[]).includes(form)) return null;
  if (interval !== 'month' && interval !== 'year' && interval !== null) return null;
  if (!wholeAtLeast(input.trialDays, 0)) return null;
  const trialDays = input.trialDays;
  const done = (text: string): CheckoutDisclosure | null =>
    text.length > 0 && text.length <= STRIPE_CUSTOM_TEXT_MAX ? { version: disclosureVersion(form), form, text } : null;

  if (form === 'amount_free') {
    // A one-time payment never takes a code or a coupon, so it has no amount-free form.
    if (interval === null) return null;
    const when = trialDays > 0 ? `when your ${trialDays}-day free trial ends` : 'today';
    return done(
      `The total shown above is charged ${when}. The plan then renews every ${periodWord(interval)} until you cancel. Cancel anytime in Settings, Billing.`
    );
  }

  if (!wholeAtLeast(input.amount, 1)) return null;
  const amount = formatMinor(input.amount, input.currency);
  if (!amount) return null;

  if (interval === null) {
    // A one-time payment has no trial and never carries the launch coupon.
    if (trialDays > 0 || form === 'launch_discount') return null;
    return done(`You will be charged ${amount} today. This is a single payment and it does not renew.`);
  }
  // Only the annual plan carries the launch coupon.
  if (form === 'launch_discount' && interval !== 'year') return null;

  const period = periodWord(interval);
  // The sentence that states what is charged. With the launch coupon it is the pricing page's
  // caption: the renewal amount is stated, the discounted first charge is the total Stripe shows.
  const launch = `A launch discount is applied at checkout. Renews at ${amount} every year until you cancel.`;
  if (trialDays === 0) {
    const charged = form === 'launch_discount' ? launch : `You will be charged ${amount} today, and then ${amount} every ${period} until you cancel.`;
    return done(`${charged} Cancel anytime in Settings, Billing.`);
  }

  const zero = formatZero(input.currency);
  const date = trialEndDateLabel(input.now ?? new Date(), trialDays, input.timeZone);
  if (!zero || !date) return null;
  const charged =
    form === 'launch_discount' ? launch : `On ${date} you will be charged ${amount}, and then ${amount} every ${period} until you cancel.`;
  return done(
    `${zero} today. Your ${trialDays}-day free trial ends on ${date}. ${charged} Cancel before ${date} in Settings, Billing and you will not be charged.`
  );
}

/**
 * The sentence beside Stripe's required Terms checkbox: the Terms link and the same disclosure the
 * person just read. null when it does not fit Stripe's limit or the link is not an https URL.
 */
export function termsConsentMessage(input: { disclosure: CheckoutDisclosure; interval: DisclosureInterval; termsUrl?: string }): string | null {
  const termsUrl = input.termsUrl ?? TERMS_OF_SERVICE_URL;
  if (!/^https:\/\/[^\s()]+$/.test(termsUrl) || !input.disclosure?.text) return null;
  const what = input.interval === null ? 'purchase' : 'subscription';
  const message = `I agree to the [Terms of Service](${termsUrl}) and to this ${what}: ${input.disclosure.text}`;
  return message.length <= STRIPE_CUSTOM_TEXT_MAX ? message : null;
}

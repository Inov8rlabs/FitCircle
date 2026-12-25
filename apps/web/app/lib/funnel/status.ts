/**
 * What became of a web checkout, as /start/done and /welcome/app may say it
 * (docs/CONVERSION_SPRINT_SPEC.md §5.6, §5.7).
 *
 * The only source is GET /api/billing/checkout/status. This file reads its answer strictly and
 * writes the sentences. Every amount and date in a sentence is a field of that answer; a field the
 * route left out is never replaced by another figure: the sentence without it is used instead.
 * No amount, percent or trial length is written in this file.
 *
 * Pure and client-safe.
 */
import { formatMinor } from '@/lib/config/pricing';

export type CheckoutState = 'trial_started' | 'active' | 'processing' | 'failed' | 'none';

export interface CheckoutStatus {
  state: CheckoutState;
  interval: 'month' | 'year' | null;
  /** Lower-case ISO 4217 code of the amounts; null when the route sent none. */
  currency: string | null;
  /** ISO instants and integer minor units, each null when the route left it out. */
  trialEndsAt: string | null;
  firstChargeAt: string | null;
  firstAmount: number | null;
  renewAmount: number | null;
}

const STATES: readonly CheckoutState[] = ['trial_started', 'active', 'processing', 'failed', 'none'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const instant = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
const minor = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

const bare = (state: CheckoutState): CheckoutStatus => ({
  state,
  interval: null,
  currency: null,
  trialEndsAt: null,
  firstChargeAt: null,
  firstAmount: null,
  renewAmount: null,
});

/**
 * Reads a status response body. A body that is not the documented shape is null (the caller treats
 * that as "not known yet"); a field of the wrong type is dropped, never repaired.
 */
export function readCheckoutStatus(body: unknown): CheckoutStatus | null {
  if (!isObject(body) || !STATES.includes(body.state as CheckoutState)) return null;
  const state = body.state as CheckoutState;
  if (state !== 'trial_started' && state !== 'active') return bare(state);
  const currency = typeof body.currency === 'string' && /^[a-z]{3}$/i.test(body.currency) ? body.currency.toLowerCase() : null;
  // The first charge is a pair: an amount without its date (or the reverse) says nothing usable.
  const firstChargeAt = instant(body.firstChargeAt);
  const firstAmount = minor(body.firstAmount);
  const pair = currency !== null && firstChargeAt !== null && firstAmount !== null;
  return {
    state,
    interval: body.interval === 'month' || body.interval === 'year' ? body.interval : null,
    currency,
    trialEndsAt: instant(body.trialEndsAt),
    firstChargeAt: pair ? firstChargeAt : null,
    firstAmount: pair ? firstAmount : null,
    renewAmount: currency !== null ? minor(body.renewAmount) : null,
  };
}

/** A completed web checkout: the only two states the paid pages may celebrate. */
export function isCompleted(status: CheckoutStatus | null | undefined): status is CheckoutStatus & { state: 'trial_started' | 'active' } {
  return status?.state === 'trial_started' || status?.state === 'active';
}

/** An instant as a calendar date in the reader's own zone, e.g. "January 7, 2027". Empty when unreadable. */
export function dateLabel(iso: string | null | undefined, timeZone?: string | null): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', ...(timeZone ? { timeZone } : {}) }).format(at);
  } catch {
    return '';
  }
}

function sameLocalDay(iso: string, now: Date, timeZone?: string | null): boolean {
  const a = dateLabel(iso, timeZone);
  return a !== '' && a === dateLabel(now.toISOString(), timeZone);
}

const money = (amount: number | null, currency: string | null): string => (amount !== null && amount > 0 && currency ? formatMinor(amount, currency) : '');

export interface DoneCopy {
  title: string;
  body: string;
}

export const DONE_CONFIRMING: DoneCopy = { title: 'Confirming your plan', body: 'This usually takes a few seconds.' };
export const DONE_STILL_PROCESSING: DoneCopy = {
  title: 'We are still confirming your plan',
  body: 'This can take a minute. You can leave this page. Your plan will show in Settings, Billing as soon as it is confirmed.',
};
export const DONE_FAILED: DoneCopy = {
  title: 'Your plan was not started',
  body: 'You were not charged. You can try again or continue with the free plan.',
};
export const DONE_GET_APP = 'Get the app';
export const DONE_TRY_AGAIN = 'Try again';

/** Said when the status route sent no amount: nothing is claimed about a charge. */
export const PRO_IS_ON = 'Pro is on for this account.';

/**
 * Title and body of /start/done for a completed checkout (§5.7). `now` and `timeZone` are the
 * reader's: "today" is written only when the charge date is today for them.
 */
export function doneCopy(status: CheckoutStatus & { state: 'trial_started' | 'active' }, opts: { now?: Date; timeZone?: string | null } = {}): DoneCopy {
  const now = opts.now ?? new Date();
  const first = money(status.firstAmount, status.currency);
  const firstDate = dateLabel(status.firstChargeAt, opts.timeZone);

  if (status.state === 'trial_started') {
    const trialEnd = dateLabel(status.trialEndsAt, opts.timeZone);
    if (trialEnd && first && firstDate) {
      return {
        title: 'Your free trial has started',
        body: `Pro is on until ${trialEnd}. Your card will be charged ${first} on ${firstDate} unless you cancel first. Manage or cancel anytime in Settings, Billing.`,
      };
    }
    return { title: 'Your free trial has started', body: `${PRO_IS_ON} Your first charge date and amount are in Settings, Billing.` };
  }

  const renew = status.interval ? money(status.renewAmount, status.currency) : '';
  const renews = renew && status.interval ? `It renews at ${renew} every ${status.interval} until you cancel.` : 'Manage your plan anytime in Settings, Billing.';
  if (first && status.firstChargeAt && firstDate) {
    const when = sameLocalDay(status.firstChargeAt, now, opts.timeZone) ? 'today' : `on ${firstDate}`;
    return { title: 'FitCircle Pro is active', body: `You were charged ${first} ${when}. ${renews}` };
  }
  return { title: 'FitCircle Pro is active', body: `${PRO_IS_ON} ${renews}` };
}

// ------------------------------------------------------------------------------------ /welcome/app

export const WELCOME_SIGN_IN_LINE = 'Sign in to the app with the email and password you just created.';

/** What /welcome/app needs from the commitment to name the day. */
export interface CommitmentDay {
  dayNumber: number;
  durationDays: number;
  daysRemaining: number;
  status: string;
}

/**
 * The paid headline of /welcome/app.
 *  - `null` (the person has no commitment) or a commitment on its start date: "start Day 1".
 *  - From the next local day on: "continue Day {n} of {duration}", so the page never promises a
 *    Day 1 that has passed.
 *  - `undefined` (the commitment could not be read), or a commitment that is over or not active:
 *    no day is named at all.
 */
export function welcomePaidHeadline(commitment: CommitmentDay | null | undefined): string {
  const base = 'Your Pro plan is active.';
  if (commitment === null) return `${base} Open the app to start Day 1.`;
  const whole = (n: unknown, min: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= min;
  if (
    !commitment ||
    commitment.status !== 'active' ||
    !whole(commitment.dayNumber, 1) ||
    !whole(commitment.durationDays, 1) ||
    !whole(commitment.daysRemaining, 0) ||
    commitment.dayNumber > commitment.durationDays
  ) {
    return `${base} Open the app to get started.`;
  }
  const { dayNumber, durationDays } = commitment;
  return dayNumber === 1 ? `${base} Open the app to start Day 1.` : `${base} Open the app to continue Day ${dayNumber} of ${durationDays}.`;
}

/**
 * The line under the paid headline. During a trial, with the trial end and the renewal amount from
 * the status route: "Free trial until {date}. Then {amount} every {interval} unless you cancel in
 * Settings, Billing." The amount is the renewal amount, which the route sends only when nothing
 * reduced the first charge; without it the neutral line is used. No trial: the neutral line.
 */
export function welcomePaidLine(status: CheckoutStatus & { state: 'trial_started' | 'active' }, timeZone?: string | null): string {
  if (status.state !== 'trial_started') return PRO_IS_ON;
  const trialEnd = dateLabel(status.trialEndsAt, timeZone);
  const renew = status.interval ? money(status.renewAmount, status.currency) : '';
  // The amount after the trial must be both the first charge and what every period then costs.
  const sameFirst = status.firstAmount === null || status.firstAmount === status.renewAmount;
  if (!trialEnd || !renew || !status.interval || !sameFirst) return PRO_IS_ON;
  return `Free trial until ${trialEnd}. Then ${renew} every ${status.interval} unless you cancel in Settings, Billing.`;
}

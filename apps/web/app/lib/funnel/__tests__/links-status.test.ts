/**
 * Where the funnel's pages lead, and what /start/done and /welcome/app may say about a checkout
 * (docs/CONVERSION_SPRINT_SPEC.md §5.1, §5.7). Amounts in the expected sentences are formatted
 * from the fixture's minor units; no price is typed here.
 */
import { describe, expect, it } from 'vitest';

import { formatMinor } from '@/lib/config/pricing';

import {
  checkoutSessionId,
  funnelRegisterHref,
  isFunnelFlow,
  registerFallbackHref,
  sameQuery,
  signupConfirmationPath,
  welcomeAppHref,
} from '../links';
import {
  DONE_FAILED,
  DONE_STILL_PROCESSING,
  doneCopy,
  isCompleted,
  PRO_IS_ON,
  readCheckoutStatus,
  WELCOME_SIGN_IN_LINE,
  welcomePaidHeadline,
  welcomePaidLine,
  type CheckoutStatus,
} from '../status';

const ANNUAL = 3999;
const TZ = 'America/New_York';
const NOW = new Date('2027-01-04T15:00:00.000Z');

const completed = (body: Record<string, unknown>) => {
  const status = readCheckoutStatus(body);
  if (!isCompleted(status)) throw new Error('fixture is not a completed checkout');
  return status;
};

describe('links', () => {
  it('"Save my Blueprint" goes to the existing sign-up with the landing key and flow=funnel', () => {
    expect(funnelRegisterHref('food_log', true)).toBe('/register?lp=food_log&lpt=1&flow=funnel');
    expect(funnelRegisterHref('workouts', false)).toBe('/register?lp=workouts&flow=funnel');
    expect(funnelRegisterHref(null, true)).toBe('/register?flow=funnel');
  });

  it('only the exact value names the funnel', () => {
    expect(isFunnelFlow('funnel')).toBe(true);
    expect(isFunnelFlow(['funnel', 'x'])).toBe(true);
    for (const other of ['Funnel', 'funnel ', '', 'upgrade', null, undefined]) expect(isFunnelFlow(other)).toBe(false);
  });

  it('the web continue link is /dashboard only with a recorded health-data consent', () => {
    expect(welcomeAppHref(true)).toBe('/welcome/app?next=%2Fdashboard');
    expect(welcomeAppHref(false)).toBe('/welcome/app?next=%2Fonboarding');
  });

  it('the kill-switch fallback is /register with the same query', () => {
    expect(registerFallbackHref({})).toBe('/register');
    expect(registerFallbackHref(undefined)).toBe('/register');
    expect(registerFallbackHref({ lp: 'food_log', lpt: '1' })).toBe('/register?lp=food_log&lpt=1');
    expect(registerFallbackHref({ ref: 'ABC', circle: ['ONE', 'TWO'], empty: undefined })).toBe('/register?ref=ABC&circle=ONE&circle=TWO');
    expect(sameQuery({ a: 'x y', b: '&' })).toBe('?a=x+y&b=%26');
  });

  it('the confirmation link returns to /start/ready only for flow "funnel"', () => {
    expect(signupConfirmationPath('funnel')).toBe('/start/ready');
    for (const other of [undefined, null, '', 'Funnel', 'https://evil.example/start/ready', '/start/ready', 1, true, {}, ['funnel']]) {
      expect(signupConfirmationPath(other)).toBe('/onboarding');
    }
  });

  it('accepts a checkout session id only in the shape the status route accepts', () => {
    expect(checkoutSessionId('cs_test_a1B2c3D4e5')).toBe('cs_test_a1B2c3D4e5');
    for (const bad of [null, undefined, '', 'cs_', 'cs_short', 'sub_12345678', 'cs_test_a1B2c3D4e5?x=1', 'cs_test a1B2c3D4']) {
      expect(checkoutSessionId(bad)).toBeNull();
    }
  });
});

describe('reading the status route', () => {
  it('accepts the five states and nothing else', () => {
    for (const state of ['trial_started', 'active', 'processing', 'failed', 'none']) expect(readCheckoutStatus({ state })?.state).toBe(state);
    for (const body of [null, undefined, 'active', [], {}, { state: 'paid' }, { state: 1 }, { error: 'SESSION_NOT_FOUND' }]) {
      expect(readCheckoutStatus(body)).toBeNull();
    }
  });

  it('only a completed checkout counts as completed', () => {
    expect(isCompleted(readCheckoutStatus({ state: 'trial_started' }))).toBe(true);
    expect(isCompleted(readCheckoutStatus({ state: 'active' }))).toBe(true);
    for (const state of ['processing', 'failed', 'none']) expect(isCompleted(readCheckoutStatus({ state }))).toBe(false);
    expect(isCompleted(null)).toBe(false);
  });

  it('drops a field of the wrong type and never repairs it', () => {
    const status = readCheckoutStatus({
      state: 'trial_started',
      interval: 'week',
      currency: 'dollars',
      trialEndsAt: 'soon',
      firstChargeAt: '2027-01-11T15:00:00.000Z',
      firstAmount: '3999',
      renewAmount: 39.99,
    });
    expect(status).toEqual<CheckoutStatus>({
      state: 'trial_started',
      interval: null,
      currency: null,
      trialEndsAt: null,
      firstChargeAt: null,
      firstAmount: null,
      renewAmount: null,
    });
  });

  it('keeps the first charge only as a pair with a currency', () => {
    expect(readCheckoutStatus({ state: 'active', currency: 'usd', firstAmount: ANNUAL })).toMatchObject({ firstAmount: null, firstChargeAt: null });
    expect(readCheckoutStatus({ state: 'active', currency: 'usd', firstChargeAt: NOW.toISOString() })).toMatchObject({ firstAmount: null, firstChargeAt: null });
    expect(readCheckoutStatus({ state: 'active', firstAmount: ANNUAL, firstChargeAt: NOW.toISOString(), renewAmount: ANNUAL })).toMatchObject({
      firstAmount: null,
      firstChargeAt: null,
      renewAmount: null,
    });
    // Amounts are never carried on a state that is not a completed checkout.
    expect(readCheckoutStatus({ state: 'processing', currency: 'usd', firstAmount: ANNUAL, firstChargeAt: NOW.toISOString() })).toMatchObject({
      firstAmount: null,
      currency: null,
    });
  });
});

describe('/start/done wording (§5.7)', () => {
  it('trial started, with the route’s amount and dates', () => {
    const status = completed({
      state: 'trial_started',
      plan: 'annual',
      interval: 'year',
      currency: 'usd',
      trialEndsAt: '2027-01-11T15:00:00.000Z',
      firstChargeAt: '2027-01-11T15:00:00.000Z',
      firstAmount: ANNUAL,
      renewAmount: ANNUAL,
    });
    expect(doneCopy(status, { now: NOW, timeZone: TZ })).toEqual({
      title: 'Your free trial has started',
      body: `Pro is on until January 11, 2027. Your card will be charged ${formatMinor(ANNUAL, 'usd')} on January 11, 2027 unless you cancel first. Manage or cancel anytime in Settings, Billing.`,
    });
  });

  it('trial started with no amount from the route: the neutral line, and no figure at all', () => {
    const status = completed({ state: 'trial_started', interval: 'year', currency: 'usd', trialEndsAt: '2027-01-11T15:00:00.000Z' });
    const copy = doneCopy(status, { now: NOW, timeZone: TZ });
    expect(copy).toEqual({
      title: 'Your free trial has started',
      body: 'Pro is on for this account. Your first charge date and amount are in Settings, Billing.',
    });
    expect(copy.body).not.toMatch(/\d/);
  });

  it('active: charged today, and the renewal only when the route sent it', () => {
    const charged = { state: 'active', interval: 'month', currency: 'usd', firstChargeAt: NOW.toISOString(), firstAmount: 999 };
    expect(doneCopy(completed({ ...charged, renewAmount: 999 }), { now: NOW, timeZone: TZ })).toEqual({
      title: 'FitCircle Pro is active',
      body: `You were charged ${formatMinor(999, 'usd')} today. It renews at ${formatMinor(999, 'usd')} every month until you cancel.`,
    });
    // A discounted first charge: the route leaves the renewal out, and the page does not invent it.
    const discounted = doneCopy(completed(charged), { now: NOW, timeZone: TZ });
    expect(discounted.body).toBe(`You were charged ${formatMinor(999, 'usd')} today. Manage your plan anytime in Settings, Billing.`);
    expect(discounted.body).not.toContain('renews');
  });

  it('active: "today" is said only when the charge date is today for the reader', () => {
    const status = completed({ state: 'active', interval: 'year', currency: 'usd', firstChargeAt: '2027-01-02T15:00:00.000Z', firstAmount: ANNUAL, renewAmount: ANNUAL });
    expect(doneCopy(status, { now: NOW, timeZone: TZ }).body).toBe(
      `You were charged ${formatMinor(ANNUAL, 'usd')} on January 2, 2027. It renews at ${formatMinor(ANNUAL, 'usd')} every year until you cancel.`
    );
  });

  it('active with no amount from the route: nothing is said about a charge', () => {
    const copy = doneCopy(completed({ state: 'active' }), { now: NOW, timeZone: TZ });
    expect(copy).toEqual({ title: 'FitCircle Pro is active', body: `${PRO_IS_ON} Manage your plan anytime in Settings, Billing.` });
  });

  it('the waiting and the failed wording promise no email', () => {
    expect(DONE_STILL_PROCESSING).toEqual({
      title: 'We are still confirming your plan',
      body: 'This can take a minute. You can leave this page. Your plan will show in Settings, Billing as soon as it is confirmed.',
    });
    expect(DONE_FAILED).toEqual({ title: 'Your plan was not started', body: 'You were not charged. You can try again or continue with the free plan.' });
    for (const text of [DONE_STILL_PROCESSING.body, DONE_FAILED.body]) expect(text).not.toMatch(/e-?mail/i);
  });
});

describe('/welcome/app paid wording (§5.7)', () => {
  const day = (dayNumber: number, over: Record<string, unknown> = {}) => ({ dayNumber, durationDays: 21, daysRemaining: 21 - dayNumber, status: 'active', ...over });

  it('on the start date, and with no commitment: start Day 1', () => {
    expect(welcomePaidHeadline(day(1))).toBe('Your Pro plan is active. Open the app to start Day 1.');
    expect(welcomePaidHeadline(null)).toBe('Your Pro plan is active. Open the app to start Day 1.');
  });

  it('from the next day on: continue Day n of 21, never a Day 1 that has passed', () => {
    expect(welcomePaidHeadline(day(2))).toBe('Your Pro plan is active. Open the app to continue Day 2 of 21.');
    expect(welcomePaidHeadline(day(21))).toBe('Your Pro plan is active. Open the app to continue Day 21 of 21.');
  });

  it('names no day when the commitment is over, unreadable or unknown', () => {
    const neutral = 'Your Pro plan is active. Open the app to get started.';
    expect(welcomePaidHeadline(day(22))).toBe(neutral);
    expect(welcomePaidHeadline(day(3, { status: 'completed' }))).toBe(neutral);
    expect(welcomePaidHeadline(day(0))).toBe(neutral);
    expect(welcomePaidHeadline(day(2.5))).toBe(neutral);
    expect(welcomePaidHeadline(undefined)).toBe(neutral);
  });

  it('trialing with the route’s amount: the trial line', () => {
    const status = completed({
      state: 'trial_started',
      interval: 'year',
      currency: 'usd',
      trialEndsAt: '2027-01-11T15:00:00.000Z',
      firstChargeAt: '2027-01-11T15:00:00.000Z',
      firstAmount: ANNUAL,
      renewAmount: ANNUAL,
    });
    expect(welcomePaidLine(status, TZ)).toBe(`Free trial until January 11, 2027. Then ${formatMinor(ANNUAL, 'usd')} every year unless you cancel in Settings, Billing.`);
  });

  it('no amount from the route, a first charge that differs from the renewal, or no trial: the neutral line', () => {
    const trial = { state: 'trial_started', interval: 'year', currency: 'usd', trialEndsAt: '2027-01-11T15:00:00.000Z' };
    expect(welcomePaidLine(completed(trial), TZ)).toBe('Pro is on for this account.');
    expect(welcomePaidLine(completed({ ...trial, firstChargeAt: '2027-01-11T15:00:00.000Z', firstAmount: 1999, renewAmount: ANNUAL }), TZ)).toBe(PRO_IS_ON);
    expect(welcomePaidLine(completed({ ...trial, trialEndsAt: undefined, renewAmount: ANNUAL }), TZ)).toBe(PRO_IS_ON);
    expect(welcomePaidLine(completed({ state: 'active', interval: 'year', currency: 'usd', renewAmount: ANNUAL }), TZ)).toBe(PRO_IS_ON);
  });

  it('the sign-in line names no address', () => {
    expect(WELCOME_SIGN_IN_LINE).toBe('Sign in to the app with the email and password you just created.');
    expect(WELCOME_SIGN_IN_LINE).not.toContain('@');
  });
});

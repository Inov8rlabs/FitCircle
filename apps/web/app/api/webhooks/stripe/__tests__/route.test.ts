/**
 * POST /api/webhooks/stripe (docs/CONVERSION_SPRINT_SPEC.md §5.6, §13): the six rules.
 *
 *  1. The RevenueCat forward stays first, and it is the only step that can answer 500.
 *  2. Every new step runs after it, in its own try/catch that logs and continues.
 *  3. The ledger completion is a conditional update, `created` to `completed`, and records the
 *     Terms consent the session reports.
 *  4. The first charge is read with stripe.invoices.createPreview.
 *  5. The comeback-offer reconcile runs for every completed checkout.
 *  6. An email is sent only by the delivery that moved the row, with an idempotency key per session;
 *     no ledger row or no table means no email, and still 200.
 *
 * Stripe, RevenueCat, the database and the email sender are fakes; nothing leaves the process.
 * Amounts are test inputs (minor units).
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { CheckoutLedger, resetCheckoutLedgerLog } from '@/lib/billing/checkout-ledger';
import { setStripeClientForTest } from '@/lib/billing/stripe-client';
import { ConversionOfferService } from '@/lib/conversion/offers/service';
import { sendEmail } from '@/lib/email/email-service';
import type * as EmailService from '@/lib/email/email-service';
import { resetRemoteConfigCache } from '@/lib/remote-config';
import { BillingService } from '@/lib/services/billing-service';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { LEDGER, LEDGER_USER, LedgerDb, ledgerRow } from '../../../billing/checkout/__tests__/ledger-db';
import { POST } from '../route';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/email/email-service', async (importOriginal) => ({
  ...(await importOriginal<typeof EmailService>()),
  sendEmail: vi.fn(),
}));

const SESSION = 'cs_test_hook_0001';
const SUBSCRIPTION = 'sub_test_hook_1';
const CUSTOMER = 'cus_test_hook_1';
/** When Stripe completed the session (event.created, in seconds). */
const COMPLETED_S = Date.UTC(2026, 11, 31, 15, 2, 0) / 1000;
const COMPLETED_AT = '2026-12-31T15:02:00.000Z';
const TRIAL_END = '2027-01-07T15:02:00.000Z';
const TRIAL_END_S = Date.parse(TRIAL_END) / 1000;
const EVENTS = 'subscription_events';
const rcDefault = (key: string, value: unknown) => ({ config_key: key, value });

let db: LedgerDb;
let forward: MockInstance<typeof BillingService.forwardReceiptToRevenueCat>;
let reconcile: MockInstance<typeof ConversionOfferService.reconcilePurchases>;
let createPreview: ReturnType<typeof vi.fn>;
const sent = vi.mocked(sendEmail);

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test_x');
  db = new LedgerDb();
  db.seed('profiles', [{ id: LEDGER_USER, email: 'person@example.test', timezone: 'America/New_York', is_admin: false, metadata: {}, stripe_customer_id: null }]);
  vi.mocked(createAdminSupabase).mockReset().mockReturnValue(db as never);
  createPreview = vi.fn(async (_params: { subscription: string }) => ({ amount_due: 3999, currency: 'usd', next_payment_attempt: TRIAL_END_S, period_end: TRIAL_END_S }));
  setStripeClientForTest({
    webhooks: {
      constructEvent: (payload: string, signature: string) => {
        if (signature !== 'sig_ok') throw new Error('No signatures found matching the expected signature for payload');
        return JSON.parse(payload);
      },
    },
    invoices: { createPreview },
  });
  forward = vi.spyOn(BillingService, 'forwardReceiptToRevenueCat').mockResolvedValue(undefined);
  reconcile = vi.spyOn(ConversionOfferService, 'reconcilePurchases').mockResolvedValue({ checked: 0, redeemed: 0, voided: 0 });
  sent.mockReset().mockResolvedValue({ success: true, id: 'email_test_1' });
  resetRemoteConfigCache();
  resetCheckoutLedgerLog();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  setStripeClientForTest(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A completed Checkout session as the event carries it: the annual plan with a 7-day trial. */
const completedSession = (over: Record<string, unknown> = {}) => ({
  id: SESSION,
  object: 'checkout.session',
  mode: 'subscription',
  status: 'complete',
  payment_status: 'no_payment_required',
  amount_total: 0,
  currency: 'usd',
  customer: CUSTOMER,
  subscription: SUBSCRIPTION,
  client_reference_id: LEDGER_USER,
  metadata: { app_user_id: LEDGER_USER, plan: 'annual', flow: 'funnel' },
  consent: null,
  ...over,
});

let eventSeq = 0;
const eventOf = (type: string, object: Record<string, unknown>, id?: string) => ({
  id: id ?? `evt_test_hook_${++eventSeq}`,
  type,
  livemode: false,
  created: COMPLETED_S,
  data: { object },
});
const completedEvent = (over: Record<string, unknown> = {}, id?: string) => eventOf('checkout.session.completed', completedSession(over), id);

const deliver = (event: unknown, signature: string | null = 'sig_ok') =>
  POST(
    new NextRequest('https://fitcircle.ai/api/webhooks/stripe', {
      method: 'POST',
      headers: signature ? { 'stripe-signature': signature } : {},
      body: JSON.stringify(event),
    })
  );

async function expectReceived(res: Response): Promise<void> {
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ received: true });
}

const row = () => db.ledgerRows()[0];
const emailText = (call = 0) => String(sent.mock.calls[call][0].text);
const loggedSteps = () =>
  vi
    .mocked(console.error)
    .mock.calls.map((c) => /follower step '([^']+)' failed/.exec(String(c[0]))?.[1])
    .filter(Boolean);

describe('a completed checkout with a ledger row', () => {
  it('trial: forward, then the row is completed, the first charge stored, the offer reconciled and one email sent', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    const order: string[] = [];
    forward.mockImplementation(async () => {
      order.push(`forward (row ${row().status})`);
    });
    createPreview.mockImplementation(async () => {
      order.push(`preview (row ${row().status})`);
      return { amount_due: 3999, currency: 'usd', next_payment_attempt: TRIAL_END_S, period_end: TRIAL_END_S };
    });
    reconcile.mockImplementation(async () => {
      order.push('reconcile');
      return { checked: 0, redeemed: 0, voided: 0 };
    });
    sent.mockImplementation(async () => {
      order.push('email');
      return { success: true };
    });

    await expectReceived(await deliver(completedEvent()));

    expect(order).toEqual(['forward (row created)', 'preview (row completed)', 'reconcile', 'email']);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(LEDGER_USER, SUBSCRIPTION);
    expect(createPreview).toHaveBeenCalledWith({ subscription: SUBSCRIPTION });
    expect(reconcile).toHaveBeenCalledWith(LEDGER_USER);
    expect(row()).toMatchObject({
      status: 'completed',
      completed_at: COMPLETED_AT,
      stripe_subscription_id: SUBSCRIPTION,
      trial_ends_at: TRIAL_END,
      first_amount: 3999,
      first_charge_at: TRIAL_END,
      terms_consent_accepted: null,
    });

    expect(sent).toHaveBeenCalledTimes(1);
    const email = sent.mock.calls[0][0];
    expect(email).toMatchObject({
      to: 'person@example.test',
      subject: 'Your FitCircle Pro free trial has started',
      category: 'other',
      idempotencyKey: `trial-started:${SESSION}`,
      tags: { kind: 'web_billing', template: 'trial_started@1' },
    });
    expect(emailText()).toContain('On January 7, 2027 your card will be charged $39.99 unless you cancel before then.');
    expect(db.getRows('profiles')[0].stripe_customer_id).toBe(CUSTOMER);
  });

  it('the first charge is what Stripe previews, not the quote (a discount applied at Stripe)', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, flow: 'upgrade', promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' })]);
    createPreview.mockResolvedValue({ amount_due: 1999, currency: 'usd', next_payment_attempt: TRIAL_END_S, period_end: TRIAL_END_S });
    await expectReceived(await deliver(completedEvent()));
    expect(row()).toMatchObject({ first_amount: 1999, first_charge_at: TRIAL_END });
    expect(emailText()).toContain('your card will be charged $19.99');
    expect(emailText()).not.toContain('$39.99');
  });

  it('the first charge date is the end of the trial, not the later moment Stripe collects', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    createPreview.mockResolvedValue({ amount_due: 3999, currency: 'usd', next_payment_attempt: TRIAL_END_S + 86_400, period_end: TRIAL_END_S });
    await expectReceived(await deliver(completedEvent()));
    expect(row()).toMatchObject({ first_charge_at: TRIAL_END });
    expect(emailText()).toContain('On January 7, 2027 your card will be charged $39.99');
  });

  it('a payment that has not settled is not reported as charged', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, plan: 'monthly', unit_amount: 999, quoted_first_amount: 999, trial_days: 0 })]);
    await expectReceived(await deliver(completedEvent({ payment_status: 'unpaid', amount_total: 999, metadata: { app_user_id: LEDGER_USER, plan: 'monthly', flow: 'funnel' } })));
    expect(row()).toMatchObject({ first_amount: null, first_charge_at: null });
    if (sent.mock.calls.length > 0) expect(emailText()).not.toContain('You were charged');
  });

  it('a preview in another currency, or without a date, is not stored, and the email states no amount it does not know', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, promotion_codes_allowed: true, disclosure_version: 'web-checkout-1:amount_free' })]);
    createPreview.mockResolvedValue({ amount_due: 3599, currency: 'eur', next_payment_attempt: TRIAL_END_S, period_end: TRIAL_END_S });
    await expectReceived(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: null, first_charge_at: null });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(emailText()).not.toMatch(/[$€]\s?\d/);
    expect(emailText()).toContain('Your first charge date and amount are in Settings, Billing.');
  });

  it('no trial: the first charge is the total the session charged, and the email is plan_active', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, plan: 'monthly', unit_amount: 999, quoted_first_amount: 999, trial_days: 0 })]);
    const renews = Date.UTC(2027, 0, 31, 15, 2, 0) / 1000;
    createPreview.mockResolvedValue({ amount_due: 999, currency: 'usd', next_payment_attempt: renews, period_end: renews });
    await expectReceived(await deliver(completedEvent({ payment_status: 'paid', amount_total: 999, metadata: { app_user_id: LEDGER_USER, plan: 'monthly', flow: 'funnel' } })));
    expect(row()).toMatchObject({ status: 'completed', trial_ends_at: null, first_amount: 999, first_charge_at: COMPLETED_AT });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toMatchObject({
      subject: 'FitCircle Pro is active',
      idempotencyKey: `plan-active:${SESSION}`,
      tags: { kind: 'web_billing', template: 'plan_active@1' },
    });
    expect(emailText()).toContain('You were charged $9.99 on December 31, 2026.');
    expect(emailText()).toContain('January 31, 2027');
  });

  it('no trial, and the renewal date cannot be read: the charge is still stored and the email still sent', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, plan: 'monthly', unit_amount: 999, quoted_first_amount: 999, trial_days: 0 })]);
    createPreview.mockRejectedValue(new Error('stripe unreachable'));
    await expectReceived(await deliver(completedEvent({ payment_status: 'paid', amount_total: 999 })));
    expect(row()).toMatchObject({ first_amount: 999, first_charge_at: COMPLETED_AT });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(emailText()).toContain('You were charged $9.99 on December 31, 2026.');
  });

  it('lifetime: RevenueCat gets the session id, no invoice is previewed, and the email says it does not renew', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, flow: 'upgrade', plan: 'lifetime', unit_amount: 17999, quoted_first_amount: 17999, trial_days: 0 })]);
    await expectReceived(await deliver(completedEvent({ mode: 'payment', subscription: null, payment_status: 'paid', amount_total: 17999 })));
    expect(forward).toHaveBeenCalledWith(LEDGER_USER, SESSION);
    expect(createPreview).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: 'completed', stripe_subscription_id: null, trial_ends_at: null, first_amount: 17999, first_charge_at: COMPLETED_AT });
    expect(sent.mock.calls[0][0].idempotencyKey).toBe(`plan-active:${SESSION}`);
    expect(emailText()).toContain('You were charged $179.99 on December 31, 2026.');
    expect(emailText()).toContain('This is a single payment and it does not renew.');
  });

  describe('terms_consent_accepted', () => {
    const consentRow = () => ledgerRow({ stripe_session_id: SESSION, terms_consent_required: true, terms_consent_text: 'I agree to the [Terms of Service](https://www.fitcircle.ai/terms) and to this subscription: test disclosure' });

    it('true when the completed session reports the checkbox accepted', async () => {
      db.seed(LEDGER, [consentRow()]);
      await expectReceived(await deliver(completedEvent({ consent: { promotions: null, terms_of_service: 'accepted' } })));
      expect(row()).toMatchObject({ status: 'completed', terms_consent_required: true, terms_consent_accepted: true });
      // The sentence stored at checkout is not touched by the completion.
      expect(row().terms_consent_text).toBe('I agree to the [Terms of Service](https://www.fitcircle.ai/terms) and to this subscription: test disclosure');
    });

    it.each([[null], [{ promotions: null, terms_of_service: null }], [undefined]])('false when it was required and the session does not report it (%j)', async (consent) => {
      db.seed(LEDGER, [consentRow()]);
      await expectReceived(await deliver(completedEvent({ consent })));
      expect(row()).toMatchObject({ status: 'completed', terms_consent_accepted: false });
    });

    it('stays empty when the checkbox was not required, whatever the session says', async () => {
      db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
      await expectReceived(await deliver(completedEvent({ consent: { promotions: null, terms_of_service: 'accepted' } })));
      expect(row()).toMatchObject({ status: 'completed', terms_consent_required: false, terms_consent_accepted: null });
    });
  });
});

describe('rule 2: a successful forward answers 200 whatever a later step does', () => {
  beforeEach(() => db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]));

  const stillGranted = async (res: Response) => {
    await expectReceived(res);
    expect(forward).toHaveBeenCalledTimes(1);
    // The idempotency row stays: Stripe is not asked to deliver again.
    expect(db.getRows(EVENTS)).toHaveLength(1);
  };

  it('the ledger cannot be read: no completion, no email; the reconcile still runs', async () => {
    db.failOn(LEDGER, 'select');
    await stillGranted(await deliver(completedEvent()));
    expect(row().status).toBe('created');
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(sent).not.toHaveBeenCalled();
    expect(loggedSteps()).toEqual(['ledger']);
  });

  it('the completion update fails: no email (nothing moved); the reconcile still runs', async () => {
    db.failOn(LEDGER, 'update');
    await stillGranted(await deliver(completedEvent()));
    expect(row().status).toBe('created');
    expect(createPreview).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(sent).not.toHaveBeenCalled();
    expect(loggedSteps()).toEqual(['ledger']);
  });

  it('the completion update fails once: tried again, completed, and the email is sent', async () => {
    db.failOnce(LEDGER, 'update');
    await stillGranted(await deliver(completedEvent()));
    expect(row().status).toBe('completed');
    expect(sent).toHaveBeenCalledTimes(1);
    expect(loggedSteps()).toEqual([]);
  });

  it('the completion throws outright', async () => {
    vi.spyOn(CheckoutLedger, 'complete').mockRejectedValue(new Error('boom'));
    await stillGranted(await deliver(completedEvent()));
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(sent).not.toHaveBeenCalled();
    expect(loggedSteps()).toEqual(['ledger']);
  });

  it('the invoice preview fails: the row is completed, the reconcile runs, and the email is still sent', async () => {
    createPreview.mockRejectedValue(new Error('stripe unreachable'));
    await stillGranted(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: null, first_charge_at: null });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(loggedSteps()).toEqual(['first charge']);
  });

  it('storing the first charge fails: the same', async () => {
    vi.spyOn(CheckoutLedger, 'recordFirstCharge').mockRejectedValue(new Error('first charge write failed'));
    await stillGranted(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: null });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(loggedSteps()).toEqual(['first charge']);
  });

  it('the offer reconcile throws: the row is completed, the charge stored, the email sent', async () => {
    reconcile.mockRejectedValue(new Error('reconcile failed'));
    await stillGranted(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: 3999 });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(loggedSteps()).toEqual(['offer reconcile']);
  });

  it('the email sender throws', async () => {
    sent.mockRejectedValue(new Error('email sender failed'));
    await stillGranted(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: 3999 });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(loggedSteps()).toEqual(['email']);
  });

  it('the email sender reports a failure', async () => {
    sent.mockResolvedValue({ success: false, error: 'rate limited', errorName: 'rate_limit_exceeded' });
    await stillGranted(await deliver(completedEvent()));
    expect(row().status).toBe('completed');
    expect(loggedSteps()).toEqual([]);
  });

  it('the profile cannot be read for the email', async () => {
    // The route's own customer-id update is a write; only the email's read fails.
    db.failOn('profiles', 'select');
    await stillGranted(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: 3999 });
    expect(sent).not.toHaveBeenCalled();
    expect(loggedSteps()).toEqual(['email']);
  });

  it('every step fails at once', async () => {
    db.failOn(LEDGER, 'select');
    db.failOn(LEDGER, 'update');
    createPreview.mockRejectedValue(new Error('stripe unreachable'));
    reconcile.mockRejectedValue(new Error('reconcile failed'));
    sent.mockRejectedValue(new Error('email sender failed'));
    await stillGranted(await deliver(completedEvent()));
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('rule 6: no ledger row or no table means no email, and still 200', () => {
  it('migration 154 not applied: 200, the reconcile runs, no email, nothing is previewed', async () => {
    db.dropTable(LEDGER);
    await expectReceived(await deliver(completedEvent()));
    expect(forward).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(LEDGER_USER);
    expect(createPreview).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(loggedSteps()).toEqual([]);
    expect(db.getRows(EVENTS)).toHaveLength(1);
  });

  it('a session with no ledger row (created by the pricing build, or with web_billing_v2 off): the same', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_test_hook_other' })]);
    await expectReceived(await deliver(completedEvent()));
    expect(reconcile).toHaveBeenCalledWith(LEDGER_USER);
    expect(createPreview).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(db.ledgerRows()[0].status).toBe('created');
    expect(db.writesTo(LEDGER)).toEqual([]);
  });

  it('a row Stripe already reported as expired is not completed and gets no email', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, status: 'expired' })]);
    await expectReceived(await deliver(completedEvent()));
    expect(row().status).toBe('expired');
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('rule 6: one email per session, whatever is delivered twice', () => {
  beforeEach(() => db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]));

  it('the same event delivered twice: the second is a no-op, one email', async () => {
    const event = completedEvent({}, 'evt_test_hook_same');
    await expectReceived(await deliver(event));
    const second = await deliver(event);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ received: true, outcome: 'already_processed' });
    expect(forward).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('the same event again after its idempotency row was lost: the forward repeats, the email does not', async () => {
    const event = completedEvent({}, 'evt_test_hook_same');
    await expectReceived(await deliver(event));
    db.getRows(EVENTS).length = 0;
    await expectReceived(await deliver(event));
    expect(forward).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(db.writesTo(LEDGER, 'update').filter((w) => w.rows[0].status === 'completed')).toHaveLength(1);
    expect(row()).toMatchObject({ status: 'completed', completed_at: COMPLETED_AT });
  });

  it('two events for one session, delivered at the same moment: exactly one moves the row and sends', async () => {
    const [a, b] = await Promise.all([deliver(completedEvent()), deliver(completedEvent())]);
    await expectReceived(a);
    await expectReceived(b);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ status: 'completed', first_amount: 3999 });
  });

  it('a second delivery stores a first charge the first one could not read, and still sends nothing', async () => {
    createPreview.mockRejectedValueOnce(new Error('stripe unreachable'));
    await expectReceived(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: null });
    expect(sent).toHaveBeenCalledTimes(1);

    await expectReceived(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: 3999, first_charge_at: TRIAL_END });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('an email that failed is not sent by a later delivery either (at most one, never two)', async () => {
    sent.mockResolvedValueOnce({ success: false, error: 'down', errorName: 'network_error' });
    await expectReceived(await deliver(completedEvent()));
    await expectReceived(await deliver(completedEvent()));
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe('rule 1: a failed forward answers 500 and runs none of the new steps', () => {
  beforeEach(() => db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]));

  it('500, the idempotency row is removed, and the ledger, Stripe, the offers and the email are untouched', async () => {
    forward.mockRejectedValue(new Error('RevenueCat receipt forward failed: 503'));
    const complete = vi.spyOn(CheckoutLedger, 'complete');
    const res = await deliver(completedEvent());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Processing failed' });
    expect(db.getRows(EVENTS)).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
    expect(db.reads).not.toContain(LEDGER);
    expect(db.writesTo(LEDGER)).toEqual([]);
    expect(row().status).toBe('created');
    expect(createPreview).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
  });

  it("Stripe's retry of that event then completes the row and sends the one email", async () => {
    const event = completedEvent({}, 'evt_test_hook_retry');
    forward.mockRejectedValueOnce(new Error('RevenueCat receipt forward failed: 503'));
    expect((await deliver(event)).status).toBe(500);
    await expectReceived(await deliver(event));
    expect(forward).toHaveBeenCalledTimes(2);
    expect(row()).toMatchObject({ status: 'completed', first_amount: 3999 });
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe('web_billing_emails', () => {
  beforeEach(() => db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]));

  it('off: the row is completed and the charge stored, and no email is sent', async () => {
    db.seed('remote_config_defaults', [rcDefault('web_billing_emails', 'off')]);
    resetRemoteConfigCache();
    await expectReceived(await deliver(completedEvent()));
    expect(row()).toMatchObject({ status: 'completed', first_amount: 3999 });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(sent).not.toHaveBeenCalled();
    // The profile is not read for an email that is not sent.
    expect(db.reads).not.toContain('profiles');
  });

  it('remote config cannot be read: the code default (on) applies', async () => {
    db.failOn('remote_config_defaults', 'select');
    db.failOn('remote_config_rules', 'select');
    resetRemoteConfigCache();
    await expectReceived(await deliver(completedEvent()));
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe('who gets the email', () => {
  beforeEach(() => db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]));

  it.each([
    ['no address on the profile', { email: null }],
    ['a value that is not an address', { email: 'not-an-address' }],
    ['a test-lab robot', { email: 'robot@cloudtestlabaccounts.com' }],
    ['a QA throwaway address', { email: 'person@example.com' }],
    ['a test device', { metadata: { test_device: true } }],
  ])('%s: none', async (_name, profile) => {
    Object.assign(db.getRows('profiles')[0], profile);
    await expectReceived(await deliver(completedEvent()));
    expect(row().status).toBe('completed');
    expect(sent).not.toHaveBeenCalled();
  });

  it('a team account does (it is a real purchase to check)', async () => {
    Object.assign(db.getRows('profiles')[0], { is_admin: true });
    await expectReceived(await deliver(completedEvent()));
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('the person has no profile row any more: none, and still 200', async () => {
    db.getRows('profiles').length = 0;
    await expectReceived(await deliver(completedEvent()));
    expect(sent).not.toHaveBeenCalled();
  });

  it('dates are written in the person’s own time zone, and labelled UTC without one', async () => {
    // 15:02 UTC on January 7 is already January 8 in Auckland.
    db.getRows('profiles')[0].timezone = 'Pacific/Auckland';
    await expectReceived(await deliver(completedEvent()));
    expect(emailText()).toContain('January 8, 2027');

    db.getRows(LEDGER).length = 0;
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: 'cs_test_hook_0002' })]);
    db.getRows('profiles')[0].timezone = null;
    await expectReceived(await deliver(completedEvent({ id: 'cs_test_hook_0002' })));
    expect(emailText(1)).toContain('January 7, 2027 (UTC)');
  });
});

describe('checkout.session.expired', () => {
  const expiredEvent = (id: string = SESSION) => eventOf('checkout.session.expired', { id, object: 'checkout.session', status: 'expired' });

  it('a created row becomes expired; nothing is forwarded and nobody is emailed', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    await expectReceived(await deliver(expiredEvent()));
    expect(row().status).toBe('expired');
    expect(db.writesTo(LEDGER, 'update').map((w) => w.rows[0])).toEqual([{ status: 'expired' }]);
    expect(forward).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
  });

  it('a completed row stays completed', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION, status: 'completed', completed_at: COMPLETED_AT })]);
    await expectReceived(await deliver(expiredEvent()));
    expect(row().status).toBe('completed');
  });

  it('no row, no table, or a failing write: still 200', async () => {
    await expectReceived(await deliver(expiredEvent('cs_test_hook_unknown')));
    db.dropTable(LEDGER);
    await expectReceived(await deliver(expiredEvent()));
    db.heal();
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    db.failOn(LEDGER, 'update');
    await expectReceived(await deliver(expiredEvent()));
    expect(row().status).toBe('created');
    expect(db.getRows(EVENTS)).toHaveLength(3);
  });
});

describe('what the route did before is unchanged', () => {
  it('no webhook secret: 500; no signature: 400; a bad signature: 400; nothing is stored or run', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    const noSignature = await deliver(completedEvent(), null);
    expect(noSignature.status).toBe(400);
    expect(await noSignature.json()).toEqual({ error: 'Missing signature' });
    const badSignature = await deliver(completedEvent(), 'sig_forged');
    expect(badSignature.status).toBe(400);
    expect(await badSignature.json()).toEqual({ error: 'Invalid signature' });
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', '');
    const unconfigured = await deliver(completedEvent());
    expect(unconfigured.status).toBe(500);
    expect(await unconfigured.json()).toEqual({ error: 'Webhook not configured' });

    expect(db.getRows(EVENTS)).toEqual([]);
    expect(forward).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(row().status).toBe('created');
  });

  it('the event cannot be recorded: 500 Storage failure, and nothing runs', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    db.failOn(EVENTS, 'insert');
    const res = await deliver(completedEvent());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Storage failure' });
    expect(forward).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(row().status).toBe('created');
  });

  it('a session without an account id: recorded, 200, nothing forwarded and no follower runs', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    await expectReceived(await deliver(completedEvent({ metadata: {}, client_reference_id: null })));
    expect(forward).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(row().status).toBe('created');
  });

  it('the account id falls back to client_reference_id', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    await expectReceived(await deliver(completedEvent({ metadata: {} })));
    expect(forward).toHaveBeenCalledWith(LEDGER_USER, SUBSCRIPTION);
    expect(reconcile).toHaveBeenCalledWith(LEDGER_USER);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('other events are recorded and answered 200 without any step', async () => {
    db.seed(LEDGER, [ledgerRow({ stripe_session_id: SESSION })]);
    await expectReceived(await deliver(eventOf('invoice.payment_failed', { id: 'in_test_1', customer: CUSTOMER })));
    await expectReceived(await deliver(eventOf('customer.subscription.updated', { id: SUBSCRIPTION })));
    expect(db.getRows(EVENTS).map((e) => e.type)).toEqual(['invoice.payment_failed', 'customer.subscription.updated']);
    expect(forward).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(db.writesTo(LEDGER)).toEqual([]);
  });

  it('the stored event row has the keys it always had', async () => {
    const event = completedEvent({}, 'evt_test_hook_keys');
    await expectReceived(await deliver(event));
    expect(db.writesTo(EVENTS, 'insert')[0].rows).toEqual([
      { id: 'stripe:evt_test_hook_keys', type: 'checkout.session.completed', store: 'STRIPE', environment: 'SANDBOX', event_timestamp: COMPLETED_AT, raw: event },
    ]);
  });
});

/**
 * The follower steps of the Stripe webhook (docs/CONVERSION_SPRINT_SPEC.md §5.6, §13).
 *
 * The webhook's one critical job is handing a completed checkout to RevenueCat; that forward is the
 * only step that may answer 500. Everything in this file runs AFTER a successful forward, and none
 * of it can fail or undo the grant: every step has its own try/catch that logs and goes on, and the
 * exported functions never throw. Nothing here writes entitlement state.
 *
 * checkout.session.completed, in order:
 *  1. ledger        web_checkout_sessions `created` to `completed` (a conditional update), with the
 *                   Terms consent the completed session reports.
 *  2. first charge  what Stripe will charge first, and when: the invoice preview of the new
 *                   subscription for a trial; the total the session charged otherwise. Its own
 *                   update of the row.
 *  3. offer         the idempotent comeback-offer reconcile (redeemed or void from stored facts).
 *  4. email         trial_started@1 or plan_active@1, only by the delivery whose update moved the
 *                   row in step 1, with a Resend idempotency key per session. Behind remote-config
 *                   key web_billing_emails.
 * No ledger row (a session created before the ledger, or by the pricing build's path), or no table
 * (migration 154 not applied): steps 1, 2 and 4 do nothing; the reconcile still runs.
 *
 * checkout.session.expired: the row goes `created` to `expired`.
 */
import type Stripe from 'stripe';

import { absoluteGetAppUrl } from '@/lib/app-links';
import { CheckoutLedger, chargeFacts, type LedgerCompletion, type LedgerRow } from '@/lib/billing/checkout-ledger';
import { getStripe } from '@/lib/billing/stripe-client';
import { sendEmail } from '@/lib/email/email-service';
import { PLAN_ACTIVE_EMAIL_TEMPLATE, planActiveEmail } from '@/lib/email/plan-active-email';
import { TRIAL_STARTED_EMAIL_TEMPLATE, trialStartedEmail } from '@/lib/email/trial-started-email';
import { testAccountReason, type AudienceTestReason } from '@/lib/notifications/audience';
import { webBillingSwitch } from '@/lib/services/billing-service';
import { createAdminSupabase } from '@/lib/supabase-admin';

/** Test-account kinds that still get billing email (the team's own and review accounts; robots do not). */
const EMAILABLE_TEST_KINDS: ReadonlySet<AudienceTestReason> = new Set<AudienceTestReason>(['internal', 'review']);

export interface CheckoutCompletedInput {
  /** The completed session, as the verified event carries it. */
  session: Stripe.Checkout.Session;
  /** The account the session belongs to (session metadata; the forward already used it). */
  appUserId: string;
  /** `event.created`: when Stripe completed the session, in seconds. */
  eventCreated: number;
}

/** What each step did, for the log line and the tests. Never part of the HTTP response. */
export interface FollowerReport {
  ledger: LedgerCompletion['state'] | 'error';
  firstCharge: 'stored' | 'not_known' | 'skipped' | 'error';
  reconcile: 'ok' | 'error';
  email: 'sent' | 'error' | `skipped:${string}`;
}

interface FirstChargeRead {
  charge: { amount: number; at: Date } | null;
  /** When the plan next renews (a session without a trial), when Stripe said. */
  renewsAt: Date | null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : 'unknown error');

function logStep(step: string, error: unknown, sessionId: string): void {
  console.error(`[Stripe webhook] follower step '${step}' failed; the purchase is not affected:`, messageOf(error), sessionId);
}

const wholeAmount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function dateOfSeconds(seconds: unknown): Date | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  const at = new Date(seconds * 1000);
  return Number.isNaN(at.getTime()) ? null : at;
}

const subscriptionIdOf = (session: Stripe.Checkout.Session): string | null =>
  typeof session.subscription === 'string' ? session.subscription : (session.subscription?.id ?? null);

const sameCurrency = (a: string | null | undefined, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * Step 2's read. A trial: Stripe's preview of the subscription's next invoice, which is the first
 * charge (`stripe.invoices.createPreview`; this SDK has no `retrieveUpcoming`). No trial: Stripe
 * charged at checkout, so the first charge is the total of the completed session itself, and the
 * preview is read only for the date of the next renewal. An amount in another currency than the
 * row's is not used. Throws when the read a trial depends on fails.
 */
export async function readFirstCharge(session: Stripe.Checkout.Session, row: LedgerRow, completedAt: Date): Promise<FirstChargeRead> {
  const subscriptionId = subscriptionIdOf(session);
  if (row.trial_days > 0) {
    if (!subscriptionId) return { charge: null, renewsAt: null };
    const preview = await getStripe().invoices.createPreview({ subscription: subscriptionId });
    // The trial end is the date the person agreed to. Stripe's collection attempt may come later (up
    // to the next calendar day), when cancelling would no longer avoid the charge.
    const at = dateOfSeconds(preview.period_end) ?? dateOfSeconds(preview.next_payment_attempt);
    const usable = wholeAmount(preview.amount_due) && at !== null && sameCurrency(preview.currency, row.currency);
    return { charge: usable ? { amount: preview.amount_due, at } : null, renewsAt: null };
  }

  const settled = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
  const charge = settled && wholeAmount(session.amount_total) && sameCurrency(session.currency, row.currency) ? { amount: session.amount_total, at: completedAt } : null;
  let renewsAt: Date | null = null;
  if (subscriptionId) {
    try {
      const preview = await getStripe().invoices.createPreview({ subscription: subscriptionId });
      renewsAt = dateOfSeconds(preview.next_payment_attempt) ?? dateOfSeconds(preview.period_end);
    } catch (error: unknown) {
      // Only the renewal date of the email depends on this read; the email then states none.
      console.warn('[Stripe webhook] renewal date not read; the email states none:', messageOf(error), session.id);
    }
  }
  return { charge, renewsAt };
}

/**
 * Step 4. One email for the delivery that completed the row: trial_started@1 for a session with a
 * free trial, plan_active@1 otherwise. Amounts come from the ledger row only (chargeFacts); a line
 * whose amount is not known is dropped by the template. Resolves to what happened; throws when the
 * profile cannot be read.
 */
export async function sendCheckoutEmail(input: { row: LedgerRow; appUserId: string; sessionId: string; renewsAt: Date | null }): Promise<FollowerReport['email']> {
  const { row, appUserId, sessionId } = input;
  if (!(await webBillingSwitch('web_billing_emails', appUserId))) return 'skipped:switch_off';

  const { data: profile, error } = await createAdminSupabase().from('profiles').select('email, timezone, is_admin, metadata').eq('id', appUserId).maybeSingle();
  if (error) throw new Error(`profile read failed: ${error.message}`);
  const person = (profile ?? null) as { email?: string | null; timezone?: string | null; is_admin?: boolean | null; metadata?: Record<string, unknown> | null } | null;
  const to = typeof person?.email === 'string' ? person.email.trim() : '';
  if (!to || !to.includes('@')) return 'skipped:no_address';
  const testReason = testAccountReason({ email: to, isAdmin: person?.is_admin, metadata: person?.metadata });
  if (testReason && !EMAILABLE_TEST_KINDS.has(testReason)) return 'skipped:test_account';

  const facts = chargeFacts(row);
  const firstChargeAt = facts.firstChargeAt ? new Date(facts.firstChargeAt) : null;
  const trial = facts.trial && facts.interval !== null && !!facts.trialEndsAt;
  const getAppUrl = absoluteGetAppUrl({
    placement: 'email_link',
    utm: { utm_source: 'fitcircle', utm_medium: 'email', utm_campaign: trial ? 'trial_started' : 'plan_active' },
  });

  const rendered =
    trial && facts.interval !== null && facts.trialEndsAt
      ? trialStartedEmail({
          trialEndsAt: new Date(facts.trialEndsAt),
          timezone: person?.timezone ?? null,
          interval: facts.interval,
          currency: facts.currency,
          firstAmount: facts.firstAmount ?? null,
          firstChargeAt,
          renewAmount: facts.renewAmount ?? null,
          getAppUrl,
        })
      : planActiveEmail({
          interval: facts.interval,
          currency: facts.currency,
          timezone: person?.timezone ?? null,
          chargedAmount: facts.firstAmount ?? null,
          chargedAt: firstChargeAt,
          renewAmount: facts.renewAmount ?? null,
          renewsAt: input.renewsAt,
          getAppUrl,
        });

  const result = await sendEmail({
    to,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    category: 'other',
    idempotencyKey: `${trial ? 'trial-started' : 'plan-active'}:${sessionId}`,
    tags: { kind: 'web_billing', template: trial ? TRIAL_STARTED_EMAIL_TEMPLATE : PLAN_ACTIVE_EMAIL_TEMPLATE },
  });
  if (result.success) return 'sent';
  console.warn('[Stripe webhook] billing email not sent:', result.errorName ?? 'error', sessionId);
  return `skipped:${result.errorName ?? 'send_failed'}`;
}

/**
 * Every follower of checkout.session.completed, after the RevenueCat forward succeeded. Never
 * throws: a step that fails is logged and the next one runs.
 */
export async function runCheckoutCompletedFollowers(input: CheckoutCompletedInput): Promise<FollowerReport> {
  const { session, appUserId } = input;
  const report: FollowerReport = { ledger: 'error', firstCharge: 'skipped', reconcile: 'error', email: 'skipped:not_completed_here' };
  const completedAt = dateOfSeconds(input.eventCreated) ?? new Date();
  let row: LedgerRow | null = null;
  let renewsAt: Date | null = null;

  // 1. The ledger row: `created` to `completed`. Only the delivery that moves it sends the email.
  try {
    const completionInput = {
      stripeSessionId: session.id,
      completedAt,
      subscriptionId: subscriptionIdOf(session),
      consentAccepted: session.consent?.terms_of_service === 'accepted',
    };
    // Tried twice: nothing else completes the row, and Stripe does not deliver a 200 again.
    const completion = await CheckoutLedger.complete(completionInput).catch((error: unknown) => {
      console.warn('[Stripe webhook] ledger completion failed; trying once more:', messageOf(error), session.id);
      return CheckoutLedger.complete(completionInput);
    });
    report.ledger = completion.state;
    row = completion.row;
  } catch (error: unknown) {
    logStep('ledger', error, session.id);
  }

  // 2. The first charge, as its own update. Also for a row an earlier delivery completed without it.
  if (row && row.status === 'completed' && (report.ledger === 'moved' || row.first_amount === null)) {
    try {
      const read = await readFirstCharge(session, row, completedAt);
      renewsAt = read.renewsAt;
      if (read.charge) {
        row = (await CheckoutLedger.recordFirstCharge(session.id, read.charge)) ?? row;
        report.firstCharge = 'stored';
      } else {
        report.firstCharge = 'not_known';
      }
    } catch (error: unknown) {
      report.firstCharge = 'error';
      logStep('first charge', error, session.id);
    }
  }

  // 3. The comeback offer: redeemed or void, decided from stored facts. Idempotent.
  try {
    const { ConversionOfferService } = await import('@/lib/conversion/offers/service');
    await ConversionOfferService.reconcilePurchases(appUserId);
    report.reconcile = 'ok';
  } catch (error: unknown) {
    logStep('offer reconcile', error, session.id);
  }

  // 4. The email: only when THIS delivery moved the row, so a second delivery sends nothing.
  if (report.ledger === 'moved' && row) {
    try {
      report.email = await sendCheckoutEmail({ row, appUserId, sessionId: session.id, renewsAt });
    } catch (error: unknown) {
      report.email = 'error';
      logStep('email', error, session.id);
    }
  }
  return report;
}

/** checkout.session.expired: the ledger row goes `created` to `expired`. Never throws. */
export async function runCheckoutExpiredFollower(session: Pick<Stripe.Checkout.Session, 'id'>): Promise<void> {
  try {
    await CheckoutLedger.markExpired(session.id);
  } catch (error: unknown) {
    logStep('ledger expiry', error, session.id);
  }
}

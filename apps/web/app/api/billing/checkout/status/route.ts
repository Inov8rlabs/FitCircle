import { type NextRequest, NextResponse } from 'next/server';

import { CheckoutLedger, chargeFacts, type LedgerRow } from '@/lib/billing/checkout-ledger';
import { getStripe } from '@/lib/billing/stripe-client';
import { createServerSupabase } from '@/lib/supabase-server';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** How far back `latest=1` looks for a completed checkout. */
const LATEST_WINDOW_MS = 24 * 3_600_000;

/** A Stripe Checkout Session id, as Stripe writes them. Anything else is not looked up. */
const SESSION_ID = /^cs_[A-Za-z0-9_]{8,250}$/;

type CheckoutState = 'trial_started' | 'active' | 'processing' | 'failed' | 'none';

const answer = (body: { state: CheckoutState } & Record<string, unknown>) => NextResponse.json(body, { headers: NO_STORE });
const refuse = (status: number, error: string, message: string) => NextResponse.json({ error, message }, { status, headers: NO_STORE });

/**
 * A completed ledger row as the return pages read it. An amount or a date that is not known is
 * left out (chargeFacts): the page then shows its sentence without a figure.
 */
function completedBody(row: LedgerRow) {
  const facts = chargeFacts(row);
  return {
    state: (facts.trial ? 'trial_started' : 'active') as CheckoutState,
    plan: facts.plan,
    interval: facts.interval,
    currency: facts.currency,
    ...(facts.trialEndsAt ? { trialEndsAt: facts.trialEndsAt } : {}),
    ...(facts.firstChargeAt !== undefined && facts.firstAmount !== undefined ? { firstChargeAt: facts.firstChargeAt, firstAmount: facts.firstAmount } : {}),
    ...(facts.renewAmount !== undefined ? { renewAmount: facts.renewAmount } : {}),
  };
}

/**
 * GET /api/billing/checkout/status?session_id=cs_...   (web session, no-store, flat JSON)
 * GET /api/billing/checkout/status?latest=1
 *
 * What became of a web checkout (docs/CONVERSION_SPRINT_SPEC.md §5.6), for the return page
 * /start/done and for /welcome/app. Read from the caller's own row in the checkout ledger
 * (web_checkout_sessions) and, for a row still `created`, from the Stripe session.
 *
 *   { state: 'trial_started' | 'active', plan, interval, currency,
 *     trialEndsAt?, firstChargeAt?, firstAmount?, renewAmount? }
 *   { state: 'processing' } | { state: 'failed' } | { state: 'none' }
 *
 * - `trial_started` / `active`: the caller's ledger row is `completed`. Only the Stripe webhook
 *   sets that, after RevenueCat has the purchase. It is never derived from anything else.
 * - `failed`: only when Stripe reports the session `expired`, or `complete` with
 *   `payment_status: 'unpaid'` and no subscription. Never from a missing entitlement, so "You were
 *   not charged" is true whenever a page shows it.
 * - `processing`: everything else (still open, completed at Stripe with the webhook not finished,
 *   or Stripe could not be asked just now).
 * - `firstAmount` / `firstChargeAt`: the values the webhook stored from Stripe; when it stored none,
 *   the quoted amount and the trial end for a session whose amounts could not change at Stripe;
 *   otherwise left out. `renewAmount` is left out for a single payment and whenever a discount may
 *   apply. A unit amount never stands in for a first charge that is not known. Amounts are integers
 *   in the currency's minor unit.
 * - `latest=1`: the caller's most recent row completed in the last 24 hours, or { state: 'none' }.
 * - Not the caller's session, or no ledger row for it: 404 SESSION_NOT_FOUND. Stripe is not asked
 *   about a session this account did not create.
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createServerSupabase();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401, headers: NO_STORE });

    const params = new URL(request.url).searchParams;
    const sessionId = params.get('session_id');

    if (sessionId === null) {
      if (params.get('latest') !== '1') return refuse(400, 'INVALID_REQUEST', 'Pass session_id or latest=1.');
      const latest = await CheckoutLedger.latestCompleted(user.id, new Date(Date.now() - LATEST_WINDOW_MS));
      return answer(latest ? completedBody(latest) : { state: 'none' });
    }

    if (!SESSION_ID.test(sessionId)) return refuse(400, 'INVALID_REQUEST', 'That is not a checkout session id.');
    const row = await CheckoutLedger.ownSession(user.id, sessionId);
    if (!row) return refuse(404, 'SESSION_NOT_FOUND', 'No checkout was found for this account.');

    if (row.status === 'completed') return answer(completedBody(row));
    // The webhook stores `expired` only for a session Stripe reported as expired.
    if (row.status === 'expired') return answer({ state: 'failed' });

    // Still `created`: Stripe knows whether the session can still complete.
    try {
      const session = await getStripe().checkout.sessions.retrieve(row.stripe_session_id);
      const neverPaid = session.status === 'complete' && session.payment_status === 'unpaid' && !session.subscription;
      if (session.status === 'expired' || neverPaid) return answer({ state: 'failed' });
    } catch (error: unknown) {
      console.warn('[billing/checkout/status] Stripe session read failed; reporting processing:', error instanceof Error ? error.message : 'unknown error');
    }
    return answer({ state: 'processing' });
  } catch (error: unknown) {
    console.error('[billing/checkout/status] failed:', error instanceof Error ? error.message : 'unknown error');
    return NextResponse.json({ error: 'Could not read the checkout status' }, { status: 500, headers: NO_STORE });
  }
}

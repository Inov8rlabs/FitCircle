/**
 * The web checkout ledger: one row per Stripe Checkout session the web creates
 * (web_checkout_sessions, migration 154; docs/CONVERSION_SPRINT_SPEC.md §5.6, §9.2).
 *
 * What it is for: proof of the disclosure a person was shown and of the Terms consent they gave,
 * the truthful return page (GET /api/billing/checkout/status), web redemption of a comeback offer,
 * the prior-price rule of the offers service, and the amounts the billing emails quote.
 *
 * Who writes what:
 *  - `record`            POST /api/billing/checkout, right after Stripe created the session.
 *  - `complete`          the Stripe webhook, after the RevenueCat forward succeeded: a conditional
 *                        update `created` to `completed`. Only the delivery that moved the row gets
 *                        `moved`, so only that delivery sends an email.
 *  - `recordFirstCharge` the webhook, as its own update after `complete`.
 *  - `markExpired`       the webhook, for `checkout.session.expired`.
 *
 * It holds no card data and no health data. It never grants anything: RevenueCat's webhook is the
 * one entitlement writer.
 *
 * Migration 154 not applied: reads answer "no row", writes report `missing_table`, and one line is
 * logged per process. Every write destructures `{ error }`.
 *
 * Server only: never import this from a 'use client' file.
 */
import { createAdminSupabase } from '../supabase-admin';

import { disclosureFormOf } from './disclosure';
import type { WebPlan } from './web-prices';

export const CHECKOUT_LEDGER_TABLE = 'web_checkout_sessions';

/** The CHECK list of web_checkout_sessions.flow. */
export const CHECKOUT_FLOWS = ['upgrade', 'funnel', 'comeback', 'keep_pro'] as const;
export type CheckoutFlow = (typeof CHECKOUT_FLOWS)[number];

/** The CHECK list of web_checkout_sessions.status. */
export const LEDGER_STATUSES = ['created', 'completed', 'expired'] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

/** Every column of the table, as read. */
export const LEDGER_COLUMNS =
  'id, user_id, stripe_session_id, flow, plan, offer_id, price_id, currency, unit_amount, quoted_first_amount, annual_amount_at_checkout, trial_days, disclosure_version, disclosure_text, promotion_codes_allowed, terms_consent_required, terms_consent_text, terms_consent_accepted, status, stripe_subscription_id, trial_ends_at, first_charge_at, first_amount, completed_at, created_at';

export interface LedgerRow {
  id: string;
  user_id: string | null;
  stripe_session_id: string;
  flow: string;
  plan: string;
  offer_id: string | null;
  price_id: string;
  currency: string;
  unit_amount: number;
  quoted_first_amount: number;
  annual_amount_at_checkout: number | null;
  trial_days: number;
  disclosure_version: string;
  disclosure_text: string;
  promotion_codes_allowed: boolean;
  terms_consent_required: boolean;
  terms_consent_text: string | null;
  terms_consent_accepted: boolean | null;
  status: string;
  stripe_subscription_id: string | null;
  trial_ends_at: string | null;
  first_charge_at: string | null;
  first_amount: number | null;
  completed_at: string | null;
  created_at: string;
}

/** What POST /api/billing/checkout knows when Stripe has created the session. */
export interface LedgerSessionInput {
  userId: string;
  stripeSessionId: string;
  flow: CheckoutFlow;
  plan: WebPlan;
  /** The comeback offer the session was created for, or null. */
  offerId: string | null;
  priceId: string;
  currency: string;
  /** The Price's unit amount: every renewal, or the one payment. */
  unitAmount: number;
  /** The first charge the person was quoted (the plan's amount on the page). */
  quotedFirstAmount: number;
  /** The live annual Price amount in the same currency when the session was created, or null. */
  annualAmountAtCheckout: number | null;
  trialDays: number;
  disclosureVersion: string;
  /** The disclosure exactly as it was sent to Stripe. */
  disclosureText: string;
  promotionCodesAllowed: boolean;
  termsConsentRequired: boolean;
  /** The acceptance sentence exactly as it was sent to Stripe; null when the checkbox was not required. */
  termsConsentText: string | null;
}

type Db = ReturnType<typeof createAdminSupabase>;
type DbError = { code?: string | null; message?: string | null };

const DAY_MS = 86_400_000;
const SCHEMA_MISSING_CODES = new Set(['42P01', 'PGRST205']);
/** A ledger row of a trial belongs to a profile's trial when their end times agree this closely. */
const TRIAL_MATCH_MS = DAY_MS;

let missingLogged = false;

/** Test hook: forget that the missing-table line was logged. */
export function resetCheckoutLedgerLog(): void {
  missingLogged = false;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String((error as DbError | null)?.message ?? 'unknown error');

/** PostgREST / Postgres "this table does not exist": migration 154 is not applied. */
export function isMissingLedger(error: unknown): boolean {
  const e = error as DbError | null;
  if (!e || typeof e !== 'object') return false;
  if (typeof e.code === 'string' && SCHEMA_MISSING_CODES.has(e.code)) return true;
  return /relation .* does not exist|could not find the table/i.test(typeof e.message === 'string' ? e.message : '');
}

function logMissingOnce(): void {
  if (missingLogged) return;
  missingLogged = true;
  console.warn('[checkout-ledger] web_checkout_sessions is not available (migration 154 not applied): no ledger rows');
}

const msOf = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const isoOf = (iso: string | null | undefined): string | undefined => {
  const t = msOf(iso);
  return t === null ? undefined : new Date(t).toISOString();
};
const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

// ---------------------------------------------------------------------------------------------
// Pure
// ---------------------------------------------------------------------------------------------

/** The insert payload of one session. Pure, so a test can check every key against the migration. */
export function ledgerInsertRow(input: LedgerSessionInput): Record<string, unknown> {
  return {
    user_id: input.userId,
    stripe_session_id: input.stripeSessionId,
    flow: input.flow,
    plan: input.plan,
    offer_id: input.offerId,
    price_id: input.priceId,
    currency: input.currency.toLowerCase(),
    unit_amount: input.unitAmount,
    quoted_first_amount: input.quotedFirstAmount,
    annual_amount_at_checkout: input.annualAmountAtCheckout,
    trial_days: input.trialDays,
    disclosure_version: input.disclosureVersion,
    disclosure_text: input.disclosureText,
    promotion_codes_allowed: input.promotionCodesAllowed,
    terms_consent_required: input.termsConsentRequired,
    terms_consent_text: input.termsConsentRequired ? input.termsConsentText : null,
  };
}

/**
 * The update that completes a row. `trial_ends_at` is the completion time plus the session's trial
 * days: Stripe starts the trial when the session completes and ends it that many days later.
 * `terms_consent_accepted` stays null when the checkbox was not required.
 */
export function ledgerCompletionPatch(
  row: Pick<LedgerRow, 'trial_days' | 'terms_consent_required'>,
  input: { completedAt: Date; subscriptionId: string | null; consentAccepted: boolean }
): Record<string, unknown> {
  const trialDays = whole(row.trial_days) ? row.trial_days : 0;
  return {
    status: 'completed',
    completed_at: input.completedAt.toISOString(),
    stripe_subscription_id: input.subscriptionId,
    trial_ends_at: trialDays > 0 ? new Date(input.completedAt.getTime() + trialDays * DAY_MS).toISOString() : null,
    terms_consent_accepted: row.terms_consent_required ? input.consentAccepted : null,
  };
}

export function ledgerFirstChargePatch(input: { amount: number; at: Date }): Record<string, unknown> {
  return { first_amount: input.amount, first_charge_at: input.at.toISOString() };
}

export function ledgerExpiryPatch(): Record<string, unknown> {
  return { status: 'expired' };
}

export function intervalOfPlan(plan: string | null | undefined): 'month' | 'year' | null {
  if (plan === 'monthly') return 'month';
  if (plan === 'annual' || plan === 'annual_save') return 'year';
  return null;
}

/**
 * Could the amounts of this session change on Stripe's page? They could when promotion codes were
 * allowed, and when a coupon was attached (the disclosure was then not the amount-stating form).
 */
export function amountsWereFixed(row: Pick<LedgerRow, 'promotion_codes_allowed' | 'disclosure_version'>): boolean {
  return row.promotion_codes_allowed === false && disclosureFormOf(row.disclosure_version) === 'full';
}

/** What may be said about the charges of a COMPLETED session. A field is absent when it is not known. */
export interface ChargeFacts {
  plan: string;
  interval: 'month' | 'year' | null;
  currency: string;
  /** The session carried a free trial. */
  trial: boolean;
  trialEndsAt?: string;
  /** The first charge: after the trial, or at checkout. */
  firstChargeAt?: string;
  firstAmount?: number;
  /** What every renewal costs. Never present for a one-time payment. */
  renewAmount?: number;
}

/**
 * The first charge and the renewal amount of a completed row.
 *  - First charge: the values the webhook stored (Stripe's invoice preview for a trial, the amount
 *    Stripe charged at checkout otherwise). When none were stored: for a trial, the quoted amount
 *    with the trial end, but only for a session whose amounts could not change on Stripe's page.
 *    Without a trial it stays absent: the payment may not have settled, and "You were charged" is
 *    said only when Stripe reported it.
 *  - Renewal: the Price's unit amount, but only when nothing reduced the first charge (a discount
 *    may last longer than one period) or, with no stored first charge, when the amounts were fixed.
 * A unit amount is never used as a substitute for a first charge that is not known.
 */
export function chargeFacts(row: LedgerRow): ChargeFacts {
  const interval = intervalOfPlan(row.plan);
  const trial = whole(row.trial_days) && row.trial_days > 0;
  const fixed = amountsWereFixed(row);
  const facts: ChargeFacts = { plan: row.plan, interval, currency: row.currency, trial };
  const trialEndsAt = trial ? isoOf(row.trial_ends_at) : undefined;
  if (trialEndsAt) facts.trialEndsAt = trialEndsAt;

  const storedAt = isoOf(row.first_charge_at);
  if (whole(row.first_amount) && storedAt) {
    facts.firstAmount = row.first_amount;
    facts.firstChargeAt = storedAt;
  } else if (fixed && trialEndsAt && whole(row.quoted_first_amount)) {
    facts.firstAmount = row.quoted_first_amount;
    facts.firstChargeAt = trialEndsAt;
  }

  if (interval !== null && whole(row.unit_amount) && row.unit_amount > 0) {
    const undiscounted = whole(row.first_amount) ? row.first_amount === row.unit_amount : fixed;
    if (undiscounted) facts.renewAmount = row.unit_amount;
  }
  return facts;
}

// ---------------------------------------------------------------------------------------------
// Writes and reads
// ---------------------------------------------------------------------------------------------

export type LedgerWriteResult = { ok: true } | { ok: false; reason: 'missing_table' | 'error'; message: string };

export type LedgerCompletion =
  /** This call moved the row from `created` to `completed`. */
  | { state: 'moved'; row: LedgerRow }
  /** The row was not `created` any more (an earlier delivery completed it, or it expired). */
  | { state: 'already'; row: LedgerRow }
  | { state: 'no_row'; row: null }
  | { state: 'missing_table'; row: null };

function failure(step: string, error: unknown): Error {
  return new Error(`[checkout-ledger] ${step} failed: ${messageOf(error)}`);
}

async function readBySession(db: Db, stripeSessionId: string): Promise<LedgerRow | null | 'missing'> {
  const { data, error } = await db.from(CHECKOUT_LEDGER_TABLE).select(LEDGER_COLUMNS).eq('stripe_session_id', stripeSessionId).maybeSingle();
  if (error) {
    if (isMissingLedger(error)) {
      logMissingOnce();
      return 'missing';
    }
    throw failure('row read', error);
  }
  return (data as unknown as LedgerRow | null) ?? null;
}

export class CheckoutLedger {
  /** Writes the row of a session Stripe has just created. Never throws. */
  static async record(input: LedgerSessionInput): Promise<LedgerWriteResult> {
    try {
      const { error } = await createAdminSupabase().from(CHECKOUT_LEDGER_TABLE).insert(ledgerInsertRow(input));
      if (!error) return { ok: true };
      if (isMissingLedger(error)) {
        logMissingOnce();
        return { ok: false, reason: 'missing_table', message: messageOf(error) };
      }
      return { ok: false, reason: 'error', message: messageOf(error) };
    } catch (error: unknown) {
      return { ok: false, reason: 'error', message: messageOf(error) };
    }
  }

  /**
   * Completes the row of a session: a conditional update on `status = 'created'`, so of several
   * calls for one session exactly one gets `moved`. Throws when a read or the update fails.
   */
  static async complete(input: { stripeSessionId: string; completedAt: Date; subscriptionId: string | null; consentAccepted: boolean }): Promise<LedgerCompletion> {
    const db = createAdminSupabase();
    const row = await readBySession(db, input.stripeSessionId);
    if (row === 'missing') return { state: 'missing_table', row: null };
    if (!row) return { state: 'no_row', row: null };
    if (row.status !== 'created') return { state: 'already', row };

    const { data, error } = await db
      .from(CHECKOUT_LEDGER_TABLE)
      .update(ledgerCompletionPatch(row, input))
      .eq('stripe_session_id', input.stripeSessionId)
      .eq('status', 'created')
      .select(LEDGER_COLUMNS);
    if (error) throw failure('completion', error);
    const moved = ((data ?? []) as unknown as LedgerRow[])[0];
    if (moved) return { state: 'moved', row: moved };
    // Another delivery completed it between the read and the update.
    const now = await readBySession(db, input.stripeSessionId);
    return now && now !== 'missing' ? { state: 'already', row: now } : { state: 'no_row', row: null };
  }

  /** Stores the first charge of a completed row. Returns the row as it is now, or null when none matched. Throws on a failed write. */
  static async recordFirstCharge(stripeSessionId: string, input: { amount: number; at: Date }): Promise<LedgerRow | null> {
    if (!whole(input.amount) || Number.isNaN(input.at.getTime())) throw failure('first charge', { message: 'not a whole amount and a date' });
    const { data, error } = await createAdminSupabase()
      .from(CHECKOUT_LEDGER_TABLE)
      .update(ledgerFirstChargePatch(input))
      .eq('stripe_session_id', stripeSessionId)
      .eq('status', 'completed')
      .select(LEDGER_COLUMNS);
    if (error) throw failure('first charge', error);
    return ((data ?? []) as unknown as LedgerRow[])[0] ?? null;
  }

  /** `created` to `expired`, for a session Stripe reported as expired. True when a row moved. Throws on a failed write. */
  static async markExpired(stripeSessionId: string): Promise<boolean> {
    const { data, error } = await createAdminSupabase()
      .from(CHECKOUT_LEDGER_TABLE)
      .update(ledgerExpiryPatch())
      .eq('stripe_session_id', stripeSessionId)
      .eq('status', 'created')
      .select('id');
    if (error) {
      if (isMissingLedger(error)) {
        logMissingOnce();
        return false;
      }
      throw failure('expiry', error);
    }
    return ((data ?? []) as unknown[]).length > 0;
  }

  /** The caller's own row for a session; null when there is none (or no table). Throws when the read fails. */
  static async ownSession(userId: string, stripeSessionId: string): Promise<LedgerRow | null> {
    const { data, error } = await createAdminSupabase()
      .from(CHECKOUT_LEDGER_TABLE)
      .select(LEDGER_COLUMNS)
      .eq('stripe_session_id', stripeSessionId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) {
      if (isMissingLedger(error)) {
        logMissingOnce();
        return null;
      }
      throw failure('session read', error);
    }
    return (data as unknown as LedgerRow | null) ?? null;
  }

  /** The caller's newest row completed at or after `since`; null when there is none (or no table). Throws when the read fails. */
  static async latestCompleted(userId: string, since: Date): Promise<LedgerRow | null> {
    const { data, error } = await createAdminSupabase()
      .from(CHECKOUT_LEDGER_TABLE)
      .select(LEDGER_COLUMNS)
      .eq('user_id', userId)
      .eq('status', 'completed')
      .gte('completed_at', since.toISOString())
      .order('completed_at', { ascending: false })
      .limit(1);
    if (error) {
      if (isMissingLedger(error)) {
        logMissingOnce();
        return null;
      }
      throw failure('latest session read', error);
    }
    return ((data ?? []) as unknown as LedgerRow[])[0] ?? null;
  }

  /** The caller's newest rows created at or after `since`, any status; empty when there is no table. Throws when the read fails. */
  static async recent(userId: string, since: Date, limit: number): Promise<LedgerRow[]> {
    const { data, error } = await createAdminSupabase()
      .from(CHECKOUT_LEDGER_TABLE)
      .select(LEDGER_COLUMNS)
      .eq('user_id', userId)
      .gte('created_at', since.toISOString())
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      if (isMissingLedger(error)) {
        logMissingOnce();
        return [];
      }
      throw failure('recent sessions read', error);
    }
    return (data ?? []) as unknown as LedgerRow[];
  }

  /**
   * The completed row that started the trial ending at `trialEndsAt` (the profile's stamp, from
   * RevenueCat), for the Stripe-billed trial reminder. Never throws: null when there is none, when
   * the table is missing and when the read fails, so a reminder is never held up by the ledger.
   */
  static async trialRowFor(userId: string, trialEndsAt: string): Promise<LedgerRow | null> {
    try {
      const anchor = msOf(trialEndsAt);
      if (anchor === null) return null;
      const { data, error } = await createAdminSupabase()
        .from(CHECKOUT_LEDGER_TABLE)
        .select(LEDGER_COLUMNS)
        .eq('user_id', userId)
        .eq('status', 'completed')
        .order('created_at', { ascending: false })
        .limit(10);
      if (error) {
        if (isMissingLedger(error)) logMissingOnce();
        else console.warn('[checkout-ledger] trial row read failed; the reminder states no amount:', messageOf(error));
        return null;
      }
      for (const row of (data ?? []) as unknown as LedgerRow[]) {
        const ends = msOf(row.trial_ends_at);
        if (ends !== null && Math.abs(ends - anchor) <= TRIAL_MATCH_MS) return row;
      }
      return null;
    } catch (error: unknown) {
      console.warn('[checkout-ledger] trial row read failed; the reminder states no amount:', messageOf(error));
      return null;
    }
  }
}

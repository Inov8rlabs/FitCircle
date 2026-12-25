/**
 * Comeback offer rules (docs/CONVERSION_SPRINT_SPEC.md §4.1, §4.2, §4.4, §4.6).
 *
 * Everything here is a pure function over rows the service already read, with one exception at the
 * bottom: `resolveComebackPricing`, the rule 1 call into the pricing team's resolver. It takes
 * platform, app version and country as arguments, so a request passes its own and the cron passes
 * the ended trial's store platform; whatever the cron decided, the values resolved from the calling
 * request at fetch time are the ones served.
 *
 * Three things these rules never do:
 *  - use a product id. On Google Play the legacy, primary and exit-save annual plans share one
 *    subscription id, so every decision is made from the store, the event type and the offering
 *    the purchase was presented under (`raw.presented_offering_id`);
 *  - use `accessStateOf`. It reports `pass_ended` or `lapsed` as soon as a rewarded pass or a grant
 *    follows the trial; a lapsed trialist is defined directly here (rule 2);
 *  - bypass the pricing discount switch. With `paywall_exit_save_enabled` off the resolver returns
 *    no `exitSave`, and then there is no offer, whatever the offer row says.
 */
import { classifyTestUser } from '@/lib/ads/test-users';
import { COMEBACK_OFFER_KIND, lockoutUntilFor } from '@/lib/conversion/comeback-state';
import { hasManualCheck } from '@/lib/conversion/flags';
import { isExitSaveOffering, isTieredPrimaryOffering, resolvePaywallPricing, type PaywallPricingDecision } from '@/lib/paywall/exit-save';

import {
  DEFINITIVE_UNAVAILABLE_REASONS,
  OFFER_VARIANTS,
  VOID_PURCHASED_OTHER,
  type ComebackOfferDto,
  type OfferFacts,
  type OfferHero,
  type OfferPlatform,
  type OfferRedeemedMatch,
  type OfferRow,
  type OfferStatus,
  type OfferSurface,
  type OfferVariant,
  type StoredSubscriptionEvent,
} from './types';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Stores whose events are purchases by the person. PROMOTIONAL (grants) never counts. */
export const PURCHASE_STORES = ['APP_STORE', 'MAC_APP_STORE', 'PLAY_STORE', 'STRIPE'] as const;
/** Event types that are a purchase. PRODUCT_CHANGE and UNCANCELLATION never set the premium tier. */
export const PURCHASE_EVENT_TYPES = ['INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE'] as const;

/** A claim counts for a purchase made at most this long after it (§4.4). */
export const CLAIM_VALID_MS = 24 * HOUR_MS;
/**
 * The claim is stamped by our clock right before the store sheet opens; the purchase carries the
 * store's clock. A purchase timestamp up to this much EARLIER than its claim is still that claim's
 * purchase (clock skew), never a reason to void a redeemed offer.
 */
export const CLAIM_CLOCK_SKEW_MS = 5 * 60_000;
/** How long after the last countable purchase its event may still arrive (webhook delay). */
export const CLAIM_HOLD_GRACE_MS = 2 * HOUR_MS;
/** A definitive "unavailable" report holds the Home card for that platform this long. */
export const PLATFORM_HOLD_MS = 24 * HOUR_MS;
/** The deadline sentence needs a lockout of at least this many days at that moment (§4.6 condition 2). */
export const DEADLINE_MIN_LOCKOUT_DAYS = 30;
/** conversion_offers.window_hours CHECK. */
export const WINDOW_HOURS_MIN = 24;
export const WINDOW_HOURS_MAX = 168;
/** Longest plan or day label kept in `facts`. */
const LABEL_MAX = 80;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Epoch ms of an ISO timestamp, or null. */
export function msOf(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || !iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

const isoOf = (ms: number): string => new Date(ms).toISOString();

const finiteNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------------------------------------
// Stored subscription events
// ---------------------------------------------------------------------------------------------

/** When the event happened: the stored timestamp, else the raw event's own clock. */
export function eventTimeMs(event: StoredSubscriptionEvent): number | null {
  return msOf(event.event_timestamp) ?? finiteNumber(event.raw?.event_timestamp_ms) ?? finiteNumber(event.raw?.purchased_at_ms);
}

/** The RevenueCat offering the purchase was presented under, or null when the event carries none. */
export function presentedOffering(event: StoredSubscriptionEvent): string | null {
  const raw = event.raw?.presented_offering_id;
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return id ? id : null;
}

/** A purchase by the person in a store: one of the four stores and one of the three purchase types. */
export function isStorePurchase(event: StoredSubscriptionEvent): boolean {
  return (
    (PURCHASE_STORES as readonly string[]).includes(event.store ?? '') && (PURCHASE_EVENT_TYPES as readonly string[]).includes(event.type ?? '')
  );
}

const isAppleStore = (store: string | null | undefined) => store === 'APP_STORE' || store === 'MAC_APP_STORE';

/** The platform whose store sold something (§4.1, "Inputs outside a request"). */
export function storePlatform(store: string | null | undefined): OfferPlatform | null {
  if (isAppleStore(store)) return 'ios';
  if (store === 'PLAY_STORE') return 'android';
  if (store === 'STRIPE') return 'web';
  return null;
}

/** Store purchases strictly after `afterMs`, earliest first (ties by event id, so the order is stable). */
export function purchasesAfter(events: readonly StoredSubscriptionEvent[], afterMs: number): StoredSubscriptionEvent[] {
  return events
    .filter((e) => {
      const at = eventTimeMs(e);
      return isStorePurchase(e) && at !== null && at > afterMs;
    })
    .sort((a, b) => (eventTimeMs(a) as number) - (eventTimeMs(b) as number) || String(a.id).localeCompare(String(b.id)));
}

/**
 * The event that started the trial which ended at `anchorMs`: the latest INITIAL_PURCHASE with
 * period type TRIAL at or before that moment, in one of the four stores. Null when no such event
 * is stored (a webhook gap): the trial's store and its presented offering are then unknown.
 */
export function endedTrialEvent(events: readonly StoredSubscriptionEvent[], anchorMs: number): StoredSubscriptionEvent | null {
  let best: StoredSubscriptionEvent | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const e of events) {
    if (e.type !== 'INITIAL_PURCHASE' || e.raw?.period_type !== 'TRIAL') continue;
    if (!(PURCHASE_STORES as readonly string[]).includes(e.store ?? '')) continue;
    const at = eventTimeMs(e);
    if (at === null || at > anchorMs) continue;
    if (at > bestAt) {
      best = e;
      bestAt = at;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// §4.1 Who gets an offer
// ---------------------------------------------------------------------------------------------

export interface TrialProfile {
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  trial_converted_at?: string | null;
}

export type LapsedTrial =
  | { ok: true; anchorMs: number; anchorAt: string }
  | { ok: false; reason: 'no_trial' | 'trial_running' | 'trial_converted' | 'outside_open_days' };

/**
 * Rule 2, the profile part: the trial ended, within the last `openDays`, and never converted.
 * (The other half, "no store purchase since", is `purchasedSince`.)
 */
export function lapsedTrialOf(profile: TrialProfile, now: Date, openDays: number): LapsedTrial {
  const endsMs = msOf(profile.trial_ends_at);
  if (endsMs === null) return { ok: false, reason: 'no_trial' };
  const nowMs = now.getTime();
  if (endsMs >= nowMs) return { ok: false, reason: 'trial_running' };
  if (profile.trial_converted_at) return { ok: false, reason: 'trial_converted' };
  if (nowMs - endsMs > openDays * DAY_MS) return { ok: false, reason: 'outside_open_days' };
  return { ok: true, anchorMs: endsMs, anchorAt: isoOf(endsMs) };
}

/** Rule 2, the events part: a store purchase after the trial ended. */
export function purchasedSince(events: readonly StoredSubscriptionEvent[], anchorMs: number): boolean {
  return purchasesAfter(events, anchorMs).length > 0;
}

const rawReason = (event: StoredSubscriptionEvent, key: 'cancel_reason' | 'expiration_reason'): string | null => {
  const reason = event.raw?.[key];
  return typeof reason === 'string' ? reason.toUpperCase() : null;
};

/** Without a stored trial start, billing events this long before the trial's end are read as its own. */
const UNKNOWN_TRIAL_LOOKBACK_MS = 2 * DAY_MS;

/**
 * Did the trial that ended at `anchorMs` end because its first payment failed, with the store
 * possibly still retrying? Such a person did not decline Pro, and the first store may yet collect:
 * selling them the offer in another store could charge them twice. True after a BILLING_ISSUE, a
 * CANCELLATION or an EXPIRATION for BILLING_ERROR of that trial's store, unless the person turned
 * renewal off afterwards (CANCELLATION for UNSUBSCRIBE), which ends the retries. An EXPIRATION
 * without a reason says nothing.
 */
export function trialPaymentUnresolved(events: readonly StoredSubscriptionEvent[], anchorMs: number): boolean {
  const trial = endedTrialEvent(events, anchorMs);
  const sinceMs = trial ? (eventTimeMs(trial) as number) : anchorMs - UNKNOWN_TRIAL_LOOKBACK_MS;
  const sameStore = (store: string | null) =>
    trial ? storePlatform(store) === storePlatform(trial.store) : (PURCHASE_STORES as readonly string[]).includes(store ?? '');
  let failedMs = Number.NEGATIVE_INFINITY;
  let unsubscribedMs = Number.NEGATIVE_INFINITY;
  for (const e of events) {
    const at = eventTimeMs(e);
    if (at === null || at < sinceMs || !sameStore(e.store)) continue;
    const cancel = e.type === 'CANCELLATION' ? rawReason(e, 'cancel_reason') : null;
    if (cancel === 'UNSUBSCRIBE') unsubscribedMs = Math.max(unsubscribedMs, at);
    else if (e.type === 'BILLING_ISSUE' || cancel === 'BILLING_ERROR' || (e.type === 'EXPIRATION' && rawReason(e, 'expiration_reason') === 'BILLING_ERROR')) {
      failedMs = Math.max(failedMs, at);
    }
  }
  return failedMs !== Number.NEGATIVE_INFINITY && failedMs >= unsubscribedMs;
}

/**
 * Rule 5: store-review and robot accounts get no offer (lib/ads/test-users.ts and the
 * `integrity_reviewer_emails` list). Admin and team accounts stay eligible, and so do QA addresses:
 * they are how the offer is tested by people.
 */
export function excludedAccount(
  profile: { email?: string | null; is_admin?: boolean | null },
  opts: { reviewerListed: boolean; env?: Record<string, string | undefined> }
): boolean {
  if (profile.is_admin) return false;
  const reason = classifyTestUser({ email: profile.email, isAdmin: false }, opts.env ?? process.env);
  if (reason === 'internal') return false;
  if (reason === 'review' || reason === 'test_lab' || reason === 'play_testers') return true;
  return opts.reviewerListed === true;
}

/** A web_checkout_sessions row as far as rule 4 reads it. */
export interface TrialLedgerRow {
  plan: string | null;
  currency: string | null;
  annual_amount_at_checkout: number | null;
  trial_ends_at: string | null;
}

/** The ledger row of a web trial belongs to the ended trial when their end times agree this closely. */
const LEDGER_TRIAL_MATCH_MS = DAY_MS;

/**
 * Rule 4 in `current_ladder` mode: was the ended trial sold under the current price ladder?
 *  - App Store or Play: its INITIAL_PURCHASE was presented under a tiered primary offering or an
 *    exit-save offering.
 *  - Stripe: a checkout ledger row exists for that trial and it sold `annual_save`, or the annual
 *    amount recorded at checkout equals the live annual Price amount in the same currency.
 * Unknown or missing evidence is "no" (`unknown_trial_price`). Never decided from a product id.
 */
export function soldUnderCurrentLadder(input: {
  trialEvent: StoredSubscriptionEvent | null;
  anchorMs: number;
  ledger: readonly TrialLedgerRow[];
  liveAnnual: { amount: number; currency: string } | null;
}): boolean {
  const { trialEvent } = input;
  if (!trialEvent) return false;
  if (trialEvent.store === 'STRIPE') {
    return input.ledger.some((row) => {
      const endsMs = msOf(row.trial_ends_at);
      if (endsMs === null || Math.abs(endsMs - input.anchorMs) > LEDGER_TRIAL_MATCH_MS) return false;
      if (row.plan === 'annual_save') return true;
      const live = input.liveAnnual;
      return (
        live !== null &&
        typeof row.annual_amount_at_checkout === 'number' &&
        row.annual_amount_at_checkout === live.amount &&
        typeof row.currency === 'string' &&
        row.currency.toLowerCase() === live.currency.toLowerCase()
      );
    });
  }
  const presented = presentedOffering(trialEvent);
  return isTieredPrimaryOffering(presented) || isExitSaveOffering(presented);
}

// ---------------------------------------------------------------------------------------------
// Variant and hero facts
// ---------------------------------------------------------------------------------------------

const label = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, LABEL_MAX) : null;
};

const positiveInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);

/**
 * Which hero the offer gets, and the facts frozen on the row:
 *  - `saved_plan` when the person has a saved plan with a name and a week number;
 *  - else `trial_activity` when at least one count inside the trial dates is above zero;
 *  - else `generic` (no hero).
 * Only what the variant shows is stored.
 */
export function chooseVariant(input: {
  plan: { planName: string | null; weekNumber: number | null; nextDayName: string | null } | null;
  counts: { mealsLogged: number; workoutsCompleted: number } | null;
}): { variant: OfferVariant; facts: OfferFacts } {
  const planName = label(input.plan?.planName);
  const weekNumber = positiveInt(input.plan?.weekNumber);
  if (planName && weekNumber) {
    const nextDayName = label(input.plan?.nextDayName);
    return { variant: 'saved_plan', facts: { planName, weekNumber, ...(nextDayName ? { nextDayName } : {}) } };
  }
  const meals = positiveInt(input.counts?.mealsLogged);
  const workouts = positiveInt(input.counts?.workoutsCompleted);
  if (meals || workouts) {
    return { variant: 'trial_activity', facts: { ...(meals ? { mealsLogged: meals } : {}), ...(workouts ? { workoutsCompleted: workouts } : {}) } };
  }
  return { variant: 'generic', facts: {} };
}

/** The served variant and hero of a stored row. A row whose facts do not carry what its variant needs is served as `generic`. */
export function heroOf(row: Pick<OfferRow, 'variant' | 'facts'>): { variant: OfferVariant; hero?: OfferHero } {
  const facts = (row.facts && typeof row.facts === 'object' ? row.facts : {}) as Record<string, unknown>;
  if (row.variant === 'saved_plan') {
    const planName = label(facts.planName);
    const weekNumber = positiveInt(facts.weekNumber);
    if (planName && weekNumber) {
      const nextDayName = label(facts.nextDayName);
      return { variant: 'saved_plan', hero: { kind: 'saved_plan', planName, weekNumber, ...(nextDayName ? { nextDayName } : {}) } };
    }
  }
  if (row.variant === 'trial_activity') {
    const meals = positiveInt(facts.mealsLogged);
    const workouts = positiveInt(facts.workoutsCompleted);
    if (meals || workouts) {
      return {
        variant: 'trial_activity',
        hero: { kind: 'trial_activity', ...(meals ? { mealsLogged: meals } : {}), ...(workouts ? { workoutsCompleted: workouts } : {}) },
      };
    }
  }
  return { variant: 'generic' };
}

// ---------------------------------------------------------------------------------------------
// §4.2 Lifecycle
// ---------------------------------------------------------------------------------------------

export function isLiveStatus(status: string | null | undefined): status is 'ready' | 'open' {
  return status === 'ready' || status === 'open';
}

/**
 * The status at `now`. Expiry is computed on every read: a `ready` row past `open_by` and an
 * `open` row past `expires_at` are `expired` whether or not that was written yet.
 */
export function effectiveStatus(row: Pick<OfferRow, 'status' | 'open_by' | 'expires_at'>, now: Date): OfferStatus {
  const nowMs = now.getTime();
  if (row.status === 'ready') {
    const openBy = msOf(row.open_by);
    return openBy === null || nowMs >= openBy ? 'expired' : 'ready';
  }
  if (row.status === 'open') {
    const expires = msOf(row.expires_at);
    return expires === null || nowMs >= expires ? 'expired' : 'open';
  }
  return row.status === 'redeemed' || row.status === 'expired' ? row.status : 'void';
}

/** `trial_comeback_window_hours`, kept inside the column's CHECK. */
export function clampWindowHours(hours: number): number {
  if (!Number.isFinite(hours)) return 48;
  return Math.min(WINDOW_HOURS_MAX, Math.max(WINDOW_HOURS_MIN, Math.round(hours)));
}

/** Until when a `ready` offer can first be opened: `openDays` after the trial ended. */
export function openByFor(anchorMs: number, openDays: number): string {
  return isoOf(anchorMs + Math.max(0, openDays) * DAY_MS);
}

/**
 * The stamps of the first view (ready to open). The window is `window_hours` from now and is never
 * extended. `deadline_shown_at` is stamped only when the offer is opened with the deadline sentence.
 */
export function openPatch(
  row: Pick<OfferRow, 'window_hours'>,
  input: { now: Date; surface: OfferSurface | null; platform: OfferPlatform | null; deadlineCopy: boolean }
): Pick<OfferRow, 'status' | 'opened_at' | 'opened_surface' | 'opened_platform' | 'expires_at' | 'deadline_shown_at' | 'updated_at'> {
  const nowIso = input.now.toISOString();
  return {
    status: 'open',
    opened_at: nowIso,
    opened_surface: input.surface,
    opened_platform: input.platform,
    expires_at: isoOf(input.now.getTime() + clampWindowHours(row.window_hours) * HOUR_MS),
    deadline_shown_at: input.deadlineCopy ? nowIso : null,
    updated_at: nowIso,
  };
}

// The lockout arithmetic lives in the leaf module, which applies it before the expiry is stored.
export { lockoutUntilFor };

/**
 * A claimed offer whose window has closed: may the purchase of that claim still be on its way?
 * §4.4 counts a purchase up to CLAIM_VALID_MS after its claim, and the store sheet or Stripe page
 * may finish after `expires_at`, so `expired` is not written before that time (plus the webhook's)
 * has passed. Nothing is served meanwhile: the computed status is already `expired`, and the
 * lockout is computed from `expires_at`.
 */
export function awaitsClaimedPurchase(row: Pick<OfferRow, 'status' | 'claimed_at'>, now: Date): boolean {
  const claimMs = msOf(row.claimed_at);
  return row.status === 'open' && claimMs !== null && now.getTime() < claimMs + CLAIM_VALID_MS + CLAIM_HOLD_GRACE_MS;
}

/**
 * What is written when a window passed unredeemed. A `ready` row past `open_by` expires with no
 * lockout (no deadline was shown and nothing was offered); an `open` row gets its lockout.
 */
export function expiryPatch(
  row: Pick<OfferRow, 'status' | 'expires_at' | 'deadline_shown_at'>,
  input: { now: Date; lockoutDays: number }
): Pick<OfferRow, 'status' | 'lockout_until' | 'updated_at'> {
  return {
    status: 'expired',
    lockout_until: row.status === 'open' ? lockoutUntilFor(row, input.lockoutDays) : null,
    updated_at: input.now.toISOString(),
  };
}

/**
 * The soft stop of §4.9. With the switches on every live offer is honoured. With `trial_comeback`
 * off, offers that are already open stay honoured until they expire. With the master off, only an
 * open offer whose deadline sentence was shown does: a person is never refused before a date they
 * were shown. (The hard stop, the pricing discount switch, is rule 1 and is checked separately.)
 */
export function softStop(
  row: Pick<OfferRow, 'status' | 'deadline_shown_at'>,
  flags: { master: boolean; trialComeback: boolean }
): 'ok' | 'master_off' | 'comeback_off' {
  if (!flags.master) return row.status === 'open' && !!row.deadline_shown_at ? 'ok' : 'master_off';
  if (!flags.trialComeback) return row.status === 'open' ? 'ok' : 'comeback_off';
  return 'ok';
}

// ---------------------------------------------------------------------------------------------
// §4.6 The deadline sentence
// ---------------------------------------------------------------------------------------------

export type DeadlineCondition =
  | 'key_off'
  | 'lockout_too_short'
  | 'apple'
  | 'play_history'
  | 'play_resubscribe_unchecked'
  | 'stripe_portal_unchecked';

/**
 * May "This price is available to you until ..." be shown to this person on this platform?
 * Only when ALL hold; an admin setting alone is never enough:
 *  1. `trial_comeback_deadline_copy` is on for the calling platform;
 *  2. `trial_comeback_lockout_days` is at least 30 right now;
 *  3. Apple: unless the owner recorded `d3_apple_gap_accepted`, the caller is Android or the web
 *     AND the person has no App Store event at all (Apple lists every product of the group under
 *     Manage Subscriptions for a lapsed subscriber, whatever platform showed the date);
 *  4. Google Play, whatever platform is calling: every Play INITIAL_PURCHASE of the person was
 *     presented under a tiered primary offering (a legacy, exit-save, missing or unknown offering
 *     fails; no Play purchase passes). When the caller is Android, `play_resubscribe_off_annual_save`
 *     must also be recorded;
 *  5. `stripe_portal_no_save_switch` is recorded (the Stripe customer portal does not offer the
 *     exit-save Price as a plan switch).
 * Decided from stored subscription_events rows and the owner's manual checks, never from a product id.
 */
export function deadlineDecision(input: {
  platform: OfferPlatform | null;
  keyOn: boolean;
  lockoutDays: number;
  manualChecks: readonly string[];
  events: readonly StoredSubscriptionEvent[];
}): { allowed: boolean; failed: DeadlineCondition[] } {
  const failed: DeadlineCondition[] = [];
  if (!input.keyOn) failed.push('key_off');
  if (!(input.lockoutDays >= DEADLINE_MIN_LOCKOUT_DAYS)) failed.push('lockout_too_short');

  if (!hasManualCheck(input.manualChecks, 'd3_apple_gap_accepted')) {
    // An unknown platform is not known to be "not iOS".
    const notIos = input.platform === 'android' || input.platform === 'web';
    if (!notIos || input.events.some((e) => isAppleStore(e.store))) failed.push('apple');
  }

  const playPurchases = input.events.filter((e) => e.store === 'PLAY_STORE' && e.type === 'INITIAL_PURCHASE');
  if (!playPurchases.every((e) => isTieredPrimaryOffering(presentedOffering(e)))) failed.push('play_history');
  if (input.platform === 'android' && !hasManualCheck(input.manualChecks, 'play_resubscribe_off_annual_save')) failed.push('play_resubscribe_unchecked');

  if (!hasManualCheck(input.manualChecks, 'stripe_portal_no_save_switch')) failed.push('stripe_portal_unchecked');

  return { allowed: failed.length === 0, failed };
}

// ---------------------------------------------------------------------------------------------
// §4.4 Redemption
// ---------------------------------------------------------------------------------------------

export type RedemptionDecision =
  | { action: 'redeem'; match: OfferRedeemedMatch; eventId: string; at: string | null }
  | { action: 'void'; reason: string; eventId: string }
  /** No purchase to decide from, or the web ledger could not be read: the row is left as it is. */
  | { action: 'none' };

/**
 * What the earliest store purchase after the offer's anchor does to the offer (the table of §4.4).
 *
 * `event`: that purchase, or null when there is none.
 * `webLedger`: for a Stripe purchase, the person's checkout ledger rows created since the offer's
 * anchor (an empty list when there are none or the ledger does not exist); null when the ledger
 * could not be read, which decides nothing.
 */
export function decideRedemption(
  row: Pick<OfferRow, 'id' | 'claimed_at'>,
  event: StoredSubscriptionEvent | null,
  webLedger: ReadonlyArray<{ status: string | null; offer_id: string | null }> | null
): RedemptionDecision {
  if (!event || !isStorePurchase(event)) return { action: 'none' };
  const purchasedOther: RedemptionDecision = { action: 'void', reason: VOID_PURCHASED_OTHER, eventId: event.id };
  const at = eventTimeMs(event);
  const redeem = (match: OfferRedeemedMatch): RedemptionDecision => ({ action: 'redeem', match, eventId: event.id, at: at === null ? null : isoOf(at) });

  // A lifetime purchase is never the offer (the offer is an annual plan), in any store.
  if (event.type === 'NON_RENEWING_PURCHASE') return purchasedOther;

  if (event.store === 'STRIPE') {
    if (webLedger === null) return { action: 'none' };
    // The completed session is the one that was paid. A session of this offer that was opened and
    // left behind does not make another plan's purchase a redemption.
    if (webLedger.some((r) => r.status === 'completed' && r.offer_id === row.id)) return redeem('web_session');
    if (webLedger.some((r) => r.status === 'completed')) return purchasedOther;
    // RevenueCat's event came before our Stripe webhook completed the session: that webhook
    // reconciles again right after it does, so the result does not depend on the order.
    return webLedger.some((r) => r.status === 'created' && r.offer_id === row.id) ? { action: 'none' } : purchasedOther;
  }

  // App Store or Play.
  const presented = presentedOffering(event);
  if (presented && !isExitSaveOffering(presented)) return purchasedOther;
  const claimMs = msOf(row.claimed_at);
  const claimed = claimMs !== null && at !== null && at - claimMs <= CLAIM_VALID_MS && claimMs - at <= CLAIM_CLOCK_SKEW_MS;
  if (!claimed) return purchasedOther;
  return redeem(presented ? 'offering' : 'claim_only');
}

// ---------------------------------------------------------------------------------------------
// Platform hold
// ---------------------------------------------------------------------------------------------

/** A conversion_offer_events row as far as the hold reads it. */
export interface HoldEventRow {
  platform: string | null;
  event: string | null;
  reason: string | null;
  created_at: string | null;
}

export function isDefinitiveReason(reason: string | null | undefined): boolean {
  return (DEFINITIVE_UNAVAILABLE_REASONS as readonly string[]).includes(reason ?? '');
}

/**
 * This platform reported a definitive "unavailable" reason in the last 24 hours. A transient
 * reason never holds anything, and a report from one platform never holds another.
 */
export function platformOnHold(events: readonly HoldEventRow[], platform: OfferPlatform | null, now: Date): boolean {
  if (!platform) return false;
  const since = now.getTime() - PLATFORM_HOLD_MS;
  return events.some((e) => {
    if (e.platform !== platform || e.event !== 'unavailable' || !isDefinitiveReason(e.reason)) return false;
    const at = msOf(e.created_at);
    return at !== null && at > since && at <= now.getTime();
  });
}

// ---------------------------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------------------------

const isoOrNull = (iso: string | null | undefined): string | null => {
  const t = msOf(iso);
  return t === null ? null : isoOf(t);
};

/**
 * The served offer (§4.3). `offeringId` and `compareOfferingId` come from the resolver at fetch
 * time, never from the row. Call it only for a row whose effective status is `ready` or `open`.
 */
export function toOfferDto(
  row: OfferRow,
  live: { offeringId: string; compareOfferingId: string; deadlineCopy: boolean; autoPresent: boolean; platformHold: boolean }
): ComebackOfferDto {
  const status = row.status === 'open' ? 'open' : 'ready';
  const { variant, hero } = heroOf(row);
  return {
    id: row.id,
    kind: COMEBACK_OFFER_KIND,
    status,
    variant,
    offeringId: live.offeringId,
    compareOfferingId: live.compareOfferingId,
    windowHours: clampWindowHours(row.window_hours),
    openBy: isoOrNull(row.open_by) ?? row.open_by,
    openedAt: status === 'open' ? isoOrNull(row.opened_at) : null,
    expiresAt: status === 'open' ? isoOrNull(row.expires_at) : null,
    deadlineCopy: live.deadlineCopy === true,
    autoPresent: status === 'ready' && live.autoPresent === true,
    ...(live.platformHold ? { platformHold: true as const } : {}),
    ...(hero ? { hero } : {}),
  };
}

export function isOfferVariant(value: unknown): value is OfferVariant {
  return (OFFER_VARIANTS as readonly unknown[]).includes(value);
}

// ---------------------------------------------------------------------------------------------
// §4.1 rule 1: the pricing switches (the one function here that reads)
// ---------------------------------------------------------------------------------------------

export type ComebackPricing =
  | {
      ok: true;
      /** The exit-save offering the offer is sold through. */
      offeringId: string;
      /** The tiered primary offering its annual plan is compared against. */
      compareOfferingId: string;
      decision: PaywallPricingDecision;
    }
  | { ok: false; reason: 'discount_off' | 'no_tiered_primary'; decision: PaywallPricingDecision };

/** Rule 1 holds: the offering that sells the offer and the one it is compared against. */
export type ServablePricing = Extract<ComebackPricing, { ok: true }>;

/** Pure: rule 1 read off a pricing decision. */
export function comebackPricingOf(decision: PaywallPricingDecision): ComebackPricing {
  // The resolver decides `exitSave` independently of the primary offering, so both are required:
  // without a tiered primary offering there would be nothing to compare the offer against.
  if (!decision.exitSave) return { ok: false, reason: 'discount_off', decision };
  if (!isTieredPrimaryOffering(decision.offeringId)) return { ok: false, reason: 'no_tiered_primary', decision };
  return { ok: true, offeringId: decision.exitSave.offeringId, compareOfferingId: decision.offeringId as string, decision };
}

/**
 * Rule 1 for one person on one platform, through the same resolver the paywall config uses.
 *
 * `enforceLockout: false` is the eligibility call (a second ended trial during a lockout is still
 * judged without it); `enforceLockout: true` is every call that serves, opens or claims an offer,
 * so the lockout refuses it there. `fresh` is for the claim, the step before money moves: remote
 * config is reloaded when this instance's copy is old, and nothing is decided if that fails.
 * Never throws (the resolver answers "nothing" on any failure, which is "no offer").
 */
export async function resolveComebackPricing(input: {
  userId: string;
  platform: OfferPlatform | null;
  appVersion: string | null;
  country: string | null;
  enforceLockout: boolean;
  fresh?: boolean;
}): Promise<ComebackPricing> {
  const decision = await resolvePaywallPricing({
    userId: input.userId,
    platform: input.platform,
    appVersion: input.appVersion,
    country: input.country,
    capable: true,
    ...(input.fresh === true ? { fresh: true } : {}),
    ...(input.enforceLockout ? {} : { ignoreComebackLockout: true }),
  });
  for (const warning of decision.warnings) console.warn(`[conversion/offers] ${warning}`);
  return comebackPricingOf(decision);
}

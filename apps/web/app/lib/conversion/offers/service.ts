/**
 * ConversionOfferService: the comeback offer for people whose trial ended without a subscription
 * (docs/CONVERSION_SPRINT_SPEC.md §4.1 to §4.4, §4.6, §4.9).
 *
 * One server-stamped offer per ended trial, sold through the pricing team's exit-save offering.
 * This service owns every read and write of conversion_offers and conversion_offer_events
 * (migration 153); the rules it applies are the pure functions of ./rules.
 *
 *  - list     GET  /api/mobile/offers            lazy create (unique key), expiry on read, serving gates
 *  - open     POST /api/mobile/offers/{id}/open  stamps the window once; the deadline decision of §4.6
 *  - claim    POST /api/mobile/offers/{id}/claim stamps the claim right before the store sheet
 *  - recordEvent POST .../{id}/events            one appended row; a definitive "unavailable" is the platform hold
 *  - reconcilePurchases                          redeemed / void from STORED purchase events (§4.4)
 *  - evaluate / create / sweepExpired / markPushSent / issueAdminOffer / openOfferFor
 *                                                for the comeback cron, the admin routes and web checkout
 *
 * What it never does:
 *  - bypass the pricing discount switch. Every offer is served, opened and claimed only while
 *    resolvePaywallPricing returns an exit-save offering AND a tiered primary offering to compare
 *    it against; `paywall_exit_save_enabled = off` refuses every claim.
 *  - grant anything. No tier, no trial, no Pro time is written here; the stores and Stripe sell.
 *  - decide from a product id, or put a price, percent or trial length in a response.
 *  - write `expired` over a purchase: the reconcile always runs first.
 *
 * Migration 153 not applied: a missing relation reads as "no offers", logged once per process.
 * Every write destructures `{ error }`; a failed prerequisite write aborts what depends on it.
 */
import { ConversionFlags, type ResolvedConversionFlags } from '@/lib/conversion/flags';
import { RemoteConfigService, codeDefault, type RemoteConfigContext } from '@/lib/remote-config';
import { effectiveTier, hasStoreOrTrial, type ProfileSubscriptionFields } from '@/lib/rewards/pro-state';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { loadOfferFacts } from './facts';
import {
  PURCHASE_EVENT_TYPES,
  PURCHASE_STORES,
  PLATFORM_HOLD_MS,
  awaitsClaimedPurchase,
  clampWindowHours,
  deadlineDecision,
  decideRedemption,
  effectiveStatus,
  endedTrialEvent,
  excludedAccount,
  expiryPatch,
  isLiveStatus,
  isUuid,
  lapsedTrialOf,
  msOf,
  openByFor,
  openPatch,
  platformOnHold,
  purchasedSince,
  purchasesAfter,
  resolveComebackPricing,
  softStop,
  soldUnderCurrentLadder,
  storePlatform,
  toOfferDto,
  trialPaymentUnresolved,
  DEADLINE_MIN_LOCKOUT_DAYS,
  type ServablePricing,
  type HoldEventRow,
  type RedemptionDecision,
  type TrialLedgerRow,
} from './rules';
import {
  COMEBACK_OFFER_KIND,
  LIVE_OFFER_STATUSES,
  OFFER_COLUMNS,
  OfferError,
  VOID_ADMIN_REISSUED,
  type ClaimedOfferDto,
  type ClientOfferEvent,
  type ComebackOfferDto,
  type OfferCreatedVia,
  type OfferEligibility,
  type OfferPlatform,
  type OfferRequestContext,
  type OfferRow,
  type OfferSurface,
  type OffersListDto,
  type OpenedOfferDto,
  type StoredSubscriptionEvent,
  type UnavailableReason,
} from './types';

type Db = ReturnType<typeof createAdminSupabase>;
type DbError = { code?: string | null; message?: string | null };

/** How many of the person's offer rows one read looks at (one row per ended trial, newest first). */
const MAX_OFFER_ROWS = 20;
/** How many store events of one person the eligibility and deadline rules look at (newest first). */
const HISTORY_LIMIT = 500;
/** How many purchase events after an anchor the reconcile reads (it needs the earliest). */
const PURCHASES_LIMIT = 50;
/** How many rows one expiry sweep settles. */
const SWEEP_DEFAULT_LIMIT = 200;

/** The profile columns the offer rules read. */
export interface OfferProfile extends ProfileSubscriptionFields {
  id: string;
  email?: string | null;
  is_admin?: boolean | null;
  timezone?: string | null;
  country_code?: string | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  trial_converted_at?: string | null;
}

/** The person's store events, newest first. `complete` is false when the read hit its limit. */
export interface OfferHistory {
  events: StoredSubscriptionEvent[];
  complete: boolean;
}

/** Preloaded rows a caller may hand in so nothing is read twice. */
interface Known {
  profile?: OfferProfile | null;
  rows?: OfferRow[] | null;
  flags?: ResolvedConversionFlags;
  history?: OfferHistory;
}

export type OfferListContext = OfferRequestContext & { peek?: boolean };
export type OfferEvaluateContext = OfferRequestContext & Known;

export interface ReconcileResult {
  /** Live rows looked at. */
  checked: number;
  redeemed: number;
  voided: number;
  /** Set when a step failed; nothing is thrown. */
  error?: string;
}

export interface SweepResult {
  /** Live rows past their window that were looked at. */
  due: number;
  expired: number;
  redeemed: number;
  voided: number;
  /** Left untouched: a purchase may still arrive (a store subscription without its event yet, or a recent claim). */
  held: number;
  /** Left untouched: a read or write failed. */
  failed: number;
  dryRun: boolean;
}

type SettleOutcome = 'expired' | 'redeemed' | 'void' | 'held' | 'failed' | 'live';

const SCHEMA_MISSING_CODES = new Set(['42P01', 'PGRST205']);

let missingLogged = false;

/** Test hook: forget that the missing-relation line was logged. */
export function resetOffersLog(): void {
  missingLogged = false;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String((error as DbError | null)?.message ?? error);

/** PostgREST / Postgres "this table does not exist": migration 153 (or 154) is not applied. */
function isMissingRelation(error: unknown): boolean {
  const e = error as DbError | null;
  if (!e || typeof e !== 'object') return false;
  if (typeof e.code === 'string' && SCHEMA_MISSING_CODES.has(e.code)) return true;
  return /relation .* does not exist|could not find the table/i.test(typeof e.message === 'string' ? e.message : '');
}

function logMissingOnce(): void {
  if (missingLogged) return;
  missingLogged = true;
  console.warn('[conversion/offers] conversion_offers is not available (migration 153 not applied): no comeback offers');
}

/** A failed database step, as an Error a route turns into a 5xx. */
function dbFailure(step: string, error: unknown): Error {
  return new Error(`[conversion/offers] ${step} failed: ${errorMessage(error)}`);
}

const iso = (ms: number): string => new Date(ms).toISOString();

function rcContext(userId: string, ctx: OfferRequestContext): RemoteConfigContext {
  return { userId, platform: ctx.platform, appVersion: ctx.appVersion, country: ctx.country };
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

async function readProfile(db: Db, userId: string): Promise<OfferProfile | null> {
  const { data, error } = await db
    .from('profiles')
    .select(
      'id, email, is_admin, timezone, country_code, trial_started_at, trial_ends_at, trial_converted_at, subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at'
    )
    .eq('id', userId)
    .maybeSingle();
  if (error) throw dbFailure('profile read', error);
  return (data as OfferProfile | null) ?? null;
}

/** The person's offer rows, newest ended trial first; null when the table does not exist. */
async function readOfferRows(db: Db, userId: string): Promise<OfferRow[] | null> {
  const { data, error } = await db
    .from('conversion_offers')
    .select(OFFER_COLUMNS)
    .eq('user_id', userId)
    .eq('kind', COMEBACK_OFFER_KIND)
    .order('anchor_at', { ascending: false })
    .limit(MAX_OFFER_ROWS);
  if (error) {
    if (isMissingRelation(error)) {
      logMissingOnce();
      return null;
    }
    throw dbFailure('offers read', error);
  }
  return (data ?? []) as unknown as OfferRow[];
}

/** The person's `ready` and `open` rows (one indexed read); empty when the table does not exist. */
async function readLiveRows(db: Db, userId: string): Promise<OfferRow[]> {
  const { data, error } = await db
    .from('conversion_offers')
    .select(OFFER_COLUMNS)
    .eq('user_id', userId)
    .eq('kind', COMEBACK_OFFER_KIND)
    .in('status', [...LIVE_OFFER_STATUSES]);
  if (error) {
    if (isMissingRelation(error)) {
      logMissingOnce();
      return [];
    }
    throw dbFailure('live offers read', error);
  }
  return (data ?? []) as unknown as OfferRow[];
}

/** One offer by id, only when it belongs to this person; null otherwise (and when the table is missing). */
async function readOwnOffer(db: Db, userId: string, offerId: string): Promise<OfferRow | null> {
  const { data, error } = await db
    .from('conversion_offers')
    .select(OFFER_COLUMNS)
    .eq('id', offerId)
    .eq('user_id', userId)
    .eq('kind', COMEBACK_OFFER_KIND)
    .maybeSingle();
  if (error) {
    if (isMissingRelation(error)) {
      logMissingOnce();
      return null;
    }
    throw dbFailure('offer read', error);
  }
  return (data as unknown as OfferRow | null) ?? null;
}

/** The person's App Store, Play and Stripe events, newest first. */
async function readHistory(db: Db, userId: string): Promise<OfferHistory> {
  const { data, error } = await db
    .from('subscription_events')
    .select('id, type, store, environment, event_timestamp, raw')
    .eq('user_id', userId)
    .in('store', [...PURCHASE_STORES])
    .order('event_timestamp', { ascending: false })
    .limit(HISTORY_LIMIT);
  if (error) throw dbFailure('subscription history read', error);
  const events = (data ?? []) as StoredSubscriptionEvent[];
  return { events, complete: events.length < HISTORY_LIMIT };
}

/** Stored purchase events of the person at or after `sinceIso`, oldest first. */
async function readPurchasesSince(db: Db, userId: string, sinceIso: string): Promise<StoredSubscriptionEvent[]> {
  const { data, error } = await db
    .from('subscription_events')
    .select('id, type, store, environment, event_timestamp, raw')
    .eq('user_id', userId)
    .in('type', [...PURCHASE_EVENT_TYPES])
    .in('store', [...PURCHASE_STORES])
    .gte('event_timestamp', sinceIso)
    .order('event_timestamp', { ascending: true })
    .limit(PURCHASES_LIMIT);
  if (error) throw dbFailure('purchase events read', error);
  return (data ?? []) as StoredSubscriptionEvent[];
}

/**
 * The person's web checkout ledger rows since the offer's anchor (§4.4, the Stripe rows), newest first.
 * Empty when there are none or migration 154 is not applied; null when the read failed.
 */
async function readLedgerSince(db: Db, userId: string, sinceIso: string): Promise<Array<{ status: string | null; offer_id: string | null }> | null> {
  const { data, error } = await db
    .from('web_checkout_sessions')
    .select('id, status, offer_id')
    .eq('user_id', userId)
    .gte('created_at', sinceIso)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) {
    if (isMissingRelation(error)) return [];
    console.error('[conversion/offers] checkout ledger read failed; the offer is left as it is:', errorMessage(error));
    return null;
  }
  return (data ?? []) as Array<{ status: string | null; offer_id: string | null }>;
}

/** The person's web checkout ledger rows that started a trial (§4.1 rule 4, Stripe). Empty on any failure. */
async function readTrialLedger(db: Db, userId: string): Promise<TrialLedgerRow[]> {
  const { data, error } = await db
    .from('web_checkout_sessions')
    .select('plan, currency, annual_amount_at_checkout, trial_ends_at')
    .eq('user_id', userId)
    .eq('status', 'completed')
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) {
    if (!isMissingRelation(error)) console.error('[conversion/offers] checkout ledger read failed; the trial price is unknown:', errorMessage(error));
    return [];
  }
  return (data ?? []) as TrialLedgerRow[];
}

/** "Unavailable" reports of this platform for this offer in the hold window. Empty on any failure. */
async function readHoldEvents(db: Db, offerId: string, platform: OfferPlatform, now: Date): Promise<HoldEventRow[]> {
  const { data, error } = await db
    .from('conversion_offer_events')
    .select('platform, event, reason, created_at')
    .eq('offer_id', offerId)
    .eq('event', 'unavailable')
    .eq('platform', platform)
    .gte('created_at', iso(now.getTime() - PLATFORM_HOLD_MS))
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) {
    if (!isMissingRelation(error)) console.warn('[conversion/offers] platform hold read failed:', errorMessage(error));
    return [];
  }
  return (data ?? []) as HoldEventRow[];
}

// ---------------------------------------------------------------------------------------------
// Decisions that read
// ---------------------------------------------------------------------------------------------

/** §4.1 rule 5 for one profile: a store-review or robot account. */
async function isExcludedAccount(profile: OfferProfile, rc: RemoteConfigContext): Promise<boolean> {
  if (profile.is_admin) return false;
  const list = await RemoteConfigService.listValue('integrity_reviewer_emails', rc).catch(() => codeDefault('integrity_reviewer_emails') as string[]);
  // Lazy: the integrity module carries the device-check stack; only this one pure matcher is used.
  const { matchesReviewerList } = await import('@/lib/integrity/enforcement');
  return excludedAccount(profile, { reviewerListed: matchesReviewerList(profile.email, list, { allowDomains: true }) });
}

/**
 * The web conditions W6 of the pricing addendum, beyond the resolver's: no launch coupon, the
 * exit-save Price configured, both live Stripe Prices valid, and the offer at least 5 percent
 * cheaper. Decided by the pricing team's own function; false on any failure.
 */
async function webOfferAvailable(userId: string, pricing: ServablePricing, fresh: boolean): Promise<boolean> {
  try {
    const { webExitSaveTerms } = await import('@/lib/billing/web-offer');
    return (await webExitSaveTerms(userId, { pricing: pricing.decision, fresh })) !== null;
  } catch (error: unknown) {
    console.error('[conversion/offers] web offer terms could not be resolved:', errorMessage(error));
    return false;
  }
}

/** The live annual Stripe Price (amount in minor units), or null when it cannot be read. */
async function liveAnnualPrice(): Promise<{ amount: number; currency: string } | null> {
  try {
    const { livePrice } = await import('@/lib/billing/web-prices');
    const price = await livePrice('annual');
    return price ? { amount: price.unitAmount, currency: price.currency } : null;
  } catch (error: unknown) {
    console.error('[conversion/offers] live annual price could not be read:', errorMessage(error));
    return null;
  }
}

type Servable = { ok: true; pricing: ServablePricing } | { ok: false; reason: string };

export class ConversionOfferService {
  // -------------------------------------------------------------------------------------------
  // GET /api/mobile/offers
  // -------------------------------------------------------------------------------------------

  /**
   * The person's offer, if one may be shown on this platform right now: at most one item, `ready`
   * or `open`, inside its window. Without `peek`, an eligible person with no row gets one created,
   * and a passed window is persisted (after the purchase reconcile). `peek` never writes.
   * A person who is Pro now gets no offers; their live row is reconciled against stored purchases.
   */
  static async list(userId: string, ctx: OfferListContext): Promise<OffersListDto> {
    const now = ctx.now ?? new Date();
    const empty: OffersListDto = { serverNow: now.toISOString(), offers: [] };
    const db = createAdminSupabase();

    const rows = await readOfferRows(db, userId);
    if (rows === null) return empty;
    const profile = await readProfile(db, userId);
    if (!profile) return empty;
    const live = rows.filter((r) => isLiveStatus(r.status));

    if (effectiveTier(profile, now) === 'premium') {
      if (live.length > 0 && !ctx.peek) await this.reconcileRows(db, userId, live, now, false);
      return empty;
    }

    const flags = await ConversionFlags.resolve(rcContext(userId, ctx));

    // Expiry is computed on every read. A passed window is persisted here, not only by the cron,
    // so the lockout starts the moment the window is seen closed.
    let candidate: OfferRow | null = null;
    for (const row of live) {
      if (effectiveStatus(row, now) !== 'expired') {
        candidate ??= row;
        continue;
      }
      if (!ctx.peek) await this.settleRow(db, row, { now, lockoutDays: flags.trialComebackLockoutDays, profile, dryRun: false });
    }

    if (!candidate) {
      if (ctx.peek) return empty;
      const created = await this.create(userId, { ...ctx, now, createdVia: 'fetch', profile, rows, flags });
      if (!created.row || !isLiveStatus(created.row.status) || effectiveStatus(created.row, now) === 'expired') return empty;
      candidate = created.row;
    }

    const servable = await this.servable(candidate, { userId, profile, flags, ctx, fresh: false });
    if (!servable.ok) return empty;
    const dto = await this.dtoFor(db, candidate, { userId, flags, ctx, now, pricing: servable.pricing });
    return { serverNow: now.toISOString(), offers: [dto] };
  }

  // -------------------------------------------------------------------------------------------
  // POST /api/mobile/offers/{id}/open
  // -------------------------------------------------------------------------------------------

  /**
   * The first view. A `ready` offer gets its window (`opened_at`, `expires_at`), once: the update
   * is conditional on `status = 'ready'`, so two devices opening at the same moment produce one
   * `opened_at`, and the later call is answered with the stamps the first one made. An `open`
   * offer is returned as it is; the window is never extended, on any device.
   */
  static async open(userId: string, offerId: string, input: { surface: OfferSurface }, ctx: OfferRequestContext): Promise<OpenedOfferDto> {
    const now = ctx.now ?? new Date();
    const db = createAdminSupabase();
    const guard = await this.guard(db, userId, offerId, ctx, now, false);
    let row = guard.row;
    if (row.status === 'ready') {
      const deadlineCopy = await this.deadlineFor(db, row, { userId, flags: guard.flags, platform: ctx.platform });
      row = await this.stampOpen(db, row, { now, surface: input.surface, deadlineCopy, platform: ctx.platform, appVersion: ctx.appVersion });
    }
    const dto = await this.dtoFor(db, row, { userId, flags: guard.flags, ctx, now, pricing: guard.pricing });
    return { ...dto, serverNow: now.toISOString() };
  }

  // -------------------------------------------------------------------------------------------
  // POST /api/mobile/offers/{id}/claim
  // -------------------------------------------------------------------------------------------

  /**
   * Called immediately before the store sheet or the Stripe redirect: stamps `claimed_at` and the
   * platform. The switches are read fresh (this is the step before money moves) and nothing is
   * claimed when they cannot be. A later claim replaces the earlier stamp.
   */
  static async claim(userId: string, offerId: string, input: { platform: OfferPlatform }, ctx: OfferRequestContext): Promise<ClaimedOfferDto> {
    const now = ctx.now ?? new Date();
    const db = createAdminSupabase();
    // The header names the calling platform; a caller that sent none is the platform it claims for.
    const platform = ctx.platform ?? input.platform;
    const guard = await this.guard(db, userId, offerId, { ...ctx, platform }, now, true);
    let row = guard.row;
    if (row.status === 'ready') {
      // A claim that was not preceded by `open`: the window starts now. No date was shown to the
      // person (a client can only show one after `open`), so no deadline is recorded.
      row = await this.stampOpen(db, row, { now, surface: null, deadlineCopy: false, platform, appVersion: ctx.appVersion });
    }
    const nowIso = now.toISOString();
    const { data, error } = await db
      .from('conversion_offers')
      .update({ claimed_at: nowIso, claimed_platform: input.platform, updated_at: nowIso })
      .eq('id', row.id)
      .eq('user_id', userId)
      .eq('status', 'open')
      .select(OFFER_COLUMNS);
    if (error) throw dbFailure('claim stamp', error);
    const claimed = ((data ?? []) as unknown as OfferRow[])[0];
    // The row left `open` between the read and the stamp (redeemed, voided or expired elsewhere).
    if (!claimed) throw new OfferError('OFFER_EXPIRED', 'closed during claim');

    const { error: eventError } = await db.from('conversion_offer_events').insert({
      offer_id: claimed.id,
      user_id: userId,
      event: 'claimed',
      platform: input.platform,
      app_version: ctx.appVersion,
    });
    // The claim is stamped; the event row is a record of it and never fails the purchase.
    if (eventError) console.warn('[conversion/offers] claimed event could not be recorded:', errorMessage(eventError));

    const expiresMs = msOf(claimed.expires_at);
    return { ok: true, expiresAt: expiresMs === null ? null : iso(expiresMs), serverNow: nowIso };
  }

  // -------------------------------------------------------------------------------------------
  // POST /api/mobile/offers/{id}/events
  // -------------------------------------------------------------------------------------------

  /**
   * Appends one row. A device failure never changes the offer: an "unavailable" report with a
   * definitive reason is what holds the Home card for that platform for 24 hours (read back by
   * `platformOnHold`); a transient reason is stored and changes nothing.
   */
  static async recordEvent(
    userId: string,
    offerId: string,
    input: { event: ClientOfferEvent; surface?: OfferSurface | null; reason?: UnavailableReason | null },
    ctx: OfferRequestContext
  ): Promise<void> {
    const now = ctx.now ?? new Date();
    const db = createAdminSupabase();
    const guard = await this.guard(db, userId, offerId, ctx, now, false);
    const { error } = await db.from('conversion_offer_events').insert({
      offer_id: guard.row.id,
      user_id: userId,
      event: input.event,
      platform: ctx.platform,
      app_version: ctx.appVersion,
      surface: input.surface ?? null,
      reason: input.event === 'unavailable' ? (input.reason ?? null) : null,
    });
    if (error) throw dbFailure('offer event insert', error);
  }

  // -------------------------------------------------------------------------------------------
  // §4.4 Redemption
  // -------------------------------------------------------------------------------------------

  /**
   * Closes the person's live offer against STORED purchase events: `redeemed` when the earliest
   * store purchase after the offer's anchor followed a claim (the table of §4.4), else `void`.
   * Promotional grants, PRODUCT_CHANGE and UNCANCELLATION never count, and nothing is decided
   * from a product id.
   *
   * Idempotent (every transition is a conditional update on the live status) and safe to call for
   * anyone: with no live row it is one indexed read. Never throws; a failed step is reported in
   * `error` and the row is left as it is.
   */
  static async reconcilePurchases(userId: string, opts: { now?: Date } = {}): Promise<ReconcileResult> {
    try {
      const db = createAdminSupabase();
      const live = await readLiveRows(db, userId);
      if (live.length === 0) return { checked: 0, redeemed: 0, voided: 0 };
      return await this.reconcileRows(db, userId, live, opts.now ?? new Date(), false);
    } catch (error: unknown) {
      console.error('[conversion/offers] purchase reconcile failed:', errorMessage(error));
      return { checked: 0, redeemed: 0, voided: 0, error: errorMessage(error) };
    }
  }

  /** What the stored purchases decide for one live row. Reads only. */
  private static async decisionFor(db: Db, userId: string, row: OfferRow): Promise<RedemptionDecision> {
    const anchorMs = msOf(row.anchor_at);
    if (anchorMs === null) return { action: 'none' };
    const first = purchasesAfter(await readPurchasesSince(db, userId, iso(anchorMs)), anchorMs)[0] ?? null;
    if (!first) return { action: 'none' };
    const ledger = first.store === 'STRIPE' && first.type !== 'NON_RENEWING_PURCHASE' ? await readLedgerSince(db, userId, iso(anchorMs)) : [];
    return decideRedemption(row, first, ledger);
  }

  /** Never throws. With `dryRun` it counts what it would write and writes nothing. */
  private static async reconcileRows(db: Db, userId: string, rows: readonly OfferRow[], now: Date, dryRun: boolean): Promise<ReconcileResult> {
    const result: ReconcileResult = { checked: 0, redeemed: 0, voided: 0 };
    const nowIso = now.toISOString();
    for (const row of rows) {
      if (!isLiveStatus(row.status)) continue;
      result.checked += 1;
      try {
        const decision = await this.decisionFor(db, userId, row);
        if (decision.action === 'none') continue;
        const patch =
          decision.action === 'redeem'
            ? { status: 'redeemed', redeemed_at: decision.at ?? nowIso, redeemed_event_id: decision.eventId, redeemed_match: decision.match, updated_at: nowIso }
            : { status: 'void', void_reason: decision.reason, updated_at: nowIso };
        if (!dryRun) {
          const { data, error } = await db
            .from('conversion_offers')
            .update(patch)
            .eq('id', row.id)
            .in('status', [...LIVE_OFFER_STATUSES])
            .select('id');
          if (error) throw dbFailure(`offer ${decision.action}`, error);
          // No row matched: another reconcile closed it first. Nothing to count.
          if (((data ?? []) as unknown[]).length === 0) continue;
        }
        if (decision.action === 'redeem') result.redeemed += 1;
        else result.voided += 1;
      } catch (error: unknown) {
        result.error = errorMessage(error);
        console.error('[conversion/offers] offer could not be reconciled; it is left as it is:', result.error);
      }
    }
    return result;
  }

  // -------------------------------------------------------------------------------------------
  // §4.2 Expiry
  // -------------------------------------------------------------------------------------------

  /**
   * Persists a passed window for one live row. Expiry is never written over a purchase: the
   * reconcile runs first, and a row it closes ends `redeemed` or `void`. When the reconcile could
   * not be read, or the person holds a store subscription whose purchase event is not stored yet
   * (the app's sync call ran before the webhook), or claimed the offer so recently that a purchase
   * would still redeem it, nothing is written; the next read tries again. `expired` is final, so it
   * is not written early; the lockout holds meanwhile (comeback-state.ts computes it).
   * Never throws.
   */
  private static async settleRow(
    db: Db,
    row: OfferRow,
    input: { now: Date; lockoutDays: number; profile: OfferProfile | null; dryRun: boolean }
  ): Promise<SettleOutcome> {
    if (!isLiveStatus(row.status) || effectiveStatus(row, input.now) !== 'expired') return 'live';
    const reconciled = await this.reconcileRows(db, row.user_id, [row], input.now, input.dryRun);
    if (reconciled.error) return 'failed';
    if (reconciled.redeemed > 0) return 'redeemed';
    if (reconciled.voided > 0) return 'void';
    if (input.profile && hasStoreOrTrial(input.profile, input.now)) return 'held';
    // Claimed just before the end: the purchase may be finishing in the store or on Stripe's page.
    if (awaitsClaimedPurchase(row, input.now)) return 'held';
    if (input.dryRun) return 'expired';
    try {
      const { error } = await db
        .from('conversion_offers')
        .update(expiryPatch(row, { now: input.now, lockoutDays: input.lockoutDays }))
        .eq('id', row.id)
        .eq('status', row.status);
      if (error) throw dbFailure('offer expiry', error);
      return 'expired';
    } catch (error: unknown) {
      console.error('[conversion/offers] expiry could not be persisted; it is still computed on every read:', errorMessage(error));
      return 'failed';
    }
  }

  /**
   * For the comeback cron: persists every passed window (`ready` past `open_by`, `open` past
   * `expires_at`), each after the purchase reconcile. `dryRun` returns the decisions and writes
   * nothing. Never throws for one row; a row that fails is counted and left for the next run.
   */
  static async sweepExpired(opts: { now?: Date; limit?: number; dryRun?: boolean } = {}): Promise<SweepResult> {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? SWEEP_DEFAULT_LIMIT)));
    const dryRun = opts.dryRun === true;
    const result: SweepResult = { due: 0, expired: 0, redeemed: 0, voided: 0, held: 0, failed: 0, dryRun };
    const db = createAdminSupabase();

    const [ready, open] = await Promise.all([
      db.from('conversion_offers').select(OFFER_COLUMNS).eq('kind', COMEBACK_OFFER_KIND).eq('status', 'ready').lte('open_by', nowIso).order('open_by', { ascending: true }).limit(limit),
      db.from('conversion_offers').select(OFFER_COLUMNS).eq('kind', COMEBACK_OFFER_KIND).eq('status', 'open').lte('expires_at', nowIso).order('expires_at', { ascending: true }).limit(limit),
    ]);
    for (const read of [ready, open]) {
      if (!read.error) continue;
      if (isMissingRelation(read.error)) {
        logMissingOnce();
        return result;
      }
      throw dbFailure('due offers read', read.error);
    }
    const due = [...((ready.data ?? []) as unknown as OfferRow[]), ...((open.data ?? []) as unknown as OfferRow[])].slice(0, limit);

    for (const row of due) {
      result.due += 1;
      let outcome: SettleOutcome = 'failed';
      try {
        const profile = await readProfile(db, row.user_id);
        // The lockout length is the person's own setting (a per-user or per-country rule may differ).
        const flags = await ConversionFlags.resolve({ userId: row.user_id, platform: null, appVersion: null, country: profile?.country_code ?? null });
        outcome = await this.settleRow(db, row, { now, lockoutDays: flags.trialComebackLockoutDays, profile, dryRun });
      } catch (error: unknown) {
        console.error('[conversion/offers] sweep could not settle an offer:', errorMessage(error));
      }
      if (outcome === 'expired') result.expired += 1;
      else if (outcome === 'redeemed') result.redeemed += 1;
      else if (outcome === 'void') result.voided += 1;
      else if (outcome === 'held') result.held += 1;
      else if (outcome === 'failed') result.failed += 1;
    }
    return result;
  }

  // -------------------------------------------------------------------------------------------
  // §4.1 Eligibility and creation
  // -------------------------------------------------------------------------------------------

  /**
   * The context of a caller with no request (the cron): the platform of the ended trial's store,
   * no app version, and the profile's country. Spread it into `evaluate` or `create`.
   */
  static async outsideRequestContext(userId: string, opts: { now?: Date } = {}): Promise<OfferEvaluateContext> {
    const db = createAdminSupabase();
    const [profile, history] = await Promise.all([readProfile(db, userId), readHistory(db, userId)]);
    const anchorMs = msOf(profile?.trial_ends_at);
    const trial = anchorMs === null ? null : endedTrialEvent(history.events, anchorMs);
    return {
      platform: storePlatform(trial?.store),
      appVersion: null,
      country: profile?.country_code ?? null,
      ...(opts.now ? { now: opts.now } : {}),
      profile,
      history,
    };
  }

  /**
   * Does this person get a NEW offer row now (the six rules of §4.1)? Reads only.
   * `ctx.platform`, `ctx.appVersion` and `ctx.country` are the caller's: a request passes its own,
   * the cron passes `outsideRequestContext`.
   */
  static async evaluate(userId: string, ctx: OfferEvaluateContext): Promise<OfferEligibility> {
    const now = ctx.now ?? new Date();
    const no = (reason: Extract<OfferEligibility, { eligible: false }>['reason']): OfferEligibility => ({ eligible: false, reason });
    const db = createAdminSupabase();
    const rc = rcContext(userId, ctx);

    // Rule 1, the switches of this build.
    const flags = ctx.flags ?? (await ConversionFlags.resolve(rc));
    if (!flags.master) return no('master_off');
    if (!flags.trialComeback) return no('comeback_off');

    // Rules 2 and 3 from the profile: a trial that ended recently, never converted; not Pro now.
    const profile = ctx.profile === undefined ? await readProfile(db, userId) : ctx.profile;
    if (!profile) return no('no_profile');
    const lapsed = lapsedTrialOf(profile, now, flags.trialComebackOpenDays);
    if (!lapsed.ok) return no(lapsed.reason);
    if (effectiveTier(profile, now) === 'premium') return no('pro_now');

    // Rule 6: one offer per ended trial, never re-armed.
    const rows = ctx.rows === undefined ? await readOfferRows(db, userId) : ctx.rows;
    if (rows === null) return no('offers_unavailable');
    if (rows.some((r) => msOf(r.anchor_at) === lapsed.anchorMs)) return no('offer_exists');

    // Rule 5: no store-review or robot account.
    if (await isExcludedAccount(profile, rc)) return no('test_account');

    // Rule 2 from the stored events: no store purchase since the trial ended.
    const history = ctx.history ?? (await readHistory(db, userId));
    if (purchasedSince(history.events, lapsed.anchorMs)) return no('purchased_since');
    // The first payment failed and the store may still collect it: not a lapsed trialist.
    if (trialPaymentUnresolved(history.events, lapsed.anchorMs)) return no('billing_retry');

    // Rule 1, the pricing switches for this person and platform. The lockout is not applied here:
    // a second ended trial during a lockout gets its row, and the lockout refuses it when served.
    const pricing = await resolveComebackPricing({ userId, platform: ctx.platform, appVersion: ctx.appVersion, country: ctx.country, enforceLockout: false });
    if (!pricing.ok) return no(pricing.reason);
    if (ctx.platform === 'web' && !(await webOfferAvailable(userId, pricing, false))) return no('web_offer_unavailable');

    // Rule 4: the prior price.
    if (flags.trialComebackPriorPrice === 'current_ladder') {
      const trialEvent = endedTrialEvent(history.events, lapsed.anchorMs);
      const stripe = trialEvent?.store === 'STRIPE';
      const [ledger, liveAnnual] = stripe ? await Promise.all([readTrialLedger(db, userId), liveAnnualPrice()]) : [[], null];
      if (!soldUnderCurrentLadder({ trialEvent, anchorMs: lapsed.anchorMs, ledger, liveAnnual })) return no('unknown_trial_price');
    }

    const { variant, facts } = await loadOfferFacts(userId, profile, now);
    return {
      eligible: true,
      anchorAt: lapsed.anchorAt,
      openBy: openByFor(lapsed.anchorMs, flags.trialComebackOpenDays),
      windowHours: clampWindowHours(flags.trialComebackWindowHours),
      variant,
      facts,
    };
  }

  /**
   * Creates the person's offer row when `evaluate` says so. Two concurrent calls produce one row:
   * the insert does nothing on the unique key `(user_id, kind, anchor_at)` and the row is then read
   * back. Returns the eligibility with the row (null when not eligible, or the table is missing).
   */
  static async create(
    userId: string,
    ctx: OfferEvaluateContext & { createdVia: Exclude<OfferCreatedVia, 'admin'> }
  ): Promise<{ eligibility: OfferEligibility; row: OfferRow | null }> {
    const now = ctx.now ?? new Date();
    const eligibility = await this.evaluate(userId, ctx);
    if (!eligibility.eligible) return { eligibility, row: null };
    const db = createAdminSupabase();
    const { error } = await db.from('conversion_offers').upsert(
      {
        user_id: userId,
        kind: COMEBACK_OFFER_KIND,
        anchor_at: eligibility.anchorAt,
        variant: eligibility.variant,
        status: 'ready',
        created_via: ctx.createdVia,
        open_by: eligibility.openBy,
        window_hours: eligibility.windowHours,
        facts: eligibility.facts,
        updated_at: now.toISOString(),
      },
      { onConflict: 'user_id,kind,anchor_at', ignoreDuplicates: true }
    );
    if (error) {
      if (isMissingRelation(error)) {
        logMissingOnce();
        return { eligibility, row: null };
      }
      throw dbFailure('offer insert', error);
    }
    const anchorMs = msOf(eligibility.anchorAt);
    const rows = (await readOfferRows(db, userId)) ?? [];
    return { eligibility, row: rows.find((r) => msOf(r.anchor_at) === anchorMs) ?? null };
  }

  /**
   * For the admin test-issue route (§12.3): a `ready` offer with `created_via = 'admin'`, the one
   * exception to rule 5. The caller has already checked that the target is an admin or a listed
   * reviewer account. The anchor is this moment, so no earlier purchase can close it and it never
   * collides with a real ended trial; an earlier live row of the person is voided first and a
   * lockout left by an earlier offer is ended (the target is always a test account). It is
   * still served only while the switches and the pricing discount allow it for that person.
   */
  static async issueAdminOffer(userId: string, opts: { now?: Date } = {}): Promise<OfferRow> {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const db = createAdminSupabase();
    const profile = await readProfile(db, userId);
    if (!profile) throw new Error('[conversion/offers] admin issue: no such profile');
    const flags = await ConversionFlags.resolve({ userId, platform: null, appVersion: null, country: profile.country_code ?? null });

    const { error: voidError } = await db
      .from('conversion_offers')
      .update({ status: 'void', void_reason: VOID_ADMIN_REISSUED, updated_at: nowIso })
      .eq('user_id', userId)
      .eq('kind', COMEBACK_OFFER_KIND)
      .in('status', [...LIVE_OFFER_STATUSES]);
    // Prerequisite: with the earlier row still live there would be two live offers.
    if (voidError) throw dbFailure('admin issue (closing the earlier offer)', voidError);

    // A test offer that was opened and ran out left a lockout, which refuses the price everywhere
    // (offers, paywall config, web checkout). Without ending it the new offer could never be shown.
    const { error: lockoutError } = await db
      .from('conversion_offers')
      .update({ lockout_until: null, updated_at: nowIso })
      .eq('user_id', userId)
      .eq('kind', COMEBACK_OFFER_KIND)
      .gt('lockout_until', nowIso);
    if (lockoutError) throw dbFailure('admin issue (ending the earlier lockout)', lockoutError);

    const { variant, facts } = await loadOfferFacts(userId, profile, now);
    const { data, error } = await db
      .from('conversion_offers')
      .insert({
        user_id: userId,
        kind: COMEBACK_OFFER_KIND,
        anchor_at: nowIso,
        variant,
        status: 'ready',
        created_via: 'admin',
        open_by: openByFor(now.getTime(), flags.trialComebackOpenDays),
        window_hours: clampWindowHours(flags.trialComebackWindowHours),
        facts,
        updated_at: nowIso,
      })
      .select(OFFER_COLUMNS)
      .single();
    if (error) throw dbFailure('admin issue', error);
    return data as unknown as OfferRow;
  }

  /**
   * For the comeback cron: records that the push for this offer went out. True only for the call
   * that stamped it, so a second run sends nothing.
   */
  static async markPushSent(offerId: string, opts: { now?: Date } = {}): Promise<boolean> {
    const nowIso = (opts.now ?? new Date()).toISOString();
    const { data, error } = await createAdminSupabase()
      .from('conversion_offers')
      .update({ push_sent_at: nowIso, updated_at: nowIso })
      .eq('id', offerId)
      .is('push_sent_at', null)
      .select('id');
    if (error) throw dbFailure('push stamp', error);
    return ((data ?? []) as unknown[]).length > 0;
  }

  /**
   * For web checkout with `offerId` (§4.8): is this the caller's own offer, `open` and unexpired?
   * Reads only. The pricing gate (403 OFFER_UNAVAILABLE) is the checkout route's own, and runs first.
   */
  static async openOfferFor(userId: string, offerId: string, opts: { now?: Date } = {}): Promise<{ ok: true; expiresAt: string } | { ok: false }> {
    if (!isUuid(offerId)) return { ok: false };
    const now = opts.now ?? new Date();
    const row = await readOwnOffer(createAdminSupabase(), userId, offerId);
    const expiresMs = msOf(row?.expires_at);
    if (!row || row.status !== 'open' || expiresMs === null || effectiveStatus(row, now) !== 'open') return { ok: false };
    return { ok: true, expiresAt: iso(expiresMs) };
  }

  // -------------------------------------------------------------------------------------------
  // Shared steps
  // -------------------------------------------------------------------------------------------

  /**
   * The checks of open, claim and events, in the order of §4.3: 404 (unknown id, or another
   * person's), 409 (Pro now), 410 (the window has passed, or the offer is closed), 403 (a switch
   * refuses it: the pricing discount always; `trial_comeback` for an offer never opened; the
   * master unless the offer was opened with a deadline sentence).
   */
  private static async guard(
    db: Db,
    userId: string,
    offerId: string,
    ctx: OfferRequestContext,
    now: Date,
    fresh: boolean
  ): Promise<{ row: OfferRow; profile: OfferProfile; flags: ResolvedConversionFlags; pricing: ServablePricing }> {
    if (!isUuid(offerId)) throw new OfferError('OFFER_NOT_FOUND', 'not an offer id');
    const row = await readOwnOffer(db, userId, offerId);
    if (!row) throw new OfferError('OFFER_NOT_FOUND');
    const profile = await readProfile(db, userId);
    if (!profile) throw new OfferError('OFFER_NOT_FOUND', 'no profile');

    if (effectiveTier(profile, now) === 'premium') {
      if (isLiveStatus(row.status)) await this.reconcileRows(db, userId, [row], now, false);
      throw new OfferError('ALREADY_PRO');
    }

    // The step before money moves: the switches below are read from a current copy, or nothing is claimed.
    if (fresh && !(await RemoteConfigService.ensureFresh())) throw new OfferError('OFFER_UNAVAILABLE', 'config_not_fresh');
    const flags = await ConversionFlags.resolve(rcContext(userId, ctx));
    if (!isLiveStatus(row.status)) throw new OfferError('OFFER_EXPIRED', `status ${row.status}`);
    if (effectiveStatus(row, now) === 'expired') {
      await this.settleRow(db, row, { now, lockoutDays: flags.trialComebackLockoutDays, profile, dryRun: false });
      throw new OfferError('OFFER_EXPIRED');
    }

    const servable = await this.servable(row, { userId, profile, flags, ctx, fresh });
    if (!servable.ok) throw new OfferError('OFFER_UNAVAILABLE', servable.reason);
    return { row, profile, flags, pricing: servable.pricing };
  }

  /**
   * May this live row be shown, opened or claimed on this platform right now?
   *  - the soft stop of §4.9 (`softStop`);
   *  - rule 5 again, except for an admin-issued row;
   *  - an offer not opened yet: no failed trial payment the store may still collect (its event can
   *    arrive after the row was created). An open offer is honoured, whatever arrives later;
   *  - rule 1 with the values of THIS request, and with the comeback lockout enforced (a second
   *    ended trial during a lockout has a row but is not served until the lockout ends). `fresh`
   *    is the claim: remote config is reloaded, and nothing is decided if that fails;
   *  - on the web, the conditions W6.
   */
  private static async servable(
    row: OfferRow,
    input: { userId: string; profile: OfferProfile; flags: ResolvedConversionFlags; ctx: OfferRequestContext; fresh: boolean }
  ): Promise<Servable> {
    const { userId, ctx } = input;
    const stop = softStop(row, input.flags);
    if (stop !== 'ok') return { ok: false, reason: stop };
    if (row.created_via !== 'admin' && (await isExcludedAccount(input.profile, rcContext(userId, ctx)))) return { ok: false, reason: 'test_account' };
    if (row.status === 'ready' && row.created_via !== 'admin') {
      const anchorMs = msOf(row.anchor_at);
      // An unreadable history refuses nobody: the same check passed when the row was created.
      const history = await readHistory(createAdminSupabase(), userId).catch((error: unknown) => {
        console.warn('[conversion/offers] payment-retry check skipped:', error instanceof Error ? error.message : 'unknown error');
        return null;
      });
      if (history && anchorMs !== null && trialPaymentUnresolved(history.events, anchorMs)) return { ok: false, reason: 'billing_retry' };
    }
    const pricing = await resolveComebackPricing({
      userId,
      platform: ctx.platform,
      appVersion: ctx.appVersion,
      country: ctx.country,
      enforceLockout: true,
      fresh: input.fresh,
    });
    if (!pricing.ok) return { ok: false, reason: pricing.reason };
    if (ctx.platform === 'web' && !(await webOfferAvailable(userId, pricing, input.fresh))) return { ok: false, reason: 'web_offer_unavailable' };
    return { ok: true, pricing };
  }

  /**
   * The deadline sentence for this row on this platform (§4.6).
   *  - `ready`: every condition, decided now. The same call decides what `open` stamps.
   *  - `open` without `deadline_shown_at`: never. The window started without the promise.
   *  - `open` with it: true on the platform that opened it, whatever the keys say since; on another
   *    platform only when every condition holds there now.
   */
  private static async deadlineFor(
    db: Db,
    row: OfferRow,
    input: { userId: string; flags: ResolvedConversionFlags; platform: OfferPlatform | null }
  ): Promise<boolean> {
    if (row.status === 'open') {
      if (!row.deadline_shown_at) return false;
      if (row.opened_platform !== null && row.opened_platform === input.platform) return true;
    }
    // Conditions 1 and 2 need no read.
    if (!input.flags.trialComebackDeadlineCopy) return false;
    if (!(input.flags.trialComebackLockoutDays >= DEADLINE_MIN_LOCKOUT_DAYS)) return false;
    try {
      const history = await readHistory(db, input.userId);
      // A history too long to read whole is not known to be free of App Store or legacy Play rows.
      if (!history.complete) return false;
      return deadlineDecision({
        platform: input.platform,
        keyOn: true,
        lockoutDays: input.flags.trialComebackLockoutDays,
        manualChecks: input.flags.manualChecks,
        events: history.events,
      }).allowed;
    } catch (error: unknown) {
      console.error('[conversion/offers] deadline decision could not be made; no deadline is shown:', errorMessage(error));
      return false;
    }
  }

  /**
   * ready to open, once. A failed stamp is a 5xx and no `opened` event row is written. When
   * another device stamped it first, the stamps it made are returned.
   */
  private static async stampOpen(
    db: Db,
    row: OfferRow,
    input: { now: Date; surface: OfferSurface | null; deadlineCopy: boolean; platform: OfferPlatform | null; appVersion: string | null }
  ): Promise<OfferRow> {
    const { data, error } = await db
      .from('conversion_offers')
      .update(openPatch(row, { now: input.now, surface: input.surface, platform: input.platform, deadlineCopy: input.deadlineCopy }))
      .eq('id', row.id)
      .eq('user_id', row.user_id)
      .eq('status', 'ready')
      .select(OFFER_COLUMNS);
    if (error) throw dbFailure('open stamp', error);
    const stamped = ((data ?? []) as unknown as OfferRow[])[0];
    if (stamped) {
      const { error: eventError } = await db.from('conversion_offer_events').insert({
        offer_id: stamped.id,
        user_id: stamped.user_id,
        event: 'opened',
        platform: input.platform,
        app_version: input.appVersion,
        surface: input.surface,
      });
      // The window and the opening platform are stamped on the offer; the event row is a record of it.
      if (eventError) console.warn('[conversion/offers] opened event could not be recorded:', errorMessage(eventError));
      return stamped;
    }
    const current = await readOwnOffer(db, row.user_id, row.id);
    if (!current) throw new OfferError('OFFER_NOT_FOUND');
    if (current.status !== 'open' || effectiveStatus(current, input.now) !== 'open') throw new OfferError('OFFER_EXPIRED', `status ${current.status}`);
    return current;
  }

  private static async dtoFor(
    db: Db,
    row: OfferRow,
    input: { userId: string; flags: ResolvedConversionFlags; ctx: OfferRequestContext; now: Date; pricing: ServablePricing }
  ): Promise<ComebackOfferDto> {
    const platform = input.ctx.platform;
    const [deadlineCopy, holdEvents] = await Promise.all([
      this.deadlineFor(db, row, { userId: input.userId, flags: input.flags, platform }),
      platform ? readHoldEvents(db, row.id, platform, input.now) : Promise.resolve<HoldEventRow[]>([]),
    ]);
    return toOfferDto(row, {
      offeringId: input.pricing.offeringId,
      compareOfferingId: input.pricing.compareOfferingId,
      deadlineCopy,
      autoPresent: input.flags.trialComebackAutoPresent,
      platformHold: platformOnHold(holdEvents, platform, input.now),
    });
  }
}

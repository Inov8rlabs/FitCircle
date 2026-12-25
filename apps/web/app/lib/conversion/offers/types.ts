/**
 * Comeback offer: stored rows, the wire contract and the vocabulary of the four offers endpoints
 * (docs/CONVERSION_SPRINT_SPEC.md §4.2, §4.3, §9.1).
 *
 * Tables (migration 153): conversion_offers, conversion_offer_events. Every value below that is
 * written to a column with a CHECK is one of that CHECK's values; schema-keys.test.ts parses the
 * migration SQL and pins both the column names and these lists.
 *
 * An offer carries no price, no percent and no trial length: those come from the live store
 * products (the two RevenueCat offerings the offer names) or, on the web, from the live Stripe
 * Prices. Nothing in this folder names a store product.
 */
import { COMEBACK_OFFER_KIND } from '@/lib/conversion/comeback-state';

export { COMEBACK_OFFER_KIND };

export type OfferPlatform = 'ios' | 'android' | 'web';
export const OFFER_PLATFORMS = ['ios', 'android', 'web'] as const satisfies readonly OfferPlatform[];

export type OfferStatus = 'ready' | 'open' | 'redeemed' | 'expired' | 'void';
export const OFFER_STATUSES = ['ready', 'open', 'redeemed', 'expired', 'void'] as const satisfies readonly OfferStatus[];
/** Statuses an offer can still leave. Everything else is final. */
export const LIVE_OFFER_STATUSES = ['ready', 'open'] as const satisfies readonly OfferStatus[];

export type OfferVariant = 'saved_plan' | 'trial_activity' | 'generic';
export const OFFER_VARIANTS = ['saved_plan', 'trial_activity', 'generic'] as const satisfies readonly OfferVariant[];

export type OfferCreatedVia = 'cron' | 'fetch' | 'admin';
export const OFFER_CREATED_VIA = ['cron', 'fetch', 'admin'] as const satisfies readonly OfferCreatedVia[];

export type OfferRedeemedMatch = 'offering' | 'claim_only' | 'web_session';
export const OFFER_REDEEMED_MATCHES = ['offering', 'claim_only', 'web_session'] as const satisfies readonly OfferRedeemedMatch[];

/** Where the person met the offer (`open` and `events` bodies). The last two are web surfaces. */
export const OFFER_SURFACES = ['card', 'push', 'auto', 'workouts', 'upgrade_page', 'dashboard_banner'] as const;
export type OfferSurface = (typeof OFFER_SURFACES)[number];

/** conversion_offer_events.event. `opened` and `claimed` are written by the service only. */
export type OfferEventName = 'opened' | 'viewed' | 'claimed' | 'dismissed' | 'unavailable';
export const OFFER_EVENT_NAMES = ['opened', 'viewed', 'claimed', 'dismissed', 'unavailable'] as const satisfies readonly OfferEventName[];
/** What a client may post to `POST /api/mobile/offers/{id}/events`. */
export const CLIENT_OFFER_EVENTS = ['viewed', 'dismissed', 'unavailable'] as const;
export type ClientOfferEvent = (typeof CLIENT_OFFER_EVENTS)[number];

/**
 * Why a device could not show the offer. The first three are definitive: the store on that
 * platform cannot sell the offer truthfully, so the platform is put on hold for 24 hours. The last
 * three are transient and change nothing.
 */
export const DEFINITIVE_UNAVAILABLE_REASONS = ['offering_missing', 'not_cheaper', 'currency_mismatch'] as const;
export const TRANSIENT_UNAVAILABLE_REASONS = ['store_unavailable', 'offline', 'purchases_not_allowed'] as const;
export const UNAVAILABLE_REASONS = [...DEFINITIVE_UNAVAILABLE_REASONS, ...TRANSIENT_UNAVAILABLE_REASONS] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/** conversion_offers.void_reason values this service writes. */
export const VOID_PURCHASED_OTHER = 'purchased_other';
/** An admin issued a new test offer; the earlier live one is closed first. */
export const VOID_ADMIN_REISSUED = 'admin_reissued';

/** `facts`: counts and plan labels only, frozen when the row is created (§9.1). */
export interface OfferFacts {
  planName?: string;
  weekNumber?: number;
  nextDayName?: string;
  mealsLogged?: number;
  workoutsCompleted?: number;
}

/** A conversion_offers row (every column of migration 153). */
export interface OfferRow {
  id: string;
  user_id: string;
  kind: string;
  anchor_at: string;
  variant: string;
  status: string;
  created_via: string;
  open_by: string;
  window_hours: number;
  opened_at: string | null;
  opened_surface: string | null;
  /** The platform whose first view stamped the window; the deadline sentence stays true there (§4.6). */
  opened_platform: string | null;
  deadline_shown_at: string | null;
  expires_at: string | null;
  claimed_at: string | null;
  claimed_platform: string | null;
  redeemed_at: string | null;
  redeemed_event_id: string | null;
  redeemed_match: string | null;
  lockout_until: string | null;
  void_reason: string | null;
  push_sent_at: string | null;
  facts: OfferFacts | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Columns read for a conversion_offers row. */
export const OFFER_COLUMNS =
  'id, user_id, kind, anchor_at, variant, status, created_via, open_by, window_hours, opened_at, opened_surface, opened_platform, deadline_shown_at, expires_at, claimed_at, claimed_platform, redeemed_at, redeemed_event_id, redeemed_match, lockout_until, void_reason, push_sent_at, facts, created_at, updated_at';

/** A subscription_events row as far as the offer rules read it. */
export interface StoredSubscriptionEvent {
  id: string;
  type: string | null;
  store: string | null;
  environment?: string | null;
  event_timestamp: string | null;
  raw: Record<string, unknown> | null;
}

/** What the offer may show above the price card. Absent for `generic`. */
export type OfferHero =
  | { kind: 'saved_plan'; planName: string; weekNumber: number; nextDayName?: string }
  /** Counts inside the trial dates. A zero count is omitted; at least one is present. */
  | { kind: 'trial_activity'; mealsLogged?: number; workoutsCompleted?: number };

/** One served offer (§4.3). Only `ready` and `open` offers inside their window are ever served. */
export interface ComebackOfferDto {
  id: string;
  kind: typeof COMEBACK_OFFER_KIND;
  status: 'ready' | 'open';
  variant: OfferVariant;
  /** RevenueCat offering that sells the offer price. Opaque to clients; ignored on the web. */
  offeringId: string;
  /** RevenueCat offering whose annual plan the offer is compared against. Always present. */
  compareOfferingId: string;
  windowHours: number;
  openBy: string;
  openedAt: string | null;
  expiresAt: string | null;
  /** The "available until" sentence may be shown to this person on this platform (§4.6). */
  deadlineCopy: boolean;
  /** True only while `ready` and `trial_comeback_auto_present` is on. */
  autoPresent: boolean;
  /** Present (true) when this platform reported a definitive "unavailable" in the last 24 hours. */
  platformHold?: true;
  hero?: OfferHero;
}

export interface OffersListDto {
  serverNow: string;
  offers: ComebackOfferDto[];
}

export type OpenedOfferDto = ComebackOfferDto & { serverNow: string };

export interface ClaimedOfferDto {
  ok: true;
  expiresAt: string | null;
  serverNow: string;
}

/** What the request says about the caller. The cron passes the ended trial's store platform (§4.1). */
export interface OfferRequestContext {
  platform: OfferPlatform | null;
  appVersion: string | null;
  country: string | null;
  /** Test seam and cron clock; defaults to the current time. */
  now?: Date;
}

export type OfferErrorCode = 'OFFER_NOT_FOUND' | 'OFFER_EXPIRED' | 'ALREADY_PRO' | 'OFFER_UNAVAILABLE';

const OFFER_ERRORS: Record<OfferErrorCode, { status: 404 | 410 | 409 | 403; message: string }> = {
  OFFER_NOT_FOUND: { status: 404, message: 'Offer not found.' },
  OFFER_EXPIRED: { status: 410, message: 'This offer has ended.' },
  ALREADY_PRO: { status: 409, message: 'You already have Pro.' },
  OFFER_UNAVAILABLE: { status: 403, message: 'This offer is not available.' },
};

/** A refusal of open, claim or events (§4.3). Anything else a route catches is a 5xx. */
export class OfferError extends Error {
  readonly status: 404 | 410 | 409 | 403;

  constructor(
    public readonly code: OfferErrorCode,
    /** Why, for logs and tests. Never sent to the client. */
    public readonly detail: string | null = null
  ) {
    super(OFFER_ERRORS[code].message);
    this.name = 'OfferError';
    this.status = OFFER_ERRORS[code].status;
  }
}

/** Why no offer row is created for a person (§4.1). */
export type IneligibleReason =
  | 'master_off'
  | 'comeback_off'
  | 'no_profile'
  | 'no_trial'
  | 'trial_running'
  | 'outside_open_days'
  | 'trial_converted'
  | 'purchased_since'
  /** The trial ended on a failed payment the store may still be retrying. */
  | 'billing_retry'
  | 'pro_now'
  | 'offer_exists'
  | 'test_account'
  | 'discount_off'
  | 'no_tiered_primary'
  | 'web_offer_unavailable'
  | 'unknown_trial_price'
  | 'offers_unavailable';

export type OfferEligibility =
  | {
      eligible: true;
      /** The ended trial this offer belongs to (profiles.trial_ends_at, ISO). */
      anchorAt: string;
      openBy: string;
      windowHours: number;
      variant: OfferVariant;
      facts: OfferFacts;
    }
  | { eligible: false; reason: IneligibleReason };

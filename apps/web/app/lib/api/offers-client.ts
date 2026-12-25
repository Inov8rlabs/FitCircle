/**
 * Web client for the comeback offer endpoints (docs/CONVERSION_SPRINT_SPEC.md §4.3, §4.8).
 *
 *   GET  /api/mobile/offers[?peek=1]
 *   POST /api/mobile/offers/{id}/open     { surface }
 *   POST /api/mobile/offers/{id}/claim    { platform: 'web' }
 *   POST /api/mobile/offers/{id}/events   { event, surface?, reason? }
 *
 * Auth is the web session cookie (requireMobileAuth accepts it). Every call carries the headers of
 * lib/api/web-client-headers.ts: `conversion@1` with `X-App-Platform: web` is what makes the web
 * offer-capable on the server (§3.1); the web never sends `paywall_exit_save@1`.
 *
 * Nothing here throws. Every call answers with an `OfferResult`: the server's refusals (404, 410,
 * 409, 403) and a missing answer are values the caller can switch on, not exceptions.
 *
 * The offer carries no amount. Prices, the percent and trial wording on the web come from
 * GET /api/billing/offer (`useWebOffer`) only. `offeringId` and `compareOfferingId` are RevenueCat
 * ids for the apps and are not read here.
 */
import { webClientHeaders } from './web-client-headers';

// --- wire vocabulary (spec §4.3) ---------------------------------------------

export type ComebackOfferSurface = 'card' | 'push' | 'auto' | 'workouts' | 'upgrade_page' | 'dashboard_banner';
export type ComebackOfferEventName = 'viewed' | 'dismissed' | 'unavailable';
export type ComebackOfferUnavailableReason =
  | 'offering_missing'
  | 'not_cheaper'
  | 'currency_mismatch'
  | 'store_unavailable'
  | 'offline'
  | 'purchases_not_allowed';
export type ComebackOfferVariant = 'saved_plan' | 'trial_activity' | 'generic';
export type ComebackOfferStatus = 'ready' | 'open';

/** What the offer may show above the price card. Absent for the generic variant. */
export type ComebackOfferHero =
  | { kind: 'saved_plan'; planName: string; weekNumber: number; nextDayName: string | null }
  /** Counts inside the trial dates. A count the server left out (zero) is null; at least one is set. */
  | { kind: 'trial_activity'; mealsLogged: number | null; workoutsCompleted: number | null };

/** One served offer. The server serves only `ready` and `open` offers that are inside their window. */
export interface ComebackOffer {
  id: string;
  kind: 'trial_comeback';
  status: ComebackOfferStatus;
  variant: ComebackOfferVariant;
  /** Null for `generic`, and for an offer whose hero could not be read (it is then `generic`). */
  hero: ComebackOfferHero | null;
  windowHours: number | null;
  /** ISO time until which a `ready` offer can first be opened. */
  openBy: string | null;
  /** ISO time of the first view; null while `ready`. */
  openedAt: string | null;
  /** ISO end of the window; null until the offer was opened. Never extended. */
  expiresAt: string | null;
  /** The server allows the "available until" sentence for this person on this platform (§4.6). */
  deadlineCopy: boolean;
  /** For the apps' one automatic presentation; the web does not auto-present. */
  autoPresent: boolean;
  /** This platform reported a definitive "unavailable" in the last 24 hours. */
  platformHold: boolean;
}

export interface OffersList {
  serverNow: string;
  offers: ComebackOffer[];
}

export interface OpenedOffer {
  offer: ComebackOffer;
  serverNow: string;
}

export interface ClaimedOffer {
  expiresAt: string | null;
  serverNow: string | null;
}

/** The body of POST /events. `reason` goes with `unavailable` only. */
export type ComebackOfferEventInput =
  | { event: 'viewed' | 'dismissed'; surface?: ComebackOfferSurface }
  | { event: 'unavailable'; reason: ComebackOfferUnavailableReason; surface?: ComebackOfferSurface };

/**
 * Why a call did not succeed.
 *  - `not_found`   404 OFFER_NOT_FOUND: unknown id, another person's offer, or no capability.
 *  - `expired`     410 OFFER_EXPIRED: past its window. Show "This offer has ended".
 *  - `already_pro` 409 ALREADY_PRO.
 *  - `unavailable` 403 OFFER_UNAVAILABLE: a server switch is off for this offer.
 *  - `network`     no answer (offline, dropped connection, or the time limit of the call).
 *  - `error`       any other answer (5xx, 401, a body that is not the contract).
 */
export type OfferFailureReason = 'not_found' | 'expired' | 'already_pro' | 'unavailable' | 'network' | 'error';

export type OfferResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: OfferFailureReason; status: number; code: string | null };

/** How long a call waits for its answer before it reports `network`. */
export const OFFERS_TIMEOUT_MS = 8000;
/** The claim is made right before the checkout redirect and has the short limit of spec §4.5. */
export const OFFER_CLAIM_TIMEOUT_MS = 3000;

interface CallOptions {
  timeoutMs?: number;
}

// --- parsing -------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isoOrNull(v: unknown): string | null {
  return typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null;
}

function textOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t : null;
}

function positiveIntOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
}

function parseHero(variant: unknown, raw: unknown): ComebackOfferHero | null {
  if (!isRecord(raw)) return null;
  if (variant === 'saved_plan') {
    const planName = textOrNull(raw.planName);
    const weekNumber = positiveIntOrNull(raw.weekNumber);
    if (!planName || !weekNumber) return null;
    return { kind: 'saved_plan', planName, weekNumber, nextDayName: textOrNull(raw.nextDayName) };
  }
  if (variant === 'trial_activity') {
    const mealsLogged = positiveIntOrNull(raw.mealsLogged);
    const workoutsCompleted = positiveIntOrNull(raw.workoutsCompleted);
    if (mealsLogged === null && workoutsCompleted === null) return null;
    return { kind: 'trial_activity', mealsLogged, workoutsCompleted };
  }
  return null;
}

/**
 * One offer from the wire, or null when it is not an offer this client can show: another kind, a
 * status other than `ready` / `open`, or an `open` offer without its end time. An unknown variant,
 * or a hero that does not carry what its variant needs, is served as `generic` (no hero): the
 * generic wording is true for every offer, and nothing is filled in on the client.
 */
export function parseComebackOffer(raw: unknown): ComebackOffer | null {
  if (!isRecord(raw)) return null;
  const id = textOrNull(raw.id);
  if (!id || raw.kind !== 'trial_comeback') return null;
  if (raw.status !== 'ready' && raw.status !== 'open') return null;
  const expiresAt = isoOrNull(raw.expiresAt);
  if (raw.status === 'open' && !expiresAt) return null;
  const hero = parseHero(raw.variant, raw.hero);
  return {
    id,
    kind: 'trial_comeback',
    status: raw.status,
    variant: hero ? hero.kind : 'generic',
    hero,
    windowHours: typeof raw.windowHours === 'number' && Number.isFinite(raw.windowHours) && raw.windowHours > 0 ? raw.windowHours : null,
    openBy: isoOrNull(raw.openBy),
    openedAt: isoOrNull(raw.openedAt),
    expiresAt,
    deadlineCopy: raw.deadlineCopy === true,
    autoPresent: raw.autoPresent === true,
    platformHold: raw.platformHold === true,
  };
}

/**
 * The date the deadline sentence may name, or null. Honesty rule §1.2: the sentence is shown only
 * when the server returned `deadlineCopy: true` AND an `expiresAt` for that offer.
 */
export function comebackOfferDeadline(offer: ComebackOffer | null | undefined): Date | null {
  if (!offer || !offer.deadlineCopy || !offer.expiresAt) return null;
  return new Date(offer.expiresAt);
}

/**
 * True when the offer's window has closed at `serverNowMs` (server time, never the device clock
 * alone): an `open` offer past `expiresAt`, or a `ready` one past `openBy`.
 */
export function comebackOfferEnded(offer: ComebackOffer, serverNowMs: number): boolean {
  const end = offer.status === 'open' ? offer.expiresAt : offer.openBy;
  return end !== null && Date.parse(end) <= serverNowMs;
}

// --- transport -----------------------------------------------------------------

const CODE_REASONS: Record<string, OfferFailureReason> = {
  OFFER_NOT_FOUND: 'not_found',
  OFFER_EXPIRED: 'expired',
  ALREADY_PRO: 'already_pro',
  OFFER_UNAVAILABLE: 'unavailable',
};

const STATUS_REASONS: Record<number, OfferFailureReason> = {
  404: 'not_found',
  410: 'expired',
  409: 'already_pro',
  403: 'unavailable',
};

/** `status` 0 = no answer. A known `error.code` decides; otherwise the HTTP status does. */
function failure(status: number, code: string | null): { ok: false; reason: OfferFailureReason; status: number; code: string | null } {
  if (status === 0) return { ok: false, reason: 'network', status, code };
  const reason = (code ? CODE_REASONS[code] : undefined) ?? STATUS_REASONS[status] ?? 'error';
  return { ok: false, reason, status, code };
}

/** One request. Resolves with the envelope's `data` (null for 204), or a typed failure. Never rejects. */
async function request(
  path: string,
  init: { method: 'GET' | 'POST'; body?: Record<string, unknown> },
  opts: CallOptions
): Promise<OfferResult<unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? OFFERS_TIMEOUT_MS);
  try {
    const res = await fetch(path, {
      method: init.method,
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
      headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...webClientHeaders() },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
    if (res.status === 204) return { ok: true, data: null };
    const json: unknown = await res.json().catch(() => null);
    const envelope = isRecord(json) ? json : {};
    if (!res.ok || envelope.success === false) {
      const error = isRecord(envelope.error) ? envelope.error : {};
      return failure(res.status, typeof error.code === 'string' ? error.code : null);
    }
    return { ok: true, data: 'data' in envelope ? envelope.data : json };
  } catch {
    // Offline, a dropped connection, or our own time limit.
    return failure(0, null);
  } finally {
    clearTimeout(timer);
  }
}

const MALFORMED = { ok: false, reason: 'error', status: 200, code: null } as const;

const offerPath = (id: string, action: 'open' | 'claim' | 'events') => `/api/mobile/offers/${encodeURIComponent(id)}/${action}`;

export const offersClient = {
  /**
   * The person's live offers (at most one in version 1). Without `peek` the server creates the
   * offer row for an eligible person who has none; `peek` never writes.
   */
  async list(opts: CallOptions & { peek?: boolean } = {}): Promise<OfferResult<OffersList>> {
    const res = await request(`/api/mobile/offers${opts.peek ? '?peek=1' : ''}`, { method: 'GET' }, opts);
    if (!res.ok) return res;
    const data = res.data;
    const serverNow = isRecord(data) ? isoOrNull(data.serverNow) : null;
    if (!isRecord(data) || !serverNow || !Array.isArray(data.offers)) return MALFORMED;
    const offers = data.offers.map(parseComebackOffer).filter((o): o is ComebackOffer => o !== null);
    return { ok: true, data: { serverNow, offers } };
  },

  /** Stamps the window on the first view (`ready` to `open`); otherwise answers with the existing stamps. */
  async open(id: string, surface: ComebackOfferSurface, opts: CallOptions = {}): Promise<OfferResult<OpenedOffer>> {
    const res = await request(offerPath(id, 'open'), { method: 'POST', body: { surface } }, opts);
    if (!res.ok) return res;
    const data = res.data;
    if (!isRecord(data)) return MALFORMED;
    const serverNow = isoOrNull(data.serverNow);
    // "The offer object plus serverNow": read the offer beside serverNow, or under `offer`.
    const offer = parseComebackOffer(isRecord(data.offer) ? data.offer : data);
    if (!serverNow || !offer) return MALFORMED;
    return { ok: true, data: { offer, serverNow } };
  },

  /** Called right before the Stripe redirect. The web always claims as platform `web`. */
  async claim(id: string, opts: CallOptions = {}): Promise<OfferResult<ClaimedOffer>> {
    const res = await request(
      offerPath(id, 'claim'),
      { method: 'POST', body: { platform: 'web' } },
      { timeoutMs: opts.timeoutMs ?? OFFER_CLAIM_TIMEOUT_MS }
    );
    if (!res.ok) return res;
    const data = res.data;
    if (!isRecord(data) || data.ok !== true) return MALFORMED;
    return { ok: true, data: { expiresAt: isoOrNull(data.expiresAt), serverNow: isoOrNull(data.serverNow) } };
  },

  /** Appends one event row (204). */
  async event(id: string, input: ComebackOfferEventInput, opts: CallOptions = {}): Promise<OfferResult<null>> {
    const body: Record<string, unknown> = {
      event: input.event,
      ...(input.surface ? { surface: input.surface } : {}),
      ...(input.event === 'unavailable' ? { reason: input.reason } : {}),
    };
    const res = await request(offerPath(id, 'events'), { method: 'POST', body }, opts);
    return res.ok ? { ok: true, data: null } : res;
  },
};

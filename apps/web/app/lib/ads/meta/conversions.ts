/**
 * Server-side subscription conversions → Meta Conversions API (CAPI) for App Events.
 * Pure: no I/O, no clock reads (callers pass `nowMs`). The I/O is in
 * services/meta-conversion-service.ts; the device report is stored by
 * services/attribution-service.ts.
 *
 * Meta's documented rules this file encodes (developers.facebook.com, read 2026-12-21):
 *  - "Conversions API for App Events": `action_source` must be `app`;
 *    `app_data.advertiser_tracking_enabled` and `app_data.extinfo` are required
 *    (extinfo[0] = `i2` / `a2` and extinfo[4] = OS version are required, the other slots may
 *    be empty strings); `user_data.anon_id` is the SDK install id and is never hashed.
 *  - "Server Event Parameters": `event_time` may be at most 7 days old, otherwise the whole
 *    request is rejected. `event_id` + `event_name` are the deduplication key between the
 *    SDK and the Conversions API, and only for copies received within 48 hours.
 *  - "Advertiser Tracking Enabled": `advertiser_tracking_enabled` is the device's ad
 *    tracking permission (iOS ATT); `application_tracking_enabled` is the person's in-app
 *    choice. Both come from what the device last reported, never from a constant.
 *
 * Privacy contract:
 *  - Only `StartTrial` and `Subscribe`, with currency, value, product id and event id.
 *    No health, food, weight or water data, no email / phone / name / IP address.
 *  - Sent only while the person's device says Meta tracking is allowed (both flags
 *    `enabled`, reported within META_TRACKING_SIGNAL_TTL_MS). No report, an unanswered
 *    prompt or a stale report sends nothing; a refusal ends every unsent conversion.
 *  - UK users, test / admin accounts and people who opted out of data sharing
 *    (privacy_settings.do_not_sell) are never sent.
 *
 * No double counting with the Meta SDK on the device:
 *  - `trial_conversion` (the first paid charge after a trial) is never logged by any app
 *    build: the server is its only source.
 *  - `trial_start` and `paid_start` are also logged by the apps. The server sends them only
 *    when META_CAPI_DEDUP_EVENTS_ENABLED=true AND the purchasing build attaches the same
 *    `event_id` (store transaction id) to its own event (X-Client-Features
 *    `meta_event_id@1`, declared before the purchase) AND the purchase is still inside
 *    Meta's 48 h deduplication window. Otherwise the device is the only source.
 *  - One-time purchases are never sent from the server: the SDK logs them as
 *    `fb_mobile_purchase`, and Meta's docs do not say that name deduplicates against the
 *    Conversions API's `Purchase`.
 */
import { classifyEvent, eventTime, isProduction, type RevenueEvent } from '../metrics';
import { classifyTestUser } from '../test-users';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Graph API version used when META_CAPI_GRAPH_VERSION is not set. */
export const META_CAPI_DEFAULT_GRAPH_VERSION = 'v23.0';
/** Bundle id (iOS) and application id (Android): extinfo[1]. */
export const META_APP_PACKAGE = 'com.inov8rlabs.apps.fitcircle';
/**
 * X-Client-Features capability: this build attaches `event_id` = the store transaction id
 * to its on-device `StartTrial` and `Subscribe` events, and logs a paid subscription as
 * `Subscribe` (not `fb_mobile_purchase`).
 */
export const META_EVENT_ID_FEATURE = 'meta_event_id@1';

export const META_EVENT = {
  startTrial: 'StartTrial',
  subscribe: 'Subscribe',
} as const;

export type MetaEventName = (typeof META_EVENT)[keyof typeof META_EVENT];

/** Meta rejects an event_time more than 7 days old (and the whole request with it). Stop 30 min short. */
export const META_MAX_EVENT_AGE_MS = 7 * DAY_MS - 30 * 60_000;
/** Meta deduplicates a repeated (event_id, event_name) only within 48 h of the first copy. Stop 1 h short. */
export const META_DEDUP_WINDOW_MS = 47 * HOUR_MS;
/** An event stamped further ahead than this is bad data, not clock skew. */
export const META_FUTURE_TOLERANCE_MS = 5 * 60_000;
/** A device report older than this no longer proves consent (the apps re-report at least weekly). */
export const META_TRACKING_SIGNAL_TTL_MS = 30 * DAY_MS;
/** How long one attempt owns a row. A `sending` row past this is a crashed attempt. */
export const META_LEASE_MS = 2 * 60_000;
/** Requests to Meta per conversion, at most. */
export const META_MAX_ATTEMPTS = 8;
/** Wait after the n-th failed request (n = 1 … 7). 22 h 21 min in total, inside the 47 h window. */
export const META_RETRY_BACKOFF_MS: readonly number[] = [1, 5, 15, 60, 180, 360, 720].map((m) => m * 60_000);
/** How often a conversion that waits for the device's report is looked at again by the cron. */
export const META_WAIT_RECHECK_MS = 6 * HOUR_MS;
/** How long to leave a conversion alone after Meta refused our credentials. */
export const META_CONFIG_ERROR_RECHECK_MS = HOUR_MS;
/** One request to Meta may take this long. */
export const META_REQUEST_TIMEOUT_MS = 8_000;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface MetaCapiConfig {
  datasetId: string;
  accessToken: string;
  graphVersion: string;
  testEventCode?: string;
  /**
   * Also send the events the apps log themselves (`trial_start`, `paid_start`), relying on
   * Meta's event_id deduplication. Off unless META_CAPI_DEDUP_EVENTS_ENABLED=true.
   */
  dedupEvents: boolean;
}

export type MetaConfigState =
  | { enabled: true; config: MetaCapiConfig }
  | { enabled: false; reason: 'disabled' | 'not_configured' };

/**
 * META_CAPI_ENABLED is the kill switch: anything but the exact string `true` sends nothing,
 * whatever else is set. Enabled also needs META_DATASET_ID (the dataset linked to the app in
 * Events Manager; the app id is NOT a dataset id) and META_CAPI_ACCESS_TOKEN.
 */
export function metaCapiConfig(env: Record<string, string | undefined> = process.env): MetaConfigState {
  if (env.META_CAPI_ENABLED !== 'true') return { enabled: false, reason: 'disabled' };
  const datasetId = (env.META_DATASET_ID ?? '').trim();
  const accessToken = (env.META_CAPI_ACCESS_TOKEN ?? '').trim();
  if (!/^\d{5,32}$/.test(datasetId) || !accessToken) return { enabled: false, reason: 'not_configured' };
  const version = (env.META_CAPI_GRAPH_VERSION ?? '').trim();
  const testEventCode = (env.META_CAPI_TEST_EVENT_CODE ?? '').trim() || undefined;
  return {
    enabled: true,
    config: {
      datasetId,
      accessToken,
      graphVersion: /^v\d{1,3}\.\d{1,2}$/.test(version) ? version : META_CAPI_DEFAULT_GRAPH_VERSION,
      ...(testEventCode ? { testEventCode } : {}),
      dedupEvents: env.META_CAPI_DEDUP_EVENTS_ENABLED === 'true',
    },
  };
}

/** The events edge, WITHOUT the access token (the service adds it; never log the full URL). */
export function metaCapiUrl(config: Pick<MetaCapiConfig, 'datasetId' | 'graphVersion'>): string {
  return `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.datasetId)}/events`;
}

// ---------------------------------------------------------------------------
// RevenueCat event → conversion
// ---------------------------------------------------------------------------

export type MetaNoConversionReason =
  | 'sandbox'
  | 'stripe_native'
  | 'family_share'
  | 'promotional'
  | 'unsupported_store'
  | 'not_a_conversion'
  | 'zero_value'
  /** A one-time purchase: logged by the app only (see the file header). */
  | 'device_only'
  /** An event the app also logs, without a store transaction id to deduplicate on. */
  | 'no_transaction_id';

export type MetaConversionKind =
  /** INITIAL_PURCHASE in a free trial → StartTrial, value 0. The apps log it too. */
  | 'trial_start'
  /** Paid INITIAL_PURCHASE (no trial) → Subscribe. The apps log it too. */
  | 'paid_start'
  /** RENEWAL with is_trial_conversion: the first charge after a trial → Subscribe. Server only. */
  | 'trial_conversion';

export interface MetaConversion {
  name: MetaEventName;
  kind: MetaConversionKind;
  /** The app logs this event on the device as well, so it is sent only under the dedup rules. */
  deviceAlsoLogs: boolean;
  /** When RevenueCat says it happened (ms), null when unknown. */
  atMs: number | null;
  value: number;
  currency: string;
  /** Meta `event_id`: the store transaction id (what the app attaches to its own event). */
  eventId: string;
  productId: string | null;
  platform: 'ios' | 'android';
}

export type MetaMapping = { send: true; conversion: MetaConversion } | { send: false; reason: MetaNoConversionReason };

const CURRENCY_RE = /^[A-Z]{3}$/;
const round2 = (n: number) => Math.round(n * 100) / 100;
const none = (reason: MetaNoConversionReason): MetaMapping => ({ send: false, reason });

/** Only the two app stores are app conversions (`action_source: app`). */
function platformOfStore(store: string): 'ios' | 'android' | null {
  const s = store.toLowerCase();
  if (s === 'app_store') return 'ios';
  if (s === 'play_store') return 'android';
  return null;
}

/** RevenueCat types that can map to a conversion (what the sweep reads). */
export const META_CONVERSION_RC_TYPES = ['INITIAL_PURCHASE', 'RENEWAL'] as const;

/** RevenueCat event (subscription_events row) → the Meta conversion, or why there is none. */
export function mapRevenueCatToMeta(e: RevenueEvent): MetaMapping {
  if (!isProduction(e)) return none('sandbox');
  const c = classifyEvent(e);
  if (c.excluded === 'sandbox' || c.excluded === 'stripe_native' || c.excluded === 'family_share' || c.excluded === 'promotional') {
    return none(c.excluded);
  }

  const raw = e.raw ?? {};
  const platform = platformOfStore(String(e.store ?? raw.store ?? ''));
  if (!platform) return none('unsupported_store');
  const transactionId = raw.transaction_id === null || raw.transaction_id === undefined ? '' : String(raw.transaction_id).trim();
  const productId = raw.product_id ? String(raw.product_id).slice(0, 100) : null;
  const purchasedCurrency = String(raw.currency ?? '').toUpperCase();

  let name: MetaEventName;
  let kind: MetaConversionKind;
  let value = 0;
  let currency = 'USD';

  if (c.excluded === 'trial') {
    if (e.type !== 'INITIAL_PURCHASE') return none('not_a_conversion');
    name = META_EVENT.startTrial;
    kind = 'trial_start';
    // Nothing is charged: value 0 in the currency the person will pay in (what the app logs).
    if (CURRENCY_RE.test(purchasedCurrency)) currency = purchasedCurrency;
  } else if (c.kind === 'charge') {
    if (e.type === 'NON_RENEWING_PURCHASE') return none('device_only');
    if (e.type === 'RENEWAL') {
      // Later renewals are not sent: Meta optimises for new subscribers.
      if (raw.is_trial_conversion !== true) return none('not_a_conversion');
      kind = 'trial_conversion';
    } else if (e.type === 'INITIAL_PURCHASE') {
      kind = 'paid_start';
    } else {
      return none('not_a_conversion');
    }
    name = META_EVENT.subscribe;
    value = c.grossUsd > 0 ? round2(c.grossUsd) : 0;
    if (value === 0 && c.missingPrice) {
      const local = Number(raw.price_in_purchased_currency);
      if (Number.isFinite(local) && local > 0 && CURRENCY_RE.test(purchasedCurrency)) {
        value = round2(local);
        currency = purchasedCurrency;
      }
    }
    if (value <= 0) return none('zero_value');
  } else {
    return none('not_a_conversion');
  }

  const deviceAlsoLogs = kind !== 'trial_conversion';
  // The app can only attach the store transaction id, so without one there is nothing to deduplicate on.
  if (deviceAlsoLogs && !transactionId) return none('no_transaction_id');
  const eventId = (transactionId || `rc_${String(e.id ?? '')}`).slice(0, 200);
  if (!eventId || eventId === 'rc_') return none('no_transaction_id');

  return { send: true, conversion: { name, kind, deviceAlsoLogs, atMs: eventTime(e), value, currency, eventId, productId, platform } };
}

// ---------------------------------------------------------------------------
// The device's report (POST /api/mobile/attribution `metaTracking` + `fbAnonId`)
// ---------------------------------------------------------------------------

export const META_TRACKING_VALUES = ['enabled', 'disabled', 'undetermined'] as const;
export type MetaTrackingValue = (typeof META_TRACKING_VALUES)[number];

/** Same token shape as the other join ids (lib/ads/attribution.ts). */
const ANON_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const VERSION_RE = /^[A-Za-z0-9._ +()-]{1,32}$/;

export function validAnonId(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  return ANON_ID_RE.test(t) ? t : null;
}

const versionOrNull = (v: unknown): string | null => {
  const t = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  return VERSION_RE.test(t) ? t : null;
};

const trackingValue = (v: unknown): MetaTrackingValue | null =>
  typeof v === 'string' && (META_TRACKING_VALUES as readonly string[]).includes(v) ? (v as MetaTrackingValue) : null;

/** What one install said about Meta tracking, normalised. */
export interface MetaTrackingReport {
  platform: 'ios' | 'android';
  /** iOS: ATT. Android: the advertising id's "limit ad tracking" / deleted-id state. */
  advertiserTracking: MetaTrackingValue;
  /** The app-level decision: in-app opt-out, UK, GDPR region (Android), test account. */
  applicationTracking: MetaTrackingValue;
  /** The Meta SDK's anonymous install id. Kept only when both values are `enabled`. */
  fbAnonId: string | null;
  osVersion: string | null;
  appVersion: string | null;
  appBuild: string | null;
  /** The build declares META_EVENT_ID_FEATURE. */
  eventIds: boolean;
}

export interface MetaTrackingReportInput {
  platform: 'ios' | 'android';
  /** Body `metaTracking`, untouched. */
  metaTracking: unknown;
  /** Body `fbAnonId`, untouched. */
  fbAnonId: unknown;
  /** X-App-Version / X-App-Build / X-Client-Features. */
  appVersion?: string | null;
  appBuild?: string | null;
  clientFeatures?: string | null;
}

/**
 * The report, or null when the request carries no usable `metaTracking` (every build
 * before the field existed, or a malformed value). Null changes nothing: an anon id
 * without an explicit tracking state is NOT stored, because nothing would say when the
 * person later withdraws.
 */
export function parseMetaTrackingReport(input: MetaTrackingReportInput): MetaTrackingReport | null {
  const m = input.metaTracking;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const o = m as Record<string, unknown>;
  const advertiserTracking = trackingValue(o.advertiserTracking);
  const applicationTracking = trackingValue(o.applicationTracking);
  if (!advertiserTracking || !applicationTracking) return null;
  const features = (input.clientFeatures ?? '').split(',').map((f) => f.trim().toLowerCase());
  return {
    platform: input.platform,
    advertiserTracking,
    applicationTracking,
    fbAnonId: advertiserTracking === 'enabled' && applicationTracking === 'enabled' ? validAnonId(input.fbAnonId) : null,
    osVersion: versionOrNull(o.osVersion),
    appVersion: versionOrNull(input.appVersion),
    appBuild: versionOrNull(input.appBuild),
    eventIds: features.includes(META_EVENT_ID_FEATURE),
  };
}

/** The Meta columns of user_attribution (migration 152 + fb_anon_id from 151). */
export interface MetaTrackingState {
  fb_anon_id: string | null;
  meta_advertiser_tracking: MetaTrackingValue | null;
  meta_application_tracking: MetaTrackingValue | null;
  meta_install_platform: 'ios' | 'android' | null;
  meta_os_version: string | null;
  meta_app_version: string | null;
  meta_app_build: string | null;
  /** Since when this user's install declares META_EVENT_ID_FEATURE (null: it does not). */
  meta_event_ids_since: string | null;
  /** Last report that carried `metaTracking`. */
  meta_reported_at: string | null;
  /** End of the latest refusal: a conversion before it is never sent. */
  meta_consent_floor: string | null;
}

export const META_TRACKING_COLUMNS: ReadonlyArray<keyof MetaTrackingState> = [
  'fb_anon_id',
  'meta_advertiser_tracking',
  'meta_application_tracking',
  'meta_install_platform',
  'meta_os_version',
  'meta_app_version',
  'meta_app_build',
  'meta_event_ids_since',
  'meta_reported_at',
  'meta_consent_floor',
];

export type MetaConsent =
  /** Both flags `enabled`. */
  | 'allowed'
  /** Either flag `disabled`: the person (or the app's policy for them) said no. */
  | 'denied'
  /** Reported, but a prompt is unanswered or a region is not known yet. */
  | 'undetermined'
  /** Never reported. */
  | 'none';

export function metaConsent(t: Partial<MetaTrackingState> | null | undefined): MetaConsent {
  const a = t?.meta_advertiser_tracking ?? null;
  const b = t?.meta_application_tracking ?? null;
  if (!a && !b) return 'none';
  if (a === 'disabled' || b === 'disabled') return 'denied';
  return a === 'enabled' && b === 'enabled' ? 'allowed' : 'undetermined';
}

export interface MetaTrackingPlan {
  /** What to write to user_attribution (always the full Meta state: the latest report wins). */
  patch: MetaTrackingState;
  consent: Exclude<MetaConsent, 'none'>;
  previous: MetaConsent;
  /** The id the server holds changed (new install, new device) or was cleared. */
  anonIdChanged: boolean;
}

/**
 * The new Meta state after one report. The latest report replaces the previous one
 * entirely:
 *  - allowed → the reported anon id is stored (a reinstall or a new device replaces the old one);
 *  - denied or undetermined → the stored anon id is cleared;
 *  - leaving a refusal sets the consent floor, so nothing that happened before or during it
 *    is sent after the person allows tracking again.
 * `serverOptOut` (privacy_settings.do_not_sell) overrides the device: it counts as an in-app refusal.
 */
export function planMetaTrackingUpdate(
  existing: Partial<MetaTrackingState> | null | undefined,
  report: MetaTrackingReport,
  nowIso: string,
  opts: { serverOptOut?: boolean } = {}
): MetaTrackingPlan {
  const previous = metaConsent(existing);
  const applicationTracking: MetaTrackingValue = opts.serverOptOut ? 'disabled' : report.applicationTracking;
  const next = metaConsent({ meta_advertiser_tracking: report.advertiserTracking, meta_application_tracking: applicationTracking });
  // 'none' is impossible here: a report always carries both values.
  const consent = next === 'none' ? 'undetermined' : next;
  const fbAnonId = consent === 'allowed' ? report.fbAnonId : null;
  const samePlatform = (existing?.meta_install_platform ?? null) === report.platform;
  const eventIdsSince = report.eventIds ? ((samePlatform ? existing?.meta_event_ids_since : null) ?? nowIso) : null;
  const leavingRefusal = previous === 'denied' && consent !== 'denied';
  return {
    patch: {
      fb_anon_id: fbAnonId,
      meta_advertiser_tracking: report.advertiserTracking,
      meta_application_tracking: applicationTracking,
      meta_install_platform: report.platform,
      meta_os_version: report.osVersion,
      meta_app_version: report.appVersion,
      meta_app_build: report.appBuild,
      meta_event_ids_since: eventIdsSince,
      meta_reported_at: nowIso,
      meta_consent_floor: leavingRefusal ? nowIso : (existing?.meta_consent_floor ?? null),
    },
    consent,
    previous,
    anonIdChanged: (existing?.fb_anon_id ?? null) !== fbAnonId,
  };
}

// ---------------------------------------------------------------------------
// Send decision
// ---------------------------------------------------------------------------

/** Not sent now, may be sent later (the cron looks again; a new device report looks at once). */
export type MetaWaitReason =
  | 'no_tracking_signal'
  | 'tracking_undetermined'
  | 'no_fb_anon_id'
  | 'stale_tracking_signal'
  | 'platform_mismatch'
  | 'no_os_version';

/** Never sent. */
export type MetaSkipReason =
  | 'no_user'
  | 'test_user'
  | 'uk_excluded'
  | 'do_not_sell'
  | 'tracking_denied'
  | 'before_consent'
  | 'bad_event_time'
  | 'not_a_conversion'
  /** The app logs this event and the server may not also send it (dedup events off, or the build attaches no event id). */
  | 'device_reports'
  /** Another active device of this user still runs a build that logs the event without an event id. */
  | 'legacy_device';

export type MetaExpireReason = 'event_too_old' | 'dedup_window_passed';
/** `rejected`: Meta refused the event (set by the service, never by the decision). */
export type MetaFailReason = 'max_attempts' | 'unconfirmed_attempt' | 'rejected';
export type MetaDecisionFailReason = Exclude<MetaFailReason, 'rejected'>;

export const META_WAIT_REASONS: readonly MetaWaitReason[] = [
  'no_tracking_signal',
  'tracking_undetermined',
  'no_fb_anon_id',
  'stale_tracking_signal',
  'platform_mismatch',
  'no_os_version',
];

export interface MetaSendFacts {
  conversion: MetaConversion;
  /** The send row's event_at (fixed when the row was created). */
  eventAtMs: number;
  /** Requests already made for this row. */
  attempts: number;
  /** First request whose outcome Meta never confirmed (timeout, 5xx, crash), if any. */
  firstAttemptAtMs: number | null;
  user: { email: string | null; isAdmin: boolean | null; mockAttribution: boolean } | null;
  /** Every country known for the user (attribution row, store country of the event). */
  countries: Array<string | null | undefined>;
  /** privacy_settings.do_not_sell or a honoured Global Privacy Control signal. */
  doNotSell: boolean;
  tracking: Partial<MetaTrackingState> | null;
  /** An active device on the conversion's platform runs a build without META_EVENT_ID_FEATURE. */
  legacyDevice: boolean;
  dedupEvents: boolean;
  nowMs: number;
  env?: Record<string, string | undefined>;
}

export interface MetaSendInput {
  fbAnonId: string;
  platform: 'ios' | 'android';
  advertiserTrackingEnabled: boolean;
  applicationTrackingEnabled: boolean;
  osVersion: string;
  appVersion: string | null;
  appBuild: string | null;
  /** event_time in Unix seconds. */
  eventTimeSec: number;
}

export type MetaDecision =
  | { action: 'send'; input: MetaSendInput }
  | { action: 'wait'; reason: MetaWaitReason }
  | { action: 'skip'; reason: MetaSkipReason }
  | { action: 'expire'; reason: MetaExpireReason }
  | { action: 'fail'; reason: MetaDecisionFailReason };

const UK_COUNTRIES = new Set(['GB', 'GBR', 'UK']);
const parseMs = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

/**
 * What to do with one conversion right now. Order matters: limits that can never change
 * (age, attempts, who the user is, the dedup rules) come before consent, so a conversion
 * that can never be sent does not sit waiting for a device report.
 */
export function decideMetaSend(f: MetaSendFacts): MetaDecision {
  const { conversion: c, nowMs } = f;
  const age = nowMs - f.eventAtMs;
  if (!Number.isFinite(f.eventAtMs) || age < -META_FUTURE_TOLERANCE_MS) return { action: 'skip', reason: 'bad_event_time' };
  // Never sent late with a fresh timestamp: past Meta's limit it is simply not sent.
  if (age > META_MAX_EVENT_AGE_MS) return { action: 'expire', reason: 'event_too_old' };
  // A request Meta never confirmed may have been stored. Repeating it is only safe while Meta
  // still drops the repeat (same event_id + event_name, 48 h).
  if (f.firstAttemptAtMs !== null && nowMs - f.firstAttemptAtMs > META_DEDUP_WINDOW_MS) return { action: 'fail', reason: 'unconfirmed_attempt' };
  if (f.attempts >= META_MAX_ATTEMPTS) return { action: 'fail', reason: 'max_attempts' };

  if (!f.user) return { action: 'skip', reason: 'no_user' };
  if (classifyTestUser({ email: f.user.email, isAdmin: f.user.isAdmin, mockAttribution: f.user.mockAttribution }, f.env ?? process.env)) {
    return { action: 'skip', reason: 'test_user' };
  }
  if (f.countries.some((country) => UK_COUNTRIES.has(String(country ?? '').trim().toUpperCase()))) return { action: 'skip', reason: 'uk_excluded' };
  if (f.doNotSell) return { action: 'skip', reason: 'do_not_sell' };

  const t = f.tracking;
  if (c.deviceAlsoLogs) {
    if (!f.dedupEvents) return { action: 'skip', reason: 'device_reports' };
    // The purchasing build must have declared its event ids BEFORE the purchase: a build that
    // declares them only afterwards (an update) logged this purchase without one.
    const since = parseMs(t?.meta_event_ids_since);
    if (since === null || since > f.eventAtMs) return { action: 'skip', reason: 'device_reports' };
    // Another device of this user may have made the purchase on a build that attaches no event id.
    if (f.legacyDevice) return { action: 'skip', reason: 'legacy_device' };
    // The device's copy may already be at Meta; past the window ours would count again.
    if (age > META_DEDUP_WINDOW_MS) return { action: 'expire', reason: 'dedup_window_passed' };
  }

  const consent = metaConsent(t);
  if (consent === 'none') return { action: 'wait', reason: 'no_tracking_signal' };
  if (consent === 'denied') return { action: 'skip', reason: 'tracking_denied' };
  const floor = parseMs(t?.meta_consent_floor);
  if (floor !== null && f.eventAtMs < floor) return { action: 'skip', reason: 'before_consent' };
  if (consent === 'undetermined') return { action: 'wait', reason: 'tracking_undetermined' };

  const fbAnonId = validAnonId(t?.fb_anon_id);
  if (!fbAnonId) return { action: 'wait', reason: 'no_fb_anon_id' };
  const reportedAt = parseMs(t?.meta_reported_at);
  if (reportedAt === null || nowMs - reportedAt > META_TRACKING_SIGNAL_TTL_MS) return { action: 'wait', reason: 'stale_tracking_signal' };
  // The anon id belongs to one install; a purchase from the other store is not that install's.
  if (t?.meta_install_platform !== c.platform) return { action: 'wait', reason: 'platform_mismatch' };
  const osVersion = versionOrNull(t?.meta_os_version);
  if (!osVersion) return { action: 'wait', reason: 'no_os_version' };

  return {
    action: 'send',
    input: {
      fbAnonId,
      platform: c.platform,
      advertiserTrackingEnabled: t?.meta_advertiser_tracking === 'enabled',
      applicationTrackingEnabled: t?.meta_application_tracking === 'enabled',
      osVersion,
      appVersion: versionOrNull(t?.meta_app_version),
      appBuild: versionOrNull(t?.meta_app_build),
      eventTimeSec: Math.floor(Math.min(f.eventAtMs, nowMs) / 1000),
    },
  };
}

/** When to try again after the n-th failed request, or null when there are no attempts left. */
export function metaRetryDelayMs(attempts: number): number | null {
  if (attempts >= META_MAX_ATTEMPTS) return null;
  return META_RETRY_BACKOFF_MS[Math.min(Math.max(attempts, 1), META_RETRY_BACKOFF_MS.length) - 1];
}

// ---------------------------------------------------------------------------
// Request + response
// ---------------------------------------------------------------------------

export interface MetaCapiEvent {
  event_name: MetaEventName;
  /** Unix seconds. */
  event_time: number;
  event_id: string;
  action_source: 'app';
  user_data: { anon_id: string };
  app_data: {
    advertiser_tracking_enabled: 0 | 1;
    application_tracking_enabled: 0 | 1;
    /** 16 strings, in Meta's order. */
    extinfo: string[];
  };
  custom_data: {
    currency: string;
    value: number;
    content_type: 'product';
    content_ids?: string[];
  };
}

export interface MetaCapiPayload {
  data: MetaCapiEvent[];
  test_event_code?: string;
}

/** extinfo values are comma separated on Meta's side: no commas (versions are already limited to VERSION_RE). */
const extValue = (v: string | null | undefined) => (v ?? '').replace(/,/g, ' ').trim().slice(0, 64);

/**
 * Meta's 16-slot `extinfo`:
 * [version (i2 | a2), app package, short version, long version, OS version, device model,
 *  locale, timezone abbr, carrier, width, height, density, CPU cores, storage, free storage, timezone].
 * Version and OS version are required; what the server does not know stays an empty string.
 * Android's SDK puts the version code first and the version name second; iOS the other way round.
 */
export function metaExtInfo(input: Pick<MetaSendInput, 'platform' | 'osVersion' | 'appVersion' | 'appBuild'>): string[] {
  const [short, long] = input.platform === 'android' ? [input.appBuild, input.appVersion] : [input.appVersion, input.appBuild];
  return [
    input.platform === 'ios' ? 'i2' : 'a2',
    META_APP_PACKAGE,
    extValue(short),
    extValue(long),
    extValue(input.osVersion),
    '', '', '', '', '', '', '', '', '', '', '',
  ];
}

/** One event per request, so one conversion's failure never fails another. */
export function buildMetaCapiPayload(conversion: MetaConversion, input: MetaSendInput, testEventCode?: string): MetaCapiPayload {
  return {
    data: [
      {
        event_name: conversion.name,
        event_time: input.eventTimeSec,
        event_id: conversion.eventId,
        action_source: 'app',
        user_data: { anon_id: input.fbAnonId },
        app_data: {
          advertiser_tracking_enabled: input.advertiserTrackingEnabled ? 1 : 0,
          application_tracking_enabled: input.applicationTrackingEnabled ? 1 : 0,
          extinfo: metaExtInfo(input),
        },
        custom_data: {
          currency: conversion.currency,
          value: conversion.value,
          content_type: 'product',
          ...(conversion.productId ? { content_ids: [conversion.productId] } : {}),
        },
      },
    ],
    ...(testEventCode ? { test_event_code: testEventCode } : {}),
  };
}

export type MetaSendOutcome =
  /** Meta stored the event. */
  | { kind: 'sent'; httpStatus: number }
  /** Worth another try; Meta may or may not have stored it. */
  | { kind: 'transient'; httpStatus: number | null; error: string }
  /** Our token / permissions / dataset are wrong: every conversion would fail the same way. Not stored. */
  | { kind: 'config'; httpStatus: number; error: string }
  /** Meta refused this event; repeating it cannot help. Not stored. */
  | { kind: 'permanent'; httpStatus: number; error: string };

/** Graph API error codes (developers.facebook.com/docs/graph-api/guides/error-handling). */
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 341, 368]);
const AUTH_CODES = new Set([3, 10, 102, 190]);

/** A short, token-free description of a Graph API error body. */
function describeGraphError(httpStatus: number, error: any): string {
  const parts = [`HTTP ${httpStatus}`];
  if (error && typeof error === 'object') {
    if (error.code !== undefined) parts.push(`code ${String(error.code).slice(0, 12)}`);
    if (error.error_subcode !== undefined) parts.push(`subcode ${String(error.error_subcode).slice(0, 12)}`);
    if (typeof error.type === 'string') parts.push(error.type.slice(0, 40));
    if (typeof error.message === 'string') parts.push(error.message.slice(0, 240));
  }
  return parts.join(' · ');
}

/** What an HTTP answer from the events edge means for the conversion. */
export function classifyMetaResponse(httpStatus: number, body: unknown): MetaSendOutcome {
  const json = body && typeof body === 'object' ? (body as Record<string, any>) : null;
  if (httpStatus >= 200 && httpStatus < 300) {
    // `{ "events_received": 1, ... }`. A 2xx that explicitly counts no event is not a success.
    const received = json && 'events_received' in json ? Number(json.events_received) : null;
    if (received !== null && !(received >= 1)) return { kind: 'transient', httpStatus, error: `HTTP ${httpStatus} · events_received ${String(json?.events_received).slice(0, 12)}` };
    return { kind: 'sent', httpStatus };
  }
  const error = json?.error;
  const code = Number(error?.code);
  const text = describeGraphError(httpStatus, error);
  if (httpStatus === 429 || httpStatus >= 500 || error?.is_transient === true || TRANSIENT_CODES.has(code)) {
    return { kind: 'transient', httpStatus, error: text };
  }
  if (httpStatus === 401 || httpStatus === 403 || AUTH_CODES.has(code) || (code >= 200 && code <= 299)) {
    return { kind: 'config', httpStatus, error: text };
  }
  if (httpStatus >= 400 && httpStatus < 500) return { kind: 'permanent', httpStatus, error: text };
  return { kind: 'transient', httpStatus, error: text };
}

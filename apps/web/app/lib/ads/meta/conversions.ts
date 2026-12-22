/**
 * Server-side subscription conversions → Meta Conversions API (CAPI) for App Events.
 * Pure: no I/O, no clock reads (callers pass `nowMs`).
 *
 * Privacy contract:
 *  - Only sends neutral conversion events (`StartTrial`, `Subscribe`, `Purchase`),
 *    currency, value, content_id/type, and `event_id` (= transaction_id for automatic
 *    deduplication with the on-device Meta FBSDK).
 *  - ZERO health, food, weight, water, or personal PII (no email/phone/name) ever sent.
 *  - Uses `user_data.anon_id` (= `user_attribution.fb_anon_id`), which the mobile apps
 *    only ever capture & send when Meta tracking is explicitly allowed (iOS ATT authorized
 *    + non-UK; Android UMP non-GDPR + non-UK).
 *  - UK users (`GB` / `GBR`) and test/admin accounts are strictly excluded.
 */
import { classifyEvent, eventTime, isProduction, type RevenueEvent } from '../metrics';
import { classifyTestUser } from '../test-users';

export const META_CAPI_GRAPH_VERSION = 'v23.0';

export const META_EVENT = {
  startTrial: 'StartTrial',
  subscribe: 'Subscribe',
  purchase: 'Purchase',
} as const;

export type MetaEventName = (typeof META_EVENT)[keyof typeof META_EVENT];

/** Meta CAPI rejects events older than 7 days; stop 15 min short of the limit. */
export const META_CAPI_MAX_AGE_MS = 7 * 24 * 3_600_000 - 15 * 60_000;

export type MetaNoConversionReason =
  | 'sandbox'
  | 'stripe_native'
  | 'family_share'
  | 'promotional'
  | 'not_a_conversion'
  | 'zero_value';

export interface MetaConversion {
  name: MetaEventName;
  atMs: number | null;
  value: number;
  currency: string;
  eventId: string;
  contentId: string | null;
  contentType: 'subscription' | 'product';
  platform: 'ios' | 'android' | null;
}

export type MetaMapping =
  | { send: true; conversion: MetaConversion }
  | { send: false; reason: MetaNoConversionReason };

export interface MetaCapiConfig {
  datasetId: string;
  accessToken: string;
  testEventCode?: string;
}

export interface MetaUserFacts {
  email: string | null;
  isAdmin: boolean | null;
  fbAnonId: string | null;
  platform: 'ios' | 'android' | 'web' | null;
  country: string | null;
  mockAttribution: boolean;
}

export type MetaEligibility =
  | { ok: true; fbAnonId: string; platform: 'ios' | 'android' }
  | { ok: false; reason: 'test_user' | 'uk_excluded' | 'no_fb_anon_id' | 'unsupported_platform' };

const CURRENCY_RE = /^[A-Z]{3}$/;
const UK_COUNTRIES = new Set(['GB', 'GBR']);
const round2 = (n: number) => Math.round(n * 100) / 100;

export function metaCapiConfig(env: Record<string, string | undefined> = process.env): MetaCapiConfig | null {
  if (env.META_CAPI_ENABLED !== 'true') return null;
  const datasetId = (env.META_DATASET_ID ?? env.META_APP_ID ?? env.FACEBOOK_APP_ID ?? '').trim();
  const accessToken = (env.META_CAPI_ACCESS_TOKEN ?? '').trim();
  if (!datasetId || !accessToken) return null;
  const testEventCode = (env.META_CAPI_TEST_EVENT_CODE ?? '').trim() || undefined;
  return { datasetId, accessToken, ...(testEventCode ? { testEventCode } : {}) };
}

export function metaCapiUrl(config: MetaCapiConfig): string {
  return `https://graph.facebook.com/${META_CAPI_GRAPH_VERSION}/${encodeURIComponent(config.datasetId)}/events`;
}

function platformOfStore(store: string): 'ios' | 'android' | null {
  const s = store.toLowerCase();
  if (s === 'app_store' || s === 'mac_app_store') return 'ios';
  if (s === 'play_store') return 'android';
  return null;
}

/** RevenueCat event (subscription_events row) → Meta CAPI conversion, or why skipped. */
export function mapRevenueCatToMeta(e: RevenueEvent): MetaMapping {
  if (!isProduction(e)) return { send: false, reason: 'sandbox' };
  const c = classifyEvent(e);
  if (
    c.excluded === 'sandbox' ||
    c.excluded === 'stripe_native' ||
    c.excluded === 'family_share' ||
    c.excluded === 'promotional'
  ) {
    return { send: false, reason: c.excluded };
  }

  const raw = e.raw ?? {};
  const tx = raw.transaction_id ? String(raw.transaction_id).trim() : '';
  const eventId = tx || String(e.id);
  const store = String(e.store ?? raw.store ?? '');
  const platform = platformOfStore(store);
  const productId = raw.product_id ? String(raw.product_id) : null;

  if (c.excluded === 'trial') {
    if (e.type !== 'INITIAL_PURCHASE') return { send: false, reason: 'not_a_conversion' };
    return {
      send: true,
      conversion: {
        name: META_EVENT.startTrial,
        atMs: eventTime(e),
        value: 0,
        currency: 'USD',
        eventId,
        contentId: productId,
        contentType: 'subscription',
        platform,
      },
    };
  }

  if (c.kind === 'charge') {
    let value = c.grossUsd > 0 ? round2(c.grossUsd) : 0;
    let currency = 'USD';
    if (value === 0 && c.missingPrice) {
      const local = Number(raw.price_in_purchased_currency);
      const cur = String(raw.currency ?? '').toUpperCase();
      if (Number.isFinite(local) && local > 0 && CURRENCY_RE.test(cur)) {
        value = round2(local);
        currency = cur;
      }
    }
    if (value <= 0) return { send: false, reason: 'zero_value' };

    const isOneTime = e.type === 'NON_RENEWING_PURCHASE';
    // Only send initial paid subscriptions and trial→paid conversions as Subscribe;
    // ignore subsequent monthly renewals so Meta optimizes for new subscribers.
    if (e.type === 'RENEWAL' && raw.is_trial_conversion !== true) {
      return { send: false, reason: 'not_a_conversion' };
    }

    return {
      send: true,
      conversion: {
        name: isOneTime ? META_EVENT.purchase : META_EVENT.subscribe,
        atMs: eventTime(e),
        value,
        currency,
        eventId,
        contentId: productId,
        contentType: isOneTime ? 'product' : 'subscription',
        platform,
      },
    };
  }

  return { send: false, reason: 'not_a_conversion' };
}

export function metaUserEligibility(
  user: MetaUserFacts,
  conversionPlatform: 'ios' | 'android' | null,
): MetaEligibility {
  if (classifyTestUser({ email: user.email, isAdmin: user.isAdmin, mockAttribution: user.mockAttribution })) {
    return { ok: false, reason: 'test_user' };
  }
  const country = user.country?.trim().toUpperCase();
  if (country && UK_COUNTRIES.has(country)) {
    return { ok: false, reason: 'uk_excluded' };
  }
  const fbAnonId = user.fbAnonId?.trim();
  if (!fbAnonId) {
    return { ok: false, reason: 'no_fb_anon_id' };
  }
  const platform =
    conversionPlatform ??
    (user.platform === 'ios' || user.platform === 'android' ? user.platform : null);
  if (!platform) {
    return { ok: false, reason: 'unsupported_platform' };
  }
  return { ok: true, fbAnonId, platform };
}

export interface MetaCapiPayload {
  data: Array<{
    event_name: MetaEventName;
    event_time: number;
    event_id: string;
    action_source: 'app';
    user_data: {
      anon_id: string;
    };
    app_data: {
      advertiser_tracking_enabled: 1;
      application_tracking_enabled: 1;
      extinfo: string[];
    };
    custom_data: {
      currency: string;
      value: number;
      content_type: 'subscription' | 'product';
      content_id?: string;
    };
  }>;
  test_event_code?: string;
}

/**
 * Meta requires a 16-element `extinfo` array for `action_source: "app"`:
 * [extinfo_version ("i2"|"a2"), app_pkg, short_ver, long_ver, os_ver, device_model,
 *  locale, tz_abbr, carrier, width, height, density, cpu_cores, ext_storage, free_space, tz]
 */
function minimalExtInfo(platform: 'ios' | 'android'): string[] {
  const versionTag = platform === 'ios' ? 'i2' : 'a2';
  const pkg = platform === 'ios' ? 'com.inov8rlabs.apps.fitcircle' : 'com.inov8rlabs.apps.fitcircle';
  return [versionTag, pkg, '', '', '', '', '', '', '', '', '', '', '', '', '', ''];
}

export function buildMetaCapiPayload(
  conversion: MetaConversion,
  fbAnonId: string,
  platform: 'ios' | 'android',
  nowMs: number,
  testEventCode?: string,
): { ok: true; payload: MetaCapiPayload } | { ok: false; reason: 'outside_window' } {
  const eventMs = conversion.atMs ?? nowMs;
  if (nowMs - eventMs > META_CAPI_MAX_AGE_MS || eventMs > nowMs + 5 * 60_000) {
    return { ok: false, reason: 'outside_window' };
  }
  const eventTimeSec = Math.floor(eventMs / 1000);
  return {
    ok: true,
    payload: {
      data: [
        {
          event_name: conversion.name,
          event_time: eventTimeSec,
          event_id: conversion.eventId,
          action_source: 'app',
          user_data: { anon_id: fbAnonId },
          app_data: {
            advertiser_tracking_enabled: 1,
            application_tracking_enabled: 1,
            extinfo: minimalExtInfo(platform),
          },
          custom_data: {
            currency: conversion.currency,
            value: conversion.value,
            content_type: conversion.contentType,
            ...(conversion.contentId ? { content_id: conversion.contentId } : {}),
          },
        },
      ],
      ...(testEventCode ? { test_event_code: testEventCode } : {}),
    },
  };
}

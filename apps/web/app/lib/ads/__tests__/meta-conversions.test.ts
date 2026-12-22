import { describe, expect, it } from 'vitest';

import {
  META_DEDUP_WINDOW_MS,
  META_EVENT,
  META_EVENT_ID_FEATURE,
  META_MAX_ATTEMPTS,
  META_MAX_EVENT_AGE_MS,
  META_RETRY_BACKOFF_MS,
  META_TRACKING_SIGNAL_TTL_MS,
  buildMetaCapiPayload,
  classifyMetaResponse,
  decideMetaSend,
  mapRevenueCatToMeta,
  metaCapiConfig,
  metaCapiUrl,
  metaConsent,
  metaExtInfo,
  metaRetryDelayMs,
  parseMetaTrackingReport,
  planMetaTrackingUpdate,
  type MetaConversion,
  type MetaSendFacts,
  type MetaTrackingState,
} from '../meta/conversions';
import type { RevenueEvent } from '../metrics';

import { expectValidMetaRequestBody } from './meta-test-helpers';

const NOW_MS = Date.parse('2026-12-20T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

const ENV = { META_CAPI_ENABLED: 'true', META_DATASET_ID: '123456789012345', META_CAPI_ACCESS_TOKEN: 'test-token' };

function rcEvent(overrides: Partial<RevenueEvent> = {}, raw: Record<string, unknown> = {}): RevenueEvent {
  return {
    id: 'rc-evt-1',
    user_id: '11111111-2222-4333-8444-555555555555',
    type: 'INITIAL_PURCHASE',
    store: 'APP_STORE',
    environment: 'PRODUCTION',
    event_timestamp: '2026-12-20T11:55:00Z',
    ...overrides,
    raw: { period_type: 'TRIAL', price: 0, currency: 'USD', product_id: 'pro_annual', transaction_id: '2000000999', ...raw },
  };
}
const TRIAL_START = rcEvent();
const PAID_START = rcEvent({}, { period_type: 'NORMAL', price: 9.99, transaction_id: '2000001000' });
const TRIAL_CONVERSION = rcEvent({ type: 'RENEWAL' }, { period_type: 'NORMAL', is_trial_conversion: true, price: 29.99, transaction_id: '2000001001' });

function conversionOf(e: RevenueEvent): MetaConversion {
  const mapped = mapRevenueCatToMeta(e);
  if (!mapped.send) throw new Error(`not a conversion: ${mapped.reason}`);
  return mapped.conversion;
}

describe('metaCapiConfig (kill switch + configuration)', () => {
  it('is off unless META_CAPI_ENABLED is exactly "true", whatever else is set', () => {
    expect(metaCapiConfig({})).toEqual({ enabled: false, reason: 'disabled' });
    for (const value of ['false', '1', 'TRUE', 'yes', '']) {
      expect(metaCapiConfig({ ...ENV, META_CAPI_ENABLED: value })).toEqual({ enabled: false, reason: 'disabled' });
    }
  });

  it('needs a dataset id and a token; the app id is not a dataset id', () => {
    expect(metaCapiConfig({ META_CAPI_ENABLED: 'true' })).toEqual({ enabled: false, reason: 'not_configured' });
    expect(metaCapiConfig({ ...ENV, META_CAPI_ACCESS_TOKEN: ' ' })).toEqual({ enabled: false, reason: 'not_configured' });
    expect(metaCapiConfig({ META_CAPI_ENABLED: 'true', META_CAPI_ACCESS_TOKEN: 't', META_APP_ID: '123456789012345', FACEBOOK_APP_ID: '123456789012345' })).toEqual({
      enabled: false,
      reason: 'not_configured',
    });
    expect(metaCapiConfig({ ...ENV, META_DATASET_ID: 'not-a-number' })).toEqual({ enabled: false, reason: 'not_configured' });
  });

  it('defaults: pinned Graph version, no test code, device-logged events stay with the device', () => {
    expect(metaCapiConfig(ENV)).toEqual({
      enabled: true,
      config: { datasetId: '123456789012345', accessToken: 'test-token', graphVersion: 'v23.0', dedupEvents: false },
    });
    const state = metaCapiConfig({ ...ENV, META_CAPI_GRAPH_VERSION: 'v24.0', META_CAPI_TEST_EVENT_CODE: 'TEST123', META_CAPI_DEDUP_EVENTS_ENABLED: 'true' });
    expect(state).toEqual({
      enabled: true,
      config: { datasetId: '123456789012345', accessToken: 'test-token', graphVersion: 'v24.0', testEventCode: 'TEST123', dedupEvents: true },
    });
    // A malformed version must not become part of the URL.
    const bad = metaCapiConfig({ ...ENV, META_CAPI_GRAPH_VERSION: '../v1' });
    expect(bad.enabled && bad.config.graphVersion).toBe('v23.0');
  });

  it('the URL carries no token', () => {
    expect(metaCapiUrl({ datasetId: '123456789012345', graphVersion: 'v23.0' })).toBe('https://graph.facebook.com/v23.0/123456789012345/events');
  });
});

describe('mapRevenueCatToMeta', () => {
  it('trial start → StartTrial, value 0, event id = store transaction id; the app logs it too', () => {
    expect(conversionOf(TRIAL_START)).toEqual({
      name: META_EVENT.startTrial,
      kind: 'trial_start',
      deviceAlsoLogs: true,
      atMs: Date.parse('2026-12-20T11:55:00Z'),
      value: 0,
      currency: 'USD',
      eventId: '2000000999',
      productId: 'pro_annual',
      platform: 'ios',
    });
  });

  it('paid start → Subscribe (the app logs it too); first charge after a trial → Subscribe (server only)', () => {
    expect(conversionOf(PAID_START)).toMatchObject({ name: 'Subscribe', kind: 'paid_start', deviceAlsoLogs: true, value: 9.99, eventId: '2000001000' });
    expect(conversionOf(TRIAL_CONVERSION)).toMatchObject({ name: 'Subscribe', kind: 'trial_conversion', deviceAlsoLogs: false, value: 29.99, eventId: '2000001001' });
    expect(conversionOf(rcEvent({ store: 'PLAY_STORE' }, { transaction_id: 'GPA.1234-5678' }))).toMatchObject({ platform: 'android', eventId: 'GPA.1234-5678' });
  });

  it('is not a conversion: later renewals, one-time purchases (device only), sandbox, web, family share, free', () => {
    expect(mapRevenueCatToMeta(rcEvent({ type: 'RENEWAL' }, { period_type: 'NORMAL', is_trial_conversion: false, price: 29.99 }))).toEqual({ send: false, reason: 'not_a_conversion' });
    expect(mapRevenueCatToMeta(rcEvent({ type: 'NON_RENEWING_PURCHASE' }, { period_type: 'NORMAL', price: 99 }))).toEqual({ send: false, reason: 'device_only' });
    expect(mapRevenueCatToMeta(rcEvent({ environment: 'SANDBOX' }))).toEqual({ send: false, reason: 'sandbox' });
    expect(mapRevenueCatToMeta(rcEvent({ store: 'AMAZON' }))).toEqual({ send: false, reason: 'unsupported_store' });
    expect(mapRevenueCatToMeta(rcEvent({}, { is_family_share: true, period_type: 'NORMAL', price: 9.99 }))).toEqual({ send: false, reason: 'family_share' });
    expect(mapRevenueCatToMeta(rcEvent({}, { period_type: 'NORMAL', price: 0 }))).toEqual({ send: false, reason: 'zero_value' });
    expect(mapRevenueCatToMeta(rcEvent({ type: 'CANCELLATION' }))).toEqual({ send: false, reason: 'not_a_conversion' });
  });

  it('an event the app also logs needs the store transaction id (nothing else can be deduplicated on)', () => {
    expect(mapRevenueCatToMeta(rcEvent({}, { transaction_id: null }))).toEqual({ send: false, reason: 'no_transaction_id' });
    expect(mapRevenueCatToMeta(rcEvent({}, { period_type: 'NORMAL', price: 9.99, transaction_id: '  ' }))).toEqual({ send: false, reason: 'no_transaction_id' });
    // The server-only event falls back to the RevenueCat event id.
    expect(conversionOf(rcEvent({ type: 'RENEWAL', id: 'rc-9' }, { period_type: 'NORMAL', is_trial_conversion: true, price: 29.99, transaction_id: null })).eventId).toBe('rc_rc-9');
  });
});

describe('device report → tracking state', () => {
  const report = (metaTracking: unknown, extra: Record<string, unknown> = {}) =>
    parseMetaTrackingReport({ platform: 'ios', metaTracking, fbAnonId: 'ANON-INSTALL-0001', appVersion: '1.2.2', appBuild: '120', clientFeatures: `icon_keys, ${META_EVENT_ID_FEATURE}`, ...extra });
  const ALLOWED = { advertiserTracking: 'enabled', applicationTracking: 'enabled', osVersion: '18.2' };

  it('a report without metaTracking is no report, even with an anon id (builds before the field)', () => {
    expect(report(undefined)).toBeNull();
    expect(report(null)).toBeNull();
    expect(report({ advertiserTracking: 'yes', applicationTracking: 'enabled' })).toBeNull();
    expect(report('enabled')).toBeNull();
  });

  it('keeps the anon id only when both values are enabled', () => {
    expect(report(ALLOWED)).toEqual({
      platform: 'ios',
      advertiserTracking: 'enabled',
      applicationTracking: 'enabled',
      fbAnonId: 'ANON-INSTALL-0001',
      osVersion: '18.2',
      appVersion: '1.2.2',
      appBuild: '120',
      eventIds: true,
    });
    expect(report({ ...ALLOWED, advertiserTracking: 'disabled' })!.fbAnonId).toBeNull();
    expect(report({ ...ALLOWED, applicationTracking: 'undetermined' })!.fbAnonId).toBeNull();
    expect(report(ALLOWED, { fbAnonId: 'bad id!' })!.fbAnonId).toBeNull();
    expect(report(ALLOWED, { clientFeatures: 'icon_keys' })!.eventIds).toBe(false);
    expect(report({ ...ALLOWED, osVersion: 'x'.repeat(40) })!.osVersion).toBeNull();
  });

  it('consent: allowed only when both are enabled; any disabled is a refusal', () => {
    expect(metaConsent(null)).toBe('none');
    expect(metaConsent({ fb_anon_id: 'ANON-INSTALL-0001' })).toBe('none');
    expect(metaConsent({ meta_advertiser_tracking: 'enabled', meta_application_tracking: 'enabled' })).toBe('allowed');
    expect(metaConsent({ meta_advertiser_tracking: 'undetermined', meta_application_tracking: 'enabled' })).toBe('undetermined');
    expect(metaConsent({ meta_advertiser_tracking: 'undetermined', meta_application_tracking: 'disabled' })).toBe('denied');
    expect(metaConsent({ meta_application_tracking: 'disabled' })).toBe('denied');
  });

  it('the latest report wins: stores the id, replaces it on a new install, clears it on anything else', () => {
    const t0 = iso(NOW_MS);
    const first = planMetaTrackingUpdate(null, report(ALLOWED)!, t0);
    expect(first).toMatchObject({ consent: 'allowed', previous: 'none', anonIdChanged: true });
    expect(first.patch).toEqual({
      fb_anon_id: 'ANON-INSTALL-0001',
      meta_advertiser_tracking: 'enabled',
      meta_application_tracking: 'enabled',
      meta_install_platform: 'ios',
      meta_os_version: '18.2',
      meta_app_version: '1.2.2',
      meta_app_build: '120',
      meta_event_ids_since: t0,
      meta_reported_at: t0,
      meta_consent_floor: null,
    });

    // Reinstall: a new anon id replaces the old one; the capability date is kept.
    const t1 = iso(NOW_MS + HOUR);
    const rotated = planMetaTrackingUpdate(first.patch, report(ALLOWED, { fbAnonId: 'ANON-INSTALL-0002' })!, t1);
    expect(rotated.anonIdChanged).toBe(true);
    expect(rotated.patch).toMatchObject({ fb_anon_id: 'ANON-INSTALL-0002', meta_event_ids_since: t0, meta_reported_at: t1 });

    // Not answered yet / region unknown: the id is not kept.
    const undetermined = planMetaTrackingUpdate(rotated.patch, report({ ...ALLOWED, advertiserTracking: 'undetermined' })!, t1);
    expect(undetermined).toMatchObject({ consent: 'undetermined', anonIdChanged: true });
    expect(undetermined.patch.fb_anon_id).toBeNull();
    expect(undetermined.patch.meta_consent_floor).toBeNull();
  });

  it('withdrawal clears the id; allowing again sets the consent floor', () => {
    const t0 = iso(NOW_MS);
    const allowed = planMetaTrackingUpdate(null, report(ALLOWED)!, t0).patch;
    const t1 = iso(NOW_MS + HOUR);
    const denied = planMetaTrackingUpdate(allowed, report({ ...ALLOWED, advertiserTracking: 'disabled' })!, t1);
    expect(denied).toMatchObject({ consent: 'denied', previous: 'allowed', anonIdChanged: true });
    expect(denied.patch).toMatchObject({ fb_anon_id: null, meta_advertiser_tracking: 'disabled', meta_consent_floor: null });

    const t2 = iso(NOW_MS + 2 * HOUR);
    const again = planMetaTrackingUpdate(denied.patch, report(ALLOWED)!, t2);
    expect(again).toMatchObject({ consent: 'allowed', previous: 'denied' });
    expect(again.patch).toMatchObject({ fb_anon_id: 'ANON-INSTALL-0001', meta_consent_floor: t2 });
    // The floor stays once set.
    expect(planMetaTrackingUpdate(again.patch, report(ALLOWED)!, iso(NOW_MS + 3 * HOUR)).patch.meta_consent_floor).toBe(t2);
  });

  it('the web "do not sell" setting overrides the device', () => {
    const plan = planMetaTrackingUpdate(null, report(ALLOWED)!, iso(NOW_MS), { serverOptOut: true });
    expect(plan.consent).toBe('denied');
    expect(plan.patch).toMatchObject({ fb_anon_id: null, meta_advertiser_tracking: 'enabled', meta_application_tracking: 'disabled' });
  });

  it('event ids are declared per install: a platform change or a build without the capability resets the date', () => {
    const t0 = iso(NOW_MS);
    const ios = planMetaTrackingUpdate(null, report(ALLOWED)!, t0).patch;
    const t1 = iso(NOW_MS + HOUR);
    const android = planMetaTrackingUpdate(ios, parseMetaTrackingReport({ platform: 'android', metaTracking: ALLOWED, fbAnonId: 'ANON-INSTALL-0003', clientFeatures: META_EVENT_ID_FEATURE })!, t1).patch;
    expect(android).toMatchObject({ meta_install_platform: 'android', meta_event_ids_since: t1 });
    expect(planMetaTrackingUpdate(android, parseMetaTrackingReport({ platform: 'android', metaTracking: ALLOWED, fbAnonId: 'ANON-INSTALL-0003', clientFeatures: 'icon_keys' })!, t1).patch.meta_event_ids_since).toBeNull();
  });
});

describe('decideMetaSend', () => {
  const EVENT_AT = Date.parse('2026-12-20T11:55:00Z');
  const tracking = (over: Partial<MetaTrackingState> = {}): MetaTrackingState => ({
    fb_anon_id: 'ANON-INSTALL-0001',
    meta_advertiser_tracking: 'enabled',
    meta_application_tracking: 'enabled',
    meta_install_platform: 'ios',
    meta_os_version: '18.2',
    meta_app_version: '1.2.2',
    meta_app_build: '120',
    meta_event_ids_since: iso(EVENT_AT - DAY),
    meta_reported_at: iso(EVENT_AT - HOUR),
    meta_consent_floor: null,
    ...over,
  });
  const facts = (over: Partial<MetaSendFacts> = {}): MetaSendFacts => ({
    conversion: conversionOf(TRIAL_CONVERSION),
    eventAtMs: EVENT_AT,
    attempts: 0,
    firstAttemptAtMs: null,
    user: { email: 'member@customer.invalid', isAdmin: false, mockAttribution: false },
    countries: ['US'],
    doNotSell: false,
    tracking: tracking(),
    legacyDevice: false,
    dedupEvents: false,
    nowMs: NOW_MS,
    env: {},
    ...over,
  });

  it('sends with the flags and ids the device reported', () => {
    expect(decideMetaSend(facts())).toEqual({
      action: 'send',
      input: {
        fbAnonId: 'ANON-INSTALL-0001',
        platform: 'ios',
        advertiserTrackingEnabled: true,
        applicationTrackingEnabled: true,
        osVersion: '18.2',
        appVersion: '1.2.2',
        appBuild: '120',
        eventTimeSec: Math.floor(EVENT_AT / 1000),
      },
    });
  });

  it('waits (may be sent later) while the device has not said yes yet', () => {
    const wait = (over: Partial<MetaTrackingState> | null) => decideMetaSend(facts({ tracking: over === null ? null : tracking(over) }));
    expect(wait(null)).toEqual({ action: 'wait', reason: 'no_tracking_signal' });
    // A bare anon id from an older build is not a permission.
    expect(decideMetaSend(facts({ tracking: { fb_anon_id: 'ANON-INSTALL-0001' } }))).toEqual({ action: 'wait', reason: 'no_tracking_signal' });
    expect(wait({ meta_advertiser_tracking: 'undetermined', fb_anon_id: null })).toEqual({ action: 'wait', reason: 'tracking_undetermined' });
    expect(wait({ fb_anon_id: null })).toEqual({ action: 'wait', reason: 'no_fb_anon_id' });
    expect(wait({ meta_reported_at: iso(NOW_MS - META_TRACKING_SIGNAL_TTL_MS - HOUR) })).toEqual({ action: 'wait', reason: 'stale_tracking_signal' });
    expect(wait({ meta_install_platform: 'android' })).toEqual({ action: 'wait', reason: 'platform_mismatch' });
    expect(wait({ meta_os_version: null })).toEqual({ action: 'wait', reason: 'no_os_version' });
  });

  it('never sends for a refusal, an opt-out, the UK, a test account, or a purchase before consent was given back', () => {
    const skip = (over: Partial<MetaSendFacts>) => decideMetaSend(facts(over));
    expect(skip({ tracking: tracking({ meta_advertiser_tracking: 'disabled', fb_anon_id: null }) })).toEqual({ action: 'skip', reason: 'tracking_denied' });
    expect(skip({ tracking: tracking({ meta_application_tracking: 'disabled', fb_anon_id: null }) })).toEqual({ action: 'skip', reason: 'tracking_denied' });
    expect(skip({ doNotSell: true })).toEqual({ action: 'skip', reason: 'do_not_sell' });
    expect(skip({ countries: ['US', null, 'gb'] })).toEqual({ action: 'skip', reason: 'uk_excluded' });
    expect(skip({ countries: ['GBR'] })).toEqual({ action: 'skip', reason: 'uk_excluded' });
    expect(skip({ user: { email: 'member@customer.invalid', isAdmin: true, mockAttribution: false } })).toEqual({ action: 'skip', reason: 'test_user' });
    expect(skip({ user: { email: 'someone@example.com', isAdmin: false, mockAttribution: false } })).toEqual({ action: 'skip', reason: 'test_user' });
    expect(skip({ user: null })).toEqual({ action: 'skip', reason: 'no_user' });
    expect(skip({ tracking: tracking({ meta_consent_floor: iso(EVENT_AT + 60_000) }) })).toEqual({ action: 'skip', reason: 'before_consent' });
    expect(skip({ eventAtMs: NaN })).toEqual({ action: 'skip', reason: 'bad_event_time' });
    expect(skip({ eventAtMs: NOW_MS + HOUR })).toEqual({ action: 'skip', reason: 'bad_event_time' });
  });

  it('expires by age instead of sending late: the event time is never moved', () => {
    const fresh = decideMetaSend(facts({ nowMs: EVENT_AT + META_MAX_EVENT_AGE_MS }));
    expect(fresh.action).toBe('send');
    expect(fresh.action === 'send' && fresh.input.eventTimeSec).toBe(Math.floor(EVENT_AT / 1000));
    const now = EVENT_AT + META_MAX_EVENT_AGE_MS + 1;
    expect(decideMetaSend(facts({ nowMs: now, tracking: tracking({ meta_reported_at: iso(now) }) }))).toEqual({ action: 'expire', reason: 'event_too_old' });
    // Also when it could never be sent anyway: age is checked first.
    expect(decideMetaSend(facts({ nowMs: now, tracking: null }))).toEqual({ action: 'expire', reason: 'event_too_old' });
    expect(META_MAX_EVENT_AGE_MS).toBeLessThan(7 * DAY);
  });

  it('stops retrying when no attempts are left or Meta would no longer drop a repeat', () => {
    expect(decideMetaSend(facts({ attempts: META_MAX_ATTEMPTS }))).toEqual({ action: 'fail', reason: 'max_attempts' });
    expect(decideMetaSend(facts({ attempts: 1, firstAttemptAtMs: NOW_MS - META_DEDUP_WINDOW_MS - 1 }))).toEqual({ action: 'fail', reason: 'unconfirmed_attempt' });
    expect(decideMetaSend(facts({ attempts: 1, firstAttemptAtMs: NOW_MS - HOUR })).action).toBe('send');
    expect(META_DEDUP_WINDOW_MS).toBeLessThan(48 * HOUR);
  });

  describe('no double counting with the Meta SDK on the device', () => {
    const shared = (over: Partial<MetaSendFacts> = {}) => facts({ conversion: conversionOf(TRIAL_START), dedupEvents: true, ...over });

    it('the server-only event (first charge after a trial) does not depend on the dedup switch', () => {
      expect(decideMetaSend(facts({ dedupEvents: false, tracking: tracking({ meta_event_ids_since: null }) })).action).toBe('send');
    });

    it('an event the app logs is the device\'s alone while the dedup switch is off', () => {
      expect(decideMetaSend(shared({ dedupEvents: false }))).toEqual({ action: 'skip', reason: 'device_reports' });
      expect(decideMetaSend(shared({ dedupEvents: false, conversion: conversionOf(PAID_START) }))).toEqual({ action: 'skip', reason: 'device_reports' });
    });

    it('…and for builds that attach no event id: never declared, or declared only after the purchase', () => {
      expect(decideMetaSend(shared({ tracking: tracking({ meta_event_ids_since: null }) }))).toEqual({ action: 'skip', reason: 'device_reports' });
      expect(decideMetaSend(shared({ tracking: tracking({ meta_event_ids_since: iso(EVENT_AT + 1000) }) }))).toEqual({ action: 'skip', reason: 'device_reports' });
      expect(decideMetaSend(shared({ tracking: null }))).toEqual({ action: 'skip', reason: 'device_reports' });
    });

    it('…and when another device of the user still runs such a build', () => {
      expect(decideMetaSend(shared({ legacyDevice: true }))).toEqual({ action: 'skip', reason: 'legacy_device' });
    });

    it('with the switch on and a build that declared its event ids before the purchase, it is sent inside the 48 h window only', () => {
      const d = decideMetaSend(shared());
      expect(d.action).toBe('send');
      const late = EVENT_AT + META_DEDUP_WINDOW_MS + 1;
      expect(decideMetaSend(shared({ nowMs: late, tracking: tracking({ meta_reported_at: iso(late) }) }))).toEqual({ action: 'expire', reason: 'dedup_window_passed' });
    });
  });
});

describe('request body', () => {
  const INPUT = {
    fbAnonId: 'ANON-INSTALL-0001',
    platform: 'ios' as const,
    advertiserTrackingEnabled: true,
    applicationTrackingEnabled: true,
    osVersion: '18.2',
    appVersion: '1.2.2',
    appBuild: '120',
    eventTimeSec: Math.floor(Date.parse('2026-12-20T11:55:00Z') / 1000),
  };

  it("matches Meta's documented app event fields and types", () => {
    const body = buildMetaCapiPayload(conversionOf(TRIAL_CONVERSION), INPUT, 'TEST99');
    const event = expectValidMetaRequestBody(JSON.parse(JSON.stringify(body)), NOW_MS);
    expect(body.test_event_code).toBe('TEST99');
    expect(event).toEqual({
      event_name: 'Subscribe',
      event_time: INPUT.eventTimeSec,
      event_id: '2000001001',
      action_source: 'app',
      user_data: { anon_id: 'ANON-INSTALL-0001' },
      app_data: {
        advertiser_tracking_enabled: 1,
        application_tracking_enabled: 1,
        extinfo: ['i2', 'com.inov8rlabs.apps.fitcircle', '1.2.2', '120', '18.2', '', '', '', '', '', '', '', '', '', '', ''],
      },
      custom_data: { currency: 'USD', value: 29.99, content_type: 'product', content_ids: ['pro_annual'] },
    });
    expect('test_event_code' in buildMetaCapiPayload(conversionOf(TRIAL_CONVERSION), INPUT)).toBe(false);
  });

  it('the tracking flags come from the input, never from a constant', () => {
    const off = buildMetaCapiPayload(conversionOf(TRIAL_CONVERSION), { ...INPUT, advertiserTrackingEnabled: false, applicationTrackingEnabled: false });
    expect(off.data[0].app_data).toMatchObject({ advertiser_tracking_enabled: 0, application_tracking_enabled: 0 });
  });

  it('extinfo: a2 with version code first on Android; unknown slots stay empty; commas cannot break the list', () => {
    expect(metaExtInfo({ platform: 'android', osVersion: '15', appVersion: '1.2.2', appBuild: '73' }).slice(0, 5)).toEqual(['a2', 'com.inov8rlabs.apps.fitcircle', '73', '1.2.2', '15']);
    const ext = metaExtInfo({ platform: 'ios', osVersion: '18,2', appVersion: null, appBuild: null });
    expect(ext).toHaveLength(16);
    expect(ext.slice(2, 5)).toEqual(['', '', '18 2']);
  });

  it('no personal or health data: only the install id, the amounts and the product id', () => {
    const text = JSON.stringify(buildMetaCapiPayload(conversionOf(TRIAL_START), INPUT));
    for (const forbidden of ['email', 'phone', 'em"', 'ph"', 'client_ip_address', 'external_id', 'fn"', 'ln"', 'weight', 'calorie']) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe('classifyMetaResponse', () => {
  it('2xx is stored, unless Meta says it took no event', () => {
    expect(classifyMetaResponse(200, { events_received: 1, messages: [], fbtrace_id: 'x' })).toEqual({ kind: 'sent', httpStatus: 200 });
    expect(classifyMetaResponse(200, null)).toEqual({ kind: 'sent', httpStatus: 200 });
    expect(classifyMetaResponse(200, { events_received: 0 })).toMatchObject({ kind: 'transient', httpStatus: 200 });
  });

  it('worth another try: 5xx, 429, Graph throttling / downtime codes, is_transient', () => {
    expect(classifyMetaResponse(503, null).kind).toBe('transient');
    expect(classifyMetaResponse(429, { error: { code: 80004 } }).kind).toBe('transient');
    expect(classifyMetaResponse(400, { error: { code: 2, message: 'Service temporarily unavailable' } }).kind).toBe('transient');
    expect(classifyMetaResponse(400, { error: { code: 4 } }).kind).toBe('transient');
    expect(classifyMetaResponse(400, { error: { code: 100, is_transient: true } }).kind).toBe('transient');
  });

  it('credentials / permissions are a configuration error, not the event\'s fault', () => {
    expect(classifyMetaResponse(401, { error: { code: 190, type: 'OAuthException', message: 'Invalid OAuth access token.' } })).toMatchObject({ kind: 'config', httpStatus: 401 });
    expect(classifyMetaResponse(400, { error: { code: 190 } }).kind).toBe('config');
    expect(classifyMetaResponse(403, { error: { code: 200 } }).kind).toBe('config');
    expect(classifyMetaResponse(400, { error: { code: 10 } }).kind).toBe('config');
  });

  it('any other 4xx is permanent', () => {
    const out = classifyMetaResponse(400, { error: { code: 100, error_subcode: 2804003, type: 'OAuthException', message: 'Invalid parameter' } });
    expect(out).toEqual({ kind: 'permanent', httpStatus: 400, error: 'HTTP 400 · code 100 · subcode 2804003 · OAuthException · Invalid parameter' });
    expect(classifyMetaResponse(404, null)).toEqual({ kind: 'permanent', httpStatus: 404, error: 'HTTP 404' });
  });
});

describe('metaRetryDelayMs', () => {
  it('backs off, is bounded, and every retry stays inside Meta\'s dedup window', () => {
    expect(metaRetryDelayMs(1)).toBe(60_000);
    expect(metaRetryDelayMs(2)).toBe(5 * 60_000);
    expect(metaRetryDelayMs(META_MAX_ATTEMPTS - 1)).toBe(12 * HOUR);
    expect(metaRetryDelayMs(META_MAX_ATTEMPTS)).toBeNull();
    expect(META_RETRY_BACKOFF_MS).toHaveLength(META_MAX_ATTEMPTS - 1);
    for (let i = 1; i < META_RETRY_BACKOFF_MS.length; i++) expect(META_RETRY_BACKOFF_MS[i]).toBeGreaterThan(META_RETRY_BACKOFF_MS[i - 1]);
    expect(META_RETRY_BACKOFF_MS.reduce((a, b) => a + b, 0)).toBeLessThan(META_DEDUP_WINDOW_MS);
  });
});

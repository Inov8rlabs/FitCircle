/**
 * POST /api/mobile/attribution — the Meta tracking report (`metaTracking` + `fbAnonId`):
 * latest report wins, a refusal clears the stored anon id and ends unsent conversions,
 * and builds that do not send `metaTracking` change nothing.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});
vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: async (request: Request) => {
    const auth = request.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer user:')) throw new Error('Unauthorized');
    return { id: auth.slice('Bearer user:'.length) };
  },
}));

import { AdsFakeDb, setAdsDb } from '@/lib/ads/__tests__/fake-db';
import { expectFitsSchema, expectValidMetaRequestBody, migration152Columns } from '@/lib/ads/__tests__/meta-test-helpers';
import { META_EVENT_ID_FEATURE } from '@/lib/ads/meta/conversions';
import { MetaConversionService } from '@/lib/ads/services/meta-conversion-service';

import { POST } from '../route';

const U = '11111111-2222-4333-8444-555555555555';
const BUILD = { 'x-app-platform': 'ios', 'x-app-version': '1.2.2', 'x-app-build': '120', 'x-client-features': `icon_keys,${META_EVENT_ID_FEATURE}` };
const ASA = { platform: 'ios', source: 'apple_search_ads', campaignId: '2144950391', raw: { attribution: true } };
const YES = { advertiserTracking: 'enabled', applicationTracking: 'enabled', osVersion: '18.2' };
const META_COLUMNS = migration152Columns().user_attribution;

let db: AdsFakeDb;
let fetchSpy: ReturnType<typeof vi.fn>;

const post = (body: unknown, headers: Record<string, string> = BUILD) =>
  POST(
    new NextRequest('https://www.fitcircle.ai/api/mobile/attribution', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer user:${U}`, ...headers },
      body: JSON.stringify(body),
    })
  );
const stored = () => db.rows('user_attribution').find((r) => r.user_id === U)!;
const metaState = () => Object.fromEntries(['fb_anon_id', ...META_COLUMNS].map((c) => [c, stored()[c] ?? null]));

function enable() {
  vi.stubEnv('META_CAPI_ENABLED', 'true');
  vi.stubEnv('META_DATASET_ID', '123456789012345');
  vi.stubEnv('META_CAPI_ACCESS_TOKEN', 'test-access-token-not-real');
}

beforeEach(() => {
  db = new AdsFakeDb();
  setAdsDb(db);
  vi.stubEnv('META_CAPI_ENABLED', '');
  vi.stubEnv('META_DATASET_ID', '');
  vi.stubEnv('META_CAPI_ACCESS_TOKEN', '');
  fetchSpy = vi.fn(async () => ({ status: 200, ok: true, json: async () => ({ events_received: 1 }) }));
  vi.stubGlobal('fetch', fetchSpy);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
});

afterEach(() => {
  expectFitsSchema(db);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/mobile/attribution: Meta tracking report', () => {
  it('builds that send no metaTracking (every released build) store nothing for Meta, even with an anon id', async () => {
    const res = await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001' }, {});
    expect(res.status).toBe(200);
    expect(metaState()).toEqual(Object.fromEntries(['fb_anon_id', ...META_COLUMNS].map((c) => [c, null])));
    // …and again on the "resend once to add the anon id" report of those builds.
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001' }, {});
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: null }, {});
    expect(stored().fb_anon_id ?? null).toBeNull();
    expect(stored().meta_reported_at ?? null).toBeNull();
  });

  it('an allowed report stores the anon id with the tracking state; the response and the first touch do not change', async () => {
    const res = await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(Object.keys(data).sort()).toEqual(['adGroupId', 'adId', 'campaignId', 'channel', 'created', 'isTest', 'keywordId', 'platform', 'source', 'updated']);
    expect(data).toMatchObject({ channel: 'apple_ads', campaignId: '2144950391', created: true });
    expect(metaState()).toEqual({
      fb_anon_id: 'ANON-INSTALL-0001',
      meta_advertiser_tracking: 'enabled',
      meta_application_tracking: 'enabled',
      meta_install_platform: 'ios',
      meta_os_version: '18.2',
      meta_app_version: '1.2.2',
      meta_app_build: '120',
      meta_event_ids_since: '2026-12-20T12:00:00.000Z',
      meta_reported_at: '2026-12-20T12:00:00.000Z',
      meta_consent_floor: null,
    });
  });

  it('latest report wins: a reinstall replaces the anon id; the first touch stays', async () => {
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    vi.setSystemTime(new Date('2026-12-21T09:00:00.000Z'));
    const second = await (await post({ platform: 'ios', source: 'organic', fbAnonId: 'ANON-INSTALL-0002', metaTracking: { ...YES, osVersion: '18.3' } })).json();
    expect(second.data).toMatchObject({ channel: 'apple_ads', campaignId: '2144950391', created: false, updated: false });
    expect(metaState()).toMatchObject({
      fb_anon_id: 'ANON-INSTALL-0002',
      meta_os_version: '18.3',
      meta_reported_at: '2026-12-21T09:00:00.000Z',
      // The build declared its event ids on the first report; that date stays.
      meta_event_ids_since: '2026-12-20T12:00:00.000Z',
    });
    expect(db.rows('user_attribution')).toHaveLength(1);
    expect(stored()).toMatchObject({ channel: 'apple_ads', source: 'apple_search_ads' });
  });

  it('withdrawal: the anon id is cleared and the person\'s unsent conversions end', async () => {
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    db.rows('meta_conversion_sends').push(
      { subscription_event_id: 'waiting', user_id: U, event_name: 'Subscribe', event_id: 't1', status: 'pending', attempts: 1, next_attempt_at: '2026-12-20T13:00:00.000Z' },
      { subscription_event_id: 'sent', user_id: U, event_name: 'Subscribe', event_id: 't0', status: 'sent', attempts: 1 },
      { subscription_event_id: 'other-user', user_id: '99999999-2222-4333-8444-555555555555', event_name: 'Subscribe', event_id: 't9', status: 'pending', attempts: 0 }
    );
    vi.setSystemTime(new Date('2026-12-20T12:30:00.000Z'));
    // The device no longer has an anon id to send (the SDK is off).
    const res = await post({ platform: 'ios', source: 'organic', fbAnonId: null, metaTracking: { ...YES, advertiserTracking: 'disabled' } });
    expect(res.status).toBe(200);
    expect(metaState()).toMatchObject({ fb_anon_id: null, meta_advertiser_tracking: 'disabled', meta_application_tracking: 'enabled', meta_reported_at: '2026-12-20T12:30:00.000Z' });
    expect(db.rows('meta_conversion_sends').map((r) => [r.subscription_event_id, r.status, r.skip_reason ?? null])).toEqual([
      ['waiting', 'skipped', 'tracking_denied'],
      ['sent', 'sent', null],
      ['other-user', 'pending', null],
    ]);
  });

  it('an unanswered prompt keeps no anon id either', async () => {
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: { ...YES, advertiserTracking: 'undetermined' } });
    expect(metaState()).toMatchObject({ fb_anon_id: null, meta_advertiser_tracking: 'undetermined' });
  });

  it('an unknown tracking value is rejected (400), not dropped: the stored state does not move', async () => {
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    const before = metaState();
    const bad = await post({ ...ASA, fbAnonId: null, metaTracking: { advertiserTracking: 'denied', applicationTracking: 'enabled' } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe('VALIDATION_ERROR');
    expect((await post({ ...ASA, metaTracking: { advertiserTracking: 'enabled' } })).status).toBe(400);
    expect(metaState()).toEqual(before);
  });

  it('a build without the event id capability gets no event-id date; an unusable OS version is dropped', async () => {
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: { ...YES, osVersion: '' } }, { 'x-app-version': '1.2.2', 'x-app-build': '120', 'x-client-features': 'icon_keys' });
    expect(metaState()).toMatchObject({ fb_anon_id: 'ANON-INSTALL-0001', meta_event_ids_since: null, meta_os_version: null });
  });

  it('"do not sell or share" on the account overrides an allowing device', async () => {
    db.rows('privacy_settings').push({ id: 'p1', user_id: U, do_not_sell: true, gpc_honored: false });
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    expect(metaState()).toMatchObject({ fb_anon_id: null, meta_advertiser_tracking: 'enabled', meta_application_tracking: 'disabled' });
  });

  it('before migration 152 the attribution is stored as before and no Meta state is written', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.missingColumns.user_attribution = new Set(META_COLUMNS);
    const res = await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ channel: 'apple_ads', created: true });
    expect(stored()).toMatchObject({ channel: 'apple_ads', campaign_external_id: '2144950391' });
    expect(stored().fb_anon_id ?? null).toBeNull();
    db.missingColumns = {};
  });

  it('a refusal that cannot be stored is a 500, so the app reports again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    db.failWhen = (table, op) => table === 'user_attribution' && op === 'update';
    const res = await post({ ...ASA, fbAnonId: null, metaTracking: { ...YES, applicationTracking: 'disabled' } });
    expect(res.status).toBe(500);
    db.failWhen = null;
    expect((await post({ ...ASA, fbAnonId: null, metaTracking: { ...YES, applicationTracking: 'disabled' } })).status).toBe(200);
    expect(metaState()).toMatchObject({ fb_anon_id: null, meta_application_tracking: 'disabled' });
  });

  it('flushes the waiting conversions only for an allowing report, and only while sending is switched on', async () => {
    const flush = vi.spyOn(MetaConversionService, 'flushUser').mockResolvedValue({});
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    expect(flush).not.toHaveBeenCalled();
    enable();
    await post({ ...ASA, fbAnonId: null, metaTracking: { ...YES, advertiserTracking: 'disabled' } });
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001' });
    expect(flush).not.toHaveBeenCalled();
    await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES });
    await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    expect(flush).toHaveBeenCalledWith(U);
  });

  it('end to end: a conversion waiting for the anon id goes out when the device reports it', async () => {
    enable();
    db.rows('profiles').push({ id: U, email: 'member@customer.invalid', is_admin: false, country_code: 'US' });
    db.rows('subscription_events').push({
      id: 'e1',
      user_id: U,
      type: 'RENEWAL',
      store: 'APP_STORE',
      environment: 'PRODUCTION',
      event_timestamp: '2026-12-20T11:50:00.000Z',
      raw: { period_type: 'NORMAL', is_trial_conversion: true, price: 29.99, currency: 'USD', product_id: 'pro_annual', transaction_id: 't1' },
    });
    expect(await MetaConversionService.sendForEventId('e1')).toBe('waiting');
    expect(fetchSpy).not.toHaveBeenCalled();

    expect((await post({ ...ASA, fbAnonId: 'ANON-INSTALL-0001', metaTracking: YES })).status).toBe(200);
    await vi.waitFor(() => expect(db.rows('meta_conversion_sends')[0].status).toBe('sent'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const event = expectValidMetaRequestBody(JSON.parse(String(fetchSpy.mock.calls[0][1].body)), Date.now());
    expect(event).toMatchObject({ event_name: 'Subscribe', event_id: 't1', user_data: { anon_id: 'ANON-INSTALL-0001' }, event_time: Math.floor(Date.parse('2026-12-20T11:50:00.000Z') / 1000) });
  });
});

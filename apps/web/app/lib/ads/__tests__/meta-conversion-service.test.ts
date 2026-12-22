/**
 * MetaConversionService against the in-memory database, with `fetch` injected: nothing here
 * can reach Meta or any other host (the global fetch throws).
 *
 * After every test, `expectFitsSchema` checks each column the run selected, wrote, filtered
 * or ordered on against the production schema snapshot plus the columns of migration 152
 * (read from the migration file), and each status / tracking value against its CHECK list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});

import { attributionBodySchema } from '../attribution';
import {
  META_CONFIG_ERROR_RECHECK_MS,
  META_DEDUP_WINDOW_MS,
  META_EVENT_ID_FEATURE,
  META_LEASE_MS,
  META_MAX_ATTEMPTS,
  META_MAX_EVENT_AGE_MS,
  META_RETRY_BACKOFF_MS,
  META_WAIT_RECHECK_MS,
} from '../meta/conversions';
import { AdsAttributionService } from '../services/attribution-service';
import { META_BATCH_BUDGET_MS, META_BATCH_LIMIT, MetaConversionService } from '../services/meta-conversion-service';

import { AdsFakeDb, setAdsDb } from './fake-db';
import { expectFitsSchema, expectValidMetaRequestBody, migration152Columns, SEND_STATUSES } from './meta-test-helpers';

const U = '11111111-2222-4333-8444-555555555555';
const U2 = '22222222-3333-4444-8555-666666666666';
const T0 = Date.parse('2026-12-20T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

const TOKEN = 'test-access-token-not-real';
const ENV = { META_CAPI_ENABLED: 'true', META_DATASET_ID: '123456789012345', META_CAPI_ACCESS_TOKEN: TOKEN };
const DEDUP_ENV = { ...ENV, META_CAPI_DEDUP_EVENTS_ENABLED: 'true' };

type Reply = { status: number; body?: unknown } | Error;
const OK: Reply = { status: 200, body: { events_received: 1, messages: [], fbtrace_id: 'trace' } };
const SERVER_ERROR: Reply = { status: 500, body: { error: { code: 2, message: 'Service temporarily unavailable', is_transient: true } } };
const BAD_REQUEST: Reply = { status: 400, body: { error: { code: 100, type: 'OAuthException', message: 'Invalid parameter' } } };
const BAD_TOKEN: Reply = { status: 401, body: { error: { code: 190, type: 'OAuthException', message: `Malformed access token ${TOKEN}` } } };

let db: AdsFakeDb;
let nowMs: number;
let replies: Reply[];
let calls: Array<{ url: string; method: string; body: any; atMs: number }>;
/** Runs while a request is "in flight" (after it was recorded, before the reply). */
let duringRequest: (() => Promise<void> | void) | null;

const fetchImpl = (async (url: unknown, init?: RequestInit) => {
  calls.push({ url: String(url), method: String(init?.method), body: JSON.parse(String(init?.body)), atMs: nowMs });
  await duringRequest?.();
  const reply = replies.shift() ?? OK;
  if (reply instanceof Error) throw reply;
  return { status: reply.status, ok: reply.status < 300, json: async () => reply.body ?? {} } as Response;
}) as typeof fetch;

const deps = (env: Record<string, string | undefined> = ENV) => ({ fetchImpl, env, now: () => nowMs });

const allowed = (over: Record<string, unknown> = {}) => ({
  fb_anon_id: 'ANON-INSTALL-0001',
  meta_advertiser_tracking: 'enabled',
  meta_application_tracking: 'enabled',
  meta_install_platform: 'ios',
  meta_os_version: '18.2',
  meta_app_version: '1.2.2',
  meta_app_build: '120',
  meta_event_ids_since: null,
  meta_reported_at: iso(T0 - HOUR),
  meta_consent_floor: null,
  ...over,
});

/** A real (non-test) user. `tracking` null: the device never reported. */
function seedUser(id = U, tracking: Record<string, unknown> | null = allowed(), over: { profile?: Record<string, unknown>; attribution?: Record<string, unknown> } = {}) {
  db.rows('profiles').push({ id, email: 'member@customer.invalid', is_admin: false, country_code: 'US', ...over.profile });
  db.rows('user_attribution').push({
    user_id: id,
    channel: 'meta',
    platform: 'ios',
    source: 'meta',
    country: 'US',
    is_test: false,
    raw: null,
    reported_at: iso(T0 - DAY),
    ...(tracking ?? {}),
    ...over.attribution,
  });
}

/** By default the server-only conversion: the first charge after a trial. */
function seedEvent(id: string, over: Record<string, unknown> = {}, raw: Record<string, unknown> = {}) {
  db.rows('subscription_events').push({
    id,
    user_id: U,
    type: 'RENEWAL',
    store: 'APP_STORE',
    environment: 'PRODUCTION',
    event_timestamp: iso(T0 - 5 * MIN),
    ...over,
    raw: { period_type: 'NORMAL', is_trial_conversion: true, price: 29.99, currency: 'USD', product_id: 'pro_annual', transaction_id: `txn-${id}`, ...raw },
  });
}
const seedTrialStart = (id: string, over: Record<string, unknown> = {}, raw: Record<string, unknown> = {}) =>
  seedEvent(id, { type: 'INITIAL_PURCHASE', ...over }, { period_type: 'TRIAL', is_trial_conversion: false, price: 0, ...raw });

const row = (id: string) => db.rows('meta_conversion_sends').find((r) => r.subscription_event_id === id)!;
const attribution = (id = U) => db.rows('user_attribution').find((r) => r.user_id === id)!;

const report = (metaTracking: Record<string, unknown>, fbAnonId: string | null, features = '') =>
  AdsAttributionService.record(U, attributionBodySchema.parse({ platform: 'ios', source: 'organic', fbAnonId, metaTracking }), new Date(nowMs), {
    appVersion: '1.2.2',
    appBuild: '120',
    clientFeatures: features,
  });
const YES = { advertiserTracking: 'enabled', applicationTracking: 'enabled', osVersion: '18.2' };

beforeEach(() => {
  db = new AdsFakeDb();
  setAdsDb(db);
  nowMs = T0;
  replies = [];
  calls = [];
  duringRequest = null;
  vi.stubGlobal('fetch', () => {
    throw new Error('the real fetch must never be called from these tests');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  expectFitsSchema(db);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('schema check (so the checks below cannot pass by accident)', () => {
  it('reads the columns and CHECK values of migration 152', () => {
    const added = migration152Columns();
    expect(added.meta_conversion_sends).toEqual(['next_attempt_at', 'locked_until', 'first_attempt_at']);
    expect(added.user_attribution).toEqual([
      'meta_advertiser_tracking',
      'meta_application_tracking',
      'meta_install_platform',
      'meta_os_version',
      'meta_app_version',
      'meta_app_build',
      'meta_event_ids_since',
      'meta_reported_at',
      'meta_consent_floor',
    ]);
    expect(SEND_STATUSES).toEqual(['pending', 'sending', 'sent', 'failed', 'skipped', 'expired']);
  });

  it('a column that is in neither the snapshot nor migration 152 is caught', async () => {
    const probe = new AdsFakeDb();
    await probe.client().from('meta_conversion_sends').update({ retry_count: 1 }).eq('subscription_event_id', 'x');
    expect(() => expectFitsSchema(probe)).toThrow();
    const filter = new AdsFakeDb();
    await filter.client().from('meta_conversion_sends').select('status').eq('lease_owner', 'x');
    expect(() => expectFitsSchema(filter)).toThrow();
  });
});

describe('sending', () => {
  it('sends a conversion once, with what the device reported, and records it', async () => {
    seedUser();
    seedEvent('e1');
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('sent');

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe(`https://graph.facebook.com/v23.0/123456789012345/events?access_token=${TOKEN}`);
    const event = expectValidMetaRequestBody(calls[0].body, nowMs);
    expect(event).toMatchObject({
      event_name: 'Subscribe',
      event_id: 'txn-e1',
      event_time: Math.floor((T0 - 5 * MIN) / 1000),
      user_data: { anon_id: 'ANON-INSTALL-0001' },
      app_data: { advertiser_tracking_enabled: 1, application_tracking_enabled: 1 },
      custom_data: { currency: 'USD', value: 29.99 },
    });
    expect(event.app_data.extinfo.slice(0, 5)).toEqual(['i2', 'com.inov8rlabs.apps.fitcircle', '1.2.2', '120', '18.2']);
    expect('test_event_code' in calls[0].body).toBe(false);

    expect(row('e1')).toMatchObject({
      user_id: U,
      event_name: 'Subscribe',
      event_id: 'txn-e1',
      event_at: iso(T0 - 5 * MIN),
      status: 'sent',
      attempts: 1,
      value: 29.99,
      currency: 'USD',
      http_status: 200,
      error: null,
      skip_reason: null,
      sent_at: iso(T0),
      locked_until: null,
      next_attempt_at: null,
    });

    // Redelivery of the webhook and later cron runs do nothing more.
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('done');
    nowMs += DAY;
    await MetaConversionService.runBatch({}, deps());
    expect(calls).toHaveLength(1);
  });

  it('the test event code is sent only when configured', async () => {
    seedUser();
    seedEvent('e1');
    await MetaConversionService.sendForEventId('e1', deps({ ...ENV, META_CAPI_TEST_EVENT_CODE: 'TEST123', META_CAPI_GRAPH_VERSION: 'v24.0' }));
    expect(calls[0].body.test_event_code).toBe('TEST123');
    expect(calls[0].url).toContain('/v24.0/');
  });

  it('events that are not server conversions get no row and no request', async () => {
    seedUser();
    seedEvent('renewal', {}, { is_trial_conversion: false });
    seedEvent('lifetime', { type: 'NON_RENEWING_PURCHASE' }, { is_trial_conversion: false, price: 99 });
    seedEvent('sandbox', { environment: 'SANDBOX' });
    seedEvent('web', { store: 'STRIPE' });
    for (const id of ['renewal', 'lifetime', 'sandbox', 'web']) expect(await MetaConversionService.sendForEventId(id, deps())).toBe('no_conversion');
    expect(await MetaConversionService.sendForEventId('missing', deps())).toBe('not_found');
    expect(db.rows('meta_conversion_sends')).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('kill switch and configuration', () => {
  it('META_CAPI_ENABLED off: nothing is read, written or sent, by any driver', async () => {
    seedUser();
    seedEvent('e1');
    for (const env of [{}, { ...ENV, META_CAPI_ENABLED: 'false' }, { ...ENV, META_CAPI_ENABLED: undefined }, { META_CAPI_ENABLED: 'true' }, { ...ENV, META_CAPI_ACCESS_TOKEN: '' }]) {
      expect(MetaConversionService.enabled(env)).toBe(false);
      expect(await MetaConversionService.sendForEventId('e1', deps(env))).toBe('disabled');
      expect(await MetaConversionService.flushUser(U, deps(env))).toEqual({ disabled: 1 });
      const batch = await MetaConversionService.runBatch({}, deps(env));
      expect(batch).toMatchObject({ discovered: 0, processed: 0 });
      expect(['disabled', 'not_configured']).toContain(batch.status);
    }
    expect(db.usedColumns.size).toBe(0);
    expect(db.rows('meta_conversion_sends')).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('switching it off stops retries that were already queued; switching it on again resumes them', async () => {
    seedUser();
    seedEvent('e1');
    replies = [SERVER_ERROR];
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('retry');
    nowMs += HOUR;
    expect((await MetaConversionService.runBatch({}, deps({ ...ENV, META_CAPI_ENABLED: 'false' }))).status).toBe('disabled');
    expect(calls).toHaveLength(1);
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ sent: 1 });
    expect(calls).toHaveLength(2);
  });

  it('before migration 152 nothing is queued or sent', async () => {
    seedUser();
    seedEvent('e1');
    db.missingColumns.meta_conversion_sends = new Set(migration152Columns().meta_conversion_sends);
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('unavailable');
    expect(await MetaConversionService.runBatch({}, deps())).toMatchObject({ status: 'unavailable', processed: 0, stopped: 'unavailable' });
    expect(await MetaConversionService.flushUser(U, deps())).toEqual({ unavailable: 1 });
    expect(await MetaConversionService.endPendingForUser(U, 'tracking_denied', nowMs)).toBe(0);
    expect(db.rows('meta_conversion_sends')).toEqual([]);
    expect(calls).toEqual([]);
    db.missingColumns = {};
  });
});

describe('retries', () => {
  it('retries after a transient failure, with backoff, the same event id and the same event time', async () => {
    seedUser();
    seedEvent('e1');
    replies = [SERVER_ERROR];
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('retry');
    expect(row('e1')).toMatchObject({
      status: 'pending',
      attempts: 1,
      http_status: 500,
      error: 'HTTP 500 · code 2 · Service temporarily unavailable',
      next_attempt_at: iso(T0 + META_RETRY_BACKOFF_MS[0]),
      first_attempt_at: iso(T0),
      locked_until: null,
    });

    // Not due yet: the cron leaves it alone.
    nowMs = T0 + 30_000;
    expect((await MetaConversionService.runBatch({}, deps())).processed).toBe(0);
    expect(calls).toHaveLength(1);

    nowMs = T0 + META_RETRY_BACKOFF_MS[0];
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ sent: 1 });
    expect(calls).toHaveLength(2);
    expect(calls[1].body.data[0].event_id).toBe(calls[0].body.data[0].event_id);
    expect(calls[1].body.data[0].event_time).toBe(calls[0].body.data[0].event_time);
    expectValidMetaRequestBody(calls[1].body, nowMs);
    expect(row('e1')).toMatchObject({ status: 'sent', attempts: 2, error: null, first_attempt_at: iso(T0) });
  });

  it('a timeout / network error is transient, and the token never reaches the row', async () => {
    seedUser();
    seedEvent('e1');
    const timeout = Object.assign(new Error(`request to https://graph.facebook.com/?access_token=${TOKEN} timed out`), { name: 'TimeoutError' });
    replies = [timeout];
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('retry');
    expect(row('e1')).toMatchObject({ status: 'pending', attempts: 1, http_status: null, error: 'network TimeoutError' });
    expect(JSON.stringify(db.rows('meta_conversion_sends'))).not.toContain(TOKEN);
  });

  it('gives up after the last attempt: exactly META_MAX_ATTEMPTS requests, then failed for good', async () => {
    seedUser();
    seedEvent('e1');
    replies = Array.from({ length: 20 }, () => SERVER_ERROR);
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('retry');
    // The cron runs every 15 minutes: each retry goes out when its backoff is over.
    const sentAt = [0];
    for (const wait of META_RETRY_BACKOFF_MS) {
      nowMs += wait - MIN;
      expect((await MetaConversionService.runBatch({}, deps())).processed).toBe(0);
      nowMs += MIN;
      await MetaConversionService.runBatch({}, deps());
      sentAt.push(nowMs - T0);
    }
    expect(calls.map((c) => c.atMs - T0)).toEqual(sentAt);
    expect(calls).toHaveLength(META_MAX_ATTEMPTS);
    expect(new Set(calls.map((c) => c.body.data[0].event_id)).size).toBe(1);
    expect(new Set(calls.map((c) => c.body.data[0].event_time)).size).toBe(1);
    expect(row('e1')).toMatchObject({ status: 'failed', skip_reason: 'max_attempts', attempts: META_MAX_ATTEMPTS, locked_until: null, next_attempt_at: null });
    for (let i = 0; i < 5; i++) {
      nowMs += DAY;
      await MetaConversionService.runBatch({}, deps());
    }
    expect(calls).toHaveLength(META_MAX_ATTEMPTS);
  });

  it('stops retrying 47 h after the first unconfirmed request, even with attempts left (Meta only drops a repeat for 48 h)', async () => {
    seedUser();
    seedEvent('e1');
    replies = Array.from({ length: 20 }, () => SERVER_ERROR);
    await MetaConversionService.sendForEventId('e1', deps());
    // The cron was down for a while between retries.
    for (let i = 0; i < 10; i++) {
      nowMs += 13 * HOUR;
      await MetaConversionService.runBatch({}, deps());
    }
    expect(calls.map((c) => (c.atMs - T0) / HOUR)).toEqual([0, 13, 26, 39]);
    expect(row('e1')).toMatchObject({ status: 'failed', skip_reason: 'unconfirmed_attempt', attempts: 4 });
  });

  it('does not retry after a permanent failure', async () => {
    seedUser();
    seedEvent('e1');
    replies = [BAD_REQUEST];
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('failed');
    expect(row('e1')).toMatchObject({ status: 'failed', skip_reason: 'rejected', attempts: 1, http_status: 400, error: 'HTTP 400 · code 100 · OAuthException · Invalid parameter', next_attempt_at: null });
    for (let i = 0; i < 5; i++) {
      nowMs += DAY;
      await MetaConversionService.runBatch({}, deps());
    }
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('done');
    expect(calls).toHaveLength(1);
  });

  it('refused credentials: the attempt is not counted, the batch stops, the token is not stored', async () => {
    seedUser();
    seedEvent('e1');
    seedEvent('e2');
    seedEvent('e3');
    replies = [BAD_TOKEN, BAD_TOKEN, BAD_TOKEN];
    const batch = await MetaConversionService.runBatch({}, deps());
    expect(batch).toMatchObject({ status: 'ok', discovered: 3, processed: 1, results: { config_error: 1 }, stopped: 'config_error' });
    expect(calls).toHaveLength(1);
    const tried = db.rows('meta_conversion_sends').filter((r) => r.http_status === 401);
    expect(tried).toHaveLength(1);
    expect(tried[0]).toMatchObject({ status: 'pending', attempts: 0, first_attempt_at: null, locked_until: null, next_attempt_at: iso(T0 + META_CONFIG_ERROR_RECHECK_MS) });
    expect(tried[0].error).toBe('HTTP 401 · code 190 · OAuthException · Malformed access token [redacted]');
    expect(JSON.stringify(db.rows('meta_conversion_sends'))).not.toContain(TOKEN);

    // Fixed credentials: everything goes out, nothing was lost.
    nowMs += META_CONFIG_ERROR_RECHECK_MS;
    replies = [];
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ sent: 3 });
    expect(db.rows('meta_conversion_sends').map((r) => r.attempts)).toEqual([1, 1, 1]);
  });
});

describe('lease: rows stuck in sending', () => {
  it('an attempt that died mid-flight is reclaimed after the lease and repeated with the same event id', async () => {
    seedUser();
    seedEvent('e1');
    // The function dies after the request left: the outcome is never written.
    duringRequest = () => {
      db.failWhen = (table, op) => table === 'meta_conversion_sends' && op === 'update';
    };
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('error');
    db.failWhen = null;
    duringRequest = null;
    expect(row('e1')).toMatchObject({ status: 'sending', attempts: 1, locked_until: iso(T0 + META_LEASE_MS), first_attempt_at: iso(T0) });

    // While the lease runs nobody else touches the row.
    nowMs = T0 + META_LEASE_MS - 1000;
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('busy');
    expect((await MetaConversionService.runBatch({}, deps())).processed).toBe(0);
    expect(calls).toHaveLength(1);

    nowMs = T0 + META_LEASE_MS + 1000;
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ sent: 1 });
    expect(calls).toHaveLength(2);
    expect(calls[1].body.data[0]).toEqual(calls[0].body.data[0]);
    expect(row('e1')).toMatchObject({ status: 'sent', attempts: 2, first_attempt_at: iso(T0), locked_until: null });
  });

  it('a dead attempt is not repeated once Meta would no longer drop the repeat (48 h)', async () => {
    seedUser();
    seedEvent('e1', { event_timestamp: iso(T0 - 3 * DAY) });
    db.rows('meta_conversion_sends').push({
      subscription_event_id: 'e1',
      user_id: U,
      event_name: 'Subscribe',
      event_id: 'txn-e1',
      event_at: iso(T0 - 3 * DAY),
      status: 'sending',
      attempts: 1,
      locked_until: iso(T0 - META_DEDUP_WINDOW_MS),
      first_attempt_at: iso(T0 - META_DEDUP_WINDOW_MS - MIN),
      next_attempt_at: null,
      updated_at: iso(T0 - META_DEDUP_WINDOW_MS - MIN),
    });
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ failed: 1 });
    expect(row('e1')).toMatchObject({ status: 'failed', skip_reason: 'unconfirmed_attempt', locked_until: null });
    expect(calls).toEqual([]);
  });

  it('a reclaimed row whose user withdrew meanwhile is ended, not sent', async () => {
    seedUser(U, allowed({ fb_anon_id: null, meta_advertiser_tracking: 'disabled' }));
    seedEvent('e1');
    db.rows('meta_conversion_sends').push({
      subscription_event_id: 'e1',
      user_id: U,
      event_name: 'Subscribe',
      event_id: 'txn-e1',
      event_at: iso(T0 - 5 * MIN),
      status: 'sending',
      attempts: 1,
      locked_until: iso(T0 - MIN),
      first_attempt_at: iso(T0 - 3 * MIN),
      next_attempt_at: null,
      updated_at: iso(T0 - 3 * MIN),
    });
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ skipped: 1 });
    expect(row('e1')).toMatchObject({ status: 'skipped', skip_reason: 'tracking_denied', locked_until: null });
    expect(calls).toEqual([]);
  });
});

describe('idempotency', () => {
  it('two callers that both read the row as pending: exactly one request', async () => {
    seedUser();
    seedEvent('e1');
    // Hold each caller's first update (its claim) until both have arrived there.
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    db.beforeRun = async (table, op) => {
      if (table !== 'meta_conversion_sends' || op !== 'update' || arrived >= 2) return;
      arrived += 1;
      if (arrived === 2) release();
      await gate;
    };
    const results = await Promise.all([MetaConversionService.sendForEventId('e1', deps()), MetaConversionService.sendForEventId('e1', deps())]);
    db.beforeRun = null;
    expect(arrived).toBe(2);
    expect([...results].sort()).toEqual(['busy', 'sent']);
    expect(calls).toHaveLength(1);
    expect(db.rows('meta_conversion_sends')).toHaveLength(1);
    expect(row('e1')).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('the webhook and the cron at the same moment: one request', async () => {
    seedUser();
    seedEvent('e1');
    const [webhook, batch] = await Promise.all([MetaConversionService.sendForEventId('e1', deps()), MetaConversionService.runBatch({}, deps())]);
    expect(calls).toHaveLength(1);
    expect(row('e1')).toMatchObject({ status: 'sent', attempts: 1 });
    expect([webhook, ...Object.keys(batch.results)].filter((r) => r === 'sent')).toHaveLength(1);
  });

  it('one store transaction delivered under two RevenueCat event ids is sent once', async () => {
    seedUser();
    seedEvent('e1', {}, { transaction_id: 'txn-shared' });
    seedEvent('e1-again', {}, { transaction_id: 'txn-shared' });
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('sent');
    expect(await MetaConversionService.sendForEventId('e1-again', deps())).toBe('done');
    nowMs += HOUR;
    expect((await MetaConversionService.runBatch({}, deps())).processed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(db.rows('meta_conversion_sends')).toHaveLength(1);
  });
});

describe('waiting for the device, expiry', () => {
  it('a conversion that arrives before the device reported waits, and is sent once the anon id arrives', async () => {
    seedUser(U, null);
    seedEvent('e1');
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('waiting');
    expect(row('e1')).toMatchObject({ status: 'pending', skip_reason: 'no_tracking_signal', attempts: 0, next_attempt_at: iso(T0 + META_WAIT_RECHECK_MS) });
    expect(row('e1').first_attempt_at ?? null).toBeNull();
    expect(calls).toEqual([]);

    // ATT prompt not answered yet: still waiting, and no id is kept.
    nowMs = T0 + 10 * MIN;
    expect((await report({ ...YES, advertiserTracking: 'undetermined' }, 'ANON-INSTALL-0001')).metaTracking).toEqual({ consent: 'undetermined', anonIdChanged: false });
    expect(attribution().fb_anon_id).toBeNull();
    expect(await MetaConversionService.flushUser(U, deps())).toEqual({ waiting: 1 });
    expect(row('e1')).toMatchObject({ status: 'pending', skip_reason: 'tracking_undetermined' });
    expect(calls).toEqual([]);

    // The person allows tracking: the report carries the anon id and the row goes out at once,
    // although its next scheduled check is hours away.
    nowMs = T0 + 20 * MIN;
    expect((await report(YES, 'ANON-INSTALL-0001')).metaTracking).toEqual({ consent: 'allowed', anonIdChanged: true });
    expect(await MetaConversionService.flushUser(U, deps())).toEqual({ sent: 1 });
    expect(calls).toHaveLength(1);
    const event = expectValidMetaRequestBody(calls[0].body, nowMs);
    expect(event.user_data.anon_id).toBe('ANON-INSTALL-0001');
    // The time of the purchase, not the time it was finally sent.
    expect(event.event_time).toBe(Math.floor((T0 - 5 * MIN) / 1000));
    expect(row('e1')).toMatchObject({ status: 'sent', attempts: 1, skip_reason: null });
  });

  it('the cron re-checks a waiting row at its check time (no flush needed)', async () => {
    seedUser(U, null);
    seedEvent('e1');
    await MetaConversionService.sendForEventId('e1', deps());
    Object.assign(attribution(), allowed({ meta_reported_at: iso(T0 + HOUR) }));
    nowMs = T0 + META_WAIT_RECHECK_MS - MIN;
    expect((await MetaConversionService.runBatch({}, deps())).processed).toBe(0);
    nowMs = T0 + META_WAIT_RECHECK_MS;
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ sent: 1 });
  });

  it('a flush does not jump the backoff of a row that is retrying', async () => {
    seedUser();
    seedEvent('e1');
    replies = [SERVER_ERROR];
    await MetaConversionService.sendForEventId('e1', deps());
    nowMs += 10_000;
    expect(await MetaConversionService.flushUser(U, deps())).toEqual({ busy: 1 });
    expect(calls).toHaveLength(1);
  });

  it('expires by age: a row still waiting after 7 days is never sent, not even with a fresh time', async () => {
    seedUser(U, null);
    seedEvent('e1');
    await MetaConversionService.sendForEventId('e1', deps());
    // The anon id arrives too late.
    nowMs = T0 - 5 * MIN + META_MAX_EVENT_AGE_MS + MIN;
    await report(YES, 'ANON-INSTALL-0001');
    expect(await MetaConversionService.flushUser(U, deps())).toEqual({ expired: 1 });
    expect(row('e1')).toMatchObject({ status: 'expired', skip_reason: 'event_too_old', attempts: 0, next_attempt_at: null });
    nowMs += DAY;
    await MetaConversionService.runBatch({}, deps());
    expect(calls).toEqual([]);
  });

  it('expires by age during retries too, and an old event arriving late gets no request', async () => {
    seedUser();
    seedEvent('retrying', { event_timestamp: iso(T0 - 6 * DAY - 23 * HOUR) });
    replies = [SERVER_ERROR];
    expect(await MetaConversionService.sendForEventId('retrying', deps())).toBe('retry');
    nowMs = T0 + 2 * HOUR;
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ expired: 1 });
    expect(row('retrying')).toMatchObject({ status: 'expired', skip_reason: 'event_too_old', attempts: 1 });

    seedEvent('late', { event_timestamp: iso(nowMs - 8 * DAY) });
    expect(await MetaConversionService.sendForEventId('late', deps())).toBe('expired');
    expect(calls).toHaveLength(1);
  });

  it('an event without a timestamp is stamped once, when it is queued, and keeps that time on retries', async () => {
    seedUser();
    seedEvent('e1', { event_timestamp: null });
    replies = [SERVER_ERROR];
    await MetaConversionService.sendForEventId('e1', deps());
    expect(row('e1').event_at).toBe(iso(T0));
    nowMs = T0 + HOUR;
    await MetaConversionService.runBatch({}, deps());
    expect(calls.map((c) => c.body.data[0].event_time)).toEqual([Math.floor(T0 / 1000), Math.floor(T0 / 1000)]);
  });
});

describe('consent', () => {
  it('withdrawal: the stored anon id is cleared, unsent conversions end, nothing more is sent', async () => {
    seedUser();
    seedEvent('e1');
    replies = [SERVER_ERROR];
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('retry');
    expect(attribution().fb_anon_id).toBe('ANON-INSTALL-0001');

    // The person turns tracking off (ATT in Settings); the app reports it.
    nowMs = T0 + 30_000;
    const result = await report({ ...YES, advertiserTracking: 'disabled' }, null);
    expect(result.metaTracking).toEqual({ consent: 'denied', anonIdChanged: true });
    expect(attribution()).toMatchObject({ fb_anon_id: null, meta_advertiser_tracking: 'disabled', meta_application_tracking: 'enabled', meta_reported_at: iso(nowMs) });
    expect(row('e1')).toMatchObject({ status: 'skipped', skip_reason: 'tracking_denied', next_attempt_at: null });

    // New conversions of the same person are not sent either.
    seedEvent('e2', { event_timestamp: iso(nowMs) });
    expect(await MetaConversionService.sendForEventId('e2', deps())).toBe('skipped');
    expect(row('e2')).toMatchObject({ status: 'skipped', skip_reason: 'tracking_denied' });
    nowMs += DAY;
    await MetaConversionService.runBatch({}, deps());
    await MetaConversionService.flushUser(U, deps());
    expect(calls).toHaveLength(1);
  });

  it('a device that still sends its anon id with a refusal does not get it stored', async () => {
    seedUser();
    await report({ ...YES, applicationTracking: 'disabled' }, 'ANON-INSTALL-0001');
    expect(attribution()).toMatchObject({ fb_anon_id: null, meta_application_tracking: 'disabled' });
  });

  it('a withdrawal that arrives while a request is in flight ends the row afterwards', async () => {
    seedUser();
    seedEvent('e1');
    replies = [SERVER_ERROR];
    duringRequest = async () => {
      duringRequest = null;
      await report({ ...YES, advertiserTracking: 'disabled' }, null);
    };
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('retry');
    nowMs += HOUR;
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ skipped: 1 });
    expect(row('e1')).toMatchObject({ status: 'skipped', skip_reason: 'tracking_denied' });
    expect(calls).toHaveLength(1);
  });

  it('allowing again later does not release what happened before: the consent floor', async () => {
    seedUser(U, allowed({ fb_anon_id: null, meta_advertiser_tracking: 'disabled' }));
    // Purchased while refused, not looked at yet (the after-response task was lost).
    seedEvent('during-refusal', { event_timestamp: iso(T0 - 5 * MIN) });
    nowMs = T0 + HOUR;
    await report(YES, 'ANON-INSTALL-0001');
    expect(attribution()).toMatchObject({ fb_anon_id: 'ANON-INSTALL-0001', meta_consent_floor: iso(nowMs) });
    seedEvent('after', { event_timestamp: iso(nowMs + MIN) });
    nowMs += 2 * MIN;
    const batch = await MetaConversionService.runBatch({}, deps());
    expect(batch.discovered).toBe(2);
    expect(row('during-refusal')).toMatchObject({ status: 'skipped', skip_reason: 'before_consent' });
    expect(row('after')).toMatchObject({ status: 'sent' });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.data[0].event_id).toBe('txn-after');
  });

  it('anon id rotation: the latest reported id is the one used, also for a retry', async () => {
    seedUser();
    seedEvent('e1');
    replies = [SERVER_ERROR];
    await MetaConversionService.sendForEventId('e1', deps());
    expect(calls[0].body.data[0].user_data.anon_id).toBe('ANON-INSTALL-0001');

    // Reinstall: the SDK hands out a new id; the app reports it.
    nowMs = T0 + 30_000;
    expect((await report(YES, 'ANON-INSTALL-0002')).metaTracking).toEqual({ consent: 'allowed', anonIdChanged: true });
    expect(attribution().fb_anon_id).toBe('ANON-INSTALL-0002');

    nowMs = T0 + HOUR;
    await MetaConversionService.runBatch({}, deps());
    seedEvent('e2', { event_timestamp: iso(nowMs) });
    await MetaConversionService.sendForEventId('e2', deps());
    expect(calls.slice(1).map((c) => c.body.data[0].user_data.anon_id)).toEqual(['ANON-INSTALL-0002', 'ANON-INSTALL-0002']);
    expect(JSON.stringify(calls.slice(1))).not.toContain('ANON-INSTALL-0001');
    // Same conversion, same dedup key, whichever id it went out under.
    expect(calls[1].body.data[0].event_id).toBe(calls[0].body.data[0].event_id);
  });

  it('an anon id stored by an older build, without a tracking report, is never used', async () => {
    seedUser(U, { fb_anon_id: 'ANON-INSTALL-0001' });
    seedEvent('e1');
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('waiting');
    // A report from such a build changes nothing.
    const result = await AdsAttributionService.record(U, attributionBodySchema.parse({ platform: 'ios', source: 'organic', fbAnonId: 'ANON-INSTALL-0009' }), new Date(nowMs));
    expect(result.metaTracking).toBeNull();
    expect(attribution().fb_anon_id).toBe('ANON-INSTALL-0001');
    expect(attribution().meta_reported_at).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('a tracking report older than 30 days no longer allows sending', async () => {
    seedUser(U, allowed({ meta_reported_at: iso(T0 - 31 * DAY) }));
    seedEvent('e1');
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('waiting');
    expect(row('e1').skip_reason).toBe('stale_tracking_signal');
    expect(calls).toEqual([]);
  });

  it('never sends for the UK, test accounts, or people who opted out of sharing; a purchase from the other store waits', async () => {
    seedUser();
    seedEvent('uk-store', {}, { country_code: 'GB' });
    expect(await MetaConversionService.sendForEventId('uk-store', deps())).toBe('skipped');
    expect(row('uk-store').skip_reason).toBe('uk_excluded');

    seedUser(U2, allowed(), { profile: { country_code: 'GB' } });
    seedEvent('uk-profile', { user_id: U2 });
    expect(await MetaConversionService.sendForEventId('uk-profile', deps())).toBe('skipped');
    expect(row('uk-profile').skip_reason).toBe('uk_excluded');

    const admin = '33333333-4444-4555-8666-777777777777';
    seedUser(admin, allowed(), { profile: { is_admin: true } });
    seedEvent('admin', { user_id: admin });
    expect(await MetaConversionService.sendForEventId('admin', deps())).toBe('skipped');
    expect(row('admin').skip_reason).toBe('test_user');

    const optedOut = '44444444-5555-4666-8777-888888888888';
    seedUser(optedOut);
    db.rows('privacy_settings').push({ id: 'p1', user_id: optedOut, do_not_sell: true, gpc_honored: false });
    seedEvent('opted-out', { user_id: optedOut });
    expect(await MetaConversionService.sendForEventId('opted-out', deps())).toBe('skipped');
    expect(row('opted-out').skip_reason).toBe('do_not_sell');

    seedEvent('no-user', { user_id: null });
    expect(await MetaConversionService.sendForEventId('no-user', deps())).toBe('skipped');
    expect(row('no-user').skip_reason).toBe('no_user');

    seedEvent('android', { store: 'PLAY_STORE' });
    expect(await MetaConversionService.sendForEventId('android', deps())).toBe('waiting');
    expect(row('android').skip_reason).toBe('platform_mismatch');
    expect(calls).toEqual([]);
  });

  it('fails closed: when the opt-out setting cannot be read, nothing is sent and the row is looked at later', async () => {
    seedUser();
    seedEvent('e1');
    seedEvent('e2');
    db.failing.add('privacy_settings');
    expect(await MetaConversionService.sendForEventId('e1', deps())).toBe('error');
    const batch = await MetaConversionService.runBatch({}, deps());
    expect(batch.results).toEqual({ error: 2 });
    expect(calls).toEqual([]);
    // Postponed, so a row that keeps throwing cannot hold the head of the queue.
    expect(db.rows('meta_conversion_sends').map((r) => [r.status, r.attempts, r.next_attempt_at])).toEqual([
      ['pending', 0, iso(T0 + 15 * MIN)],
      ['pending', 0, iso(T0 + 15 * MIN)],
    ]);
    db.failing.clear();
    nowMs = T0 + 15 * MIN;
    expect((await MetaConversionService.runBatch({}, deps())).results).toEqual({ sent: 2 });
  });

  it('the web "do not sell or share" switch drops the id and ends unsent conversions; the device cannot undo it', async () => {
    seedUser();
    seedEvent('e1');
    replies = [SERVER_ERROR];
    await MetaConversionService.sendForEventId('e1', deps());
    db.rows('privacy_settings').push({ id: 'p1', user_id: U, do_not_sell: true, gpc_honored: false });
    await AdsAttributionService.optOutOfMetaSharing(U, new Date(nowMs));
    expect(attribution()).toMatchObject({ fb_anon_id: null, meta_application_tracking: 'disabled' });
    expect(row('e1')).toMatchObject({ status: 'skipped', skip_reason: 'do_not_sell' });

    nowMs += HOUR;
    expect((await report(YES, 'ANON-INSTALL-0001')).metaTracking).toEqual({ consent: 'denied', anonIdChanged: false });
    expect(attribution()).toMatchObject({ fb_anon_id: null, meta_application_tracking: 'disabled', meta_advertiser_tracking: 'enabled' });
    expect(calls).toHaveLength(1);
  });
});

describe('no double counting with the Meta SDK on the device', () => {
  const declared = (over: Record<string, unknown> = {}) => allowed({ meta_event_ids_since: iso(T0 - DAY), ...over });

  it('by default the server never sends what the app logs itself (StartTrial, paid Subscribe)', async () => {
    seedUser(U, declared());
    seedTrialStart('trial');
    seedEvent('paid', { type: 'INITIAL_PURCHASE' }, { is_trial_conversion: false, price: 9.99 });
    expect(await MetaConversionService.sendForEventId('trial', deps())).toBe('skipped');
    expect(await MetaConversionService.sendForEventId('paid', deps())).toBe('skipped');
    expect(row('trial')).toMatchObject({ event_name: 'StartTrial', status: 'skipped', skip_reason: 'device_reports' });
    expect(row('paid')).toMatchObject({ event_name: 'Subscribe', status: 'skipped', skip_reason: 'device_reports' });
    expect(calls).toEqual([]);
  });

  it('…while the first charge after a trial, which no app build logs, always comes from the server', async () => {
    seedUser(U, allowed());
    seedEvent('conversion');
    expect(await MetaConversionService.sendForEventId('conversion', deps())).toBe('sent');
    expect(calls[0].body.data[0].event_name).toBe('Subscribe');
  });

  it('with dedup on, builds already in people\'s hands (no event id) stay the only source', async () => {
    // Never declared the capability.
    seedUser(U, allowed());
    seedTrialStart('old-build');
    expect(await MetaConversionService.sendForEventId('old-build', deps(DEDUP_ENV))).toBe('skipped');
    expect(row('old-build').skip_reason).toBe('device_reports');

    // Updated only after the purchase: that purchase was logged without an event id.
    seedUser(U2, declared({ meta_event_ids_since: iso(T0) }));
    seedTrialStart('before-update', { user_id: U2, event_timestamp: iso(T0 - 5 * MIN) });
    expect(await MetaConversionService.sendForEventId('before-update', deps(DEDUP_ENV))).toBe('skipped');
    expect(row('before-update').skip_reason).toBe('device_reports');

    // Never reported at all.
    const silent = '55555555-6666-4777-8888-999999999999';
    seedUser(silent, null);
    seedTrialStart('silent', { user_id: silent });
    expect(await MetaConversionService.sendForEventId('silent', deps(DEDUP_ENV))).toBe('skipped');
    expect(calls).toEqual([]);
  });

  it('with dedup on and a build that declared event ids before the purchase: sent with the store transaction id the app attaches', async () => {
    seedUser(U, declared());
    db.rows('push_tokens').push({ id: 't1', user_id: U, platform: 'ios', is_active: true, client_features: ['icon_keys', META_EVENT_ID_FEATURE] });
    seedTrialStart('trial', {}, { transaction_id: '2000000999' });
    expect(await MetaConversionService.sendForEventId('trial', deps(DEDUP_ENV))).toBe('sent');
    const event = expectValidMetaRequestBody(calls[0].body, nowMs);
    expect(event).toMatchObject({ event_name: 'StartTrial', event_id: '2000000999', custom_data: { value: 0, currency: 'USD' } });
  });

  it('…unless another device of the user on that platform still runs a build without event ids', async () => {
    seedUser(U, declared());
    db.rows('push_tokens').push(
      { id: 't1', user_id: U, platform: 'ios', is_active: true, client_features: [META_EVENT_ID_FEATURE] },
      { id: 't2', user_id: U, platform: 'ios', is_active: true, client_features: ['icon_keys'] },
      // Not this platform / signed out: irrelevant.
      { id: 't3', user_id: U, platform: 'android', is_active: true, client_features: [] },
      { id: 't4', user_id: U, platform: 'ios', is_active: false, client_features: [] }
    );
    seedTrialStart('trial');
    expect(await MetaConversionService.sendForEventId('trial', deps(DEDUP_ENV))).toBe('skipped');
    expect(row('trial').skip_reason).toBe('legacy_device');
    db.rows('push_tokens').splice(1, 1);
    seedTrialStart('trial-2');
    expect(await MetaConversionService.sendForEventId('trial-2', deps(DEDUP_ENV))).toBe('sent');
    expect(calls).toHaveLength(1);
  });

  it('…and only inside Meta\'s 48 h dedup window: a waiting row past it expires', async () => {
    seedUser(U, declared({ fb_anon_id: null, meta_advertiser_tracking: 'undetermined' }));
    seedTrialStart('trial');
    expect(await MetaConversionService.sendForEventId('trial', deps(DEDUP_ENV))).toBe('waiting');
    nowMs = T0 + META_DEDUP_WINDOW_MS;
    await report(YES, 'ANON-INSTALL-0001', META_EVENT_ID_FEATURE);
    expect(await MetaConversionService.flushUser(U, deps(DEDUP_ENV))).toEqual({ expired: 1 });
    expect(row('trial')).toMatchObject({ status: 'expired', skip_reason: 'dedup_window_passed' });
    expect(calls).toEqual([]);
  });

  it('one-time purchases are never sent from the server', async () => {
    seedUser(U, declared());
    seedEvent('lifetime', { type: 'NON_RENEWING_PURCHASE' }, { is_trial_conversion: false, price: 99 });
    expect(await MetaConversionService.sendForEventId('lifetime', deps(DEDUP_ENV))).toBe('no_conversion');
    expect(await MetaConversionService.runBatch({}, deps(DEDUP_ENV))).toMatchObject({ discovered: 0, processed: 0 });
    expect(calls).toEqual([]);
  });
});

describe('cron batch', () => {
  it('queues recent conversions the webhook path lost, and nothing else', async () => {
    seedUser();
    seedEvent('lost-1');
    seedEvent('lost-2', { event_timestamp: iso(T0 - 2 * DAY) });
    seedEvent('too-old', { event_timestamp: iso(T0 - 8 * DAY) });
    seedEvent('renewal', {}, { is_trial_conversion: false });
    seedEvent('sandbox', { environment: 'SANDBOX' });
    const batch = await MetaConversionService.runBatch({}, deps());
    expect(batch).toMatchObject({ status: 'ok', discovered: 2, processed: 2, results: { sent: 2 }, stopped: 'done' });
    expect(db.rows('meta_conversion_sends').map((r) => r.subscription_event_id).sort()).toEqual(['lost-1', 'lost-2']);
    // A second run finds nothing new.
    expect(await MetaConversionService.runBatch({}, deps())).toMatchObject({ discovered: 0, processed: 0 });
    expect(calls).toHaveLength(2);
  });

  it('time budget: no row is started after it, and the rest stays for the next run', async () => {
    seedUser();
    for (let i = 1; i <= 6; i++) seedEvent(`e${i}`, { event_timestamp: iso(T0 - i * MIN) });
    // Every request takes 9 s.
    duringRequest = () => {
      nowMs += 9_000;
    };
    const batch = await MetaConversionService.runBatch({}, deps());
    // Rows start at 0 s, 9 s and 18 s; at 27 s the 20 s budget is spent.
    expect(batch).toMatchObject({ discovered: 6, processed: 3, results: { sent: 3 }, stopped: 'budget', elapsedMs: 27_000 });
    expect(calls).toHaveLength(3);
    expect(db.rows('meta_conversion_sends').filter((r) => r.status === 'pending' && r.attempts === 0)).toHaveLength(3);

    duringRequest = null;
    expect(await MetaConversionService.runBatch({}, deps())).toMatchObject({ processed: 3, results: { sent: 3 }, stopped: 'done' });
  });

  it('the budget cannot be raised by a caller, and the batch size is capped', async () => {
    seedUser();
    for (let i = 1; i <= 4; i++) seedEvent(`e${i}`, { event_timestamp: iso(T0 - i * MIN) });
    duringRequest = () => {
      nowMs += META_BATCH_BUDGET_MS;
    };
    expect(await MetaConversionService.runBatch({ budgetMs: 10 * 60_000 }, deps())).toMatchObject({ processed: 1, stopped: 'budget' });
    duringRequest = null;
    expect(await MetaConversionService.runBatch({ limit: 2 }, deps())).toMatchObject({ processed: 2, stopped: 'done' });
    expect(META_BATCH_LIMIT).toBeLessThanOrEqual(25);
  });

  it('with a zero budget it still queues but sends nothing', async () => {
    seedUser();
    seedEvent('e1');
    expect(await MetaConversionService.runBatch({ budgetMs: 0 }, deps())).toMatchObject({ discovered: 1, processed: 0, stopped: 'budget' });
    expect(calls).toEqual([]);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});

import { AdsFakeDb, setAdsDb } from '@/lib/ads/__tests__/fake-db';
import { expectFitsSchema } from '@/lib/ads/__tests__/meta-test-helpers';
import { META_REQUEST_TIMEOUT_MS } from '@/lib/ads/meta/conversions';
import { META_BATCH_BUDGET_MS, META_BATCH_LIMIT, MetaConversionService } from '@/lib/ads/services/meta-conversion-service';

import { GET, maxDuration } from '../route';

const req = (auth?: string, qs = '') =>
  new NextRequest(`https://fitcircle.test/api/cron/ads/meta-conversions${qs}`, { headers: auth ? { authorization: auth } : {} });

const U = '11111111-2222-4333-8444-555555555555';
let db: AdsFakeDb;
let fetchSpy: ReturnType<typeof vi.fn>;

function enable() {
  vi.stubEnv('META_CAPI_ENABLED', 'true');
  vi.stubEnv('META_DATASET_ID', '123456789012345');
  vi.stubEnv('META_CAPI_ACCESS_TOKEN', 'test-access-token-not-real');
}

beforeEach(() => {
  db = new AdsFakeDb();
  setAdsDb(db);
  vi.stubEnv('CRON_SECRET', 'cron');
  vi.stubEnv('ADMIN_API_SECRET', 'admin');
  vi.stubEnv('META_CAPI_ENABLED', '');
  vi.stubEnv('META_DATASET_ID', '');
  vi.stubEnv('META_CAPI_ACCESS_TOKEN', '');
  // Nothing here may reach Meta: every request is answered by this stub.
  fetchSpy = vi.fn(async () => ({ status: 200, ok: true, json: async () => ({ events_received: 1 }) }));
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  expectFitsSchema(db);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GET /api/cron/ads/meta-conversions', () => {
  it('401 without the cron secret (the admin secret is not accepted; no secret configured is not open)', async () => {
    enable();
    const run = vi.spyOn(MetaConversionService, 'runBatch');
    expect((await GET(req())).status).toBe(401);
    expect((await GET(req('Bearer nope'))).status).toBe(401);
    expect((await GET(req('Bearer admin'))).status).toBe(401);
    expect((await GET(req('cron'))).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await GET(req('Bearer '))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
    expect(db.usedColumns.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is a no-op while the Meta env vars are unset: no database access, no request', async () => {
    const run = vi.spyOn(MetaConversionService, 'runBatch');
    db.rows('subscription_events').push({ id: 'e1', user_id: U, type: 'RENEWAL', store: 'APP_STORE', environment: 'PRODUCTION', event_timestamp: new Date().toISOString(), raw: { is_trial_conversion: true, price: 29.99, transaction_id: 't1' } });
    const res = await GET(req('Bearer cron'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { status: 'disabled' } });
    // Configured but the kill switch is off: the same.
    vi.stubEnv('META_DATASET_ID', '123456789012345');
    vi.stubEnv('META_CAPI_ACCESS_TOKEN', 'test-access-token-not-real');
    vi.stubEnv('META_CAPI_ENABLED', 'false');
    expect(await (await GET(req('Bearer cron'))).json()).toEqual({ success: true, data: { status: 'disabled' } });
    expect(run).not.toHaveBeenCalled();
    expect(db.usedColumns.size).toBe(0);
    expect(db.rows('meta_conversion_sends')).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('runs one batch with the fixed budget and batch size; query parameters cannot change them', async () => {
    enable();
    const run = vi.spyOn(MetaConversionService, 'runBatch').mockResolvedValue({ status: 'ok', discovered: 0, processed: 0, results: {}, stopped: 'done', elapsedMs: 3 });
    const res = await GET(req('Bearer cron', '?budgetMs=600000&limit=5000'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { status: 'ok', discovered: 0, processed: 0, results: {}, stopped: 'done', elapsedMs: 3 } });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ budgetMs: META_BATCH_BUDGET_MS, limit: META_BATCH_LIMIT });
  });

  it('time budget: the worst case (budget + one request timeout) is under half the function limit', () => {
    expect(maxDuration).toBe(60);
    expect(META_BATCH_BUDGET_MS).toBe(20_000);
    expect(META_BATCH_BUDGET_MS + META_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual((maxDuration * 1000) / 2);
  });

  it('end to end through the route: sends what is due and reports the counts', async () => {
    enable();
    const now = Date.now();
    db.rows('profiles').push({ id: U, email: 'member@customer.invalid', is_admin: false, country_code: 'US' });
    db.rows('user_attribution').push({
      user_id: U,
      channel: 'organic',
      platform: 'ios',
      source: 'organic',
      country: 'US',
      is_test: false,
      fb_anon_id: 'ANON-INSTALL-0001',
      meta_advertiser_tracking: 'enabled',
      meta_application_tracking: 'enabled',
      meta_install_platform: 'ios',
      meta_os_version: '18.2',
      meta_reported_at: new Date(now - 3_600_000).toISOString(),
    });
    db.rows('subscription_events').push({
      id: 'e1',
      user_id: U,
      type: 'RENEWAL',
      store: 'APP_STORE',
      environment: 'PRODUCTION',
      event_timestamp: new Date(now - 60_000).toISOString(),
      raw: { period_type: 'NORMAL', is_trial_conversion: true, price: 29.99, currency: 'USD', product_id: 'pro_annual', transaction_id: 't1' },
    });
    const body = await (await GET(req('Bearer cron'))).json();
    expect(body).toMatchObject({ success: true, data: { status: 'ok', discovered: 1, processed: 1, results: { sent: 1 }, stopped: 'done' } });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/^https:\/\/graph\.facebook\.com\/v23\.0\/123456789012345\/events\?access_token=/);
    expect(db.rows('meta_conversion_sends')[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('500 without details when the batch throws', async () => {
    enable();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(MetaConversionService, 'runBatch').mockRejectedValue(new Error('subscription_events read: secret detail'));
    const res = await GET(req('Bearer cron'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: 'Internal server error' });
  });

  it('is scheduled every 15 minutes in vercel.json', () => {
    const vercel = JSON.parse(readFileSync(join(process.cwd(), 'vercel.json'), 'utf8')) as { crons: { path: string; schedule: string }[] };
    expect(vercel.crons.filter((c) => c.path === '/api/cron/ads/meta-conversions')).toEqual([{ path: '/api/cron/ads/meta-conversions', schedule: '9,24,39,54 * * * *' }]);
  });
});

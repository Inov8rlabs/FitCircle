/**
 * /api/admin/ads/app-store-campaigns (Admin Tools "Apple campaign links" panel): auth, validation,
 * and that GET never reaches App Store Connect. No network: `fetch` fails the test if called, the
 * Apple key is unset (not_configured), and the configured paths use a spied service.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});
vi.mock('@/lib/middleware/mobile-auth', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return {
    requireMobileAuth: async (request: Request) => {
      const auth = request.headers.get('authorization') ?? '';
      const id = auth.startsWith('Bearer user:') ? auth.slice('Bearer user:'.length) : null;
      const profile = id ? getAdsDb().rows('profiles').find((p) => p.id === id) : null;
      if (!profile) throw new Error('Unauthorized');
      return { ...profile };
    },
  };
});

import { AdsFakeDb, setAdsDb } from '@/lib/ads/__tests__/fake-db';
import { AppStoreCampaignService } from '@/lib/ads/services/app-store-campaign-service';

import { GET, POST } from '../app-store-campaigns/route';

const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ASC_ENV = ['ASC_ANALYTICS_KEY_ID', 'ASC_ANALYTICS_PRIVATE_KEY', 'ASC_ANALYTICS_ISSUER_ID', 'ASC_ISSUER_ID'];
let db: AdsFakeDb;

const req = (opts: { as?: string; auth?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  new NextRequest('https://www.fitcircle.ai/api/admin/ads/app-store-campaigns', {
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.as ? { authorization: `Bearer user:${opts.as}` } : {}),
      ...(opts.auth ? { authorization: opts.auth } : {}),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
const post = (body: unknown, opts: { as?: string; auth?: string; headers?: Record<string, string> } = { as: ADMIN }) => POST(req({ ...opts, method: 'POST', body }));

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  db = new AdsFakeDb();
  setAdsDb(db);
  db.rows('profiles').push(
    { id: ADMIN, is_admin: true, email: 'ani@inov8rlabs.com', display_name: 'Ani', created_at: '2026-01-01T00:00:00Z' },
    { id: USER, is_admin: false, email: 'ben.real@gmail.com', display_name: 'Ben', created_at: '2026-01-01T00:00:00Z' }
  );
  process.env.ADMIN_API_SECRET = 'shh';
  for (const k of ASC_ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (u: unknown) => {
      throw new Error(`unexpected network call: ${String(u)}`);
    })
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.ADMIN_API_SECRET;
  for (const k of ASC_ENV) if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
});

describe('auth and validation', () => {
  it('401 signed out, 403 non-admin, on GET and POST', async () => {
    expect((await GET(req())).status).toBe(401);
    expect((await GET(req({ as: USER }))).status).toBe(403);
    expect((await post({ action: 'check' }, {})).status).toBe(401);
    expect((await post({ action: 'import' }, { as: USER })).status).toBe(403);
  });

  it('unknown action is 400 (after auth)', async () => {
    const r = await post({ action: 'delete' });
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe('VALIDATION_ERROR');
    expect((await post({})).status).toBe(400);
  });

  it('import with the API secret needs X-Admin-Actor; check does not', async () => {
    const r = await post({ action: 'import' }, { auth: 'Bearer shh' });
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe('missing_actor');
    expect((await post({ action: 'check' }, { auth: 'Bearer shh' })).status).toBe(200);
    expect((await post({ action: 'import' }, { auth: 'Bearer shh', headers: { 'X-Admin-Actor': 'ani@inov8rlabs.com' } })).status).toBe(200);
  });
});

describe('without the Apple key (no network)', () => {
  it('GET: status from the database only, configured:false', async () => {
    const r = await GET(req({ as: ADMIN }));
    expect(r.status).toBe(200);
    const { data } = await r.json();
    expect(data.status).toMatchObject({ configured: false, error: null, lock: null });
    expect(data.status.reports.map((x: any) => x.report)).toEqual(['subscription_event', 'app_download']);
  });

  it('check and import return not_configured and never call fetch', async () => {
    const c = await (await post({ action: 'check' })).json();
    expect(c.data.availability).toMatchObject({ status: 'not_configured', reports: [] });
    const i = await (await post({ action: 'import' })).json();
    expect(i.data.result).toMatchObject({ status: 'not_configured', reports: [] });
    expect(fetch).not.toHaveBeenCalled();
    expect(db.rows('app_store_report_days')).toHaveLength(0);
    expect(db.rows('app_store_import_lock')).toHaveLength(0);
  });
});

describe('with the key set (service spied, no network)', () => {
  beforeEach(() => {
    process.env.ASC_ANALYTICS_KEY_ID = 'TESTKEY';
    process.env.ASC_ANALYTICS_PRIVATE_KEY = 'test';
    process.env.ASC_ANALYTICS_ISSUER_ID = 'test-issuer';
  });

  it('GET never calls Apple: neither availability nor sync runs', async () => {
    const avail = vi.spyOn(AppStoreCampaignService, 'availability');
    const sync = vi.spyOn(AppStoreCampaignService, 'sync');
    const { data } = await (await GET(req({ as: ADMIN }))).json();
    expect(data.status.configured).toBe(true);
    expect(avail).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('check calls availability only (never sync); import calls sync once and returns fresh status', async () => {
    const avail = vi.spyOn(AppStoreCampaignService, 'availability').mockResolvedValue({ status: 'ok', error: null, since: '2026-12-07', weeklySince: '2026-11-26', reports: [] });
    const sync = vi.spyOn(AppStoreCampaignService, 'sync').mockResolvedValue({ status: 'ok', error: null, reports: [] });
    const c = await (await post({ action: 'check' })).json();
    expect(c.data.availability.status).toBe('ok');
    expect(avail).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();
    const i = await (await post({ action: 'import' })).json();
    expect(i.data.result.status).toBe('ok');
    expect(i.data.status.configured).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.mock.calls[0][0]).toEqual({ today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });

  it('a failed import is returned (200, status failed), not thrown', async () => {
    vi.spyOn(AppStoreCampaignService, 'sync').mockResolvedValue({ status: 'failed', error: 'forbidden: key lacks access', reports: [] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await post({ action: 'import' });
    expect(r.status).toBe(200);
    expect((await r.json()).data.result).toMatchObject({ status: 'failed', error: 'forbidden: key lacks access' });
  });
});

describe('schedule boundary', () => {
  it('the Apple import is NOT scheduled in vercel.json (scheduling is a separate, owner-approved change)', () => {
    const vercel = JSON.parse(readFileSync(join(process.cwd(), 'vercel.json'), 'utf8')) as { crons: { path: string }[] };
    expect(vercel.crons.length).toBeGreaterThan(0);
    expect(vercel.crons.map((c) => c.path)).not.toContain('/api/cron/ads/app-store-campaigns');
  });
});

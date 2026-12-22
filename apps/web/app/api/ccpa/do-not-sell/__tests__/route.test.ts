/**
 * POST /api/ccpa/do-not-sell — opting out also withdraws the server-side Meta conversions:
 * the stored Meta install id is dropped and unsent conversions end.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const U = '11111111-2222-4333-8444-555555555555';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});
vi.mock('@/lib/supabase-server', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return {
    createServerSupabase: async () => ({
      auth: { getUser: async () => ({ data: { user: signedIn ? { id: U } : null } }) },
      from: (table: string) => getAdsDb().client().from(table),
    }),
  };
});

import { AdsFakeDb, setAdsDb } from '@/lib/ads/__tests__/fake-db';
import { expectFitsSchema } from '@/lib/ads/__tests__/meta-test-helpers';
import { AdsAttributionService } from '@/lib/ads/services/attribution-service';

import { POST } from '../route';

let signedIn = true;
let db: AdsFakeDb;

const post = (body: unknown) =>
  POST(new NextRequest('https://www.fitcircle.ai/api/ccpa/do-not-sell', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

beforeEach(() => {
  signedIn = true;
  db = new AdsFakeDb();
  setAdsDb(db);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db.rows('user_attribution').push({
    user_id: U,
    channel: 'meta',
    platform: 'ios',
    source: 'meta',
    is_test: false,
    fb_anon_id: 'ANON-INSTALL-0001',
    meta_advertiser_tracking: 'enabled',
    meta_application_tracking: 'enabled',
  });
  db.rows('meta_conversion_sends').push(
    { subscription_event_id: 'waiting', user_id: U, event_name: 'Subscribe', event_id: 't1', status: 'pending', attempts: 0 },
    { subscription_event_id: 'sent', user_id: U, event_name: 'Subscribe', event_id: 't0', status: 'sent', attempts: 1 }
  );
});

afterEach(() => {
  // Only the Meta tables: this route's own privacy tables predate the schema check.
  const meta = new AdsFakeDb();
  for (const name of db.usedColumns) if (/^(user_attribution|meta_conversion_sends)\./.test(name)) meta.usedColumns.add(name);
  meta.tables = { user_attribution: db.rows('user_attribution'), meta_conversion_sends: db.rows('meta_conversion_sends') };
  expectFitsSchema(meta);
  vi.restoreAllMocks();
});

describe('POST /api/ccpa/do-not-sell', () => {
  it('opting out clears the Meta install id and ends unsent conversions', async () => {
    const res = await post({ optOut: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, do_not_sell: true });
    expect(db.rows('user_attribution')[0]).toMatchObject({ fb_anon_id: null, meta_application_tracking: 'disabled', meta_advertiser_tracking: 'enabled' });
    expect(db.rows('meta_conversion_sends').map((r) => [r.subscription_event_id, r.status, r.skip_reason ?? null])).toEqual([
      ['waiting', 'skipped', 'do_not_sell'],
      ['sent', 'sent', null],
    ]);
  });

  it('opting back in changes nothing here: the device must report again (and the consent floor applies)', async () => {
    const hook = vi.spyOn(AdsAttributionService, 'optOutOfMetaSharing');
    expect((await post({ optOut: false })).status).toBe(200);
    expect(hook).not.toHaveBeenCalled();
    expect(db.rows('user_attribution')[0].fb_anon_id).toBe('ANON-INSTALL-0001');
  });

  it('401 signed out, 400 on a bad body: nothing is touched', async () => {
    const hook = vi.spyOn(AdsAttributionService, 'optOutOfMetaSharing');
    expect((await post({ optOut: 'yes' })).status).toBe(400);
    signedIn = false;
    expect((await post({ optOut: true })).status).toBe(401);
    expect(hook).not.toHaveBeenCalled();
  });

  it('a failure in the Meta clean-up never fails the opt-out itself', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.failing.add('user_attribution');
    db.failing.add('meta_conversion_sends');
    const res = await post({ optOut: true });
    expect(res.status).toBe(200);
    expect(db.rows('privacy_settings')[0]).toMatchObject({ user_id: U, do_not_sell: true });
  });
});

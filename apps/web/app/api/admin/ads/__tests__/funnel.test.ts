/** GET /api/admin/ads/funnel: auth, validation, shape, and funnel totals = overview KPIs for the same range / channel. */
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
import { todayInTz } from '@/lib/ads/dates';

import { GET as funnel } from '../funnel/route';
import { GET as overview } from '../overview/route';

const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const A1 = '11111111-1111-4111-8111-111111111111';
const A2 = '22222222-2222-4222-8222-222222222222';
const G1 = '33333333-3333-4333-8333-333333333333';
const O1 = '44444444-4444-4444-8444-444444444444';
const U1 = '55555555-5555-4555-8555-555555555555';
const T1 = '66666666-6666-4666-8666-666666666666';
const TZ = 'America/New_York';
let db: AdsFakeDb;

const req = (url: string, as?: string) => new NextRequest(`https://www.fitcircle.ai${url}`, { headers: as ? { authorization: `Bearer user:${as}` } : {} });
const get = async (handler: typeof funnel, url: string) => {
  const res = await handler(req(url, ADMIN));
  expect(res.status).toBe(200);
  return (await res.json()).data;
};

const entity = (channel: string, platform: string, id: string) => ({
  channel,
  platform,
  level: 'campaign',
  external_id: id,
  parent_external_id: null,
  campaign_external_id: id,
  name: id,
  status: 'ENABLED',
  serving_status: 'RUNNING',
  bid_strategy: null,
  bid_amount: null,
  bid_currency: channel === 'openai_ads' ? 'CAD' : 'USD',
  daily_budget: null,
  total_budget: null,
  match_type: null,
  countries: null,
  start_at: null,
  end_at: null,
  creative: null,
  raw: {},
  synced_at: '2026-12-01T12:00:00Z',
});

beforeEach(() => {
  db = new AdsFakeDb();
  setAdsDb(db);
  process.env.ADS_REPORT_TIMEZONE = TZ;
  const today = todayInTz(TZ);
  const at = (h: number, m = 0) => `${today}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;
  const profile = (id: string, email: string) => ({ id, is_admin: false, email, created_at: at(15) });
  db.rows('profiles').push(
    { id: ADMIN, is_admin: true, email: 'ani@inov8rlabs.com', created_at: '2026-01-01T00:00:00Z' },
    { id: USER, is_admin: false, email: 'ben.real@gmail.com', created_at: '2026-01-01T00:00:00Z' },
    profile(A1, 'a1.real@gmail.com'),
    profile(A2, 'a2.real@gmail.com'),
    profile(G1, 'g1.real@gmail.com'),
    profile(O1, 'o1.real@gmail.com'),
    profile(U1, 'u1.real@gmail.com'),
    profile(T1, 'qa@example.com') // test user: left out
  );
  db.rows('ad_entities').push(entity('apple_ads', 'ios', 'C1'), entity('google_ads', 'android', 'GC1'), entity('openai_ads', 'ios', 'OC1'));
  const metric = (channel: string, id: string, spend: number, impressions: number, taps: number, installs: number, currency = 'USD') => ({
    channel,
    level: 'campaign',
    external_id: id,
    campaign_external_id: id,
    date: today,
    spend,
    currency,
    impressions,
    taps,
    installs,
  });
  db.rows('ad_metrics_daily').push(metric('apple_ads', 'C1', 30, 1200, 48, 6), metric('google_ads', 'GC1', 20, 4000, 40, 5), metric('openai_ads', 'OC1', 10, 2500, 15, 0, 'CAD'));
  const a = (user_id: string, channel: string, platform: string) => ({
    user_id,
    channel,
    platform,
    source: channel,
    campaign_external_id: channel === 'apple_ads' ? 'C1' : channel === 'google_ads' ? 'GC1' : null,
    ad_group_external_id: null,
    keyword_external_id: null,
    ad_external_id: null,
    is_test: false,
  });
  db.rows('user_attribution').push(a(A1, 'apple_ads', 'ios'), a(A2, 'apple_ads', 'ios'), a(G1, 'google_ads', 'android'), a(O1, 'organic', 'android'), a(T1, 'apple_ads', 'ios'));
  db.rows('food_log_entries').push(
    { id: 'f1', user_id: A1, created_at: at(16), input_method: 'photo', entry_type: 'food' },
    { id: 'f2', user_id: U1, created_at: at(16), input_method: 'manual', entry_type: 'water' }
  );
  db.rows('daily_tracking').push({ id: 'd1', user_id: A2, created_at: at(17), steps_source: 'manual' });
  db.rows('exercise_logs').push(
    { id: 'w1', user_id: A1, created_at: at(18), source: 'manual', is_deleted: false, status: 'completed' },
    { id: 'w2', user_id: G1, created_at: at(18), source: 'healthkit', is_deleted: false, status: 'completed' },
    { id: 'w3', user_id: A2, created_at: at(18), source: 'manual', is_deleted: false, status: 'in_progress' }
  );
  db.rows('fitcircles').push({ id: 'F1', visibility: 'private', status: 'active' });
  db.rows('fitcircle_members').push(
    { id: 'm1', fitcircle_id: 'F1', user_id: A1, invited_by: null, status: 'active', joined_at: at(15, 30), created_at: at(15, 30), dropped_at: null },
    { id: 'm2', fitcircle_id: 'F1', user_id: G1, invited_by: A1, status: 'active', joined_at: at(16, 30), created_at: at(16, 30), dropped_at: null }
  );
  db.rows('subscription_events').push(
    { id: 't1', user_id: A1, type: 'INITIAL_PURCHASE', store: 'APP_STORE', environment: 'PRODUCTION', event_timestamp: at(15, 6), raw: { price: 0, period_type: 'TRIAL' } },
    { id: 'r1', user_id: A1, type: 'INITIAL_PURCHASE', store: 'APP_STORE', environment: 'PRODUCTION', event_timestamp: at(15, 7), raw: { price: 9.99, takehome_percentage: 0.85, transaction_id: 'x1' } },
    { id: 't2', user_id: O1, type: 'INITIAL_PURCHASE', store: 'PLAY_STORE', environment: 'PRODUCTION', event_timestamp: at(15, 6), raw: { price: 0, period_type: 'TRIAL' } }
  );
});
afterEach(() => {
  delete process.env.ADS_REPORT_TIMEZONE;
});

const count = (data: any, key: string) => data.stages.find((s: any) => s.key === key).count;
const stageCounts = (data: any) => Object.fromEntries(data.stages.map((s: any) => [s.key, s.count]));

describe('GET /api/admin/ads/funnel', () => {
  it('401 signed out, 403 non-admin', async () => {
    expect((await funnel(req('/api/admin/ads/funnel'))).status).toBe(401);
    expect((await funnel(req('/api/admin/ads/funnel', USER))).status).toBe(403);
  });

  it('400 on a bad channel / platform / range, in the standard envelope', async () => {
    for (const q of ['channel=tiktok', 'platform=web', 'start=2026-12-10&end=2026-12-01', 'start=nope']) {
      const res = await funnel(req(`/api/admin/ads/funnel?${q}`, ADMIN));
      expect(res.status, q).toBe(400);
      const body = await res.json();
      expect(body).toMatchObject({ success: false, data: null, error: { code: 'VALIDATION_ERROR' } });
    }
  });

  it('shape: envelope, defaults (all channels, all platforms), semantics and definitions', async () => {
    const res = await funnel(req('/api/admin/ads/funnel', ADMIN));
    const body = await res.json();
    expect(body).toMatchObject({ success: true, error: null });
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = body.data;
    expect(Object.keys(data).sort()).toEqual(
      ['appStoreCampaigns', 'channel', 'channels', 'compare', 'cost', 'coreEvents', 'definitions', 'excludedUsers', 'incomplete', 'lastSync', 'lowSample', 'minSignUps', 'notes', 'platform', 'range', 'semantics', 'stages', 'storeTrialStarts'].sort()
    );
    // All-source, beside the funnel. The fake db has no or() filter, so the load fails here and the
    // field must degrade to unknown (count null, never 0) without failing the response.
    expect(data.storeTrialStarts).toMatchObject({ scope: 'all_sources', status: 'unknown', unknownReason: 'load_failed', observed: null });
    expect(data).toMatchObject({ channel: 'all', platform: 'all', minSignUps: 10, lowSample: true, range: { timeZone: TZ } });
    expect(data.stages.map((s: any) => s.key)).toEqual(['impressions', 'clicks', 'installs', 'signUps', 'activated', 'trials', 'subscribed']);
    expect(data.semantics.cohort).toMatch(/signed up in the range/);
    expect(data.semantics.scope).toMatch(/only for paid channels/);
    expect(data.excludedUsers).toMatchObject({ total: 1, byReason: { qa: 1 } });
    for (const k of ['impressions', 'installs', 'signUps', 'activated', 'trials', 'subscribed', 'loggedWorkout', 'perSignUp']) expect(data.definitions[k], k).toBeTruthy();
  });

  it('each paid channel equals its overview row (groupBy=channel) for the same range', async () => {
    const ov = await get(overview, '/api/admin/ads/overview?groupBy=channel');
    for (const channel of ['apple_ads', 'google_ads']) {
      const f = await get(funnel, `/api/admin/ads/funnel?channel=${channel}`);
      const m = ov.rows.find((r: any) => r.key === channel).metrics;
      expect(stageCounts(f), channel).toEqual({ impressions: m.impressions, clicks: m.taps, installs: m.installs, signUps: m.users, activated: m.activated, trials: m.trials, subscribed: m.payers });
      expect(f.cost, channel).toMatchObject({ spend: m.spend, perSignUp: m.costPerUser, perTrial: m.costPerTrial, perSubscriber: m.costPerPayer });
    }
    const apple = await get(funnel, '/api/admin/ads/funnel?channel=apple_ads');
    expect(stageCounts(apple)).toEqual({ impressions: 1200, clicks: 48, installs: 6, signUps: 2, activated: 2, trials: 1, subscribed: 1 });
  });

  it('All: delivery = the overview KPI tiles; sign-ups = every overview row; cost.paidAttributed = the tiles', async () => {
    const ov = await get(overview, '/api/admin/ads/overview?groupBy=channel');
    const f = await get(funnel, '/api/admin/ads/funnel?channel=all');
    const t = ov.totals.metrics;
    expect(stageCounts(f)).toMatchObject({ impressions: t.impressions, clicks: t.taps, installs: t.installs });
    expect(f.cost.spend).toBe(t.spend);
    expect(f.cost.spend).toBe(57.2); // 30 + 20 + CA$10 at the 0.72 fallback rate
    const sum = (k: string) => ov.rows.reduce((s: number, r: any) => s + r.metrics[k], 0);
    expect(stageCounts(f)).toMatchObject({ signUps: sum('users'), activated: sum('activated'), trials: sum('trials'), subscribed: sum('payers') });
    expect(count(f, 'signUps')).toBe(5);
    expect(f.cost.paidAttributed).toEqual({ signUps: t.users, trials: t.trials, subscribers: t.payers, perSignUp: t.costPerUser, perTrial: t.costPerTrial, perSubscriber: t.costPerPayer });
  });

  it('organic = organic + unknown overview rows; ChatGPT ads: delivery only', async () => {
    const ov = await get(overview, '/api/admin/ads/overview?groupBy=channel');
    const users = (k: string) => ov.rows.find((r: any) => r.key === k)?.metrics.users ?? 0;
    const org = await get(funnel, '/api/admin/ads/funnel?channel=organic');
    expect(count(org, 'signUps')).toBe(users('organic') + users('unknown'));
    expect(count(org, 'signUps')).toBe(2);
    expect(org.stages.find((s: any) => s.key === 'impressions')).toMatchObject({ available: false, count: null });

    const gpt = await get(funnel, '/api/admin/ads/funnel?channel=openai_ads');
    const m = ov.rows.find((r: any) => r.key === 'openai_ads').metrics;
    expect(stageCounts(gpt)).toEqual({ impressions: m.impressions, clicks: m.taps, installs: null, signUps: null, activated: null, trials: null, subscribed: null });
    expect(gpt.stages.find((s: any) => s.key === 'installs').reason).toMatch(/report no installs/);
    expect(gpt.cost.spend).toBe(m.spend);
  });

  it('platform=ios equals the overview platform row', async () => {
    const ov = await get(overview, '/api/admin/ads/overview?groupBy=platform');
    const m = ov.rows.find((r: any) => r.key === 'ios').metrics;
    const f = await get(funnel, '/api/admin/ads/funnel?platform=ios');
    expect(stageCounts(f)).toEqual({ impressions: m.impressions, clicks: m.taps, installs: m.installs, signUps: m.users, activated: m.activated, trials: m.trials, subscribed: m.payers });
    expect(f.cost.spend).toBe(m.spend);
  });

  it('core events of the sign-up cohort (7 × 24 h): meals, check-ins, manual completed workouts, circles, invites', async () => {
    const f = await get(funnel, '/api/admin/ads/funnel');
    const by = Object.fromEntries(f.coreEvents.map((e: any) => [e.key, e.count]));
    // Meal: A1 only (U1 logged water). Check-in: A2. Workout: A1 (G1 = Health import, A2 = still in progress).
    // Circle: A1 + G1 in private circle F1 → both joined and with a friend; A1 invited G1 into it.
    expect(by).toEqual({ loggedMeal: 1, checkedIn: 1, loggedWorkout: 1, joinedCircle: 2, circleWithFriend: 2, invitedFriend: 1 });
    const apple = await get(funnel, '/api/admin/ads/funnel?channel=apple_ads');
    expect(Object.fromEntries(apple.coreEvents.map((e: any) => [e.key, e.ofSignUps]))).toMatchObject({ loggedMeal: 0.5, checkedIn: 0.5, loggedWorkout: 0.5 });
  });

  it('a failing core-event source does not fail the funnel', async () => {
    db.failing.add('exercise_logs');
    const f = await get(funnel, '/api/admin/ads/funnel');
    expect(f.coreEvents.find((e: any) => e.key === 'loggedWorkout')).toMatchObject({ available: false, count: null });
    expect(count(f, 'signUps')).toBe(5);
  });

  it('includeTest counts the test sign-up too', async () => {
    const f = await get(funnel, '/api/admin/ads/funnel?channel=apple_ads&includeTest=1');
    expect(count(f, 'signUps')).toBe(3);
    expect(f.excludedUsers.included).toBe(true);
  });
});

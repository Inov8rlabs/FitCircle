/**
 * GET /api/admin/ads/revenue/video over the fake DB with a mocked Amplitude: rewarded money
 * (AdMob REWARDED rows only), the people funnel from reward_claims (+ Amplitude "seen"),
 * verification / expiry, rewards given out, earnings by offer (exact vs estimate), test-user
 * exclusion, platform filter, and graceful degradation when Amplitude is missing / slow / down.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('@/lib/ads/__tests__/fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});

import { AdsFakeDb, setAdsDb } from '@/lib/ads/__tests__/fake-db';
import type { AdmobClient } from '@/lib/ads/admob/client';
import { clearVideoAudienceCache, type FetchLike, parseSegmentation, segmentationUrl } from '@/lib/ads/amplitude-segmentation';
import { AdRevenueSyncService } from '@/lib/ads/services/ad-revenue-sync-service';
import { AdVideoReportService, type AdsVideoReport } from '@/lib/ads/services/ad-video-report-service';

import { GET as video } from '../revenue/video/route';

let db: AdsFakeDb;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ANN, BOB, CAT, TESTER] = [1, 2, 3, 4].map(id);
const IOS_UNIT = 'ca-app-pub-1/ios-rewarded';
const ANDROID_UNIT = 'ca-app-pub-1/android-rewarded';

const get = async (q: string, auth = 'Bearer vsecret') => {
  const res = await video(new NextRequest(`https://www.fitcircle.ai/api/admin/ads/revenue/video?${q}`, { headers: { authorization: auth } }));
  return { status: res.status, body: (await res.json()) as { success: boolean; data: AdsVideoReport } };
};

const rev = (date: string, platform: 'ios' | 'android', over: Partial<Record<string, unknown>> = {}) => ({
  source: 'admob',
  date,
  app_id: platform === 'ios' ? 'ca-app-pub-1~2129238766' : 'ca-app-pub-1~2735230071',
  app_name: 'FitCircle',
  platform,
  ad_unit_id: platform === 'ios' ? IOS_UNIT : ANDROID_UNIT,
  ad_unit_name: platform === 'ios' ? 'Rewarded iOS' : 'Rewarded Android',
  format: 'REWARDED',
  country: 'US',
  currency: 'USD',
  estimated_earnings: 0,
  ad_requests: 0,
  matched_requests: 0,
  impressions: 0,
  clicks: 0,
  synced_at: '2026-11-05T00:00:00Z',
  ...over,
});

let seq = 0;
const claim = (user: string, offer: string, over: Partial<Record<string, unknown>> = {}) => ({
  id: `c${++seq}`,
  user_id: user,
  offer,
  placement: 'feed_card',
  status: 'granted',
  reward: {},
  local_day: '2026-11-02',
  ad_network: null,
  ad_unit_id: null,
  ssv_transaction_id: null,
  ssv_verified_at: null,
  client_completed_at: '2026-11-02T18:01:00Z',
  granted_at: '2026-11-02T18:01:00Z',
  expires_at: '2026-11-02T18:30:00Z',
  dedupe_key: null,
  created_at: '2026-11-02T18:00:00Z',
  ...over,
});

/** Fake Amplitude: answers by (event, metric, group_by). */
function amplitude(answers: Record<string, unknown>, calls: string[] = []): FetchLike {
  return async (url) => {
    calls.push(url);
    const u = new URL(url);
    const e = JSON.parse(u.searchParams.get('e')!);
    const key = `${e.event_type}|${u.searchParams.get('m')}|${e.group_by?.[0]?.value ?? ''}`;
    if (!(key in answers)) return { ok: true, status: 200, json: async () => ({ data: { series: [], seriesLabels: [], seriesCollapsed: [], xValues: [] } }) };
    return { ok: true, status: 200, json: async () => answers[key] };
  };
}
const grouped = (pairs: [string, number][]) => ({
  data: { series: pairs.map(([, v]) => [v]), seriesLabels: pairs.map(([k]) => [0, k]), seriesCollapsed: pairs.map(([, v]) => [{ setId: '', value: v }]), xValues: ['2026-11-02'] },
});
const single = (v: number) => ({ data: { series: [[v]], seriesLabels: [0], seriesCollapsed: [[{ setId: '', value: v }]], xValues: ['2026-11-02'] } });

const AMP_OK = {
  'Rewarded Offer Viewed|uniques|': single(20),
  'Rewarded Offer Viewed|uniques|offer': grouped([['pro_pass', 15], ['streak_shield', 8], ['fitzy_messages', 2]]),
  'Rewarded Offer Viewed|totals|offer': grouped([['pro_pass', 40], ['streak_shield', 12], ['fitzy_messages', 3]]),
  'Rewarded Offer Viewed|uniques|placement': grouped([['onboarding_paywall', 12], ['feed_card', 9]]),
  'Rewarded Offer Viewed|totals|placement': grouped([['onboarding_paywall', 30], ['feed_card', 25]]),
  'Rewarded Ad Failed|totals|reason': grouped([['no_fill', 3], ['show_failed', 1]]),
};

const fakeAdmob = (configured = true) =>
  ({ isConfigured: () => configured, publisherId: () => (configured ? 'pub-1' : null), networkReport: vi.fn(async () => ({ rows: [], currency: 'USD', matchingRowCount: 0 })) }) as unknown as AdmobClient;
const realAdmob = AdRevenueSyncService.client;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-05T18:00:00Z'), toFake: ['Date'] });
  process.env.ADMIN_API_SECRET = 'vsecret';
  process.env.AMPLITUDE_SECRET_KEY = 'amp-secret';
  delete process.env.ADS_REPORT_TIMEZONE;
  clearVideoAudienceCache();
  seq = 0;
  db = new AdsFakeDb();
  setAdsDb(db);
  AdRevenueSyncService.client = () => fakeAdmob();
  AdVideoReportService.fetch = amplitude(AMP_OK);
  db.rows('profiles').push(
    { id: ANN, email: 'ann.real@gmail.com', is_admin: false, created_at: '2026-10-01T00:00:00Z' },
    { id: BOB, email: 'bob@yahoo.com', is_admin: false, created_at: '2026-10-01T00:00:00Z' },
    { id: CAT, email: 'cat@icloud.com', is_admin: false, created_at: '2026-10-01T00:00:00Z' },
    { id: TESTER, email: 'qa@fitcircle.ai', is_admin: false, created_at: '2026-10-01T00:00:00Z' }
  );
  db.rows('ad_revenue_daily').push(
    rev('2026-11-02', 'ios', { estimated_earnings: 0.06, ad_requests: 100, matched_requests: 100, impressions: 2, clicks: 1 }),
    rev('2026-11-03', 'android', { estimated_earnings: 0.3, ad_requests: 20, matched_requests: 18, impressions: 3, clicks: 0 }),
    // Not rewarded: never counted here.
    rev('2026-11-02', 'ios', { ad_unit_id: 'native-ios', ad_unit_name: 'Home native', format: 'NATIVE', estimated_earnings: 5, ad_requests: 50, matched_requests: 50, impressions: 50 })
  );
  db.rows('reward_claims').push(
    // Ann (iOS): two Pro passes from onboarding, one SSV verified.
    claim(ANN, 'pro_pass', { placement: 'onboarding_paywall', reward: { type: 'pro_pass', hours: 24 }, ad_unit_id: IOS_UNIT, ssv_verified_at: '2026-11-02T18:01:30Z' }),
    claim(ANN, 'pro_pass', { placement: 'onboarding_paywall', reward: { type: 'pro_pass', hours: 24 }, ad_unit_id: IOS_UNIT, created_at: '2026-11-03T18:00:00Z' }),
    // Bob (Android): Fitzy messages granted; one shield abandoned (still "pending" but past expiry).
    claim(BOB, 'fitzy_messages', { placement: 'fitzy_limit', reward: { type: 'fitzy_messages', count: 5 }, ad_unit_id: ANDROID_UNIT, created_at: '2026-11-03T18:00:00Z' }),
    claim(BOB, 'streak_shield', { status: 'pending', client_completed_at: null, granted_at: null, expires_at: '2026-11-03T18:30:00Z', created_at: '2026-11-03T18:00:00Z' }),
    // Cat: expired shield, rejected pro pass; platform from Home.
    claim(CAT, 'streak_shield', { status: 'expired', client_completed_at: null, granted_at: null }),
    claim(CAT, 'pro_pass', { status: 'rejected', placement: 'paywall', reward: { reason: 'has_pro' }, client_completed_at: null, granted_at: null }),
    // Winner grants have no ad; tester claims are internal.
    claim(CAT, 'winner_pro', { placement: 'circle_round', reward: { type: 'pro_days', days: 7 } }),
    claim(TESTER, 'pro_pass', { placement: 'onboarding_paywall', reward: { type: 'pro_pass', hours: 24 }, ad_unit_id: IOS_UNIT }),
    // Outside the range (Nov 6 in LA).
    claim(ANN, 'fitzy_messages', { created_at: '2026-11-06T18:00:00Z' })
  );
  db.rows('home_feed_decisions').push({ id: 'f1', user_id: CAT, platform: 'android', created_at: '2026-11-02T18:00:00Z' }, { id: 'f2', user_id: BOB, platform: 'android', created_at: '2026-11-02T18:00:00Z' });
});

afterEach(() => {
  vi.useRealTimers();
  AdRevenueSyncService.client = realAdmob;
  AdVideoReportService.fetch = undefined;
  delete process.env.AMPLITUDE_SECRET_KEY;
});

describe('GET /api/admin/ads/revenue/video', () => {
  it('admin only; validates platform and range', async () => {
    expect((await get('start=2026-11-01&end=2026-11-04', 'Bearer nope')).status).toBe(401);
    expect((await get('start=2026-11-01&end=2026-11-04&platform=web')).status).toBe(400);
    expect((await get('start=2026-11-05&end=2026-11-01')).status).toBe(400);
  });

  it('money: rewarded AdMob rows only, with show rate and per-viewer / per-grant earnings', async () => {
    const { status, body } = await get('start=2026-11-01&end=2026-11-04');
    expect(status).toBe(200);
    const t = body.data.totals;
    expect(t.earnings).toBeCloseTo(0.36, 6);
    expect(t).toMatchObject({ adRequests: 120, matchedRequests: 118, impressions: 5, clicks: 1 });
    expect(t.showRate).toBeCloseTo(5 / 118);
    expect(t.ctr).toBeCloseTo(0.2);
    expect(t.ecpm).toBeCloseTo((0.36 / 5) * 1000);
    // Viewers: Ann + Bob finished videos (tester excluded); 3 grants.
    expect(t.viewers).toBe(2);
    expect(t.earningsPerViewer).toBeCloseTo(0.18);
    expect(t.grants).toBe(3);
    expect(t.earningsPerGrant).toBeCloseTo(0.12);
    expect(body.data.byPlatform.map((p) => p.key)).toEqual(['android', 'ios']);
    expect(body.data.byAdUnit.map((u) => u.key)).toEqual([ANDROID_UNIT, IOS_UNIT]);
    expect(body.data.source.rowsInRange).toBe(2);
    expect(body.data.days.map((d) => d.date)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']);
    expect(body.data.days[1]).toMatchObject({ earnings: 0.06, impressions: 2, matchedRequests: 100, tapped: 3, finished: 1, granted: 1 });
    expect(body.data.days[2]).toMatchObject({ earnings: 0.3, tapped: 3, finished: 2, granted: 2 });
    // Low show rate is called out.
    expect(body.data.notes.some((n) => /Only 4\.2% of loaded rewarded videos were shown/.test(n))).toBe(true);
  });

  it('people funnel overall, by offer and by placement, with step conversion', async () => {
    const { body } = await get('start=2026-11-01&end=2026-11-04');
    const { steps, byOffer, byPlacement } = body.data.funnel;
    expect(steps.map((s) => [s.key, s.users, s.count])).toEqual([
      ['offer_seen', 20, 55],
      ['tapped_watch', 3, 6],
      ['finished', 2, 3],
      ['granted', 2, 3],
    ]);
    expect(steps[0].conversion).toBeNull();
    expect(steps[1].conversion).toBeCloseTo(3 / 20);
    expect(steps[2].conversion).toBeCloseTo(2 / 3);
    expect(steps[3].conversion).toBe(1);

    const pro = byOffer.find((o) => o.key === 'pro_pass')!;
    expect(pro.label).toBe('Pro pass');
    expect(pro.steps.map((s) => s.users)).toEqual([15, 2, 1, 1]);
    expect(pro.overallConversion).toBeCloseTo(1 / 15);
    const shield = byOffer.find((o) => o.key === 'streak_shield')!;
    expect(shield.steps.map((s) => s.count)).toEqual([12, 2, 0, 0]);
    expect(byOffer.some((o) => o.key === 'winner_pro')).toBe(false);

    // Placements: Amplitude-only placements appear with zero claims; claims with no placement → unknown.
    expect(byPlacement.map((p) => p.key).sort()).toEqual(['feed_card', 'fitzy_limit', 'onboarding_paywall', 'paywall']);
    expect(byPlacement.find((p) => p.key === 'onboarding_paywall')!.steps.map((s) => s.users)).toEqual([12, 1, 1, 1]);
    expect(byPlacement.find((p) => p.key === 'fitzy_limit')!.steps[0].users).toBe(0);
  });

  it('earnings by offer: one ad unit per offer here → exact split', async () => {
    const { body } = await get('start=2026-11-01&end=2026-11-04');
    expect(body.data.earningsAllocation.byOffer).toBe('ad_unit');
    expect(body.data.funnel.byOffer.find((o) => o.key === 'pro_pass')!.earnings).toBeCloseTo(0.06);
    expect(body.data.funnel.byOffer.find((o) => o.key === 'fitzy_messages')!.earnings).toBeCloseTo(0.3);
    expect(body.data.funnel.byOffer.find((o) => o.key === 'streak_shield')!.earnings).toBe(0);
    expect(body.data.notes.some((n) => /AdMob’s own number/.test(n))).toBe(true);
  });

  it('earnings by offer: shared ad unit → ESTIMATE by finished videos', async () => {
    db.rows('reward_claims').push(claim(ANN, 'streak_shield', { reward: { type: 'streak_shield', count: 1 }, ad_unit_id: IOS_UNIT, created_at: '2026-11-04T18:00:00Z' }));
    const { body } = await get('start=2026-11-01&end=2026-11-04');
    expect(body.data.earningsAllocation.byOffer).toBe('estimate');
    // iOS $0.06 over 3 finished iOS videos: 2 pro pass, 1 shield.
    expect(body.data.funnel.byOffer.find((o) => o.key === 'pro_pass')!.earnings).toBeCloseTo(0.04);
    expect(body.data.funnel.byOffer.find((o) => o.key === 'streak_shield')!.earnings).toBeCloseTo(0.02);
    expect(body.data.notes.some((n) => /ESTIMATE/.test(n))).toBe(true);
  });

  it('verification, effective expiry, failures and rewards given out', async () => {
    const { body } = await get('start=2026-11-01&end=2026-11-04');
    const v = body.data.verification;
    expect(v).toMatchObject({ finished: 3, ssvVerified: 1, clientOnly: 2 });
    // Bob's pending shield is past expires_at → counted as expired.
    expect(v.byStatus).toEqual({ pending: 0, pending_verification: 0, granted: 3, rejected: 1, expired: 2 });
    expect(v.rejectedReasons).toEqual([{ reason: 'has_pro', count: 1 }]);
    expect(body.data.failures).toEqual({ total: 4, byReason: [{ reason: 'no_fill', count: 3 }, { reason: 'show_failed', count: 1 }] });
    expect(body.data.rewards).toMatchObject({
      grants: 3,
      proPassGrants: 2,
      proPassHours: 48,
      fitzyGrants: 1,
      fitzyMessages: 5,
      shieldGrants: 0,
      streakShields: 0,
      watchers: 2,
      finishedVideos: 3,
      rewardedUsers: 2,
      repeatWatchers: 1,
    });
    expect(body.data.rewards.avgVideosPerWatcher).toBeCloseTo(1.5);
  });

  it('test users: excluded and counted by default, included with includeTest', async () => {
    const off = (await get('start=2026-11-01&end=2026-11-04')).body.data;
    expect(off.excludedUsers).toEqual({ total: 1, byReason: { internal: 1 }, included: false });
    const on = (await get('start=2026-11-01&end=2026-11-04&includeTest=1')).body.data;
    expect(on.excludedUsers.included).toBe(true);
    expect(on.funnel.steps[1]).toMatchObject({ users: 4, count: 7 });
    expect(on.rewards.proPassHours).toBe(72);
  });

  it('platform filter: AdMob by app, claims by ad unit / Home platform, Amplitude by segment', async () => {
    const calls: string[] = [];
    AdVideoReportService.fetch = amplitude(AMP_OK, calls);
    const { body } = await get('start=2026-11-01&end=2026-11-04&platform=android');
    expect(body.data.totals.earnings).toBeCloseTo(0.3);
    // Bob (android ad unit + Home) and Cat (Home only): 4 claims. Ann is iOS by ad unit.
    expect(body.data.funnel.steps[1]).toMatchObject({ users: 2, count: 4 });
    expect(body.data.unknownPlatformClaims).toBe(0);
    expect(calls.every((u) => JSON.parse(new URL(u).searchParams.get('s')!)[0].values[0] === 'Android')).toBe(true);
  });

  it('Amplitude not configured: report still renders from AdMob + claims, "seen" unknown', async () => {
    delete process.env.AMPLITUDE_SECRET_KEY;
    const { status, body } = await get('start=2026-11-01&end=2026-11-04');
    expect(status).toBe(200);
    expect(body.data.amplitude.status).toBe('not_configured');
    expect(body.data.funnel.steps[0]).toMatchObject({ users: null, count: null, conversion: null });
    expect(body.data.funnel.steps[1].conversion).toBeNull();
    expect(body.data.funnel.steps[2].users).toBe(2);
    expect(body.data.failures).toBeNull();
    expect(body.data.funnel.byOffer.find((o) => o.key === 'pro_pass')!.steps[0].users).toBeNull();
    expect(body.data.notes.some((n) => /Amplitude not configured/.test(n))).toBe(true);
    expect(body.data.totals.earnings).toBeCloseTo(0.36);
  });

  it('a failure event Amplitude has never seen (HTTP 400) reads as no failures, not a warning', async () => {
    clearVideoAudienceCache();
    const ok = amplitude(AMP_OK);
    AdVideoReportService.fetch = async (url, init) =>
      JSON.parse(new URL(url).searchParams.get('e')!).event_type === 'Rewarded Ad Failed'
        ? { ok: false, status: 400, json: async () => ({}) }
        : ok(url, init);
    const d = (await get('start=2026-11-01&end=2026-11-04')).body.data;
    expect(d.amplitude.status).toBe('ok');
    expect(d.amplitude.error).toBeNull();
    expect(d.failures?.total).toBe(0);
    expect(d.notes.some((n: string) => /Amplitude/.test(n) && /missing/.test(n))).toBe(false);
  });

  it('Amplitude down or slow: time-boxed, degraded, never a 500', async () => {
    AdVideoReportService.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const down = (await get('start=2026-11-01&end=2026-11-04')).body.data;
    expect(down.amplitude.status).toBe('unavailable');
    expect(down.amplitude.error).toMatch(/HTTP 500/);
    expect(down.notes.some((n) => /Amplitude unavailable/.test(n))).toBe(true);

    clearVideoAudienceCache();
    AdVideoReportService.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
      });
    const { fetchVideoAudience } = await import('@/lib/ads/amplitude-segmentation');
    vi.useRealTimers();
    const started = Date.now();
    const slow = await fetchVideoAudience({ start: '2026-11-01', end: '2026-11-04' }, null, { fetch: AdVideoReportService.fetch, budgetMs: 50 });
    expect(slow.status).toBe('unavailable');
    expect(slow.error).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reward_claims unreadable and AdMob not connected: empty people, null earnings', async () => {
    db.failing.add('reward_claims');
    AdRevenueSyncService.client = () => fakeAdmob(false);
    db.tables.ad_revenue_daily = [];
    const { status, body } = await get('start=2026-11-01&end=2026-11-04');
    expect(status).toBe(200);
    expect(body.data.claimsAvailable).toBe(false);
    expect(body.data.funnel.steps[1]).toMatchObject({ users: 0, count: 0 });
    expect(body.data.days.every((d) => d.earnings === null)).toBe(true);
    expect(body.data.funnel.byOffer.every((o) => o.earnings === null)).toBe(true);
    expect(body.data.earningsAllocation.byOffer).toBe('none');
    expect(body.data.notes[0]).toMatch(/not connected/);
    expect(body.data.notes[1]).toMatch(/reward_claims could not be read/);
  });
});

describe('Amplitude segmentation helpers', () => {
  it('builds the request: event json, group by event property, platform segment, YYYYMMDD days', () => {
    const u = new URL(segmentationUrl({ event: 'Rewarded Offer Viewed', metric: 'uniques', start: '2026-11-01', end: '2026-11-04', groupBy: 'offer', platform: 'ios' }));
    expect(u.origin + u.pathname).toBe('https://amplitude.com/api/2/events/segmentation');
    expect(JSON.parse(u.searchParams.get('e')!)).toEqual({ event_type: 'Rewarded Offer Viewed', group_by: [{ type: 'event', value: 'offer' }] });
    expect(u.searchParams.get('m')).toBe('uniques');
    expect(u.searchParams.get('start')).toBe('20261101');
    expect(u.searchParams.get('end')).toBe('20261104');
    expect(JSON.parse(u.searchParams.get('s')!)).toEqual([{ prop: 'platform', op: 'is', values: ['iOS'] }]);
  });

  it('parses grouped labels (string or [index, label]), (none) → unknown, falls back to summed series', () => {
    const r = parseSegmentation({ data: { series: [[1, 2], [3, 0], [1, 1]], seriesLabels: ['pro_pass', [0, 'feed_card'], [0, '(none)']], seriesCollapsed: [[{ value: 2 }]] } }, true);
    expect([...r.groups!]).toEqual([['pro_pass', 2], ['feed_card', 3], ['unknown', 2]]);
    expect(r.total).toBe(7);
    expect(parseSegmentation({ data: { series: [], seriesLabels: [], xValues: [] } }, false).total).toBe(0);
    expect(() => parseSegmentation({ error: 'bad' }, false)).toThrow();
  });
});

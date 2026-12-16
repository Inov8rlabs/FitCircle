/**
 * App Store Connect campaign report import (app-store-campaigns.ts, connectors/app-store-analytics.ts,
 * services/app-store-campaign-service.ts). Synthetic fixtures using Apple's documented column names;
 * App Store Connect is mocked (no network); the database is the in-memory fake, which models
 * PostgreSQL's FK check / ON UPDATE CASCADE / ON CONFLICT DO NOTHING but is NOT PostgreSQL.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// JWT signing (jose) is not under test here and fails under jsdom's Uint8Array realm: fixed token.
vi.mock('@/lib/campaigns/app-store', async (importOriginal) => ({ ...(await importOriginal<object>()), ascToken: async () => 'test.jwt.token' }));
vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('./fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});

import { ASC_CAMPAIGN_REPORTS, AscReportFormatError, buildAppStoreCampaignReport, detailedReportName, parseCampaignCounts } from '../app-store-campaigns';
import { AppStoreAnalyticsClient, AscAnalyticsError, type AscAnalyticsConfig } from '../connectors/app-store-analytics';
import { AppStoreCampaignService as Svc, COUNTS_TABLE, DAYS_TABLE, LOCK_TABLE, StagingMismatchError } from '../services/app-store-campaign-service';
import { AdsFakeDb, setAdsDb } from './fake-db';

const SE = ASC_CAMPAIGN_REPORTS.find((s) => s.key === 'subscription_event')!;
const DL = ASC_CAMPAIGN_REPORTS.find((s) => s.key === 'app_download')!;
const APP = '6811432467';
const SE_HEADER = ['Event Date', 'App Name', 'App Apple Identifier', 'Event Sub Type', 'Event Grouping', 'App Download Source Type', 'Campaign', 'Territory', 'Original Purchase Device', 'Counts'];
const se = (date: string, sub: string, campaign: string, territory: string, counts: string | number, app = APP) =>
  [date, 'FitCircle', app, sub, 'Offer Starts', 'Web referrer', campaign, territory, 'iPhone', String(counts)].join('\t');
const seTsv = (lines: string[]) => [SE_HEADER.join('\t'), ...lines].join('\n');
const parsed = (lines: string[]) => parseCampaignCounts(SE, seTsv(lines), APP);
const inst = (id: string, processingDate: string, granularity: 'DAILY' | 'WEEKLY' = 'DAILY') => ({ id, processingDate, granularity });
const T0 = new Date('2026-12-16T14:40:00Z');
const MIN = 60_000;

let db: AdsFakeDb;
beforeEach(() => {
  db = new AdsFakeDb();
  setAdsDb(db);
  // Test values only: ascAnalyticsConfig() just checks they are present (enables the read path).
  vi.stubEnv('ASC_ANALYTICS_KEY_ID', 'TESTKEY');
  vi.stubEnv('ASC_ANALYTICS_PRIVATE_KEY', 'test');
  vi.stubEnv('ASC_ANALYTICS_ISSUER_ID', 'test-issuer');
});
afterEach(() => vi.unstubAllEnvs());

const lock = async (holder: string, now = T0) => {
  const f = await Svc.acquireLock(holder, now);
  if (f === null) throw new Error('lock not acquired');
  return f;
};
const cell = async (token: string, start = '2026-12-14', end = '2026-12-14') =>
  (await Svc.report({ start, end })).metrics.find((m) => m.metric === 'free_trial_starts')!.campaigns.find((c) => c.campaign === token)!;
/** Pause the first statement matching `pred`; returns a promise that resolves once it is paused, and resume(). */
function pauseAt(pred: (table: string, op: string) => boolean) {
  let resume!: () => void;
  let paused!: () => void;
  const isPaused = new Promise<void>((r) => (paused = r));
  const gate = new Promise<void>((r) => (resume = r));
  let done = false;
  db.beforeRun = async (table, op) => {
    if (done || !pred(table, op)) return;
    done = true;
    paused();
    await gate;
  };
  return { isPaused, resume: () => resume() };
}

describe("Apple's report definitions (as documented)", () => {
  it('detailed report names and metric values', () => {
    expect(detailedReportName(SE)).toBe('App Store Subscription Event Detailed');
    expect(detailedReportName(DL)).toBe('App Store Downloads Detailed');
    expect([SE.metricColumn, SE.metricValue, DL.metricColumn, DL.metricValue]).toEqual(['Event Sub Type', 'Free Trial Starts', 'Download Type', 'First-time Download']);
  });
});

describe('parseCampaignCounts', () => {
  it('sums visible dimension rows per token and day; other metrics, buckets and apps', () => {
    const p = parsed([
      se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 6),
      se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'CA', 5),
      se('2026-12-14', 'Paid Offer Starts', 'chatgpt_newyear', 'US', 9),
      se('2026-12-14', 'Free Trial Starts', '', 'US', 40),
      se('2026-12-14', 'Free Trial Starts', 'Chatgpt_newyear', 'US', 7),
      se('2026-12-14', 'Free Trial Starts', 'someone_elses_token', 'US', 8),
      se('2026-12-15', 'Full Price Renewals', '', 'US', 12),
      se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 99, '999'),
    ]);
    expect(p.rows).toEqual(
      expect.arrayContaining([
        { date: '2026-12-14', campaign: 'chatgpt_newyear', value: 11 },
        { date: '2026-12-14', campaign: '(none)', value: 40 },
        { date: '2026-12-14', campaign: '(other)', value: 15 },
      ])
    );
    expect(p.rows).toHaveLength(3);
    expect(p.dates).toEqual(['2026-12-14', '2026-12-15']); // 15 covered, no trial rows
    expect([p.rowsMatched, p.rowsOtherApp]).toEqual([5, 1]);
  });

  it('fails closed: no Campaign column (standard report), bad counts or dates', () => {
    const std = [SE_HEADER.filter((h) => h !== 'Campaign').join('\t'), '2026-12-14\tFitCircle\t6811432467\tFree Trial Starts\tOffer Starts\tWeb referrer\tUS\tiPhone\t5'].join('\n');
    expect(() => parseCampaignCounts(SE, std, APP)).toThrow(/missing column\(s\) Campaign/);
    expect(() => parsed([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', '4.5')])).toThrow(AscReportFormatError);
    expect(() => parsed([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', '')])).toThrow(AscReportFormatError);
    expect(() => parsed([se('14/12/2026', 'Free Trial Starts', 'chatgpt_newyear', 'US', 5)])).toThrow(AscReportFormatError);
  });

  it('downloads: only First-time Download rows count', () => {
    const tsv = ['Date\tDownload Type\tSource Type\tCampaign\tTerritory\tCounts', '2026-12-14\tFirst-time Download\tWeb referrer\tchatgpt_photofoodlog\tUS\t7', '2026-12-14\tRedownload\tWeb referrer\tchatgpt_photofoodlog\tUS\t3'].join('\r\n');
    expect(parseCampaignCounts(DL, tsv, APP).rows).toEqual([{ date: '2026-12-14', campaign: 'chatgpt_photofoodlog', value: 7 }]);
  });
});

describe('read side: unknown stays unknown', () => {
  const day = (date: string, instance_id = 'i-1', conflict = false) => ({ report: 'subscription_event' as const, date, processing_date: '2026-12-17', instance_id, conflict });
  const row = (date: string, campaign: string, value: number, instance_id = 'i-1') => ({ report: 'subscription_event' as const, metric: 'free_trial_starts' as const, date, campaign, value, instance_id });

  it('partitions days, ignores unpublished rows, never bounds or zeroes a missing token', () => {
    const r = buildAppStoreCampaignReport({
      start: '2026-12-14',
      end: '2026-12-17',
      status: 'ok',
      days: [day('2026-12-14'), day('2026-12-15')],
      rows: [row('2026-12-14', 'chatgpt_newyear', 11), row('2026-12-14', 'chatgpt_newyear', 50, 'i-unpublished')],
      lastProcessingDate: { subscription_event: '2026-12-17' },
    });
    const m = r.metrics.find((x) => x.metric === 'free_trial_starts')!;
    const ny = m.campaigns.find((c) => c.campaign === 'chatgpt_newyear')!;
    expect(ny).toMatchObject({ reportedSum: 11, daysReported: 1, daysNotReported: 1, daysPending: 2 });
    expect(ny.label).toMatch(/^≈ 11 visible .*more may be suppressed/);
    const photo = m.campaigns.find((c) => c.campaign === 'chatgpt_photofoodlog')!;
    expect(photo.reportedSum).toBeNull();
    expect(photo.label).toMatch(/^Not reported \/ unknown; may be suppressed/);
    for (const c of m.campaigns) expect(c.label).not.toMatch(/fewer than 5/);
    expect(r).toMatchObject({ source: 'app_store_connect_analytics', scope: 'campaign_token_aggregate' });
    expect(r.caveats.join(' ')).toMatch(/ROAS/);
  });

  it('a conflicting Date is not available (neither version)', () => {
    const r = buildAppStoreCampaignReport({
      start: '2026-12-14',
      end: '2026-12-14',
      status: 'ok',
      days: [day('2026-12-14', 'i-1', true)],
      rows: [row('2026-12-14', 'chatgpt_newyear', 11)],
      lastProcessingDate: { subscription_event: '2026-12-17' },
    });
    const m = r.metrics.find((x) => x.metric === 'free_trial_starts')!;
    expect(m.conflictDays).toBe(1);
    expect(m.campaigns.find((c) => c.campaign === 'chatgpt_newyear')).toMatchObject({ reportedSum: null, daysPending: 1 });
  });

  it('disabled (no key): not_configured without reading the database', async () => {
    vi.unstubAllEnvs();
    db.failing.add(DAYS_TABLE);
    const r = await Svc.report({ start: '2026-12-14', end: '2026-12-14' });
    expect(r.status).toBe('not_configured');
    expect(r.metrics.every((m) => m.campaigns.every((c) => c.reportedSum === null))).toBe(true);
  });
});

describe('connector: read-only App Store Connect calls (mocked)', () => {
  const cfg = (over: Partial<AscAnalyticsConfig> = {}): AscAnalyticsConfig => ({ keyId: 'K', issuerId: 'I', privateKey: 'unused', appId: APP, requestId: null, ...over });
  const gz = (t: string) => gzipSync(Buffer.from(t));
  const seg = (id: string, bytes: Buffer, over: Record<string, unknown> = {}) => ({ id, attributes: { url: `https://segments.example/${id}.gz`, sizeInBytes: bytes.length, checksum: createHash('md5').update(bytes).digest('hex'), ...over } });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  function mockFetch(routes: Array<[RegExp, () => Response]>) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const f = (async (input: any, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const hit = routes.find(([re]) => re.test(url));
      return hit ? hit[1]() : new Response('not found', { status: 404 });
    }) as typeof fetch;
    return { f, calls };
  }

  it('request → detailed report → instances of one granularity (paged) → verified segments; GET only, no auth on segment URLs', async () => {
    const a = gz(seTsv([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 6)]));
    const b = gz(seTsv([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'CA', 5)]));
    const { f, calls } = mockFetch([
      [/\/v1\/apps\/6811432467\/analyticsReportRequests/, () => json({ data: [{ id: 'req-stopped', attributes: { accessType: 'ONGOING', stoppedDueToInactivity: true } }, { id: 'req-1', attributes: { accessType: 'ONGOING', stoppedDueToInactivity: false } }] })],
      [/analyticsReportRequests\/req-1\/reports/, () => json({ data: [{ id: 'rep-std', attributes: { name: 'App Store Subscription Event Standard' } }, { id: 'rep-det', attributes: { name: 'App Store Subscription Event Detailed' } }] })],
      [/analyticsReports\/rep-det\/instances\?.*cursor=2/, () => json({ data: [{ id: 'i-1', attributes: { granularity: 'DAILY', processingDate: '2026-12-15' } }] })],
      [
        /analyticsReports\/rep-det\/instances/,
        () =>
          json({
            data: [
              { id: 'i-old', attributes: { granularity: 'DAILY', processingDate: '2026-11-01' } },
              { id: 'i-w', attributes: { granularity: 'WEEKLY', processingDate: '2026-12-14' } },
              { id: 'i-2', attributes: { granularity: 'DAILY', processingDate: '2026-12-16' } },
            ],
            links: { next: 'https://api.appstoreconnect.apple.com/v1/analyticsReports/rep-det/instances?cursor=2' },
          }),
      ],
      [/analyticsReportInstances\/i-1\/segments/, () => json({ data: [seg('s1', a), seg('s2', b)] })],
      [/segments\.example\/s1/, () => new Response(new Uint8Array(a))],
      [/segments\.example\/s2/, () => new Response(new Uint8Array(b))],
    ]);
    const c = new AppStoreAnalyticsClient(cfg(), f, async () => {});
    const req = await c.ongoingRequestId();
    const rep = await c.detailedReportId(req, SE);
    expect([req, rep]).toEqual(['req-1', 'rep-det']);
    expect(await c.instances(rep, '2026-12-06', 'DAILY')).toEqual([inst('i-1', '2026-12-15'), inst('i-2', '2026-12-16')]);
    // The WEEKLY listing asks Apple for WEEKLY and keeps only WEEKLY instances (never a daily one).
    expect(await c.instances(rep, '2026-12-06', 'WEEKLY')).toEqual([inst('i-w', '2026-12-14', 'WEEKLY')]);
    const listings = calls.filter((x) => /analyticsReports\/rep-det\/instances\?filter/.test(x.url)).map((x) => new URL(x.url).searchParams.get('filter[granularity]'));
    expect(listings).toEqual(['DAILY', 'WEEKLY']);
    const texts = await c.instanceTexts('i-1');
    expect(mergeTotal(texts)).toBe(11);
    expect(calls.every((x) => (x.init?.method ?? 'GET') === 'GET')).toBe(true);
    for (const x of calls) {
      const auth = (x.init?.headers as Record<string, string> | undefined)?.Authorization;
      if (x.url.includes('segments.example')) expect(auth).toBeUndefined();
      else expect(auth).toMatch(/^Bearer /);
    }
  });

  const mergeTotal = (texts: string[]) => texts.map((t) => parseCampaignCounts(SE, t, APP)).flatMap((p) => p.rows).reduce((n, r) => n + r.value, 0);

  it('fails closed: refused key, no active request, no detailed report, bad segment, foreign next link', async () => {
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof AscAnalyticsError ? e.code : String(e)));
    expect(await code(new AppStoreAnalyticsClient(cfg(), mockFetch([[/./, () => json({ errors: [] }, 403)]]).f).ongoingRequestId())).toBe('forbidden');
    expect(await code(new AppStoreAnalyticsClient(cfg(), mockFetch([[/./, () => json({ data: [{ id: 'r', attributes: { accessType: 'ONGOING', stoppedDueToInactivity: true } }] })]]).f).ongoingRequestId())).toBe(
      'no_ongoing_request'
    );
    expect(await new AppStoreAnalyticsClient(cfg({ requestId: 'pinned' }), mockFetch([]).f).ongoingRequestId()).toBe('pinned');
    expect(await code(new AppStoreAnalyticsClient(cfg(), mockFetch([[/./, () => json({ data: [{ id: 'x', attributes: { name: 'App Store Subscription Event Standard' } }] })]]).f).detailedReportId('r', SE))).toBe(
      'report_not_found'
    );
    const good = gz('Event Date\tEvent Sub Type\tCampaign\tCounts\n');
    const segClient = (meta: unknown, body: Buffer) => new AppStoreAnalyticsClient(cfg(), mockFetch([[/segments\.example/, () => new Response(new Uint8Array(body))], [/segments\?/, () => json({ data: [meta] })]]).f);
    expect(await code(segClient(seg('s', good, { checksum: 'deadbeef' }), good).instanceTexts('i'))).toBe('segment');
    expect(await code(segClient(seg('s', good, { sizeInBytes: 1 }), good).instanceTexts('i'))).toBe('segment');
    const plain = Buffer.from('not gzip');
    expect(await code(segClient(seg('s', plain), plain).instanceTexts('i'))).toBe('segment');
    const foreign = mockFetch([[/./, () => json({ data: [], links: { next: 'https://evil.example/x' } })]]).f;
    expect(await code(new AppStoreAnalyticsClient(cfg(), foreign).instances('r', '2026-12-01', 'DAILY'))).toBe('http');
  });
});

describe('import: stage → publish, revisions, failures, retries', () => {
  const v1 = () => parsed([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 11), se('2026-12-14', 'Free Trial Starts', 'chatgpt_photofoodlog', 'US', 6), se('2026-12-15', 'Paid Offer Starts', '', 'US', 9)]);
  const v2 = () => parsed([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 12), se('2026-12-15', 'Paid Offer Starts', '', 'US', 9)]); // photo now suppressed

  it('publishes a whole instance; a repeated write is idempotent', async () => {
    const f = await lock('A');
    const r = await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f);
    expect(r.datesPublished).toEqual(['2026-12-14', '2026-12-15']);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(11);
    const rows = db.rows(COUNTS_TABLE).length;
    expect((await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f)).datesPublished).toEqual(['2026-12-14', '2026-12-15']);
    expect(db.rows(COUNTS_TABLE)).toHaveLength(rows);
  });

  it('a later processingDate replaces the Date whole; a token missing from the revision is unknown, not its old value', async () => {
    const f = await lock('A');
    await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f);
    await Svc.write(SE, inst('i-2', '2026-12-17'), v2(), f);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(12);
    const photo = await cell('chatgpt_photofoodlog');
    expect(photo.reportedSum).toBeNull();
    expect(photo.label).toMatch(/may be suppressed/);
    expect(db.rows(COUNTS_TABLE).some((r) => r.instance_id === 'i-1')).toBe(true); // superseded snapshot kept
  });

  it('an older instance never repoints a Date', async () => {
    const f = await lock('A');
    await Svc.write(SE, inst('i-2', '2026-12-17'), v2(), f);
    const r = await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f);
    expect(r.datesKeptNewer).toEqual(['2026-12-14', '2026-12-15']);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(12);
  });

  it('staging is immutable: the same instance id with different content aborts and publishes nothing', async () => {
    const f = await lock('A');
    db.failWhen = (t, op) => t === DAYS_TABLE && op === 'upsert'; // first attempt stages, then fails to publish
    await expect(Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f)).rejects.toThrow(/publish/);
    db.failWhen = null;
    await expect(Svc.write(SE, inst('i-1', '2026-12-16'), v2(), f)).rejects.toThrow(StagingMismatchError);
    expect(db.rows(DAYS_TABLE)).toHaveLength(0);
    expect(db.rows(COUNTS_TABLE).find((r) => r.campaign === 'chatgpt_newyear')!.value).toBe(11);
    expect((await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f)).datesPublished).toHaveLength(2); // the true retry succeeds
  });

  it('stage or publish failure keeps the previous snapshot; the retry publishes the new one', async () => {
    const f = await lock('A');
    await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f);
    db.failWhen = (t, op) => t === COUNTS_TABLE && op === 'upsert';
    await expect(Svc.write(SE, inst('i-2', '2026-12-17'), v2(), f)).rejects.toThrow(/stage/);
    db.failWhen = (t, op) => t === DAYS_TABLE && op === 'update';
    await expect(Svc.write(SE, inst('i-2', '2026-12-17'), v2(), f)).rejects.toThrow(/publish/);
    expect(db.rows(COUNTS_TABLE).some((r) => r.instance_id === 'i-2')).toBe(true); // staged, not visible
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(11);
    expect((await cell('chatgpt_photofoodlog')).reportedSum).toBe(6);
    db.failWhen = null;
    await Svc.write(SE, inst('i-2', '2026-12-17'), v2(), f);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(12);
  });

  it('same processingDate: different content marks the Date conflicting (unverified); identical content is a no-op; a later instance resolves it', async () => {
    const f = await lock('A');
    await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f);
    expect((await Svc.write(SE, inst('i-1-copy', '2026-12-16'), v1(), f)).datesConflicting).toEqual([]);
    const r = await Svc.write(SE, inst('i-1-alt', '2026-12-16'), v2(), f);
    expect(r.datesConflicting).toEqual(['2026-12-14']); // 15 is identical in both
    const ny = await cell('chatgpt_newyear');
    expect(ny).toMatchObject({ reportedSum: null, daysPending: 1 });
    await Svc.write(SE, inst('i-3', '2026-12-18'), v2(), f);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(12);
  });

  it('a concurrent first insert of one Date: that Date is decided by the guarded update, the others still publish', async () => {
    const f = await lock('A');
    let injected = false;
    db.beforeRun = (t, op) => {
      if (injected || t !== DAYS_TABLE || op !== 'upsert') return;
      injected = true; // another run committed an older pointer first
      db.rows(DAYS_TABLE).push({ report: 'subscription_event', date: '2026-12-14', processing_date: '2026-12-15', instance_id: 'i-0', imported_at: T0.toISOString(), conflict: false, lock_name: 'campaign_reports', fence: f });
    };
    const r = await Svc.write(SE, inst('i-1', '2026-12-16'), v1(), f);
    expect(r.datesPublished).toEqual(['2026-12-14', '2026-12-15']);
  });
});

describe('lock and fencing', () => {
  it('lease: busy while held, takeover after expiry bumps the fence, release only expires your own lease', async () => {
    expect(await lock('A')).toBe(1);
    expect(await Svc.acquireLock('B', new Date(T0.getTime() + 5 * MIN))).toBeNull();
    expect(await Svc.acquireLock('B', new Date(T0.getTime() + 16 * MIN))).toBe(2);
    await Svc.releaseLock('A', 1); // stale release: no effect
    expect(await Svc.acquireLock('C', new Date(T0.getTime() + 17 * MIN))).toBeNull();
    await Svc.releaseLock('B', 2);
    expect(await Svc.acquireLock('C', new Date(T0.getTime() + 17 * MIN))).toBe(3);
  });

  it('a takeover moves every pointer to the new fence (cascade)', async () => {
    const f = await lock('A');
    await Svc.write(SE, inst('i-1', '2026-12-16'), v1Lines(), f);
    await Svc.acquireLock('B', new Date(T0.getTime() + 16 * MIN));
    expect(db.rows(DAYS_TABLE).every((r) => r.fence === 2)).toBe(true);
  });

  it('paused stale holder cannot publish a Date the new holder never touched (update path)', async () => {
    const fa = await lock('A');
    await Svc.write(SE, inst('i-1', '2026-12-16'), v1Lines(), fa);
    const p = pauseAt((t, op) => t === DAYS_TABLE && op === 'update');
    const stale = Svc.write(SE, inst('i-2', '2026-12-17'), v2Lines(), fa); // stages, reads pointers, pauses before UPDATE
    await p.isPaused;
    expect(await Svc.acquireLock('B', new Date(T0.getTime() + 16 * MIN))).toBe(2); // B takes over, touches nothing in SE
    p.resume();
    await expect(stale).rejects.toThrow(/lock no longer held/);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(11);
    expect(db.rows(DAYS_TABLE).every((r) => r.instance_id === 'i-1')).toBe(true);
  });

  it('paused stale holder cannot insert a new Date after a takeover (insert path)', async () => {
    const fa = await lock('A');
    const p = pauseAt((t, op) => t === DAYS_TABLE && op === 'upsert');
    const stale = Svc.write(SE, inst('i-1', '2026-12-16'), v1Lines(), fa);
    await p.isPaused;
    await Svc.acquireLock('B', new Date(T0.getTime() + 16 * MIN));
    p.resume();
    await expect(stale).rejects.toThrow(/lock no longer held/);
    expect(db.rows(DAYS_TABLE)).toHaveLength(0);
  });

  it('an expired lease that nobody took over is still the current authority (fence, not wall clock)', async () => {
    const fa = await lock('A');
    expect(db.rows(LOCK_TABLE)[0].fence).toBe(fa);
    expect((await Svc.write(SE, inst('i-1', '2026-12-16'), v1Lines(), fa)).datesPublished).toHaveLength(2);
  });

  it('a reader holding the previous pointer still sees that whole snapshot (nothing is deleted)', async () => {
    const f = await lock('A');
    await Svc.write(SE, inst('i-1', '2026-12-16'), v1Lines(), f);
    const p = pauseAt((t, op) => t === COUNTS_TABLE && op === 'select'); // reader: pointers read, rows not yet
    const reading = Svc.report({ start: '2026-12-14', end: '2026-12-14' });
    await p.isPaused;
    db.beforeRun = null;
    await Svc.write(SE, inst('i-2', '2026-12-17'), v2Lines(), f); // publish a revision mid-read
    p.resume();
    const m = (await reading).metrics.find((x) => x.metric === 'free_trial_starts')!;
    expect(m.campaigns.find((c) => c.campaign === 'chatgpt_newyear')!.reportedSum).toBe(11);
    expect(m.campaigns.find((c) => c.campaign === 'chatgpt_photofoodlog')!.reportedSum).toBe(6);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(12); // next read: the revision
  });
});

describe('sync (stub client)', () => {
  const stub = (texts: Record<string, string>, fail = new Set<string>()) =>
    ({
      appId: APP,
      ongoingRequestId: async () => 'req-1',
      detailedReportId: async (_r: string, spec: typeof SE) => `rep-${spec.key}`,
      instances: async (rep: string, _since: string, g: string) => (g === 'DAILY' && rep === 'rep-subscription_event' ? [inst('i-1', '2026-12-16'), inst('i-2', '2026-12-17')] : []),
      instanceTexts: async (id: string) => {
        if (fail.has(id)) throw new AscAnalyticsError('segment', 'Segment MD5 checksum mismatch');
        return [texts[id]];
      },
    }) as unknown as AppStoreAnalyticsClient;

  it('imports new instances, skips published ones, reports a bad instance, and releases the lock', async () => {
    const texts = { 'i-1': seTsv([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 11)]), 'i-2': seTsv([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 12)]) };
    const r1 = await Svc.sync({ client: stub(texts, new Set(['i-2'])), today: '2026-12-17', clock: () => T0 });
    expect(r1.status).toBe('failed');
    expect(r1.reports[0]).toMatchObject({ instancesSeen: 2, alreadyPublished: 0, ok: false });
    expect(r1.reports[0].errors[0]).toMatch(/2026-12-17: segment/);
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(11);
    const r2 = await Svc.sync({ client: stub(texts), today: '2026-12-17', clock: () => new Date(T0.getTime() + MIN) });
    expect(r2.status).toBe('ok');
    expect(r2.reports[0]).toMatchObject({ alreadyPublished: 1 });
    expect((await cell('chatgpt_newyear')).reportedSum).toBe(12);
  });

  it('busy while another run holds the lease; not_configured without a key', async () => {
    await lock('other');
    expect((await Svc.sync({ client: stub({}), today: '2026-12-17', clock: () => T0 })).status).toBe('busy');
    vi.unstubAllEnvs();
    expect((await Svc.sync({ today: '2026-12-17' })).status).toBe('not_configured');
  });
});

describe('retry after a run outlives its caller or is stopped mid-publish (manual import past the proxy timeout)', () => {
  // i-1 (processed Dec 16) covers Dec 14 + 15; i-2 (processed Dec 17) revises Dec 14 and adds Dec 16.
  const texts: Record<string, string> = {
    'i-1': seTsv([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 11), se('2026-12-15', 'Free Trial Starts', 'chatgpt_newyear', 'US', 7)]),
    'i-2': seTsv([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 12), se('2026-12-16', 'Free Trial Starts', 'chatgpt_newyear', 'US', 5)]),
  };
  const downloads: string[] = [];
  const stub = (ids: string[]) =>
    ({
      appId: APP,
      ongoingRequestId: async () => 'req-1',
      detailedReportId: async (_r: string, spec: typeof SE) => `rep-${spec.key}`,
      instances: async (rep: string, _since: string, g: string) =>
        g === 'DAILY' && rep === 'rep-subscription_event' ? ids.map((id) => inst(id, id === 'i-1' ? '2026-12-16' : '2026-12-17')) : [],
      instanceTexts: async (id: string) => {
        downloads.push(id);
        return [texts[id]];
      },
    }) as unknown as AppStoreAnalyticsClient;
  const at = (min: number) => () => new Date(T0.getTime() + min * MIN);
  const ny = (d: string) => cell('chatgpt_newyear', d, d);
  const pointer = (d: string) => db.rows(DAYS_TABLE).find((r) => r.report === 'subscription_event' && r.date === d);
  beforeEach(() => {
    downloads.length = 0;
  });

  it('a run stopped between publish steps keeps its lease (busy) until expiry; the next run resumes from staging without downloading', async () => {
    await Svc.sync({ client: stub(['i-1']), today: '2026-12-17', clock: at(0) });
    // Run A: stages i-2, inserts the fresh Dec 16 pointer, then is stopped before updating Dec 14
    // (as if the function hit maxDuration): its promise never settles, finally never releases the lease.
    // (The re-check of i-1 also issues a guarded update first; pause on the update after i-2's insert.)
    let i2Inserted = false;
    const stop = pauseAt((t, op) => {
      if (t === DAYS_TABLE && op === 'upsert') i2Inserted = true;
      return i2Inserted && t === DAYS_TABLE && op === 'update';
    });
    const runA = Svc.sync({ client: stub(['i-1', 'i-2']), today: '2026-12-17', clock: at(1), holder: 'A' });
    await stop.isPaused;
    expect(pointer('2026-12-16')!.instance_id).toBe('i-2');
    expect(pointer('2026-12-14')!.instance_id).toBe('i-1'); // not yet revised: readers still see one complete version
    expect((await ny('2026-12-14')).reportedSum).toBe(11);

    // A retry while the lease is live (A may still be running) does nothing: no duplicate work.
    downloads.length = 0;
    const busy = await Svc.sync({ client: stub(['i-1', 'i-2']), today: '2026-12-17', clock: at(5), holder: 'B' });
    expect(busy.status).toBe('busy');
    expect(downloads).toEqual([]);
    expect((await Svc.importStatus(at(5)())).lock?.held).toBe(true);

    // After the lease expires, run C takes over (higher fence) and finishes i-2 from its staged rows.
    db.beforeRun = null;
    const c = await Svc.sync({ client: stub(['i-1', 'i-2']), today: '2026-12-17', clock: at(17), holder: 'C' });
    expect(c.status).toBe('ok');
    expect(downloads).toEqual([]); // nothing downloaded again
    expect(c.reports[0].alreadyPublished).toBe(1); // i-1
    expect(c.reports[0].resumed.map((r) => [r.instanceId, r.datesPublished])).toEqual([['i-2', ['2026-12-14', '2026-12-16']]]);
    expect((await ny('2026-12-14')).reportedSum).toBe(12);
    expect((await ny('2026-12-15')).reportedSum).toBe(7); // only i-1 has Dec 15
    expect((await ny('2026-12-16')).reportedSum).toBe(5);

    // A, resumed late, changes nothing: C already moved Dec 14 to i-2, so A's guarded update matches no
    // row (no write, so no FK check); a write it did attempt would fail with 23503 (fencing tests above).
    const before = JSON.stringify([db.rows(DAYS_TABLE), db.rows(COUNTS_TABLE), db.rows(LOCK_TABLE)]);
    stop.resume();
    await runA;
    expect(JSON.stringify([db.rows(DAYS_TABLE), db.rows(COUNTS_TABLE), db.rows(LOCK_TABLE)])).toBe(before);
    expect((await ny('2026-12-14')).reportedSum).toBe(12);
    expect(db.rows(COUNTS_TABLE).filter((r) => r.instance_id === 'i-2')).toHaveLength(2); // staged once, not duplicated
  });

  it('without the resume, the old behaviour would have skipped i-2 for good (guard: the partial state is real)', async () => {
    await Svc.sync({ client: stub(['i-1']), today: '2026-12-17', clock: at(0) });
    db.failWhen = (t, op) => t === DAYS_TABLE && op === 'update';
    const failed = await Svc.sync({ client: stub(['i-1', 'i-2']), today: '2026-12-17', clock: at(1) });
    db.failWhen = null;
    expect(failed.status).toBe('failed');
    // Partial: one i-2 pointer exists, Dec 14 still points at i-1.
    expect(pointer('2026-12-16')!.instance_id).toBe('i-2');
    expect(pointer('2026-12-14')!.instance_id).toBe('i-1');
    downloads.length = 0;
    const retry = await Svc.sync({ client: stub(['i-1', 'i-2']), today: '2026-12-17', clock: at(2) });
    expect(retry.status).toBe('ok');
    expect(downloads).toEqual([]);
    expect(retry.reports[0].resumed).toHaveLength(1);
    expect(pointer('2026-12-14')!.instance_id).toBe('i-2');
  });

  it('a complete earlier import is re-checked without downloads or writes (repeat clicks are no-ops)', async () => {
    await Svc.sync({ client: stub(['i-1', 'i-2']), today: '2026-12-17', clock: at(0) });
    // Each run's takeover raises the fence, which ON UPDATE CASCADE copies onto every pointer: by design.
    const state = () => JSON.stringify([db.rows(DAYS_TABLE).map(({ fence: _f, ...r }) => r), db.rows(COUNTS_TABLE)]);
    const snapshot = state();
    downloads.length = 0;
    for (const m of [1, 2]) {
      const again = await Svc.sync({ client: stub(['i-1', 'i-2']), today: '2026-12-17', clock: at(m) });
      expect(again.status).toBe('ok');
      expect(again.reports[0]).toMatchObject({ alreadyPublished: 2, imported: [], resumed: [] });
    }
    expect(downloads).toEqual([]);
    // Apart from the cascaded fence, counts and pointers are byte-identical.
    expect(state()).toBe(snapshot);
  });

  it('two overlapping manual imports: the second is busy and nothing is counted twice', async () => {
    const hold = pauseAt((t, op) => t === COUNTS_TABLE && op === 'upsert');
    const first = Svc.sync({ client: stub(['i-1']), today: '2026-12-17', clock: at(0), holder: 'first' });
    await hold.isPaused;
    const second = await Svc.sync({ client: stub(['i-1']), today: '2026-12-17', clock: at(1), holder: 'second' });
    expect(second.status).toBe('busy');
    hold.resume();
    expect((await first).status).toBe('ok');
    expect((await ny('2026-12-14')).reportedSum).toBe(11);
    expect(db.rows(COUNTS_TABLE).filter((r) => r.instance_id === 'i-1')).toHaveLength(2);
    expect((await Svc.importStatus(at(2)())).lock?.held).toBe(false); // released at the end
  });
});

describe('admin actions: availability (Apple GETs only) and importStatus (database only)', () => {
  const calls: string[] = [];
  const stub = (opts: { found?: boolean; fail?: 'request' | 'instances' } = {}) =>
    ({
      appId: APP,
      ongoingRequestId: async () => {
        calls.push('ongoingRequestId');
        if (opts.fail === 'request') throw new AscAnalyticsError('no_ongoing_request', 'No active ONGOING request');
        return 'req-1';
      },
      detailedReportId: async (_r: string, spec: typeof SE) => {
        calls.push(`detailedReportId:${spec.key}`);
        if (opts.found === false) throw new AscAnalyticsError('report_not_found', 'not listed yet');
        return `rep-${spec.key}`;
      },
      instances: async (rep: string, _since: string, g: string) => {
        calls.push(`instances:${rep}:${g}`);
        if (opts.fail === 'instances') throw new AscAnalyticsError('http', 'HTTP 500');
        return g === 'DAILY' && rep === 'rep-subscription_event' ? [inst('i-2', '2026-12-17'), inst('i-1', '2026-12-16')] : [];
      },
      instanceTexts: async () => {
        calls.push('instanceTexts');
        throw new Error('availability must not download segments');
      },
    }) as unknown as AppStoreAnalyticsClient;
  beforeEach(() => {
    calls.length = 0;
  });
  const writes = () => db.rows(DAYS_TABLE).length + db.rows(COUNTS_TABLE).length + db.rows(LOCK_TABLE).length;

  it('lists instances oldest first with published flags; downloads nothing, writes nothing, takes no lock', async () => {
    const f = await lock('importer');
    await Svc.write(SE, inst('i-1', '2026-12-16'), parsed([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 11)]), f);
    await Svc.releaseLock('importer', f);
    const before = JSON.stringify([db.rows(DAYS_TABLE), db.rows(COUNTS_TABLE), db.rows(LOCK_TABLE)]);
    const a = await Svc.availability({ client: stub(), today: '2026-12-17' });
    expect(a.status).toBe('ok');
    expect([a.since, a.weeklySince]).toEqual(['2026-12-07', '2026-11-26']);
    const se1 = a.reports.find((r) => r.report === 'subscription_event')!;
    expect(se1).toMatchObject({ found: true, error: null, reportName: detailedReportName(SE) });
    expect(se1.instances).toEqual([
      { processingDate: '2026-12-16', granularity: 'DAILY', published: true },
      { processingDate: '2026-12-17', granularity: 'DAILY', published: false },
    ]);
    // Both granularities are listed for each report (GETs only).
    expect(calls.filter((c) => c.startsWith('instances:'))).toEqual([
      'instances:rep-subscription_event:DAILY',
      'instances:rep-subscription_event:WEEKLY',
      'instances:rep-app_download:DAILY',
      'instances:rep-app_download:WEEKLY',
    ]);
    expect(a.reports.find((r) => r.report === 'app_download')).toMatchObject({ found: true, instances: [] });
    expect(calls).not.toContain('instanceTexts');
    expect(JSON.stringify([db.rows(DAYS_TABLE), db.rows(COUNTS_TABLE), db.rows(LOCK_TABLE)])).toBe(before);
  });

  it('a Detailed report Apple has not listed yet is found:false, not an error', async () => {
    const a = await Svc.availability({ client: stub({ found: false }), today: '2026-12-17' });
    expect(a.status).toBe('ok');
    expect(a.reports.map((r) => [r.report, r.found, r.instances.length, r.error])).toEqual([
      ['subscription_event', false, 0, null],
      ['app_download', false, 0, null],
    ]);
    expect(writes()).toBe(0);
  });

  it('request and listing failures are reported as failed; not_configured without a key (no client built)', async () => {
    expect(await Svc.availability({ client: stub({ fail: 'request' }), today: '2026-12-17' })).toMatchObject({ status: 'failed', error: expect.stringMatching(/^no_ongoing_request/) });
    const b = await Svc.availability({ client: stub({ fail: 'instances' }), today: '2026-12-17' });
    expect(b.status).toBe('failed');
    expect(b.reports.every((r) => r.error?.startsWith('http'))).toBe(true);
    vi.unstubAllEnvs();
    expect(await Svc.availability({ today: '2026-12-17' })).toMatchObject({ status: 'not_configured', reports: [] });
    expect(writes()).toBe(0);
  });

  it('importStatus: empty before any import; then newest processingDate, published and conflict days, lease state', async () => {
    const empty = await Svc.importStatus(T0);
    expect(empty).toMatchObject({ configured: true, error: null, lock: null });
    expect(empty.reports.map((r) => [r.report, r.lastProcessingDate, r.datesPublished])).toEqual([
      ['subscription_event', null, 0],
      ['app_download', null, 0],
    ]);
    const f = await lock('importer');
    await Svc.write(SE, inst('i-1', '2026-12-16'), v1Lines(), f);
    const held = await Svc.importStatus(T0);
    expect(held.lock).toMatchObject({ held: true, fence: f });
    const se1 = held.reports.find((r) => r.report === 'subscription_event')!;
    expect(se1.lastProcessingDate).toBe('2026-12-16');
    expect(se1.datesPublished).toBe(2);
    expect(se1.conflictDays).toBe(0);
    expect(se1.lastImportedAt).not.toBeNull();
    await Svc.releaseLock('importer', f);
    expect((await Svc.importStatus(T0)).lock?.held).toBe(false);
    expect(writes()).toBeGreaterThan(0);
  });

  it('importStatus never throws: a database error comes back as error with empty reports', async () => {
    db.failing.add(DAYS_TABLE);
    const r = await Svc.importStatus(T0);
    expect(r.error).toMatch(/unavailable/);
    expect(r.reports.every((x) => x.lastProcessingDate === null)).toBe(true);
  });

  it('importStatus without a key reports configured:false and reads nothing', async () => {
    vi.unstubAllEnvs();
    expect(await Svc.importStatus(T0)).toMatchObject({ configured: false, error: null, lock: null });
  });
});

describe('weekly reports: a separate aggregate, never mixed with daily', () => {
  // Weekly instance: Monday–Sunday, Date = the Monday (2026-12-14 is a Monday), published the next Friday.
  const weekly = (lines: string[]) => parseCampaignCounts(SE, seTsv(lines), APP, 'WEEKLY');
  const weekCell = async (token: string, start = '2026-12-14', end = '2026-12-16') =>
    (await Svc.report({ start, end })).metrics.find((m) => m.metric === 'free_trial_starts')!.campaigns.find((c) => c.campaign === token)!;

  it('parse: every Date in a weekly file must be a Monday; daily files are unchanged', () => {
    expect(weekly([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 40)]).rows).toEqual([{ date: '2026-12-14', campaign: 'chatgpt_newyear', value: 40 }]);
    expect(() => weekly([se('2026-12-15', 'Free Trial Starts', 'chatgpt_newyear', 'US', 40)])).toThrow(/not a Monday/);
    expect(() => weekly([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 4), se('2026-12-20', 'Paid Offer Starts', '', 'US', 9)])).toThrow(AscReportFormatError);
    expect(parsed([se('2026-12-15', 'Free Trial Starts', 'chatgpt_newyear', 'US', 4)]).rows).toHaveLength(1); // daily: any date
  });

  it('read side: whole weeks overlapping the range, kept apart from the daily value; unknown stays unknown', () => {
    const days = [
      { report: 'subscription_event' as const, date: '2026-12-14', processing_date: '2026-12-17', instance_id: 'd-1', conflict: false },
      { report: 'subscription_event' as const, granularity: 'WEEKLY' as const, date: '2026-12-14', processing_date: '2026-12-25', instance_id: 'w-1', conflict: false },
      { report: 'subscription_event' as const, granularity: 'WEEKLY' as const, date: '2026-11-30', processing_date: '2026-12-04', instance_id: 'w-0', conflict: true },
    ];
    const row = (date: string, campaign: string, value: number, instance_id: string) => ({ report: 'subscription_event' as const, metric: 'free_trial_starts' as const, date, campaign, value, instance_id });
    const r = buildAppStoreCampaignReport({
      start: '2026-12-03', // a Thursday: its week starts Monday Nov 30
      end: '2026-12-16',
      status: 'ok',
      days,
      rows: [row('2026-12-14', 'chatgpt_newyear', 11, 'd-1'), row('2026-12-14', 'chatgpt_newyear', 40, 'w-1'), row('2026-12-14', 'chatgpt_newyear', 99, 'w-unpublished'), row('2026-11-30', 'chatgpt_newyear', 7, 'w-0')],
      lastProcessingDate: { subscription_event: '2026-12-17' },
      lastWeeklyProcessingDate: { subscription_event: '2026-12-25' },
    });
    const m = r.metrics.find((x) => x.metric === 'free_trial_starts')!;
    expect(m.weekly.span).toEqual({ start: '2026-11-30', end: '2026-12-20' }); // can extend past the range
    expect(m.weekly.weeks).toEqual([
      { start: '2026-11-30', end: '2026-12-06', state: 'conflict' },
      { start: '2026-12-07', end: '2026-12-13', state: 'not_available' },
      { start: '2026-12-14', end: '2026-12-20', state: 'imported' },
    ]);
    expect([m.weekly.lastProcessingDate, m.weekly.conflictWeeks]).toEqual(['2026-12-25', 1]);
    const ny = m.campaigns.find((c) => c.campaign === 'chatgpt_newyear')!;
    expect(ny.reportedSum).toBe(11); // daily: the weekly row on the same Monday is not added
    expect(ny.weekly).toMatchObject({ reportedSum: 40, weeksReported: 1, weeksNotReported: 0, weeksPending: 2 }); // conflict week = pending, never its 7
    expect(ny.weekly.label).toMatch(/^≈ 40 visible over 1 week \(Apple weekly aggregate, noised; more may be suppressed; 2 weeks not available\)$/);
    const photo = m.campaigns.find((c) => c.campaign === 'chatgpt_photofoodlog')!;
    expect(photo.weekly).toMatchObject({ reportedSum: null, weeksNotReported: 1, weeksPending: 2 });
    expect(photo.weekly.label).toMatch(/^Not reported \/ unknown; may be suppressed; 2 weeks not available$/);
    const dl = r.metrics.find((x) => x.metric === 'first_time_downloads')!;
    expect(dl.weekly.weeks.every((w) => w.state === 'not_available')).toBe(true);
    expect(dl.campaigns[0].weekly.label).toBe('Not available (no weekly report imported for these weeks yet)');
    for (const c of [...m.campaigns, ...dl.campaigns]) expect(c.weekly.label).not.toMatch(/fewer than 5|^0\b| 0 visible/);
    expect(r.caveats.join(' ')).toMatch(/never add them to the daily numbers/);
  });

  it('import: a weekly pointer for a Monday never replaces the daily one (or the reverse), even with a later processingDate', async () => {
    const f = await lock('importer');
    await Svc.write(SE, inst('d-1', '2026-12-16'), v1Lines(), f); // daily 2026-12-14 (11) and 2026-12-15
    const w = await Svc.write(SE, inst('w-1', '2026-12-25', 'WEEKLY'), weekly([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 40)]), f);
    expect(w.datesPublished).toEqual(['2026-12-14']);
    const pointers = db.rows(DAYS_TABLE).map((r) => [r.granularity, r.date, r.instance_id]).sort();
    expect(pointers).toEqual([
      ['DAILY', '2026-12-14', 'd-1'],
      ['DAILY', '2026-12-15', 'd-1'],
      ['WEEKLY', '2026-12-14', 'w-1'],
    ]);
    expect(db.rows(COUNTS_TABLE).filter((r) => r.instance_id === 'w-1').every((r) => r.granularity === 'WEEKLY')).toBe(true);
    expect(db.rows(COUNTS_TABLE).filter((r) => r.instance_id === 'd-1').every((r) => r.granularity === 'DAILY')).toBe(true);
    // A later daily revision moves only the daily pointer.
    await Svc.write(SE, inst('d-2', '2026-12-27'), v2Lines(), f);
    const c = await weekCell('chatgpt_newyear');
    expect(c.reportedSum).toBe(12);
    expect(c.weekly.reportedSum).toBe(40);
    // A later weekly revision replaces the week whole; the daily value is untouched.
    await Svc.write(SE, inst('w-2', '2026-12-26', 'WEEKLY'), weekly([se('2026-12-14', 'Free Trial Starts', 'chatgpt_photofoodlog', 'US', 8)]), f);
    const after = await weekCell('chatgpt_newyear');
    expect([after.reportedSum, after.weekly.reportedSum, after.weekly.weeksNotReported]).toEqual([12, null, 1]); // missing from the revision: unknown, not 40
    expect((await weekCell('chatgpt_photofoodlog')).weekly.reportedSum).toBe(8);
    // An older weekly instance never moves the week back.
    await Svc.write(SE, inst('w-old', '2026-12-25', 'WEEKLY'), weekly([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 3)]), f);
    expect(db.rows(DAYS_TABLE).find((r) => r.granularity === 'WEEKLY')!.instance_id).toBe('w-2');
  });

  it('fencing covers weekly publishes: a paused stale holder cannot publish a week after a takeover', async () => {
    const fa = await lock('A');
    await Svc.write(SE, inst('d-1', '2026-12-16'), v1Lines(), fa);
    const p = pauseAt((t, op) => t === DAYS_TABLE && (op === 'upsert' || op === 'insert'));
    const stale = Svc.write(SE, inst('w-1', '2026-12-25', 'WEEKLY'), weekly([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 40)]), fa);
    await p.isPaused;
    expect(await Svc.acquireLock('B', new Date(T0.getTime() + 16 * MIN))).toBe(2);
    p.resume();
    await expect(stale).rejects.toThrow(/lock no longer held/);
    expect(db.rows(DAYS_TABLE).some((r) => r.granularity === 'WEEKLY')).toBe(false);
    expect((await weekCell('chatgpt_newyear')).weekly.reportedSum).toBeNull();
  });

  it('sync: imports daily and weekly per report, with the weekly lookback; a bad weekly file fails alone', async () => {
    const asked: Array<[string, string, string]> = [];
    const texts: Record<string, string> = {
      'd-1': seTsv([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 11)]),
      'w-1': seTsv([se('2026-12-07', 'Free Trial Starts', 'chatgpt_newyear', 'US', 30)]),
      'w-2': seTsv([se('2026-12-15', 'Free Trial Starts', 'chatgpt_newyear', 'US', 5)]), // not a Monday: rejected
    };
    const stub = {
      appId: APP,
      ongoingRequestId: async () => 'req-1',
      detailedReportId: async (_r: string, spec: typeof SE) => `rep-${spec.key}`,
      instances: async (rep: string, since: string, g: string) => {
        asked.push([rep, g, since]);
        if (rep !== 'rep-subscription_event') return [];
        return g === 'DAILY' ? [inst('d-1', '2026-12-16')] : [inst('w-1', '2026-12-11', 'WEEKLY'), inst('w-2', '2026-12-18', 'WEEKLY')];
      },
      instanceTexts: async (id: string) => [texts[id]],
    } as unknown as AppStoreAnalyticsClient;
    const r = await Svc.sync({ client: stub, today: '2026-12-18', clock: () => T0 });
    expect(asked).toEqual([
      ['rep-subscription_event', 'DAILY', '2026-12-08'],
      ['rep-subscription_event', 'WEEKLY', '2026-11-27'],
      ['rep-app_download', 'DAILY', '2026-12-08'],
      ['rep-app_download', 'WEEKLY', '2026-11-27'],
    ]);
    expect(r.reports.map((x) => [x.report, x.granularity, x.ok, x.imported.length])).toEqual([
      ['subscription_event', 'DAILY', true, 1],
      ['subscription_event', 'WEEKLY', false, 1],
      ['app_download', 'DAILY', true, 0],
      ['app_download', 'WEEKLY', true, 0],
    ]);
    expect(r.status).toBe('failed');
    expect(r.reports[1].errors[0]).toMatch(/^2026-12-18: .*not a Monday/);
    const c = await weekCell('chatgpt_newyear', '2026-12-07', '2026-12-14');
    expect([c.reportedSum, c.weekly.reportedSum]).toEqual([11, 30]);
    // A repeat run re-checks the published weekly instance without downloading it again.
    const again = await Svc.sync({ client: { ...stub, instanceTexts: async (id: string) => (id === 'w-2' ? [texts[id]] : Promise.reject(new Error(`downloaded ${id} again`))) } as unknown as AppStoreAnalyticsClient, today: '2026-12-18', clock: () => new Date(T0.getTime() + MIN) });
    expect(again.reports[1]).toMatchObject({ alreadyPublished: 1, imported: [] });
    expect(again.reports[0]).toMatchObject({ alreadyPublished: 1 });
  });

  it('report() reads a weekly pointer dated before range.start; weekly-only import is status ok; importStatus counts weeks apart', async () => {
    const f = await lock('importer');
    await Svc.write(SE, inst('w-1', '2026-12-11', 'WEEKLY'), weekly([se('2026-12-07', 'Free Trial Starts', 'chatgpt_newyear', 'US', 30)]), f);
    await Svc.releaseLock('importer', f);
    const rep = await Svc.report({ start: '2026-12-10', end: '2026-12-12' }); // Thu–Sat of the week of Dec 7
    expect(rep.status).toBe('ok');
    const m = rep.metrics.find((x) => x.metric === 'free_trial_starts')!;
    expect(m.lastProcessingDate).toBeNull();
    expect(m.weekly.lastProcessingDate).toBe('2026-12-11');
    const ny = m.campaigns.find((c) => c.campaign === 'chatgpt_newyear')!;
    expect(ny.daysReported + ny.daysNotReported).toBe(0); // no daily file: every day unknown
    expect(ny.weekly.reportedSum).toBe(30);
    const st = await Svc.importStatus(T0);
    const se1 = st.reports.find((r) => r.report === 'subscription_event')!;
    expect([se1.lastProcessingDate, se1.datesPublished]).toEqual([null, 0]);
    expect(se1.weekly).toMatchObject({ lastProcessingDate: '2026-12-11', weeksPublished: 1, conflictWeeks: 0 });
  });
});

function v1Lines() {
  return parsed([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 11), se('2026-12-14', 'Free Trial Starts', 'chatgpt_photofoodlog', 'US', 6), se('2026-12-15', 'Paid Offer Starts', '', 'US', 9)]);
}
function v2Lines() {
  return parsed([se('2026-12-14', 'Free Trial Starts', 'chatgpt_newyear', 'US', 12), se('2026-12-15', 'Paid Offer Starts', '', 'US', 9)]);
}

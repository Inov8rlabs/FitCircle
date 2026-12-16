/**
 * Spend completeness (lib/ads/spend-status.ts, migration 147): a ChatGPT ads day whose spend the
 * network has not reported yet must never read as a complete total, a cost per sign-up or a ROAS.
 * Covers: reported / genuine zero / unreported / legacy-unknown rows, mixed date ranges, the OpenAI
 * mapping (missing spend vs 0 vs an absent day), both rollout orders of migration 147, the funnel's
 * cost block and notes (with and without ChatGPT rows) and the Data health check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('./fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});

import { mapOpenAiDaily, rowSpend } from '../connectors/openai-ads';
import { spendCompletenessCheck } from '../data-health';
import { buildChannelFunnel, REASONS, type ChannelFunnelInput } from '../funnel';
import { computeMetrics, sumDelivery, type CohortUser } from '../metrics';
import { buildRows, buildTotals } from '../report';
import { AdsReportService } from '../services/report-service';
import { AdsSyncService } from '../services/sync-service';
import { isMissingSpendReportedColumn, spendStatus, unconfirmedSpendDays, unconfirmedSpendNote } from '../spend-status';
import type { AdDailyMetricInput, AdEntityRow, AdMetricRow, AttributionRow } from '../types';

import { AdsFakeDb, setAdsDb } from './fake-db';

const m = (over: Partial<AdMetricRow>): AdMetricRow => ({
  channel: 'openai_ads',
  level: 'campaign',
  external_id: 'OC1',
  campaign_external_id: 'OC1',
  date: '2026-12-14',
  spend: 0,
  currency: 'USD',
  impressions: 0,
  taps: 0,
  installs: 0,
  ...over,
});

const CTX = { rangeEnd: '2026-12-16', today: '2026-12-16' };

describe('spendStatus', () => {
  it.each<[string, Partial<AdMetricRow>, ReturnType<typeof spendStatus>]>([
    ['non-zero spend, flag true', { spend: 70, spend_reported: true }, 'reported'],
    ['genuine reported zero', { spend: 0, spend_reported: true, impressions: 10 }, 'reported'],
    ['delivery, spend not reported yet', { spend: 0, spend_reported: false, impressions: 3139, taps: 17 }, 'unreported'],
    ['legacy ChatGPT zero (no flag, pre-147)', { spend: 0, spend_reported: null, impressions: 3139, taps: 17 }, 'unknown'],
    ['legacy ChatGPT zero read before 147 (field absent)', { spend: 0 }, 'unknown'],
    ['legacy ChatGPT zero with no delivery (still ambiguous)', { spend: 0, spend_reported: null }, 'unknown'],
    ['legacy ChatGPT non-zero', { spend: 47.36, spend_reported: null }, 'reported'],
    ['stale false after a rollback rewrote a real amount', { spend: 58.29, spend_reported: false }, 'reported'],
    ['converted tiny amount rounding to 0 USD', { spend: 0, native_spend: 0.004, spend_reported: true }, 'reported'],
    ['legacy Apple Ads zero', { channel: 'apple_ads', spend: 0, spend_reported: null }, 'reported'],
    ['legacy Google Ads zero', { channel: 'google_ads', spend: 0 }, 'reported'],
  ])('%s → %s', (_label, over, expected) => {
    expect(spendStatus(m(over))).toBe(expected);
  });
});

describe('unconfirmedSpendDays / note', () => {
  it('campaign level only, by date, unreported winning over unknown for one channel-day', () => {
    const days = unconfirmedSpendDays([
      m({ date: '2026-12-16', spend_reported: false, impressions: 5 }),
      m({ date: '2026-12-16', external_id: 'OC2', campaign_external_id: 'OC2', spend_reported: null }),
      m({ date: '2026-12-15', spend: 58.29, spend_reported: true }),
      m({ date: '2026-12-14', spend: 0, spend_reported: null }),
      m({ date: '2026-12-16', level: 'ad_group', external_id: 'G1', spend_reported: false }),
      m({ channel: 'apple_ads', date: '2026-12-16', spend: 0 }),
    ]);
    expect(days).toEqual([
      { channel: 'openai_ads', date: '2026-12-14', status: 'unknown' },
      { channel: 'openai_ads', date: '2026-12-16', status: 'unreported' },
    ]);
    const note = unconfirmedSpendNote(days)!;
    expect(note).toContain('ChatGPT ads: 2026-12-16 (delivery reported, spend not yet); 2026-12-14 (stored as 0 before spend status was recorded, so unconfirmed)');
    expect(note).toContain('lower bounds (≥)');
    expect(unconfirmedSpendNote([])).toBeNull();
  });

  it('recognises the missing-column errors of both PostgREST (write) and Postgres (select)', () => {
    expect(isMissingSpendReportedColumn("Could not find the 'spend_reported' column of 'ad_metrics_daily' in the schema cache")).toBe(true);
    expect(isMissingSpendReportedColumn('column ad_metrics_daily.spend_reported does not exist')).toBe(true);
    expect(isMissingSpendReportedColumn('ad_metrics_daily unavailable')).toBe(false);
    expect(isMissingSpendReportedColumn('permission denied for table ad_metrics_daily')).toBe(false);
    expect(isMissingSpendReportedColumn(null)).toBe(false);
  });
});

describe('OpenAI mapping: missing spend vs zero vs an absent day', () => {
  const r = (date: string, over: Record<string, unknown>) => ({ readable_time: date, campaign_id: 'cmpn_1', campaign_impressions: 100, campaign_clicks: 2, ...over });

  it('null or absent spend is unreported (stored 0, flagged); a returned 0 is a reported zero', () => {
    expect(rowSpend({ campaign_spend: null }, 'campaign')).toBeNull();
    expect(rowSpend({}, 'campaign')).toBeNull();
    expect(rowSpend({ campaign_spend: 0 }, 'campaign')).toBe(0);
    expect(rowSpend({ campaign_spend_micros: 70_000_000 }, 'campaign')).toBe(70);
    const out = mapOpenAiDaily(
      [r('2026-12-14', { campaign_spend: 70 }), r('2026-12-15', { campaign_spend: 0 }), r('2026-12-16', { campaign_spend: null }), r('2026-12-13', {})],
      'campaign',
      'CAD',
      'America/Toronto'
    );
    const by = Object.fromEntries(out.map((x) => [x.date, { spend: x.spend, reported: x.spendReported }]));
    expect(by).toEqual({
      '2026-12-13': { spend: 0, reported: false },
      '2026-12-14': { spend: 70, reported: true },
      '2026-12-15': { spend: 0, reported: true },
      '2026-12-16': { spend: 0, reported: false },
    });
  });

  it('a duplicate row without spend leaves the day unconfirmed (stored as reported-so-far)', () => {
    const [x] = mapOpenAiDaily([r('2026-12-16', { campaign_spend: 12.5 }), r('2026-12-16', { campaign_spend: null })], 'campaign', 'CAD', 'America/Toronto');
    expect(x).toMatchObject({ spend: 12.5, spendReported: false, impressions: 200, taps: 4 });
  });

  it('BLIND SPOT: a day with no row at all produces nothing, so nothing marks it (no delivery and not-yet-processed look the same)', () => {
    const out = mapOpenAiDaily([r('2026-12-14', { campaign_spend: 70 })], 'campaign', 'CAD', 'America/Toronto', { start: '2026-12-14', end: '2026-12-16' });
    expect(out.map((x) => x.date)).toEqual(['2026-12-14']);
    const rows = out.map((x) => m({ date: x.date, spend: x.spend, spend_reported: x.spendReported ?? null, impressions: x.impressions, taps: x.taps }));
    expect(unconfirmedSpendDays(rows)).toEqual([]);
    expect(sumDelivery(rows).spendIncomplete).toBe(false);
  });
});

describe('aggregation: totals, costs and ROAS', () => {
  const outcomes = [{ activated: true, trial: true, payer: false, revenueD7: 0, revenueD30: 0, revenueToDate: 0 }];

  it('mixed range: reported days + one unreported day → spend is a lower bound, every spend-based ratio hidden', () => {
    const d = sumDelivery([
      m({ date: '2026-12-14', spend: 70, spend_reported: true, taps: 13 }),
      m({ date: '2026-12-15', spend: 0, spend_reported: true, taps: 0 }),
      m({ date: '2026-12-16', spend: 0, spend_reported: false, taps: 19, impressions: 2725 }),
    ]);
    expect(d).toMatchObject({ spend: 70, spendIncomplete: true, taps: 32 });
    const x = computeMetrics(d, outcomes, CTX);
    expect(x.spendIncomplete).toBe(true);
    expect(x.spend).toBe(70);
    for (const k of ['cpt', 'cpi', 'costPerUser', 'costPerActivated', 'costPerTrial', 'costPerPayer', 'roasD7', 'roasD30', 'roasToDate'] as const) expect(x[k]).toBeNull();
    // Non-spend ratios are unaffected.
    expect(x.ttr).toBeCloseTo(32 / 2725);
  });

  it('the same range without the unreported day is complete; a genuine reported zero keeps its zero cost', () => {
    const x = computeMetrics(sumDelivery([m({ date: '2026-12-14', spend: 70, spend_reported: true, taps: 14 })]), outcomes, CTX);
    expect(x.spendIncomplete).toBe(false);
    expect(x.costPerUser).toBe(70);
    expect(x.cpt).toBe(5);
    const zero = computeMetrics(sumDelivery([m({ spend: 0, spend_reported: true, impressions: 50, taps: 0 })]), outcomes, CTX);
    expect(zero.spendIncomplete).toBe(false);
    expect(zero.costPerUser).toBe(0);
  });

  it('legacy rows (pre-147, no flag): a ChatGPT zero is unconfirmed, a ChatGPT amount and an Apple zero are not', () => {
    expect(sumDelivery([m({ spend: 0, impressions: 3139, taps: 17 })]).spendIncomplete).toBe(true);
    expect(sumDelivery([m({ spend: 47.36 })]).spendIncomplete).toBe(false);
    expect(sumDelivery([m({ channel: 'apple_ads', spend: 0 })]).spendIncomplete).toBe(false);
  });

  it('report rows and totals carry it per channel; the "(none)" remainder below campaign level too', () => {
    const rows: AdMetricRow[] = [
      m({ channel: 'apple_ads', external_id: 'C1', campaign_external_id: 'C1', spend: 30, spend_reported: true, taps: 10 }),
      m({ date: '2026-12-16', spend: 0, spend_reported: false, impressions: 100, taps: 3 }),
    ];
    const input = { metricRows: rows, entities: [] as AdEntityRow[], cohort: [] as CohortUser[], rangeEnd: '2026-12-16', today: '2026-12-16' };
    const byChannel = Object.fromEntries(buildRows('channel', input).map((r) => [r.key, r.metrics.spendIncomplete]));
    expect(byChannel).toMatchObject({ apple_ads: false, openai_ads: true });
    expect(buildTotals(input).metrics.spendIncomplete).toBe(true);
    const adGroups = buildRows('ad_group', input);
    expect(adGroups.find((r) => r.key === 'openai_ads:none')?.metrics.spendIncomplete).toBe(true);
  });
});

describe('funnel: cost block and notes', () => {
  const ent = (over: Partial<AdEntityRow>): AdEntityRow =>
    ({
      channel: 'openai_ads',
      platform: 'ios',
      level: 'campaign',
      external_id: 'OC1',
      parent_external_id: null,
      campaign_external_id: 'OC1',
      name: 'Photo food log (iPhone)',
      status: 'ACTIVE',
      serving_status: 'SERVING',
      bid_strategy: null,
      bid_amount: null,
      bid_currency: 'CAD',
      daily_budget: 31.25,
      total_budget: null,
      match_type: null,
      countries: ['CA'],
      start_at: null,
      end_at: null,
      creative: null,
      synced_at: '2026-12-16T14:20:00Z',
      ...over,
    }) as AdEntityRow;
  const user = (id: string, channel: AttributionRow['channel']): CohortUser => ({
    userId: id,
    signupAt: '2026-12-15T15:00:00.000Z',
    signupDate: '2026-12-15',
    attribution: { user_id: id, channel, platform: channel === 'google_ads' ? 'android' : 'ios', source: channel, campaign_external_id: channel === 'google_ads' ? 'GC1' : null, ad_group_external_id: null, keyword_external_id: null, ad_external_id: null, is_test: false } as AttributionRow,
    firstActivityAt: null,
    firstMealAt: null,
    firstCheckInAt: null,
    events: [],
  });
  const ENTITIES = [ent({}), ent({ channel: 'google_ads', platform: 'android', external_id: 'GC1', campaign_external_id: 'GC1', name: 'Android' })];
  const COHORT = [user('g1', 'google_ads'), user('g2', 'google_ads'), user('o1', 'organic')];
  const google = m({ channel: 'google_ads', external_id: 'GC1', campaign_external_id: 'GC1', date: '2026-12-15', spend: 40, spend_reported: true, impressions: 1000, taps: 50 });
  const input = (metricRows: AdMetricRow[], over: Partial<ChannelFunnelInput> = {}): ChannelFunnelInput => ({
    metricRows,
    entities: ENTITIES,
    cohort: COHORT,
    rangeEnd: '2026-12-16',
    today: '2026-12-16',
    platform: 'all',
    configured: { apple_ads: false, google_ads: true, openai_ads: true, meta: false },
    ...over,
  });

  it('All, with an unreported ChatGPT day: spend flagged as a lower bound, blended and paid costs hidden, with the reason and a dated note', () => {
    const f = buildChannelFunnel({ ...input([google, m({ date: '2026-12-15', spend: 50.4, spend_reported: true, impressions: 2801, taps: 15 }), m({ date: '2026-12-16', spend: 0, spend_reported: false, impressions: 2725, taps: 19 })]), channel: 'all' });
    expect(f.cost).toMatchObject({ spend: 90.4, spendIncomplete: true, perSignUp: null, perTrial: null, perSubscriber: null, reason: REASONS.spendUnconfirmed });
    expect(f.cost.paidAttributed).toMatchObject({ perSignUp: null, perTrial: null, perSubscriber: null });
    expect(f.notes.join('\n')).toContain('ChatGPT ads: 2026-12-16 (delivery reported, spend not yet)');
    const compareAll = f.compare.find((c) => c.channel === 'all')!;
    expect(compareAll.cost.spendIncomplete).toBe(true);
    // Google Ads' own row stays complete: its spend is all reported.
    expect(f.compare.find((c) => c.channel === 'google_ads')!.cost).toMatchObject({ spend: 40, spendIncomplete: false, perSignUp: 20 });
  });

  it('All, same range once ChatGPT reports the day: complete again, blended cost shown', () => {
    const f = buildChannelFunnel({ ...input([google, m({ date: '2026-12-15', spend: 50.4, spend_reported: true, impressions: 2801, taps: 15 }), m({ date: '2026-12-16', spend: 42.06, spend_reported: true, impressions: 2725, taps: 19 })]), channel: 'all' });
    expect(f.cost).toMatchObject({ spendIncomplete: false, reason: null });
    expect(f.cost.perSignUp).toBeCloseTo((40 + 50.4 + 42.06) / 3);
    expect(f.notes.join('\n')).not.toContain('Spend is not confirmed');
  });

  it('ChatGPT ads selected with a legacy (pre-147) zero row: unconfirmed, not a reported zero', () => {
    const f = buildChannelFunnel({ ...input([m({ date: '2026-12-16', spend: 0, impressions: 3139, taps: 17 })]), channel: 'openai_ads' });
    expect(f.cost.spendIncomplete).toBe(true);
    expect(f.notes.join('\n')).toContain('2026-12-16 (stored as 0 before spend status was recorded, so unconfirmed)');
  });

  it('the absent-day caveat shows for ChatGPT ads and All with NO ChatGPT rows at all, when ChatGPT ads are configured', () => {
    for (const channel of ['openai_ads', 'all'] as const) {
      const f = buildChannelFunnel({ ...input([google]), channel });
      expect(f.notes.join('\n')).toContain('A campaign-day with no ChatGPT ads row at all (today or earlier) is counted as no delivery but is unverified');
      expect(f.notes.join('\n')).toContain('ChatGPT ads figures for 2026-12-16 are partial');
    }
    // A past range: no "today is partial" line, the historical blind spot stays.
    const past = buildChannelFunnel({ ...input([google], { rangeEnd: '2026-12-15' }), channel: 'all' }).notes.join('\n');
    expect(past).not.toContain('are partial');
    expect(past).toContain('(today or earlier) is counted as no delivery but is unverified');
    // Not configured and no rows: no ChatGPT caveat; Google Ads alone: none either.
    expect(buildChannelFunnel({ ...input([google], { configured: { google_ads: true } }), channel: 'all' }).notes.join('\n')).not.toContain('ChatGPT ads row');
    expect(buildChannelFunnel({ ...input([google]), channel: 'google_ads' }).notes.join('\n')).not.toContain('ChatGPT ads row');
  });

  it('the ChatGPT attribution note shows under All on delivery alone (spend not reported yet)', () => {
    const f = buildChannelFunnel({ ...input([google, m({ date: '2026-12-16', spend: 0, spend_reported: false, impressions: 100, taps: 2 })]), channel: 'all' });
    expect(f.notes.join('\n')).toContain('ChatGPT ads send people to the App Store');
  });
});

describe('Data health: spend completeness', () => {
  it('warns on unconfirmed spend, and keeps warning when ChatGPT ads are configured even with every stored day reported', () => {
    const unconfirmed = spendCompletenessCheck([m({ date: '2026-12-16', spend_reported: false, impressions: 5 })], true);
    expect(unconfirmed.status).toBe('warn');
    expect(unconfirmed.reasons[0]).toContain('2026-12-16 (delivery reported, spend not yet)');
    expect(unconfirmed.reasons[1]).toContain('no row at all');

    const reportedOnly = spendCompletenessCheck([m({ spend: 70, spend_reported: true })], true);
    expect(reportedOnly.status).toBe('warn');
    expect(reportedOnly.reasons[0]).toContain('unverified');

    // Configured but no rows in range: still a warning, never "verified".
    expect(spendCompletenessCheck([], true).status).toBe('warn');
    // ChatGPT rows present but connector unconfigured now (historical rows): still relevant.
    expect(spendCompletenessCheck([m({ spend: 10 })], false).status).toBe('warn');
    // No ChatGPT ads involved at all: ok.
    expect(spendCompletenessCheck([m({ channel: 'apple_ads', spend: 0 })], false)).toMatchObject({ status: 'ok' });
  });
});

describe('migration 147 rollout ordering (writer and reader)', () => {
  let db: AdsFakeDb;
  beforeEach(() => {
    db = new AdsFakeDb();
    setAdsDb(db);
  });
  afterEach(() => vi.restoreAllMocks());

  const input = (over: Partial<AdDailyMetricInput>): AdDailyMetricInput => ({
    channel: 'openai_ads',
    level: 'campaign',
    externalId: 'OC1',
    campaignExternalId: 'OC1',
    date: '2026-12-16',
    spend: 0,
    currency: 'CAD',
    impressions: 3139,
    taps: 17,
    installs: 0,
    newDownloads: 0,
    redownloads: 0,
    ...over,
  });

  it('migrated: writes the flag (false for unreported, true for connectors that omit it), reads it back', async () => {
    await AdsSyncService.upsertMetrics([input({ spendReported: false }), input({ channel: 'apple_ads', externalId: 'C1', campaignExternalId: 'C1', spend: 0 })]);
    const stored = db.rows('ad_metrics_daily');
    expect(stored.find((r) => r.channel === 'openai_ads')?.spend_reported).toBe(false);
    expect(stored.find((r) => r.channel === 'apple_ads')?.spend_reported).toBe(true);
    const rows = await AdsReportService.loadStoredMetrics('2026-12-16', '2026-12-16');
    expect(rows.find((r) => r.channel === 'openai_ads')?.spend_reported).toBe(false);
    expect(sumDelivery(rows).spendIncomplete).toBe(true);
  });

  it('deployed BEFORE the migration: sync writes without the flag, the report reads without it, ChatGPT zeros read as unconfirmed', async () => {
    db.missingColumns.ad_metrics_daily = new Set(['spend_reported']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(AdsSyncService.upsertMetrics([input({ spendReported: false }), input({ date: '2026-12-15', spend: 58.29 })])).resolves.toBe(2);
    expect(db.rows('ad_metrics_daily').every((r) => !('spend_reported' in r))).toBe(true);
    const rows = await AdsReportService.loadStoredMetrics('2026-12-15', '2026-12-16');
    expect(rows).toHaveLength(2);
    expect(unconfirmedSpendDays(rows)).toEqual([{ channel: 'openai_ads', date: '2026-12-16', status: 'unknown' }]);
    expect(warn).toHaveBeenCalled();
  });

  it('migration applied while old rows exist: legacy rows stay unknown until re-synced, then become authoritative', async () => {
    db.rows('ad_metrics_daily').push(
      { channel: 'openai_ads', level: 'campaign', external_id: 'OC1', campaign_external_id: 'OC1', date: '2026-12-16', spend: 0, currency: 'CAD', impressions: 3139, taps: 17, installs: 0 },
      { channel: 'openai_ads', level: 'campaign', external_id: 'OC1', campaign_external_id: 'OC1', date: '2026-12-15', spend: 58.29, currency: 'CAD', impressions: 825, taps: 6, installs: 0 }
    );
    let rows = await AdsReportService.loadStoredMetrics('2026-12-15', '2026-12-16');
    expect(unconfirmedSpendDays(rows)).toEqual([{ channel: 'openai_ads', date: '2026-12-16', status: 'unknown' }]);
    // The next sync (new code) rewrites the day with what OpenAI returned.
    await AdsSyncService.upsertMetrics([input({ spend: 42.06, spendReported: true })]);
    rows = await AdsReportService.loadStoredMetrics('2026-12-15', '2026-12-16');
    expect(unconfirmedSpendDays(rows)).toEqual([]);
    // A genuine zero written by new code is a reported zero, not "unknown".
    await AdsSyncService.upsertMetrics([input({ spend: 0, spendReported: true, impressions: 0, taps: 0 })]);
    rows = await AdsReportService.loadStoredMetrics('2026-12-16', '2026-12-16');
    expect(spendStatus(rows[0])).toBe('reported');
  });

  it('other write errors still fail the sync (no silent fallback)', async () => {
    db.failing.add('ad_metrics_daily');
    await expect(AdsSyncService.upsertMetrics([input({})])).rejects.toThrow(/ad_metrics_daily upsert: ad_metrics_daily unavailable/);
    await expect(AdsReportService.loadStoredMetrics('2026-12-16', '2026-12-16')).rejects.toThrow(/unavailable/);
  });
});

describe('other spend surfaces: daily chart, keyword funnel, virality, P&L days, email', () => {
  const ctxRows = (): AdMetricRow[] => [
    m({ channel: 'apple_ads', external_id: 'C1', campaign_external_id: 'C1', date: '2026-12-14', spend: 30, spend_reported: true, taps: 10 }),
    m({ date: '2026-12-15', spend: 50.4, spend_reported: true, impressions: 2801, taps: 15 }),
    m({ date: '2026-12-16', spend: 0, spend_reported: false, impressions: 2725, taps: 19 }),
  ];

  it('daily chart: the unreported day is flagged; cumulative ROAS is null from that day on, earlier days unaffected', async () => {
    const { buildTimeseries } = await import('../report');
    const pts = buildTimeseries('2026-12-14', '2026-12-16', { metricRows: ctxRows(), entities: [], cohort: [], rangeEnd: '2026-12-16', today: '2026-12-16' });
    expect(pts.map((p) => [p.date, p.spend, p.spendIncomplete])).toEqual([
      ['2026-12-14', 30, false],
      ['2026-12-15', 50.4, false],
      ['2026-12-16', 0, true],
    ]);
    expect(pts[0].cumulativeRoas).toBe(0);
    expect(pts[2].cumulativeRoas).toBeNull();
    // A legacy (pre-147) ChatGPT zero on the first day nulls every later cumulative ROAS too.
    const legacy = buildTimeseries('2026-12-14', '2026-12-15', { metricRows: [m({ date: '2026-12-14', spend: 0 }), m({ channel: 'apple_ads', date: '2026-12-15', spend: 10 })], entities: [], cohort: [], rangeEnd: '2026-12-15', today: '2026-12-16' });
    expect(legacy.map((p) => [p.spendIncomplete, p.cumulativeRoas])).toEqual([[true, null], [false, null]]);
  });

  it('keyword funnel metrics carry the flag; every cost and ROAS is null', async () => {
    const { funnelMetrics } = await import('../keyword-funnel');
    const x = funnelMetrics(computeMetrics(sumDelivery(ctxRows().slice(1)), [], CTX), 0);
    expect(x).toMatchObject({ spend: 50.4, spendIncomplete: true, cpt: null, cpi: null, costPerSignUp: null, costPerTrial: null, costPerPayer: null, roas: null });
    expect(funnelMetrics(computeMetrics(sumDelivery(ctxRows().slice(0, 2)), [], CTX), 0).spendIncomplete).toBe(false);
  });

  it('virality: CAC hidden with unconfirmed spend, shown with complete spend, null without spend', async () => {
    const { computeVirality } = await import('../virality');
    const o = { userId: 'u', invited: false, routes: { sentInvite: false, referralJoin: false, circleJoin: false }, invitesSent: 0, invitesJoined: 0, invitesFailed: 0, friends: 0, friendsToDate: 0, sociallyActivated: false, circleState: 'none', paid: true } as never;
    expect(computeVirality([o], { spend: 50, maturing: false, spendIncomplete: true })).toMatchObject({ spend: 50, spendIncomplete: true, blendedCac: null, costPerPaidUser: null });
    expect(computeVirality([o], { spend: 50, maturing: false })).toMatchObject({ spendIncomplete: false, blendedCac: 50, costPerPaidUser: 50 });
    expect(computeVirality([o], { spend: 0, maturing: false }).blendedCac).toBeNull();
  });

  it('P&L days: revenue ÷ spend hidden on an unconfirmed day only', async () => {
    const { revenueDays } = await import('../ad-revenue');
    const days = revenueDays('2026-12-15', '2026-12-16', {
      revenueRows: [],
      dau: new Map(),
      subscriptionByDay: new Map([['2026-12-15', 8.49], ['2026-12-16', 8.49]]),
      spendByDay: new Map([['2026-12-15', 50.4], ['2026-12-16', 0]]),
      unconfirmedSpendDays: new Set(['2026-12-16']),
    });
    expect(days.map((d) => [d.date, d.spendIncomplete, d.roas === null])).toEqual([['2026-12-15', false, false], ['2026-12-16', true, true]]);
    // Without the set (older callers) nothing is flagged.
    expect(revenueDays('2026-12-16', '2026-12-16', { revenueRows: [], dau: new Map(), subscriptionByDay: new Map(), spendByDay: new Map() })[0].spendIncomplete).toBe(false);
  });
});

describe('email report', () => {
  const NOW = new Date('2026-12-16T14:00:00Z'); // 09:00 Toronto
  const camp: AdEntityRow = {
    channel: 'openai_ads', platform: 'ios', level: 'campaign', external_id: 'OC1', parent_external_id: null, campaign_external_id: 'OC1', name: 'Photo food log',
    status: 'ACTIVE', serving_status: 'SERVING', bid_strategy: null, bid_amount: null, bid_currency: 'CAD', daily_budget: 31.25, total_budget: null, match_type: null,
    countries: ['CA'], start_at: '2026-12-14T15:00:00Z', end_at: null, creative: null, synced_at: '2026-12-16T13:20:00Z',
  } as AdEntityRow;
  const sync = [{ channel: 'openai_ads' as const, configured: true, lastSuccessAt: '2026-12-16T13:20:00Z', lastFinishedAt: '2026-12-16T13:20:00Z', lastFinishedOk: true, lastError: null }];
  const build = async (rows: AdMetricRow[], subs = true) => {
    const { buildAdsEmailReport } = await import('../email-report');
    return buildAdsEmailReport({
      now: NOW, timeZone: 'America/Toronto', consoleUrl: 'https://admintools.inov8rlabs.com/apps/fitcircle/ads', entities: [camp], metricRows: rows, sync, users: [], launchDate: '2026-12-14',
      ...(subs ? { subscriptionByDay: new Map([['2026-12-15', { net: 8.49, gross: 9.99, charges: 1 }]]) } : {}),
    } as never);
  };

  it('unreported spend yesterday/today: no false "spent $0" alert, CPI and revenue ÷ spend hidden, spend shown as ≥ with both notes', async () => {
    const { renderSubject, renderText, renderHtml } = await import('../email-report');
    const r = await build([
      m({ date: '2026-12-14', spend: 47.36, spend_reported: true, impressions: 3000, taps: 20 }),
      m({ date: '2026-12-15', spend: 0, spend_reported: false, impressions: 2801, taps: 15 }),
      m({ date: '2026-12-16', spend: 0, spend_reported: false, impressions: 2725, taps: 19 }),
    ]);
    expect(r.alerts.map((a) => a.kind)).not.toContain('no_spend');
    expect(r.totals.yesterday).toMatchObject({ spend: 0, spendIncomplete: true, cpi: null });
    expect(r.totals.launch).toMatchObject({ spend: 47.36, spendIncomplete: true, cpi: null });
    expect(r.revenue!.launch).toMatchObject({ spendIncomplete: true, returnOnSpend: null });
    expect(renderSubject(r)).toContain('≥ $0.00 spend');
    const text = renderText(r);
    expect(text).toContain('≥ $47.36 (incomplete)');
    expect(text).toContain('Spend is not confirmed for ChatGPT ads: 2026-12-15, 2026-12-16 (delivery reported, spend not yet)');
    expect(text).toContain('a campaign-day with no row at all is counted as no delivery but is unverified');
    expect(r.spendNotes).toHaveLength(2);
    expect(renderHtml(r)).toContain('≥ $47.36 (incomplete)');
  });

  it('reported zero spend still raises no_spend; complete spend shows plain totals and revenue ÷ spend', async () => {
    const zero = await build([
      m({ date: '2026-12-14', spend: 47.36, spend_reported: true, impressions: 3000, taps: 20 }),
      m({ date: '2026-12-15', spend: 0, spend_reported: true }),
      m({ date: '2026-12-16', spend: 0, spend_reported: true }),
    ]);
    expect(zero.alerts.map((a) => a.kind)).toContain('no_spend');
    expect(zero.revenue!.launch.spendIncomplete).toBe(false);
    expect(zero.revenue!.launch.returnOnSpend).toBeCloseTo(8.49 / 47.36);
    // Known incompleteness absent; the absent-row caveat remains (distinct statement) because ChatGPT ads are configured.
    expect(zero.spendNotes).toHaveLength(1);
    expect(zero.spendNotes[0]).toContain('no row at all');
  });

  it('no ChatGPT ads rows at all but configured: the absent-row caveat still shows; never a known-incomplete note', async () => {
    const r = await build([], false);
    expect(r.spendNotes).toEqual([expect.stringContaining('no row at all')]);
    expect(r.spendNotes.join(' ')).not.toContain('Spend is not confirmed');
  });
});

describe('no row at all vs a reported $0 vs unreported spend (ChatGPT ads)', () => {
  it("today's spend status: no row → unverified (ChatGPT only), reported zero → reported, delivery without spend → lower bound", async () => {
    const { todaySpendStatusOf } = await import('../spend-status');
    expect(todaySpendStatusOf('openai_ads', [])).toBe('unverified');
    expect(todaySpendStatusOf('openai_ads', [m({ spend: 0, spend_reported: true })])).toBe('reported');
    expect(todaySpendStatusOf('openai_ads', [m({ spend: 0, spend_reported: false, impressions: 10 })])).toBe('lower_bound');
    expect(todaySpendStatusOf('openai_ads', [m({ spend: 0 })])).toBe('lower_bound'); // legacy zero: unconfirmed
    expect(todaySpendStatusOf('openai_ads', [m({ spend: 12.5, spend_reported: true })])).toBe('reported');
    // Apple / Google keep today's behaviour: an empty set reads as no delivery.
    expect(todaySpendStatusOf('apple_ads', [])).toBe('reported');
  });

  it('breakdown rows: a ChatGPT entity or channel with no row in range is unverified (ratios null), unlike a reported $0 or an Apple entity', () => {
    const ents = [
      { channel: 'openai_ads', platform: 'ios', level: 'campaign', external_id: 'OC1', parent_external_id: null, campaign_external_id: 'OC1', name: 'Photo' },
      { channel: 'openai_ads', platform: 'ios', level: 'campaign', external_id: 'OC2', parent_external_id: null, campaign_external_id: 'OC2', name: 'New Year' },
      { channel: 'apple_ads', platform: 'ios', level: 'campaign', external_id: 'C1', parent_external_id: null, campaign_external_id: 'C1', name: 'Apple' },
    ] as AdEntityRow[];
    const input = { metricRows: [m({ external_id: 'OC2', campaign_external_id: 'OC2', spend: 0, spend_reported: true })], entities: ents, cohort: [] as CohortUser[], rangeEnd: '2026-12-16', today: '2026-12-16' };
    const byCampaign = Object.fromEntries(buildRows('campaign', input).map((r) => [r.externalId, { u: r.metrics.spendUnverified, i: r.metrics.spendIncomplete, spend: r.metrics.spend }]));
    expect(byCampaign).toEqual({ OC1: { u: true, i: false, spend: 0 }, OC2: { u: false, i: false, spend: 0 }, C1: { u: false, i: false, spend: 0 } });
    // Channel level: ChatGPT has a row (OC2) so the channel is not unverified; with no rows it is.
    expect(buildRows('channel', input).find((r) => r.key === 'openai_ads')!.metrics.spendUnverified).toBe(false);
    expect(buildRows('channel', { ...input, metricRows: [] }).find((r) => r.key === 'openai_ads')!.metrics.spendUnverified).toBe(true);
  });

  it('funnel cost (ChatGPT ads selected): no rows → unverified with its reason; a reported $0 → reported; unreported → lower bound', () => {
    const base: ChannelFunnelInput = { metricRows: [], entities: [], cohort: [], rangeEnd: '2026-12-16', today: '2026-12-16', platform: 'all', configured: { openai_ads: true } };
    const none = buildChannelFunnel({ ...base, channel: 'openai_ads' }).cost;
    expect(none).toMatchObject({ spend: 0, spendUnverified: true, spendIncomplete: false, perSignUp: null, reason: REASONS.spendUnverified });
    // An authoritative reported-$0 row with ZERO delivery (0 impressions, 0 clicks) counts as present: hasDelivery is row presence, not positive delivery.
    const zeroRow = m({ spend: 0, spend_reported: true, impressions: 0, taps: 0 });
    const zeroFunnel = buildChannelFunnel({ ...base, metricRows: [zeroRow], channel: 'openai_ads' });
    expect(zeroFunnel.cost).toMatchObject({ spend: 0, spendUnverified: false, spendIncomplete: false });
    expect(zeroFunnel.cost.reason).not.toBe(REASONS.spendUnverified);
    expect(zeroFunnel.notes.join('\n')).not.toContain('Spend is not confirmed');
    // Same row below campaign level only (no campaign-level row) does not count: the campaign total is still absent.
    expect(buildChannelFunnel({ ...base, metricRows: [{ ...zeroRow, level: 'ad_group', external_id: 'G1' }], channel: 'openai_ads' }).cost.spendUnverified).toBe(true);
    const zero = zeroFunnel.cost;
    expect(zero.spend).toBe(0);
    const unrep = buildChannelFunnel({ ...base, metricRows: [m({ spend: 0, spend_reported: false, impressions: 9 })], channel: 'openai_ads' }).cost;
    // No ChatGPT sign-up is attributed, so the cost reason stays the attribution one; the spend itself is flagged a lower bound.
    expect(unrep).toMatchObject({ spendUnverified: false, spendIncomplete: true, perSignUp: null, reason: REASONS.openaiUsers });
    // Not configured and no rows: not connected (no spend figure at all), never "unverified".
    expect(buildChannelFunnel({ ...base, configured: {}, channel: 'openai_ads' }).cost).toMatchObject({ spend: null, spendUnverified: false });
  });

  it('email: a live ChatGPT campaign with no rows shows "no data (unverified)" and a no-delivery alert, not "spent $0"; a reported $0 keeps the $0 alert', async () => {
    const { buildAdsEmailReport, renderText } = await import('../email-report');
    const camp = { channel: 'openai_ads', platform: 'ios', level: 'campaign', external_id: 'OC1', parent_external_id: null, campaign_external_id: 'OC1', name: 'Photo food log', status: 'ACTIVE', serving_status: 'SERVING', start_at: '2026-12-10T15:00:00Z', end_at: null } as AdEntityRow;
    const sync = [{ channel: 'openai_ads', configured: true, lastSuccessAt: '2026-12-16T13:20:00Z', lastFinishedAt: '2026-12-16T13:20:00Z', lastFinishedOk: true, lastError: null }];
    const build = (rows: AdMetricRow[]) => buildAdsEmailReport({ now: new Date('2026-12-16T14:00:00Z'), timeZone: 'America/Toronto', consoleUrl: 'x', entities: [camp], metricRows: rows, sync, users: [], launchDate: '2026-12-10' } as never);
    const launchRow = m({ date: '2026-12-12', spend: 40, spend_reported: true, impressions: 900, taps: 5 });
    const noRows = build([launchRow]);
    const c = noRows.campaigns.find((x) => x.externalId === 'OC1')!;
    expect(c.windows.today).toMatchObject({ spend: 0, spendUnverified: true, spendIncomplete: false, cpi: null });
    expect(c.windows.launch.spendUnverified).toBeUndefined();
    expect(renderText(noRows)).toContain('no data (unverified)');
    const alert = noRows.alerts.find((a) => a.kind === 'no_spend')!.message;
    expect(alert).toContain('no rows were reported for yesterday or today so far, so its delivery and spend are unverified: either nothing served or the data has not arrived yet');
    expect(alert).not.toMatch(/spent \$0|reported no delivery/);
    const zero = build([launchRow, m({ date: '2026-12-15', spend: 0, spend_reported: true }), m({ date: '2026-12-16', spend: 0, spend_reported: true })]);
    const z = zero.campaigns.find((x) => x.externalId === 'OC1')!;
    expect(z.windows.today).toMatchObject({ spend: 0, spendIncomplete: false });
    expect(z.windows.today.spendUnverified).toBeUndefined();
    expect(zero.alerts.find((a) => a.kind === 'no_spend')!.message).toContain('spent $0 yesterday and today');
  });
});

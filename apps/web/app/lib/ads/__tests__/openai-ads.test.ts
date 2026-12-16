/**
 * ChatGPT ads (OpenAI Ads API) connector — read-only, mocked fetch only: nothing
 * here talks to OpenAI. Field names follow developers.openai.com/ads (reference +
 * reporting guide, read 2026-12-14).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getAdsDb } = await import('./fake-db');
  return { createAdminSupabase: () => getAdsDb().client() };
});

import { writeEnabled } from '../config';
import { getConnector, setConnectorsForTest } from '../connectors';
import {
  conversionWindows,
  dateRange,
  DEFAULT_OPENAI_ADS_CONVERSION_EVENTS,
  mapOpenAiAd,
  mapOpenAiAdGroup,
  mapOpenAiCampaign,
  mapOpenAiConversions,
  mapOpenAiDaily,
  moneyOf,
  OPENAI_ADS_API,
  OpenAiAdsConnector,
  type OpenAiAdsCredentials,
  openAiAdsCredentialsFromEnv,
  openAiPlatform,
} from '../connectors/openai-ads';
import { ConnectorError } from '../connectors/types';
import { editability } from '../guardrails';
import { AdsSyncService, conversionStart } from '../services/sync-service';
import { AD_CHANNELS, type AdEntityRow } from '../types';

import { AdsFakeDb, setAdsDb } from './fake-db';

const CREDS: OpenAiAdsCredentials = { apiKey: 'sk-ads-test-not-a-real-key', conversionEvents: ['lead_created'] };
const ACCOUNT = { id: 'adacct_6b1fe0d4a15481938426774e2ec5aee3', currency_code: 'CAD', timezone: 'America/Toronto', name: 'Inov8r Labs Inc', status: 'active' };
// 2026-12-12 00:00 America/Toronto (EST) = 05:00 UTC.
const DEC12 = Date.parse('2026-12-12T05:00:00Z') / 1000;
const CAMPAIGN = {
  id: 'cmpn_newyear',
  name: 'New Year — iPhone',
  status: 'active',
  bidding_type: 'cpc',
  objective: 'traffic',
  budget: { daily_spend_limit_micros: 35_000_000, lifetime_spend_limit_micros: null },
  start_time: DEC12,
  end_time: null,
  targeting: { locations: { countries: ['ca'] }, platforms: { included: ['ios_app', 'ios_web'] } },
};
const CAMPAIGN2 = {
  id: 'cmpn_foodlog',
  name: 'Food log — iPhone',
  status: 'paused',
  budget: { daily_spend_limit_micros: 35_000_000 },
  start_time: DEC12,
  targeting: { platforms: { included: ['ios_app', 'desktop_web'] } },
};
const AD_GROUP = { id: 'adgrp_1', name: 'Calorie questions', status: 'active', bidding_config: { strategy: 'automated_bid', max_bid_micros: 1_500_000 } };
const AD = {
  id: 'ad_1',
  name: 'Snap a meal',
  status: 'active',
  review_status: 'approved',
  creative: { type: 'chat_card', title: 'Log meals with a photo', body: 'FitCircle counts the calories for you.', image_url: 'https://cdn.example/ad_1.png', target_url: 'https://fitcircle.ai/chatgpt/newyear' },
};

interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** Route by path; `respond` gets the parsed URL and body. */
function mockFetch(respond: (url: URL, body: any) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const fn = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body });
    const r = respond(url, body);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  };
  return { fn, calls };
}

const insightsRows: Record<string, Array<{ json: unknown }>> = {
  campaign: [
    {
      json: {
        object: 'list',
        // Unprefixed keys, as in the docs' "Daily campaign totals" example.
        data: [{ id: 'start=1:end=2:entity_id=cmpn_newyear', readable_time: '2026-12-12', campaign_id: 'cmpn_newyear', impressions: 1200, clicks: 36, spend: 18.42 }],
        has_more: true,
        last_id: 'start=1:end=2:entity_id=cmpn_newyear',
      },
    },
    {
      json: {
        object: 'list',
        // Prefixed keys + spend_micros (preferred over the rounded spend).
        data: [{ id: 'start=2:end=3:entity_id=cmpn_newyear', readable_time: '2026-12-13', campaign_id: 'cmpn_newyear', campaign_impressions: 980, campaign_clicks: 29, campaign_spend: 14.8, campaign_spend_micros: 14_857_000 }],
        has_more: false,
        last_id: 'start=2:end=3:entity_id=cmpn_newyear',
      },
    },
  ],
  ad_group: [
    {
      json: {
        data: [
          { readable_time: '2026-12-12', campaign_id: 'cmpn_newyear', ad_group_id: 'adgrp_1', ad_group_impressions: 1200, ad_group_clicks: 36, ad_group_spend: 18.42 },
          { readable_time: '2026-12-13', campaign_id: 'cmpn_newyear', ad_group_id: 'adgrp_1', ad_group_impressions: 980, ad_group_clicks: 29, ad_group_spend: 14.86 },
        ],
        has_more: false,
      },
    },
  ],
  ad: [
    {
      json: {
        data: [
          { readable_time: '2026-12-12', campaign_id: 'cmpn_newyear', ad_group_id: 'adgrp_1', ad_id: 'ad_1', impressions: 1200, clicks: 36, spend: 18.42 },
          // Outside the requested range: dropped.
          { readable_time: '2026-12-01', campaign_id: 'cmpn_newyear', ad_group_id: 'adgrp_1', ad_id: 'ad_1', impressions: 5, clicks: 1, spend: 1 },
        ],
        has_more: false,
      },
    },
  ],
};

function api(over: { conversions?: (body: any) => { status?: number; json: unknown } } = {}) {
  return mockFetch((url, body) => {
    const p = url.pathname.replace('/v1', '');
    const after = url.searchParams.get('after');
    if (p === '/ad_account') return { json: ACCOUNT };
    if (p === '/campaigns') return after ? { json: { data: [CAMPAIGN2], has_more: false, last_id: 'cmpn_foodlog' } } : { json: { data: [CAMPAIGN], has_more: true, last_id: 'cmpn_newyear' } };
    if (p === '/ad_groups') return { json: { data: url.searchParams.get('campaign_id') === 'cmpn_newyear' ? [AD_GROUP] : [], has_more: false } };
    if (p === '/ads') return { json: { data: url.searchParams.get('ad_group_id') === 'adgrp_1' ? [AD] : [], has_more: false } };
    if (p === '/ad_account/insights') {
      const level = url.searchParams.get('aggregation_level')!;
      if (url.searchParams.get('time_granularity') === 'none') {
        return { json: { data: [{ campaign_id: 'cmpn_newyear', campaign_name: 'New Year — iPhone', impressions: 2180, clicks: 65, spend: 33.28 }], has_more: false } };
      }
      const pages = insightsRows[level];
      return after ? pages[1] : pages[0];
    }
    if (p === '/conversions/insights') {
      if (over.conversions) return over.conversions(body);
      return {
        json: {
          object: 'list',
          account_currency: 'CAD',
          data: [
            {
              entity_id: 'cmpn_newyear',
              date: '2026-12-12',
              conversions: 3,
              click_through_conversions: 3,
              view_through_conversions: 0,
              attributed_events: [
                { entity_id: 'cmpn_newyear', event_name: 'lead_created', event_kind: 'standard', attributed_event_count: 4 },
                { entity_id: 'cmpn_newyear', event_name: 'page_viewed', event_kind: 'standard', attributed_event_count: 50 },
              ],
            },
            { entity_id: 'cmpn_foodlog', date: '2026-12-13', conversions: 0, attributed_events: [{ event_name: 'lead_created', event_kind: 'standard', attributed_event_count: 1 }] },
          ],
          count: 2,
        },
      };
    }
    return { status: 404, json: { error: { message: `no route ${p}` } } };
  });
}

beforeEach(() => {
  setAdsDb(new AdsFakeDb());
  setConnectorsForTest(null);
});
afterEach(() => {
  delete process.env.OPENAI_ADS_API_KEY;
  delete process.env.OPENAI_ADS_CONVERSION_EVENTS;
  delete process.env.OPENAI_ADS_WRITE_ENABLED;
  setConnectorsForTest(null);
});

describe('config from env', () => {
  it('is off (null) without OPENAI_ADS_API_KEY; lead_created is the default conversion event', () => {
    expect(openAiAdsCredentialsFromEnv({} as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(openAiAdsCredentialsFromEnv({ OPENAI_ADS_API_KEY: '  ' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(openAiAdsCredentialsFromEnv({ OPENAI_ADS_API_KEY: 'k' } as unknown as NodeJS.ProcessEnv)).toEqual({ apiKey: 'k', conversionEvents: DEFAULT_OPENAI_ADS_CONVERSION_EVENTS });
    expect(openAiAdsCredentialsFromEnv({ OPENAI_ADS_API_KEY: 'k', OPENAI_ADS_CONVERSION_EVENTS: 'lead_created, order_created,bad name' } as unknown as NodeJS.ProcessEnv)?.conversionEvents).toEqual(['lead_created', 'order_created']);
  });

  it('not configured: isConfigured false, calls throw before any request, sync skips the channel', async () => {
    const { fn, calls } = api();
    const c = new OpenAiAdsConnector({ fetch: fn, credentials: null });
    expect(c.isConfigured()).toBe(false);
    await expect(c.fetchEntities()).rejects.toThrow(/OPENAI_ADS_API_KEY missing/);
    await expect(c.fetchDailyMetrics('2026-12-12', '2026-12-13')).rejects.toThrow(ConnectorError);
    expect(calls).toHaveLength(0);
    expect(getConnector('openai_ads')?.isConfigured()).toBe(false);
    process.env.OPENAI_ADS_API_KEY = 'k';
    expect(getConnector('openai_ads')?.isConfigured()).toBe(true);
    delete process.env.OPENAI_ADS_API_KEY;
    const [r] = await AdsSyncService.run({ channels: ['openai_ads'], start: '2026-12-12', end: '2026-12-13' });
    expect(r).toMatchObject({ channel: 'openai_ads', ok: false, skipped: 'not_configured' });
  });
});

describe('mapping', () => {
  it('campaign: budget micros → CAD major units, status upper-cased, iOS targeting → ios, unix start → ISO', () => {
    expect(mapOpenAiCampaign(CAMPAIGN, 'CAD')).toMatchObject({
      channel: 'openai_ads',
      platform: 'ios',
      level: 'campaign',
      externalId: 'cmpn_newyear',
      campaignExternalId: 'cmpn_newyear',
      name: 'New Year — iPhone',
      status: 'ACTIVE',
      servingStatus: null,
      bidStrategy: 'CPC',
      bidCurrency: 'CAD',
      dailyBudget: 35,
      totalBudget: null,
      countries: ['CA'],
      startAt: '2026-12-12T05:00:00.000Z',
      endAt: null,
    });
    expect(openAiPlatform(CAMPAIGN2)).toBe('all');
    expect(openAiPlatform({ targeting: { platforms: { included: ['android_app'] } } })).toBe('android');
    expect(openAiPlatform({})).toBe('all');
    expect(mapOpenAiCampaign({ ...CAMPAIGN, serving_issues: [{ code: 'campaign_budget_exhausted' }] }).servingStatus).toBe('CAMPAIGN_BUDGET_EXHAUSTED');
  });

  it('budgets: micros win; a bare major value is used as-is', () => {
    expect(moneyOf(35_000_000)).toBe(35);
    expect(moneyOf(null, 35)).toBe(35);
    expect(moneyOf(undefined, undefined)).toBeNull();
    expect(mapOpenAiCampaign({ ...CAMPAIGN, budget: { daily: 20 } }).dailyBudget).toBe(20);
  });

  it('ad group and ad take their parents from the list call (the API items carry none)', () => {
    const camp = mapOpenAiCampaign(CAMPAIGN, 'CAD');
    expect(mapOpenAiAdGroup(AD_GROUP, 'cmpn_newyear', camp, 'CAD')).toMatchObject({
      level: 'ad_group',
      parentExternalId: 'cmpn_newyear',
      campaignExternalId: 'cmpn_newyear',
      platform: 'ios',
      status: 'ACTIVE',
      bidStrategy: 'AUTOMATED_BID',
      bidAmount: 1.5,
      bidCurrency: 'CAD',
      dailyBudget: null,
    });
    expect(mapOpenAiAd(AD, 'adgrp_1', 'cmpn_newyear', 'ios')).toMatchObject({
      level: 'ad',
      parentExternalId: 'adgrp_1',
      campaignExternalId: 'cmpn_newyear',
      servingStatus: 'APPROVED',
      creative: { creativeType: 'chat_card', headline: 'Log meals with a photo', body: 'FitCircle counts the calories for you.', thumbnailUrl: 'https://cdn.example/ad_1.png' },
    });
  });

  it('daily rows: clicks → taps, installs 0, both key styles, duplicates summed in cents, out-of-range days dropped', () => {
    const rows = mapOpenAiDaily(
      [
        { readable_time: '2026-12-12', campaign_id: 'C', impressions: 10, clicks: 2, spend: 1.11 },
        { readable_time: '2026-12-12', campaign_id: 'C', campaign_impressions: 5, campaign_clicks: 1, campaign_spend: 2.22 },
        { start_time: DEC12 + 86_400, campaign_id: 'C', impressions: 1, clicks: 0, spend_micros: 330_000 },
        { readable_time: '2026-11-30', campaign_id: 'C', impressions: 1, clicks: 1, spend: 9 },
      ],
      'campaign',
      'CAD',
      'America/Toronto',
      { start: '2026-12-01', end: '2026-12-31' }
    );
    expect(rows).toEqual([
      { channel: 'openai_ads', level: 'campaign', externalId: 'C', campaignExternalId: 'C', date: '2026-12-12', spend: 3.33, spendReported: true, currency: 'CAD', impressions: 15, taps: 3, installs: 0, newDownloads: 0, redownloads: 0 },
      { channel: 'openai_ads', level: 'campaign', externalId: 'C', campaignExternalId: 'C', date: '2026-12-13', spend: 0.33, spendReported: true, currency: 'CAD', impressions: 1, taps: 0, installs: 0, newDownloads: 0, redownloads: 0 },
    ]);
  });

  it('conversions: goal count + selected events, kind other (never installs / sign-ups)', () => {
    const rows = mapOpenAiConversions(
      [
        { entity_id: 'C', date: '2026-12-12', conversions: 3, attributed_events: [{ event_name: 'lead_created', event_kind: 'standard', attributed_event_count: 4 }, { event_name: 'page_viewed', attributed_event_count: 9 }] },
        { entity_id: 'C', date: '2026-12-13', conversions: 0, attributed_events: [] },
        { entity_id: 'C', conversions: 5 }, // no date (period total): skipped
      ],
      ['lead_created']
    );
    expect(rows.map((r) => [r.date, r.conversionActionId, r.conversionActionName, r.kind, r.conversions, r.allConversions])).toEqual([
      ['2026-12-12', 'goal', 'Campaign goal conversions', 'other', 3, 3],
      ['2026-12-12', 'lead_created', 'App Store tap (lead_created)', 'other', 4, 4],
    ]);
  });

  it('conversion windows keep days × campaigns under the 2,000-row cap (no pagination on that endpoint)', () => {
    expect(conversionWindows('2026-12-07', '2026-12-14', 2)).toEqual([{ start: '2026-12-07', end: '2026-12-14' }]);
    const many = conversionWindows('2026-01-01', '2026-12-31', 10);
    expect(many.map((w) => w.start)).toEqual(['2026-01-01', '2026-05-31', '2026-10-28']);
    expect(many[many.length - 1].end).toBe('2026-12-31');
    expect(conversionWindows('2026-12-01', '2026-12-03', 5000)).toHaveLength(3); // one day each
  });
});

describe('connector (mocked fetch)', () => {
  it('fetchEntities: GET /ad_account, paginated /campaigns, ad groups per campaign, ads per ad group — bearer auth, GETs only', async () => {
    const { fn, calls } = api();
    const entities = await new OpenAiAdsConnector({ fetch: fn, credentials: CREDS }).fetchEntities();
    expect(entities.map((e) => `${e.level}:${e.externalId}:${e.parentExternalId}:${e.platform}`)).toEqual([
      'campaign:cmpn_newyear:null:ios',
      'ad_group:adgrp_1:cmpn_newyear:ios',
      'ad:ad_1:adgrp_1:ios',
      'campaign:cmpn_foodlog:null:all',
    ]);
    expect(entities.filter((e) => e.level === 'campaign').map((e) => [e.dailyBudget, e.bidCurrency])).toEqual([
      [35, 'CAD'],
      [35, 'CAD'],
    ]);
    const campaignCalls = calls.filter((c) => c.url.pathname === '/v1/campaigns');
    expect(campaignCalls.map((c) => c.url.searchParams.get('after'))).toEqual([null, 'cmpn_newyear']);
    expect(campaignCalls[0].url.searchParams.get('limit')).toBe('500');
    expect(calls.filter((c) => c.url.pathname === '/v1/ad_groups').map((c) => c.url.searchParams.get('campaign_id'))).toEqual(['cmpn_newyear', 'cmpn_foodlog']);
    for (const c of calls) {
      expect(c.url.origin + '/v1').toBe(OPENAI_ADS_API);
      expect(c.method).toBe('GET');
      expect(c.headers.Authorization).toBe(`Bearer ${CREDS.apiKey}`);
    }
  });

  it('fetchDailyMetrics: account insights at campaign, ad group and ad level, daily, one date_range in the account time zone, cursor pages', async () => {
    const { fn, calls } = api();
    const rows = await new OpenAiAdsConnector({ fetch: fn, credentials: CREDS }).fetchDailyMetrics('2026-12-12', '2026-12-13');
    expect(rows.filter((r) => r.level === 'campaign').map((r) => [r.date, r.spend, r.currency, r.impressions, r.taps, r.installs])).toEqual([
      ['2026-12-12', 18.42, 'CAD', 1200, 36, 0],
      ['2026-12-13', 14.86, 'CAD', 980, 29, 0],
    ]);
    expect(rows.filter((r) => r.level === 'ad_group')).toHaveLength(2);
    expect(rows.filter((r) => r.level === 'ad')).toEqual([expect.objectContaining({ externalId: 'ad_1', campaignExternalId: 'cmpn_newyear', date: '2026-12-12', spend: 18.42 })]);

    const insights = calls.filter((c) => c.url.pathname === '/v1/ad_account/insights');
    expect(insights.map((c) => `${c.url.searchParams.get('aggregation_level')}:${c.url.searchParams.get('after') ?? '-'}`)).toEqual([
      'campaign:-',
      'campaign:start=1:end=2:entity_id=cmpn_newyear',
      'ad_group:-',
      'ad:-',
    ]);
    const q = insights[0].url.searchParams;
    expect(q.get('time_granularity')).toBe('daily');
    expect(q.getAll('time_ranges[]')).toEqual(['{"type":"date_range","since":"2026-12-12","until":"2026-12-13","timezone":"America/Toronto"}']);
    expect(q.getAll('fields[]')).toEqual(['metadata.readable_time', 'campaign.id', 'campaign.impressions', 'campaign.clicks', 'campaign.spend']);
    expect(q.get('limit')).toBe('2000');
    // The second page repeats the reporting parameters.
    expect(insights[1].url.searchParams.getAll('fields[]')).toEqual(q.getAll('fields[]'));
    expect(insights[3].url.searchParams.getAll('fields[]')).toEqual(['metadata.readable_time', 'campaign.id', 'ad_group.id', 'ad.id', 'ad.impressions', 'ad.clicks', 'ad.spend']);
  });

  it('fetchConversions: one POST /conversions/insights report per window with lead_created expanded and attribution pinned', async () => {
    const { fn, calls } = api();
    const c = new OpenAiAdsConnector({ fetch: fn, credentials: CREDS });
    const rows = await c.fetchConversions('2026-12-07', '2026-12-13');
    expect(rows.map((r) => `${r.externalId}:${r.date}:${r.conversionActionId}:${r.conversions}`)).toEqual([
      'cmpn_newyear:2026-12-12:goal:3',
      'cmpn_newyear:2026-12-12:lead_created:4',
      'cmpn_foodlog:2026-12-13:lead_created:1',
    ]);
    const post = calls.find((x) => x.url.pathname === '/v1/conversions/insights')!;
    expect(post.method).toBe('POST');
    expect(post.headers['Content-Type']).toBe('application/json');
    expect(post.body).toEqual({
      aggregation_level: 'campaign',
      time_granularity: 'daily',
      time_ranges: [dateRange('2026-12-07', '2026-12-13', 'America/Toronto')],
      entity_ids: ['cmpn_newyear', 'cmpn_foodlog'],
      group_by_entity: true,
      attribution_time_basis: 'ad_event_time',
      attribution_window_days: 30,
      view_through_attribution_window_days: 1,
      include: ['attributed_events'],
      event_names: ['lead_created'],
      include_zero_rows: false,
    });
    await expect(c.fetchConversions('2026-12-07', 'bad')).rejects.toThrow(/bad date/);
  });

  it('fetchTotals (period totals, time_granularity=none) and reportTimeZone come from the account', async () => {
    const { fn, calls } = api();
    const c = new OpenAiAdsConnector({ fetch: fn, credentials: CREDS });
    const t = await c.fetchTotals('2026-12-12', '2026-12-13');
    expect(t.totals).toEqual({ spend: 33.28, currency: 'CAD', impressions: 2180, taps: 65, installs: 0 });
    expect(t.campaigns).toEqual([{ campaignExternalId: 'cmpn_newyear', name: 'New Year — iPhone', fields: { spend: 33.28, currency: 'CAD', impressions: 2180, taps: 65, installs: 0 } }]);
    expect(calls.find((x) => x.url.pathname === '/v1/ad_account/insights')!.url.searchParams.get('time_granularity')).toBe('none');
    expect(await c.reportTimeZone()).toBe('America/Toronto');
    expect(calls.filter((x) => x.url.pathname === '/v1/ad_account')).toHaveLength(1); // cached
  });

  it('readEntity re-reads one object; parents come from the ref', async () => {
    const { fn, calls } = mockFetch((url) => {
      if (url.pathname === '/v1/ad_account') return { json: ACCOUNT };
      if (url.pathname === '/v1/ad_groups/adgrp_1') return { json: AD_GROUP };
      return { json: CAMPAIGN };
    });
    const c = new OpenAiAdsConnector({ fetch: fn, credentials: CREDS });
    expect(await c.readEntity({ channel: 'openai_ads', level: 'ad_group', externalId: 'adgrp_1', parentExternalId: 'cmpn_newyear', campaignExternalId: 'cmpn_newyear' })).toMatchObject({ externalId: 'adgrp_1', campaignExternalId: 'cmpn_newyear', bidCurrency: 'CAD' });
    expect(await c.readEntity({ channel: 'openai_ads', level: 'keyword', externalId: 'x', parentExternalId: null, campaignExternalId: null })).toBeNull();
    expect(calls.every((x) => x.method === 'GET')).toBe(true);
  });

  it('read-only: applyChange throws without a request; writes stay off even with a write flag; nothing is editable', async () => {
    const { fn, calls } = api();
    const c = new OpenAiAdsConnector({ fetch: fn, credentials: CREDS });
    await expect(c.applyChange({ channel: 'openai_ads', level: 'campaign', externalId: 'cmpn_newyear', parentExternalId: null, campaignExternalId: 'cmpn_newyear', field: 'daily_budget', value: 50, currency: 'CAD' })).rejects.toThrow(/read-only/);
    expect(calls).toHaveLength(0);
    process.env.OPENAI_ADS_WRITE_ENABLED = 'true';
    expect(writeEnabled('openai_ads')).toBe(false);
    const row = { ...mapOpenAiCampaign(CAMPAIGN, 'CAD'), external_id: 'cmpn_newyear', parent_external_id: null, campaign_external_id: 'cmpn_newyear', serving_status: null, bid_strategy: 'CPC', bid_amount: null, bid_currency: 'CAD', daily_budget: 35, total_budget: null, match_type: null, start_at: null, end_at: null, synced_at: '2026-12-14T00:00:00Z' } as unknown as AdEntityRow;
    const e = editability(row, { configured: true, writeEnabled: true });
    expect([e.bid.editable, e.dailyBudget.editable, e.status.editable]).toEqual([false, false, false]);
  });

  it('API errors surface status and message, never the key', async () => {
    const { fn } = mockFetch(() => ({ status: 401, json: { error: { message: 'Invalid API key provided', type: 'invalid_request_error' } } }));
    const err = await new OpenAiAdsConnector({ fetch: fn, credentials: CREDS }).fetchEntities().catch((e) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.message).toBe('OpenAI Ads GET /ad_account: HTTP 401 — Invalid API key provided');
    expect(err.status).toBe(401);
    expect(`${err.message} ${err.body}`).not.toContain(CREDS.apiKey);
  });
});

describe('sync (fake DB)', () => {
  it('conversionStart widens the conversion window to the lookback, never narrows it', () => {
    expect(conversionStart('2026-12-11', '2026-12-14', 7)).toBe('2026-12-08');
    expect(conversionStart('2026-11-01', '2026-12-14', 7)).toBe('2026-11-01');
    expect(conversionStart('2026-12-11', '2026-12-14')).toBe('2026-12-11');
  });

  it('stores entities, CAD delivery and conversions (re-pulling 7 days of conversions)', async () => {
    const db = new AdsFakeDb();
    setAdsDb(db);
    db.rows('ad_sync_runs').push({ id: 'prior', channel: 'openai_ads', ok: true, started_at: '2026-12-13T00:00:00Z', finished_at: '2026-12-13T00:01:00Z' });
    const { fn, calls } = api();
    setConnectorsForTest({ openai_ads: new OpenAiAdsConnector({ fetch: fn, credentials: CREDS }) });
    const [r] = await AdsSyncService.run({ channels: ['openai_ads'], start: '2026-12-12', end: '2026-12-13' });
    expect(r).toMatchObject({ channel: 'openai_ads', ok: true, rowsEntities: 4, rowsMetrics: 5, rowsConversions: 3, conversionsError: null });
    expect(db.rows('ad_entities').find((e) => e.external_id === 'cmpn_newyear')).toMatchObject({ channel: 'openai_ads', daily_budget: 35, bid_currency: 'CAD', status: 'ACTIVE' });
    expect(db.rows('ad_metrics_daily').every((m) => m.currency === 'CAD' && m.installs === 0)).toBe(true);
    expect(db.rows('ad_conversions_daily').map((x) => `${x.date}:${x.conversion_action_id}:${x.kind}`).sort()).toEqual([
      '2026-12-12:goal:other',
      '2026-12-12:lead_created:other',
      '2026-12-13:lead_created:other',
    ]);
    const post = calls.find((x) => x.url.pathname === '/v1/conversions/insights')!;
    expect(JSON.parse(post.body.time_ranges[0])).toMatchObject({ since: '2026-12-07', until: '2026-12-13' });
    // Nothing but reads.
    expect(calls.filter((x) => x.method !== 'GET').map((x) => x.url.pathname)).toEqual(['/v1/conversions/insights']);
  });

  it('an unknown pixel event (HTTP 400 on conversions) never fails the delivery sync', async () => {
    const db = new AdsFakeDb();
    setAdsDb(db);
    const { fn } = api({ conversions: () => ({ status: 400, json: { error: { message: 'Unknown event name: lead_created' } } }) });
    setConnectorsForTest({ openai_ads: new OpenAiAdsConnector({ fetch: fn, credentials: CREDS }) });
    const [r] = await AdsSyncService.run({ channels: ['openai_ads'], start: '2026-12-12', end: '2026-12-13' });
    expect(r.ok).toBe(true);
    expect(r.conversionsError).toMatch(/HTTP 400 — Unknown event name/);
    expect(db.rows('ad_metrics_daily')).toHaveLength(5);
  });
});

describe('migration 145', () => {
  it('every channel CHECK allows every AdChannel (else the first ChatGPT ads sync fails on insert)', () => {
    const sql = readFileSync(join(__dirname, '../../../../../../supabase/migrations/145_ads_openai_channel.sql'), 'utf8');
    const checks = [...sql.matchAll(/add constraint (\w+) check \(channel in \(([^)]*)\)\)/g)].map((m) => [m[1], m[2].split(',').map((x) => x.trim().replace(/'/g, ''))] as const);
    expect(checks.map(([name]) => name)).toEqual(['ad_entities_channel_check', 'ad_conversions_daily_channel_check', 'user_attribution_channel_check']);
    for (const [name, list] of checks) for (const ch of AD_CHANNELS) expect(list, name).toContain(ch);
    expect(checks[2][1]).toEqual(expect.arrayContaining(['organic', 'unknown']));
    expect(sql).not.toMatch(/create (or replace )?function|create trigger/i);
  });
});

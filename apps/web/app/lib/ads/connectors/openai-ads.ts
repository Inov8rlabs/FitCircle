/**
 * OpenAI Ads API connector ("ChatGPT ads") — READ-ONLY (docs/ADS_CONSOLE_SPEC.md §2.2).
 * Off until OPENAI_ADS_API_KEY is set.
 *
 * Auth: an Ads Manager API key (Settings → API Keys) sent as a bearer token. A key
 * is scoped to ONE ad account, so no account id appears in any path.
 * https://developers.openai.com/ads/api-reference/authentication
 *
 * Every call is a GET except POST /conversions/insights, which is itself a read
 * (a report query with a JSON body). There is no write call anywhere in this file,
 * `applyChange` always throws, and guardrails list no writable fields for openai_ads.
 *
 * Mapping notes (https://developers.openai.com/ads/reporting, /ads/api-reference/insights):
 *  - Campaign = campaign, ad group = `ad_group`, ad = `ad`. Ad group and ad list items
 *    carry no parent id, so ad groups are listed per campaign (?campaign_id=) and ads
 *    per ad group (?ad_group_id=).
 *  - Budgets / bids on campaign and ad group objects are micros of the account
 *    currency (`budget.daily_spend_limit_micros`, `bidding_config.max_bid_micros`).
 *  - Insights spend is in MAJOR units of the account currency (CAD for FitCircle);
 *    `*_spend_micros` is preferred when present. Rows are stored in the network's own
 *    currency; AdsReportService.loadMetrics converts to USD for every report (lib/ads/fx.ts).
 *  - Days: `time_ranges[]` date_range in the account time zone (America/Toronto),
 *    `until` inclusive; `readable_time` is the row's day.
 *  - Insights keys can be flat and prefixed (`campaign_spend`) or unprefixed (`spend`):
 *    both are read.
 *  - Taps = clicks. Installs = 0: ChatGPT ads report no app installs (App Store installs
 *    come from App Store Connect campaign links, ct=chatgpt_*), and no user is attributed
 *    to openai_ads.
 *  - Conversions: POST /conversions/insights per campaign and day, with the pixel's
 *    events (default `lead_created` = "App Store tap") expanded. Stored as kind 'other'
 *    so they never count as installs or sign-ups. Conversions lag 24–48 h, so the sync
 *    re-pulls the last CONVERSION_LOOKBACK_DAYS every run.
 *  - Rate limit: 600 requests / min per endpoint; a sync makes 1 + campaigns + ad groups
 *    list calls, 3 insights pages and 1 conversions call per ~1,500 campaign-days.
 */
import { addDays, diffDays, ymdInTz } from '../dates';
import type { AdChangeRequest, AdConversionDailyInput, AdDailyMetricInput, AdEntityInput, AdEntityRef, AdPlatform, ConnectorChangeResult } from '../types';

import { type AdsConnector, ConnectorError, type DeliveryFieldTotals, type FetchLike, type NetworkTotals } from './types';

export const OPENAI_ADS_API = 'https://api.ads.openai.com/v1';
/** The pixel event FitCircle's ChatGPT ads optimise for: a tap on the App Store button of the landing page. */
export const DEFAULT_OPENAI_ADS_CONVERSION_EVENTS = ['lead_created'];
export const OPENAI_CONVERSION_LABEL: Record<string, string> = { lead_created: 'App Store tap (lead_created)' };
/** Re-pull this many days of conversions every sync (OpenAI processes conversions daily; 24–48 h lag). */
export const OPENAI_CONVERSION_LOOKBACK_DAYS = 7;
/** Conversion insights fail (HTTP 413, no cursor) above 2,000 summary rows: stay well below. */
const CONVERSION_ROWS_PER_REQUEST = 1500;
const LIST_LIMIT = 500;
const INSIGHTS_LIMIT = 2000;
const MAX_PAGES = 100;

export interface OpenAiAdsCredentials {
  apiKey: string;
  /** Pixel / CAPI event names to report (OPENAI_ADS_CONVERSION_EVENTS, comma-separated). */
  conversionEvents: string[];
}

export function openAiAdsCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiAdsCredentials | null {
  const apiKey = env.OPENAI_ADS_API_KEY?.trim();
  if (!apiKey) return null;
  const events = (env.OPENAI_ADS_CONVERSION_EVENTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9_.:-]{1,100}$/.test(s));
  return { apiKey, conversionEvents: events.length ? events : DEFAULT_OPENAI_ADS_CONVERSION_EVENTS };
}

export interface OpenAiAdAccount {
  id: string | null;
  currency: string;
  timeZone: string;
}

type Json = Record<string, any>;
type Level = 'campaign' | 'ad_group' | 'ad';

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
/** Micros → major units, rounded to cents. */
export const fromMicros = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n / 10_000) / 100;
};
const int = (v: unknown) => Math.round(Number(v) || 0);
const upper = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : null);
/** Unix seconds (or ms, or an ISO string) → ISO instant. */
export function unixToIso(v: unknown): string | null {
  if (typeof v === 'string' && v && !/^\d+$/.test(v)) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  const n = num(v);
  if (n === null || n <= 0) return null;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

/**
 * Money that may arrive as micros or as major units. `micros` wins when it is a
 * number; a bare major value is used as-is.
 */
export function moneyOf(micros: unknown, major?: unknown): number | null {
  const m = fromMicros(micros);
  if (m !== null) return m;
  const n = num(major);
  return n === null ? null : Math.round(n * 100) / 100;
}

/** App platform from campaign targeting (ios_app / ios_web → ios; android_* → android; mixed or none → all). */
export function openAiPlatform(campaign: Json | null | undefined): AdPlatform {
  const included = campaign?.targeting?.platforms?.included;
  if (!Array.isArray(included) || !included.length) return 'all';
  const list = included.map((p: unknown) => String(p).toLowerCase());
  if (list.every((p) => p.startsWith('ios'))) return 'ios';
  if (list.every((p) => p.startsWith('android'))) return 'android';
  return 'all';
}

/** Serving issues (only present when the API returns them) → "CAMPAIGN_BUDGET_EXHAUSTED, …"; none → null. */
function servingOf(o: Json): string | null {
  const issues = Array.isArray(o.serving_issues) ? o.serving_issues.map((i: Json) => upper(i?.code)).filter(Boolean) : [];
  return issues.length ? issues.join(', ') : null;
}

function countriesOf(c: Json): string[] | null {
  const loc = c?.targeting?.locations;
  const list = [
    ...(Array.isArray(loc?.countries) ? loc.countries : []),
    ...(Array.isArray(loc?.include) ? loc.include.map((l: Json) => l?.country_code).filter(Boolean) : []),
  ].map((s: unknown) => String(s).toUpperCase());
  return list.length ? [...new Set(list)] : null;
}

export function mapOpenAiCampaign(c: Json, currency = 'CAD'): AdEntityInput {
  const b = c.budget ?? {};
  return {
    channel: 'openai_ads',
    platform: openAiPlatform(c),
    level: 'campaign',
    externalId: String(c.id),
    parentExternalId: null,
    campaignExternalId: String(c.id),
    name: c.name ?? null,
    status: upper(c.status),
    servingStatus: servingOf(c),
    bidStrategy: upper(c.bidding_type),
    bidAmount: null,
    bidCurrency: currency,
    dailyBudget: moneyOf(b.daily_spend_limit_micros, b.daily),
    totalBudget: moneyOf(b.lifetime_spend_limit_micros, b.lifetime),
    matchType: null,
    countries: countriesOf(c),
    startAt: unixToIso(c.start_time),
    endAt: unixToIso(c.end_time),
    creative: null,
    raw: c,
  };
}

export function mapOpenAiAdGroup(g: Json, campaignId: string | null, campaign?: AdEntityInput | null, currency = 'CAD'): AdEntityInput {
  const bc = g.bidding_config ?? {};
  return {
    channel: 'openai_ads',
    platform: campaign?.platform ?? 'all',
    level: 'ad_group',
    externalId: String(g.id),
    parentExternalId: campaignId,
    campaignExternalId: campaignId,
    name: g.name ?? null,
    status: upper(g.status),
    servingStatus: servingOf(g),
    // target_strategy (target_cpc / target_cpa) is the more specific of the two.
    bidStrategy: upper(bc.target_strategy) ?? upper(bc.strategy),
    bidAmount: fromMicros(bc.target_micros) ?? fromMicros(bc.max_bid_micros),
    bidCurrency: currency,
    dailyBudget: null,
    totalBudget: null,
    matchType: null,
    countries: null,
    startAt: null,
    endAt: null,
    creative: null,
    raw: g,
  };
}

export function mapOpenAiAd(a: Json, adGroupId: string | null, campaignId: string | null, platform: AdPlatform = 'all'): AdEntityInput {
  const cr = a.creative ?? {};
  const firstImage = Array.isArray(cr.images) ? cr.images.find((i: Json) => i?.image_url)?.image_url : null;
  return {
    channel: 'openai_ads',
    platform,
    level: 'ad',
    externalId: String(a.id),
    parentExternalId: adGroupId,
    campaignExternalId: campaignId,
    name: a.name ?? null,
    status: upper(a.status),
    // Ads have no serving state of their own; the review verdict is the useful signal.
    servingStatus: servingOf(a) ?? upper(a.review_status ?? a.review?.status),
    bidStrategy: null,
    bidAmount: null,
    bidCurrency: null,
    dailyBudget: null,
    totalBudget: null,
    matchType: null,
    countries: null,
    startAt: null,
    endAt: null,
    creative: {
      creativeId: cr.file_id ? String(cr.file_id) : null,
      creativeType: cr.type ?? null,
      thumbnailUrl: cr.image_url ?? firstImage ?? null,
      headline: cr.title ?? null,
      body: cr.body ?? null,
    },
    raw: a,
  };
}

// --- insights ------------------------------------------------------------------

/** `fields[]` for daily delivery at one aggregation level (parent ids included so rows roll up). */
export function insightFields(level: Level): string[] {
  const ids = level === 'campaign' ? ['campaign.id'] : level === 'ad_group' ? ['campaign.id', 'ad_group.id'] : ['campaign.id', 'ad_group.id', 'ad.id'];
  return ['metadata.readable_time', ...ids, `${level}.impressions`, `${level}.clicks`, `${level}.spend`];
}

/** A flat insights key, prefixed (`campaign_spend`) or not (`spend`). */
const pick = (r: Json, level: Level, metric: string) => r[`${level}_${metric}`] ?? r[metric];

/**
 * Spend of one insights row in major units: `*_spend_micros` when returned, else `spend`. Null when
 * the row carries no spend at all: ChatGPT ads report impressions and clicks before spend, and that
 * is not a zero (migration 147, lib/ads/spend-status.ts). A returned 0 stays 0.
 */
export function rowSpend(r: Json, level: Level): number | null {
  return moneyOf(pick(r, level, 'spend_micros'), pick(r, level, 'spend'));
}

export function rowDate(r: Json, tz: string): string | null {
  const readable = String(r.readable_time ?? r.metadata_readable_time ?? '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(readable.slice(0, 10))) return readable.slice(0, 10);
  const start = unixToIso(r.start_time);
  return start ? ymdInTz(start, tz) : null;
}

/** Daily insights rows at one level → AdDailyMetricInput (duplicates summed in cents). */
export function mapOpenAiDaily(rows: Json[], level: Level, currency: string, tz: string, range?: { start: string; end: string }): AdDailyMetricInput[] {
  const acc = new Map<string, AdDailyMetricInput & { _cents: number }>();
  for (const r of rows) {
    const date = rowDate(r, tz);
    const id = r[`${level}_id`] ?? (level === 'campaign' ? r.entity_id : null);
    if (!date || id === null || id === undefined || id === '') continue;
    if (range && (date < range.start || date > range.end)) continue;
    const cid = r.campaign_id ? String(r.campaign_id) : level === 'campaign' ? String(id) : null;
    const key = `${id}|${date}`;
    const row = acc.get(key) ?? {
      channel: 'openai_ads' as const,
      level,
      externalId: String(id),
      campaignExternalId: cid,
      date,
      spend: 0,
      currency,
      impressions: 0,
      taps: 0,
      installs: 0,
      newDownloads: 0,
      redownloads: 0,
      spendReported: true,
      _cents: 0,
    };
    const spend = rowSpend(r, level);
    // One source row without spend leaves the day's sum unconfirmed (stored as reported-so-far).
    if (spend === null) row.spendReported = false;
    row._cents += Math.round((spend ?? 0) * 100);
    row.spend = row._cents / 100;
    row.impressions += int(pick(r, level, 'impressions'));
    row.taps += int(pick(r, level, 'clicks'));
    acc.set(key, row);
  }
  return [...acc.values()].map(({ _cents, ...rest }) => rest);
}

/** Exactly one JSON-encoded time range (docs: `time_ranges` takes at most one entry). */
export const dateRange = (since: string, until: string, timezone: string) => JSON.stringify({ type: 'date_range', since, until, timezone });

/** [start, end] split so that days × entities stays under the conversion endpoint's row cap. */
export function conversionWindows(start: string, end: string, entities: number, maxRows = CONVERSION_ROWS_PER_REQUEST): Array<{ start: string; end: string }> {
  const span = Math.max(1, Math.min(365, Math.floor(maxRows / Math.max(1, entities))));
  const out: Array<{ start: string; end: string }> = [];
  for (let s = start; s <= end; s = addDays(s, span)) {
    const e = addDays(s, span - 1);
    out.push({ start: s, end: e < end ? e : end });
  }
  return out;
}

/** Conversion insights rows → AdConversionDailyInput: the campaign goal count plus one row per selected event. */
export function mapOpenAiConversions(rows: Json[], events: string[]): AdConversionDailyInput[] {
  const acc = new Map<string, AdConversionDailyInput>();
  const wanted = new Set(events);
  const add = (cid: string, date: string, actionId: string, name: string, category: string | null, value: number) => {
    const key = `${cid}|${date}|${actionId}`;
    const row = acc.get(key) ?? {
      channel: 'openai_ads' as const,
      level: 'campaign' as const,
      externalId: cid,
      campaignExternalId: cid,
      date,
      conversionActionId: actionId,
      conversionActionName: name,
      category,
      // An App Store tap is neither an install nor a sign-up: never feeds networkSignUps / installs.
      kind: 'other' as const,
      conversions: 0,
      allConversions: 0,
    };
    row.conversions = Math.round((row.conversions + value) * 100) / 100;
    row.allConversions = row.conversions;
    acc.set(key, row);
  };
  for (const r of rows) {
    const cid = r.entity_id ? String(r.entity_id) : null;
    const date = typeof r.date === 'string' ? r.date.slice(0, 10) : null;
    if (!cid || !date) continue;
    const goal = num(r.conversions);
    if (goal) add(cid, date, 'goal', 'Campaign goal conversions', 'goal', goal);
    for (const e of Array.isArray(r.attributed_events) ? r.attributed_events : []) {
      const name = String(e?.event_name ?? '');
      if (!name || (wanted.size && !wanted.has(name))) continue;
      const count = num(e.attributed_event_count) ?? (num(e.click_through_conversions) ?? 0) + (num(e.view_through_conversions) ?? 0);
      if (count) add(cid, date, name, OPENAI_CONVERSION_LABEL[name] ?? name, e.event_kind ?? null, count);
    }
  }
  return [...acc.values()];
}

export function totalsOf(rows: AdDailyMetricInput[], currency: string | null): DeliveryFieldTotals {
  let cents = 0;
  const t: DeliveryFieldTotals = { spend: 0, currency, impressions: 0, taps: 0, installs: 0 };
  for (const r of rows) {
    cents += Math.round(r.spend * 100);
    t.impressions += r.impressions;
    t.taps += r.taps;
    t.installs += r.installs;
  }
  t.spend = cents / 100;
  return t;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const assertYmd = (v: string) => {
  if (!YMD.test(v)) throw new ConnectorError(`OpenAI Ads: bad date ${v}`);
  return v;
};

// --- connector -------------------------------------------------------------------

export class OpenAiAdsConnector implements AdsConnector {
  readonly channel = 'openai_ads' as const;
  /** Sync widens the conversion window to this many days (lib/ads/services/sync-service.ts). */
  readonly conversionLookbackDays = OPENAI_CONVERSION_LOOKBACK_DAYS;
  private readonly fetchImpl: FetchLike;
  private readonly creds: () => OpenAiAdsCredentials | null;
  private account: OpenAiAdAccount | null = null;
  private campaignIds: string[] | null = null;

  constructor(opts: { fetch?: FetchLike; credentials?: OpenAiAdsCredentials | null } = {}) {
    this.fetchImpl = opts.fetch ?? ((u, i) => fetch(u, i));
    this.creds = opts.credentials !== undefined ? () => opts.credentials! : () => openAiAdsCredentialsFromEnv();
  }

  isConfigured(): boolean {
    return this.creds() !== null;
  }

  private requireCreds(): OpenAiAdsCredentials {
    const c = this.creds();
    if (!c) throw new ConnectorError('ChatGPT ads (OpenAI Ads) is not configured (OPENAI_ADS_API_KEY missing)');
    return c;
  }

  /** One API call. `query` entries repeat (fields[]=a&fields[]=b). Read-only: GET, or POST of a report query. */
  async request(method: 'GET' | 'POST', path: string, opts: { query?: Array<[string, string]>; body?: unknown } = {}): Promise<Json> {
    const c = this.requireCreds();
    const url = new URL(`${OPENAI_ADS_API}${path}`);
    for (const [k, v] of opts.query ?? []) url.searchParams.append(k, v);
    const headers: Record<string, string> = { Authorization: `Bearer ${c.apiKey}`, Accept: 'application/json' };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    const res = await this.fetchImpl(url.toString(), { method, headers, body: method === 'POST' ? JSON.stringify(opts.body ?? {}) : undefined });
    const text = await res.text();
    let json: Json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) {
      const err = json?.error;
      const msg = typeof err === 'string' ? err : (err?.message ?? json?.message ?? text.slice(0, 200));
      throw new ConnectorError(`OpenAI Ads ${method} ${path}: HTTP ${res.status}${msg ? ` — ${msg}` : ''}`, res.status, text.slice(0, 500));
    }
    return json;
  }

  /** Every page of a list / insights endpoint (cursor: after = previous last_id, while has_more). */
  async pages(path: string, query: Array<[string, string]>, limit: number): Promise<Json[]> {
    const out: Json[] = [];
    let after: string | null = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const json = await this.request('GET', path, { query: [...query, ['limit', String(limit)], ...(after ? [['after', after] as [string, string]] : [])] });
      const data: Json[] = Array.isArray(json.data) ? json.data : [];
      out.push(...data);
      const next = json.last_id ?? data[data.length - 1]?.id ?? null;
      if (!json.has_more || !next || next === after) break;
      after = String(next);
    }
    return out;
  }

  /** GET /ad_account (cached per instance): currency and time zone of the key's account. */
  async adAccount(): Promise<OpenAiAdAccount> {
    if (this.account) return this.account;
    const a = await this.request('GET', '/ad_account');
    if (!a.currency_code) throw new ConnectorError('OpenAI Ads /ad_account: no currency_code');
    this.account = { id: a.id ? String(a.id) : null, currency: String(a.currency_code).toUpperCase(), timeZone: a.timezone || 'America/Toronto' };
    return this.account;
  }

  async fetchEntities(): Promise<AdEntityInput[]> {
    const { currency } = await this.adAccount();
    const campaigns = await this.pages('/campaigns', [], LIST_LIMIT);
    this.campaignIds = campaigns.map((c) => String(c.id));
    const out: AdEntityInput[] = [];
    for (const c of campaigns) {
      const camp = mapOpenAiCampaign(c, currency);
      out.push(camp);
      const groups = await this.pages('/ad_groups', [['campaign_id', camp.externalId]], LIST_LIMIT);
      for (const g of groups) {
        const group = mapOpenAiAdGroup(g, camp.externalId, camp, currency);
        out.push(group);
        const ads = await this.pages('/ads', [['ad_group_id', group.externalId]], LIST_LIMIT);
        for (const a of ads) out.push(mapOpenAiAd(a, group.externalId, camp.externalId, camp.platform));
      }
    }
    return out;
  }

  /** Daily insights of the whole account at one aggregation level. */
  async insights(level: Level, start: string, end: string, granularity: 'daily' | 'none' = 'daily', fields = insightFields(level)): Promise<Json[]> {
    const { timeZone } = await this.adAccount();
    return this.pages(
      '/ad_account/insights',
      [
        ['aggregation_level', level],
        ['time_granularity', granularity],
        ['time_ranges[]', dateRange(assertYmd(start), assertYmd(end), timeZone)],
        ...fields.map((f) => ['fields[]', f] as [string, string]),
      ],
      INSIGHTS_LIMIT
    );
  }

  async fetchDailyMetrics(start: string, end: string): Promise<AdDailyMetricInput[]> {
    const { currency, timeZone } = await this.adAccount();
    const out: AdDailyMetricInput[] = [];
    for (const level of ['campaign', 'ad_group', 'ad'] as Level[]) {
      out.push(...mapOpenAiDaily(await this.insights(level, start, end), level, currency, timeZone, { start, end }));
    }
    return out;
  }

  /** Goal conversions + the pixel's events (default lead_created) per campaign and day. Read-only report query. */
  async fetchConversions(start: string, end: string): Promise<AdConversionDailyInput[]> {
    assertYmd(start);
    assertYmd(end);
    const { conversionEvents } = this.requireCreds();
    const { timeZone } = await this.adAccount();
    const ids = this.campaignIds ?? (await this.pages('/campaigns', [], LIST_LIMIT)).map((c) => String(c.id));
    this.campaignIds = ids;
    if (!ids.length) return [];
    const out: AdConversionDailyInput[] = [];
    for (const w of conversionWindows(start, end, ids.length)) {
      const json = await this.request('POST', '/conversions/insights', {
        body: {
          aggregation_level: 'campaign',
          time_granularity: 'daily',
          time_ranges: [dateRange(w.start, w.end, timeZone)],
          entity_ids: ids,
          group_by_entity: true,
          // Pinned so a change of OpenAI's defaults never silently restates history.
          attribution_time_basis: 'ad_event_time',
          attribution_window_days: 30,
          view_through_attribution_window_days: 1,
          include: ['attributed_events'],
          event_names: conversionEvents,
          include_zero_rows: false,
        },
      });
      out.push(...mapOpenAiConversions(Array.isArray(json.data) ? json.data : [], conversionEvents));
    }
    return out;
  }

  /** The network's own period totals per campaign (time_granularity=none), for /api/admin/ads/verify. */
  async fetchTotals(start: string, end: string): Promise<NetworkTotals> {
    const { currency, timeZone } = await this.adAccount();
    if (diffDays(start, end) < 0) throw new ConnectorError('OpenAI Ads: start after end');
    const rows = await this.insights('campaign', start, end, 'none', ['campaign.id', 'campaign.name', 'campaign.impressions', 'campaign.clicks', 'campaign.spend']);
    const campaigns = rows
      .filter((r) => r.campaign_id)
      .map((r) => {
        // A period-total row has no readable day: label it with the range start so mapOpenAiDaily keeps it.
        const [m] = mapOpenAiDaily([{ ...r, readable_time: start }], 'campaign', currency, timeZone);
        return { campaignExternalId: String(r.campaign_id), name: r.campaign_name ?? null, fields: totalsOf(m ? [m] : [], currency) };
      });
    const totals: DeliveryFieldTotals = { spend: 0, currency, impressions: 0, taps: 0, installs: 0 };
    let cents = 0;
    for (const c of campaigns) {
      cents += Math.round(c.fields.spend * 100);
      totals.impressions += c.fields.impressions;
      totals.taps += c.fields.taps;
    }
    totals.spend = cents / 100;
    return { totals, campaigns };
  }

  async reportTimeZone(): Promise<string | null> {
    return (await this.adAccount()).timeZone;
  }

  async readEntity(ref: AdEntityRef): Promise<AdEntityInput | null> {
    const id = encodeURIComponent(String(ref.externalId));
    const { currency } = await this.adAccount();
    if (ref.level === 'campaign') return mapOpenAiCampaign(await this.request('GET', `/campaigns/${id}`), currency);
    if (ref.level === 'ad_group') return mapOpenAiAdGroup(await this.request('GET', `/ad_groups/${id}`), ref.campaignExternalId ?? ref.parentExternalId, null, currency);
    if (ref.level === 'ad') return mapOpenAiAd(await this.request('GET', `/ads/${id}`), ref.parentExternalId, ref.campaignExternalId);
    return null;
  }

  /** Read-only connector: never writes to OpenAI Ads. */
  async applyChange(_change: AdChangeRequest): Promise<ConnectorChangeResult> {
    throw new ConnectorError('ChatGPT ads (OpenAI Ads) connector is read-only');
  }
}

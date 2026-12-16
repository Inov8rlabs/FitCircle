/**
 * App Store Connect campaign reports (Analytics Reports API): first-time downloads and free trial
 * starts per App Store campaign link token (`ct`), as Apple aggregates them.
 * docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10.
 *
 * Source (Apple developer docs, read 2026-12-16):
 * - "App Store Subscription Event" report: columns `Event Date`, `Event Sub Type` (value
 *   `Free Trial Starts`), `Campaign` ("Campaign name as set by the developer in App Analytics"),
 *   `Counts`. The Campaign column is in the DETAILED report only. Completeness: within 3 days.
 * - "App Store Downloads" report: columns `Date`, `Download Type` (value `First-time Download`),
 *   `Campaign` (detailed only, "available starting November 19, 2024"), `Counts`. Completeness:
 *   within two days.
 * - Detailed reports are noised (about ±2 per value, 68%) and omit values from fewer than 5 users or
 *   5 unique devices. The threshold applies to each row: one combination of date, territory,
 *   device, source type and so on. There is no per-token or per-day bound. A later processingDate
 *   replaces earlier records for the same Date; don't merge a Date across instances.
 *
 * What these numbers are, and are not:
 * - Aggregates per token. Apple credits a first-time download to a campaign link used within the
 *   previous 24 hours (the most recent link wins). Nothing here is per person, and nothing is
 *   joined to sign-ups, RevenueCat trials or any other source. It is never deduplicated against them.
 * - A token or day Apple did not report is UNKNOWN, never 0 and never "fewer than 5". Each hidden
 *   row is under 5, but several can be hidden, so the true total is unbounded. A reported sum
 *   covers the visible rows only. It is noised, and more may be suppressed, so it is approximate
 *   and can undercount.
 * - A token marks a tap on a link carrying it. Shared or repeated tagged links carry the same
 *   token. It is not proof of an ad click.
 * - Dates are Apple's `Event Date` / `Date`. Apple's docs don't state the time zone. They are not
 *   converted to the report time zone.
 */
import { CHATGPT_CAMPAIGNS } from '@/lib/ad-landing/campaigns';

import { addDays, eachDay } from './dates';

export type AscCampaignReportKey = 'subscription_event' | 'app_download';
export type AscCampaignMetric = 'free_trial_starts' | 'first_time_downloads';

export interface AscCampaignReportSpec {
  key: AscCampaignReportKey;
  /** Apple's report title. The API report with the Campaign column is "<title> Detailed". */
  title: string;
  dateColumn: string;
  metricColumn: string;
  metricValue: string;
  metric: AscCampaignMetric;
  /** Apple's stated completeness window, in days. */
  completenessDays: number;
}

export const ASC_CAMPAIGN_REPORTS: readonly AscCampaignReportSpec[] = [
  { key: 'subscription_event', title: 'App Store Subscription Event', dateColumn: 'Event Date', metricColumn: 'Event Sub Type', metricValue: 'Free Trial Starts', metric: 'free_trial_starts', completenessDays: 3 },
  { key: 'app_download', title: 'App Store Downloads', dateColumn: 'Date', metricColumn: 'Download Type', metricValue: 'First-time Download', metric: 'first_time_downloads', completenessDays: 2 },
];

/** The detailed report's API name (Apple: "the report's name reflects [the level] with a suffix"). */
export const detailedReportName = (spec: AscCampaignReportSpec) => `${spec.title} Detailed`;

export const CAMPAIGN_COLUMN = 'Campaign';
export const COUNTS_COLUMN = 'Counts';
export const APP_ID_COLUMN = 'App Apple Identifier';

/** Rows with no campaign (every other source). Kept as its own bucket, never read as "organic". */
export const NO_CAMPAIGN = '(none)';
/** Campaign tokens we don't recognise: summed into one bucket, the raw values are not stored. */
export const OTHER_CAMPAIGN = '(other)';

export interface AscCampaignToken {
  token: string;
  channel: 'openai_ads';
  /** Landing page the token was used on. */
  page: string;
  /** Used before the current token was generated (still credited for its own period). */
  legacy: boolean;
}

/**
 * Our App Store campaign tokens: each ChatGPT landing page's `ct`, plus the token Photo links
 * used from Dec 14 until 763afd33 (`chatgpt_foodlog`). Each token is reported separately and never
 * folded into another.
 */
export const ASC_CAMPAIGN_TOKENS: readonly AscCampaignToken[] = [
  ...Object.values(CHATGPT_CAMPAIGNS).map((c) => ({ token: c.ct, channel: 'openai_ads' as const, page: c.page, legacy: false })),
  { token: 'chatgpt_foodlog', channel: 'openai_ads', page: 'food_log', legacy: true },
];
const TOKENS = new Map(ASC_CAMPAIGN_TOKENS.map((t) => [t.token, t]));

/** Raw Campaign cell → stored bucket: a known token, NO_CAMPAIGN, or OTHER_CAMPAIGN. Exact match only. */
export function campaignBucket(raw: string): string {
  const v = raw.trim();
  if (v === '') return NO_CAMPAIGN;
  return TOKENS.has(v) ? v : OTHER_CAMPAIGN;
}

export class AscReportFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AscReportFormatError';
  }
}

export interface ParsedCampaignCounts {
  /** Every Date that appears in the file (any metric, any campaign): dates this file covered. */
  dates: string[];
  /** Summed counts per (date, campaign bucket) for the spec's metric. */
  rows: Array<{ date: string; campaign: string; value: number }>;
  rowsRead: number;
  rowsMatched: number;
  /** Rows for another app (when the file has an app id column). */
  rowsOtherApp: number;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const INT = /^\d+$/;
const cell = (v: string | undefined) => (v ?? '').replace(/\r$/, '').replace(/^"(.*)"$/, '$1').trim();

/**
 * Parse one report segment (tab-delimited text, header row first). Fails closed: a missing required
 * column, a bad date or a non-integer count throws, and nothing from the file is used.
 */
export function parseCampaignCounts(spec: AscCampaignReportSpec, tsv: string, appId: string): ParsedCampaignCounts {
  const lines = tsv.split('\n').filter((l) => l.replace(/\r$/, '').trim() !== '');
  if (lines.length === 0) throw new AscReportFormatError(`${spec.title}: empty file (no header row)`);
  const header = lines[0].split('\t').map((h) => cell(h));
  const idx = (name: string) => header.indexOf(name);
  const required = [spec.dateColumn, spec.metricColumn, CAMPAIGN_COLUMN, COUNTS_COLUMN];
  const missing = required.filter((c) => idx(c) < 0);
  if (missing.length) throw new AscReportFormatError(`${spec.title}: missing column(s) ${missing.join(', ')}; header has ${header.length} columns`);
  const [di, mi, ci, ki, ai] = [idx(spec.dateColumn), idx(spec.metricColumn), idx(CAMPAIGN_COLUMN), idx(COUNTS_COLUMN), idx(APP_ID_COLUMN)];

  const dates = new Set<string>();
  const sums = new Map<string, number>();
  let rowsMatched = 0;
  let rowsOtherApp = 0;
  for (let n = 1; n < lines.length; n++) {
    const f = lines[n].split('\t');
    const date = cell(f[di]);
    if (!YMD.test(date)) throw new AscReportFormatError(`${spec.title}: row ${n + 1} has an invalid ${spec.dateColumn}`);
    if (ai >= 0 && cell(f[ai]) !== '' && cell(f[ai]) !== appId) {
      rowsOtherApp++;
      continue;
    }
    dates.add(date);
    if (cell(f[mi]) !== spec.metricValue) continue;
    const count = cell(f[ki]);
    if (!INT.test(count)) throw new AscReportFormatError(`${spec.title}: row ${n + 1} has a non-integer ${COUNTS_COLUMN}`);
    rowsMatched++;
    const key = `${date}\t${campaignBucket(f[ci] ?? '')}`;
    sums.set(key, (sums.get(key) ?? 0) + Number(count));
  }
  return {
    dates: [...dates].sort(),
    rows: [...sums].map(([k, value]) => {
      const [date, campaign] = k.split('\t');
      return { date, campaign, value };
    }),
    rowsRead: lines.length - 1,
    rowsMatched,
    rowsOtherApp,
  };
}

// ---------------------------------------------------------------- read side

/** The published snapshot for a report Date: which imported instance readers use. */
export interface AscDayRow {
  report: AscCampaignReportKey;
  date: string;
  processing_date: string;
  instance_id: string;
  /** Two instances with the same processingDate disagree for this Date: unverified, not shown. */
  conflict?: boolean;
}
/** A staged count row. Readers count it only if its instance is the Date's published one. */
export interface AscCampaignRow {
  report: AscCampaignReportKey;
  metric: AscCampaignMetric;
  date: string;
  campaign: string;
  value: number;
  instance_id: string;
}

export type AscCampaignStatus = 'ok' | 'not_configured' | 'not_imported' | 'load_failed';

/**
 * One token over the range. Day counts partition the range:
 * - reported: Apple has a value for the token that day (noised, and below-threshold rows are left out);
 * - notReported: Apple processed the day and an imported file covered it, but has no visible row for
 *   the token: unknown (suppressed rows, or none), never bounded and never zero;
 * - pending: Apple has not processed the day yet, no imported file covers it, or two Apple instances
 *   with the same processingDate disagree for it (unknown).
 * `preliminary` counts reported or not-reported days still inside Apple's completeness window.
 */
export interface AscCampaignCell {
  campaign: string;
  channel: 'openai_ads' | null;
  page: string | null;
  legacy: boolean;
  reportedSum: number | null;
  daysReported: number;
  daysNotReported: number;
  daysPending: number;
  preliminary: number;
  /** Plain-language value for display; never "0" for an unreported token. */
  label: string;
}

export interface AscCampaignMetricBlock {
  metric: AscCampaignMetric;
  report: AscCampaignReportKey;
  reportName: string;
  /** Newest processingDate imported (null: nothing imported). */
  lastProcessingDate: string | null;
  /** Last Date Apple calls complete (processingDate minus the completeness window). */
  completeThrough: string | null;
  /** Dates in range where Apple instances with the same processingDate disagree (counted as not available). */
  conflictDays: number;
  campaigns: AscCampaignCell[];
}

export interface AppStoreCampaignReport {
  source: 'app_store_connect_analytics';
  /** Aggregate per campaign token. Not a person-level funnel, not joined to any other source. */
  scope: 'campaign_token_aggregate';
  status: AscCampaignStatus;
  statusReason: string | null;
  range: { start: string; end: string };
  dateBasis: string;
  metrics: AscCampaignMetricBlock[];
  caveats: string[];
}

export const ASC_DATE_BASIS =
  "Apple's report date (Event Date for trials, Date for downloads). Apple doesn't state its time zone, and it isn't converted to the report time zone, so day edges can differ from the rest of this page.";

export const ASC_CAVEATS: readonly string[] = [
  "Source: App Store Connect Analytics Reports (detailed), per campaign link token. Aggregates only: nothing here is per person, joined to sign-ups or RevenueCat, or deduplicated against them.",
  'Apple adds noise (about ±2 per value) and hides each row (one territory, device, source and so on) from fewer than 5 users or devices. A reported number sums the visible rows only, so it is approximate and more may be suppressed.',
  '"Not reported" is unknown: the token may have suppressed rows, and several can add up to more than 5, or none. It is never zero and has no upper bound.',
  'Apple credits a first-time download to a campaign link used in the previous 24 hours (the most recent link wins). Shared or repeated tagged links carry the same token, so a token is not proof of an ad click.',
  'Recent days stay preliminary until Apple’s completeness window passes (trials 3 days, downloads 2 days). Weekly and monthly reports are not used.',
  'Do not compute a cost per trial or ROAS from these numbers: they are noised, thresholded and partial.',
];

/**
 * Build the per-token view for [start, end]. `days` and `rows` are what the import stored;
 * `lastProcessingDate` per report comes from the newest imported instance.
 */
export function buildAppStoreCampaignReport(input: {
  start: string;
  end: string;
  status: AscCampaignStatus;
  statusReason?: string | null;
  days: AscDayRow[];
  rows: AscCampaignRow[];
  lastProcessingDate: Partial<Record<AscCampaignReportKey, string | null>>;
}): AppStoreCampaignReport {
  const range = eachDay(input.start, input.end);
  const metrics: AscCampaignMetricBlock[] = ASC_CAMPAIGN_REPORTS.map((spec) => {
    const last = input.status === 'ok' ? input.lastProcessingDate[spec.key] ?? null : null;
    // Apple: an instance processed on P has full data for P-1 and earlier days, back to the window.
    const processedThrough = last ? addDays(last, -1) : null;
    const completeThrough = last ? addDays(last, -spec.completenessDays) : null;
    // Only rows from each Date's published instance count. Rows staged by an instance that was never
    // published (failed or interrupted import), or left by a replaced one, are ignored, so readers
    // never see a mix of two instances.
    const specDays = input.days.filter((d) => d.report === spec.key);
    // A conflicting Date is neither version: it is treated as not available (unverified).
    const published = new Map(specDays.filter((d) => !d.conflict).map((d) => [d.date, d.instance_id]));
    const conflictDays = specDays.filter((d) => d.conflict).length;
    const covered = new Set(published.keys());
    const rows = input.rows.filter(
      (r) => r.report === spec.key && r.metric === spec.metric && r.date >= input.start && r.date <= input.end && published.get(r.date) === r.instance_id
    );
    const buckets = [...ASC_CAMPAIGN_TOKENS.map((t) => t.token), NO_CAMPAIGN, OTHER_CAMPAIGN];
    const campaigns = buckets.map((campaign): AscCampaignCell => {
      const tok = TOKENS.get(campaign);
      const byDay = new Map(rows.filter((r) => r.campaign === campaign).map((r) => [r.date, r.value]));
      let sum = 0;
      let reported = 0;
      let notReported = 0;
      let pending = 0;
      let preliminary = 0;
      for (const d of range) {
        // Processed = Apple processed the day AND an imported file covered it. A day no import covered
        // (failed or skipped instance, or a day with no rows at all for the app) stays pending: unknown.
        const processed = processedThrough !== null && d <= processedThrough && covered.has(d);
        if (byDay.has(d)) {
          reported++;
          sum += byDay.get(d)!;
        } else if (processed) notReported++;
        else pending++;
        if ((byDay.has(d) || processed) && completeThrough !== null && d > completeThrough) preliminary++;
      }
      return {
        campaign,
        channel: tok?.channel ?? null,
        page: tok?.page ?? null,
        legacy: tok?.legacy ?? false,
        reportedSum: reported > 0 ? sum : null,
        daysReported: reported,
        daysNotReported: notReported,
        daysPending: pending,
        preliminary,
        label: cellLabel(reported, sum, notReported, pending, preliminary),
      };
    });
    return { metric: spec.metric, report: spec.key, reportName: detailedReportName(spec), lastProcessingDate: last, completeThrough, conflictDays, campaigns };
  });
  return {
    source: 'app_store_connect_analytics',
    scope: 'campaign_token_aggregate',
    status: input.status,
    statusReason: input.statusReason ?? null,
    range: { start: input.start, end: input.end },
    dateBasis: ASC_DATE_BASIS,
    metrics,
    caveats: [...ASC_CAVEATS],
  };
}

function cellLabel(reported: number, sum: number, notReported: number, pending: number, preliminary: number): string {
  const tail: string[] = [];
  if (notReported) tail.push(`${notReported} day${notReported === 1 ? '' : 's'} not reported / unknown`);
  if (pending) tail.push(`${pending} day${pending === 1 ? '' : 's'} not available`);
  if (preliminary) tail.push('preliminary');
  if (reported === 0) {
    if (notReported === 0) return 'Not available (not imported or not processed yet)';
    return `Not reported / unknown; may be suppressed${pending ? `; ${pending} day${pending === 1 ? '' : 's'} not available` : ''}`;
  }
  return `≈ ${sum} visible (Apple aggregate, noised; more may be suppressed${tail.length ? `; ${tail.join('; ')}` : ''})`;
}

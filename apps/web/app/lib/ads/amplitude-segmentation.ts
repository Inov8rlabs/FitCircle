/**
 * Amplitude Dashboard REST API, Event Segmentation (server only), for the rewarded video funnel:
 *   GET https://amplitude.com/api/2/events/segmentation?e=<event json>&m=uniques|totals&start=YYYYMMDD&end=YYYYMMDD[&s=<segments>]
 *   Basic auth API key : secret key (the same keys as lib/activity/amplitude-export.ts).
 *
 * Time-boxed: every call shares one deadline and runs at most 3 at a time (Amplitude allows 5
 * concurrent requests per key across all Dashboard endpoints). Failures never throw out of
 * `fetchVideoAudience`: the report renders from AdMob + reward_claims and says why Amplitude
 * is missing. Pure except `fetchVideoAudience` (network) and the small in-memory cache.
 */
import { amplitudeExportCredentials, AmplitudeNotConfiguredError } from '@/lib/activity/amplitude-export';

import type { Audience } from './video-ads';

export const AMPLITUDE_SEGMENTATION_URL = 'https://amplitude.com/api/2/events/segmentation';
export const OFFER_VIEWED_EVENT = 'Rewarded Offer Viewed';
export const AD_FAILED_EVENT = 'Rewarded Ad Failed';

/** Whole Amplitude budget per report (all calls). */
export const AMPLITUDE_BUDGET_MS = 6000;
const CONCURRENCY = 3;
const CACHE_TTL_MS = 5 * 60_000;

export interface SegmentationQuery {
  event: string;
  metric: 'uniques' | 'totals';
  /** YYYY-MM-DD (inclusive). */
  start: string;
  end: string;
  /** Event property to group by. */
  groupBy?: string;
  platform?: 'ios' | 'android' | null;
}

const AMPLITUDE_PLATFORM: Record<'ios' | 'android', string> = { ios: 'iOS', android: 'Android' };

export function segmentationUrl(q: SegmentationQuery): string {
  const e: Record<string, unknown> = { event_type: q.event };
  if (q.groupBy) e.group_by = [{ type: 'event', value: q.groupBy }];
  const p = new URLSearchParams({ e: JSON.stringify(e), m: q.metric, start: q.start.replace(/-/g, ''), end: q.end.replace(/-/g, ''), i: '1' });
  if (q.platform) p.set('s', JSON.stringify([{ prop: 'platform', op: 'is', values: [AMPLITUDE_PLATFORM[q.platform]] }]));
  return `${AMPLITUDE_SEGMENTATION_URL}?${p.toString()}`;
}

export interface SegmentationResult {
  /** Range total: ungrouped = Amplitude's collapsed value; grouped = Σ groups. */
  total: number;
  /** Per group label (null when not grouped). */
  groups: Map<string, number> | null;
}

const NONE = new Set(['(none)', '(not set)', 'null', 'undefined', '']);

/** Group label from seriesLabels: a string, or [eventIndex, label] when grouped by an event property. */
function labelOf(raw: unknown): string {
  const v: unknown = Array.isArray(raw) ? (raw as unknown[])[raw.length - 1] : raw;
  const s = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : '';
  return NONE.has(s.toLowerCase()) ? 'unknown' : s;
}

/** The parts of a segmentation response we read (everything optional: never trust the shape). */
interface SegmentationData {
  series?: unknown;
  seriesLabels?: unknown;
  seriesCollapsed?: unknown;
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const numberOf = (v: unknown): number => {
  const raw = typeof v === 'object' && v !== null ? (v as { value?: unknown }).value : v;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Collapsed value of series i: `seriesCollapsed[i][0].value` (for m=uniques Amplitude dedupes users
 * over the whole range there), else the sum of the daily points (totals; an upper bound for uniques).
 */
function collapsed(data: SegmentationData, i: number): number {
  const c = asArray(asArray(data.seriesCollapsed)[i])[0];
  if (typeof c === 'object' && c !== null && typeof (c as { value?: unknown }).value === 'number') return numberOf(c);
  return asArray(asArray(data.series)[i]).reduce<number>((sum, v) => sum + numberOf(v), 0);
}

export function parseSegmentation(body: unknown, grouped: boolean): SegmentationResult {
  const data = typeof body === 'object' && body !== null ? (body as { data?: unknown }).data : undefined;
  if (!data || typeof data !== 'object') throw new Error('Amplitude segmentation: unexpected response');
  const d = data as SegmentationData;
  const series = asArray(d.series);
  const coll = asArray(d.seriesCollapsed);
  if (!grouped) return { total: series.length || coll.length ? collapsed(d, 0) : 0, groups: null };
  const labels = asArray(d.seriesLabels);
  const groups = new Map<string, number>();
  const n = Math.max(series.length, labels.length, coll.length);
  for (let i = 0; i < n; i++) {
    const key = labelOf(labels[i]);
    groups.set(key, (groups.get(key) ?? 0) + collapsed(d, i));
  }
  return { total: [...groups.values()].reduce((s, v) => s + v, 0), groups };
}

export type AmplitudeStatus = 'ok' | 'partial' | 'unavailable' | 'not_configured';

export interface VideoAudience {
  status: AmplitudeStatus;
  /** Why some or all Amplitude numbers are missing (never contains credentials). */
  error: string | null;
  /** Users / events that saw any rewarded offer (null when unavailable). */
  seen: Audience | null;
  seenByOffer: Map<string, Audience> | null;
  seenByPlacement: Map<string, Audience> | null;
  /** `Rewarded Ad Failed` events by reason (null when unavailable). */
  failures: { total: number; byReason: Map<string, number> } | null;
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const cache = new Map<string, { at: number; value: VideoAudience }>();
export const clearVideoAudienceCache = () => cache.clear();

function mergeAudience(users: Map<string, number> | null, counts: Map<string, number> | null): Map<string, Audience> | null {
  if (!users && !counts) return null;
  const out = new Map<string, Audience>();
  for (const k of new Set([...(users?.keys() ?? []), ...(counts?.keys() ?? [])])) out.set(k, { users: users ? (users.get(k) ?? 0) : null, count: counts ? (counts.get(k) ?? 0) : null });
  return out;
}

/**
 * Offer audience + failures for [start, end] (Amplitude project days). Never throws.
 * `now` is only used for the cache clock.
 */
export async function fetchVideoAudience(
  range: { start: string; end: string },
  platform: 'ios' | 'android' | null,
  opts: { fetch?: FetchLike; env?: NodeJS.ProcessEnv; budgetMs?: number; now?: () => number } = {}
): Promise<VideoAudience> {
  const empty = (status: AmplitudeStatus, error: string): VideoAudience => ({ status, error, seen: null, seenByOffer: null, seenByPlacement: null, failures: null });
  let creds: { apiKey: string; secret: string };
  try {
    creds = amplitudeExportCredentials(opts.env ?? process.env);
  } catch (e) {
    if (e instanceof AmplitudeNotConfiguredError) return empty('not_configured', 'Amplitude is not configured (AMPLITUDE_SECRET_KEY missing).');
    return empty('unavailable', 'Amplitude credentials could not be read.');
  }
  const clock = opts.now ?? Date.now;
  const cacheKey = `${creds.apiKey}|${range.start}|${range.end}|${platform ?? 'all'}`;
  const hit = cache.get(cacheKey);
  if (hit && clock() - hit.at < CACHE_TTL_MS) return hit.value;

  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const auth = `Basic ${Buffer.from(`${creds.apiKey}:${creds.secret}`).toString('base64')}`;
  const deadline = clock() + (opts.budgetMs ?? AMPLITUDE_BUDGET_MS);

  const base = { start: range.start, end: range.end, platform };
  const queries: SegmentationQuery[] = [
    { ...base, event: OFFER_VIEWED_EVENT, metric: 'uniques' },
    { ...base, event: OFFER_VIEWED_EVENT, metric: 'uniques', groupBy: 'offer' },
    { ...base, event: OFFER_VIEWED_EVENT, metric: 'totals', groupBy: 'offer' },
    { ...base, event: OFFER_VIEWED_EVENT, metric: 'uniques', groupBy: 'placement' },
    { ...base, event: OFFER_VIEWED_EVENT, metric: 'totals', groupBy: 'placement' },
    { ...base, event: AD_FAILED_EVENT, metric: 'totals', groupBy: 'reason' },
  ];
  // Amplitude answers 400 for an event it has never received: no failures recorded yet, not an error.
  const MAY_NOT_EXIST = new Set([queries.length - 1]);
  const results: Array<SegmentationResult | null> = queries.map(() => null);
  const errors: string[] = [];

  const run = async (i: number) => {
    const left = deadline - clock();
    if (left <= 0) {
      errors.push('timed out');
      return;
    }
    try {
      const res = await doFetch(segmentationUrl(queries[i]), { headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(left) });
      if (!res.ok) {
        if (res.status === 400 && MAY_NOT_EXIST.has(i)) {
          results[i] = { total: 0, groups: new Map<string, number>() };
          return;
        }
        errors.push(res.status === 429 ? 'rate limited (HTTP 429)' : `HTTP ${res.status}`);
        return;
      }
      results[i] = parseSegmentation(await res.json(), !!queries[i].groupBy);
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      errors.push(name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'request failed');
    }
  };
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < queries.length) await run(next++);
    })
  );

  const [seenUsers, offerUsers, offerCounts, placementUsers, placementCounts, failed] = results;
  const value: VideoAudience = {
    status: errors.length === 0 ? 'ok' : errors.length === queries.length ? 'unavailable' : 'partial',
    error: errors.length ? `Amplitude ${[...new Set(errors)].join(', ')} (${errors.length} of ${queries.length} queries).` : null,
    seen: seenUsers || offerCounts ? { users: seenUsers ? seenUsers.total : null, count: offerCounts ? offerCounts.total : null } : null,
    seenByOffer: mergeAudience(offerUsers?.groups ?? null, offerCounts?.groups ?? null),
    seenByPlacement: mergeAudience(placementUsers?.groups ?? null, placementCounts?.groups ?? null),
    failures: failed ? { total: failed.total, byReason: failed.groups ?? new Map<string, number>() } : null,
  };
  if (value.status === 'ok') cache.set(cacheKey, { at: clock(), value });
  return value;
}

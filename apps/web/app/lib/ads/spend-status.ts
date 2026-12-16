/**
 * Is a stored delivery row's spend a value the network reported? (ad_metrics_daily.spend_reported,
 * migration 147.)
 *
 * ChatGPT ads report impressions and clicks within minutes but spend hours later, and the connector
 * used to store a missing spend as 0. A total that includes such a day is a lower bound, and every
 * cost per stage and ROAS built on it is wrong in a misleading direction (cost too low, ROAS too
 * high). So aggregation marks it (DeliveryTotals.spendIncomplete), computeMetrics hides the
 * spend-based ratios, and the console labels the spend as incomplete.
 *
 *  - `reported`: any non-zero spend (a connector never invents spend), or a zero the row marks as
 *    reported (`spend_reported` true): a genuine zero stays a zero.
 *  - `unreported`: the network returned delivery but no spend yet (`spend_reported` false).
 *  - `unknown`: no flag (rows written before migration 147, by code that predates it, or read before
 *    it is applied) on a zero from a network whose spend can lag delivery: ChatGPT ads. Nothing says
 *    that zero was reported, so it counts as unconfirmed. Apple Ads, Google Ads and Meta always
 *    return a spend number, so their unflagged zero stands.
 *
 * Known limit: after a rollback to code older than migration 147, that code can rewrite `spend`
 * without touching the flag. A later sync by current code (last 7 days) rewrites both.
 */
import type { AdChannel, AdMetricRow } from './types';

export type SpendStatus = 'reported' | 'unreported' | 'unknown';

/** Networks whose reports can carry delivery before spend. */
export const SPEND_CAN_LAG: ReadonlySet<AdChannel> = new Set<AdChannel>(['openai_ads']);

export type SpendStatusRow = Pick<AdMetricRow, 'spend'> & Partial<Pick<AdMetricRow, 'channel' | 'spend_reported' | 'native_spend'>>;

export function spendStatus(r: SpendStatusRow): SpendStatus {
  // The network's own amount when the row was converted to USD (a tiny amount can round to 0 USD).
  const amount = Number(r.native_spend ?? r.spend) || 0;
  if (amount !== 0) return 'reported';
  if (r.spend_reported === true) return 'reported';
  if (r.spend_reported === false) return 'unreported';
  return r.channel && SPEND_CAN_LAG.has(r.channel) ? 'unknown' : 'reported';
}

export const spendConfirmed = (r: SpendStatusRow): boolean => spendStatus(r) === 'reported';

export interface UnconfirmedSpendDay {
  channel: AdChannel;
  /** Network report day (account time zone), like ad_metrics_daily.date. */
  date: string;
  status: Exclude<SpendStatus, 'reported'>;
}

/**
 * Campaign-level (channel, day) pairs whose spend is not confirmed, by date then channel.
 * `unreported` wins over `unknown` when campaigns of one channel and day disagree.
 */
export function unconfirmedSpendDays(rows: ReadonlyArray<SpendStatusRow & Pick<AdMetricRow, 'channel' | 'level' | 'date'>>): UnconfirmedSpendDay[] {
  const out = new Map<string, UnconfirmedSpendDay>();
  for (const r of rows) {
    if (r.level !== 'campaign') continue;
    const status = spendStatus(r);
    if (status === 'reported') continue;
    const key = `${r.date}|${r.channel}`;
    const prev = out.get(key);
    if (!prev || (prev.status === 'unknown' && status === 'unreported')) out.set(key, { channel: r.channel, date: r.date, status });
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date) || a.channel.localeCompare(b.channel));
}

const CHANNEL_NAME: Partial<Record<AdChannel, string>> = { openai_ads: 'ChatGPT ads', apple_ads: 'Apple Ads', google_ads: 'Google Ads', meta: 'Meta' };

/** One plain-language caveat for the console, or null when every day's spend is confirmed. */
export function unconfirmedSpendNote(days: UnconfirmedSpendDay[]): string | null {
  if (days.length === 0) return null;
  const byChannel = new Map<AdChannel, UnconfirmedSpendDay[]>();
  for (const d of days) byChannel.set(d.channel, [...(byChannel.get(d.channel) ?? []), d]);
  const parts = [...byChannel].map(([channel, list]) => {
    const unreported = list.filter((d) => d.status === 'unreported').map((d) => d.date);
    const unknown = list.filter((d) => d.status === 'unknown').map((d) => d.date);
    const bits = [
      unreported.length ? `${unreported.join(', ')} (delivery reported, spend not yet)` : null,
      unknown.length ? `${unknown.join(', ')} (stored as 0 before spend status was recorded, so unconfirmed)` : null,
    ].filter(Boolean);
    return `${CHANNEL_NAME[channel] ?? channel}: ${bits.join('; ')}`;
  });
  return (
    `Spend is not confirmed for ${parts.join('. ')}. ` +
    'Spend totals that include these days are lower bounds (≥), and cost per tap, install, sign-up, trial and subscriber, and ROAS, are hidden for them until the network reports spend (the hourly sync re-reads the last 7 days).'
  );
}

/**
 * PostgREST's / Postgres's answer when ad_metrics_daily.spend_reported does not exist yet (deployed
 * before migration 147): writers and readers then fall back to the old column list.
 */
export const isMissingSpendReportedColumn = (message: string | null | undefined): boolean =>
  /spend_reported/.test(message ?? '') && /(could not find|does not exist|schema cache)/i.test(message ?? '');

/**
 * Today's spend of one entity (campaign detail): `unverified` when a channel whose spend can lag
 * (ChatGPT ads) has no row for today, since that cannot be told apart from no delivery;
 * `lower_bound` when a row has delivery but spend not reported yet; else `reported` (a real $0 included).
 */
export function todaySpendStatusOf(channel: string, rows: SpendStatusRow[]): 'reported' | 'lower_bound' | 'unverified' {
  if (rows.length === 0) return SPEND_CAN_LAG.has(channel as AdChannel) ? 'unverified' : 'reported';
  return rows.some((r) => spendStatus(r) !== 'reported') ? 'lower_bound' : 'reported';
}

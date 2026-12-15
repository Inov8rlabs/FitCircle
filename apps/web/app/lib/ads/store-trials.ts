/**
 * All-source store trial starts, as RevenueCat delivered them (docs/CHATGPT_ADS_IOS_MEASUREMENT.md §5).
 *
 * This is NOT a campaign or channel metric. It counts every free trial RevenueCat reported for the
 * store(s) in a date range, whoever the person is and wherever they came from (organic, any ad,
 * a link, a friend). It sits next to the funnel so a ChatGPT-only test can be read against the
 * total, never as "trials from ChatGPT".
 *
 * Definition: subscription_events row with type INITIAL_PURCHASE, PRODUCTION, period_type TRIAL,
 * not a Family Sharing copy, not promotional (the same rule the sign-up cohort uses:
 * metrics.ts classifyEvent → excluded 'trial'). Dated by the store event time (event_timestamp,
 * else the RevenueCat payload's ms), counted on its calendar date in the report time zone.
 *
 * What the number can and cannot say:
 * - It is what has been *observed*: a trial RevenueCat has not delivered (webhook lag, failed
 *   delivery, a gap before the webhook existed) is not in it. So it is a floor for trials started
 *   in the range, never a total and never an upper bound, and "0 observed" is not "none".
 * - Purchases not linked to an account (RevenueCat anonymous ids, i.e. bought before signing in)
 *   are included and counted separately; they cannot be tied to a sign-up or a channel.
 * - The same store transaction delivered twice (re-delivery, transfer, alias) counts once.
 */
import { addDays, ymdInTz } from './dates';
import { classifyEvent, eventTime, isProduction, type RevenueEvent } from './metrics';
import type { AdsFunnelPlatform } from './types';

/** A subscription_events row plus when we received it. */
export interface StoreTrialEventRow extends RevenueEvent {
  processed_at: string | null;
}

export type StoreTrialStatus = 'observed' | 'unknown';

export interface StoreTrialStarts {
  /** Always 'all_sources': not attributed to any channel or campaign. */
  scope: 'all_sources';
  status: StoreTrialStatus;
  /** Why the count is unknown (status 'unknown'). */
  unknownReason: 'load_failed' | 'no_deliveries' | null;
  /** Stores counted for the selected platform. */
  stores: string[];
  /** Distinct trial starts observed in the range; null when unknown. Never a total or an upper bound. */
  observed: number | null;
  /** Of `observed`: linked to a FitCircle account, or not (bought before signing in / anonymous). */
  linked: number | null;
  unlinked: number | null;
  byStore: Record<string, number>;
  /** Re-deliveries of a transaction already counted. */
  duplicatesMerged: number;
  /** Trial rows with no usable event time (not placed in any day, not counted). */
  undated: number;
  /** When the newest RevenueCat event of any kind was received (any user, any environment). */
  lastReceivedAt: string | null;
  /** Hours from lastReceivedAt to now. */
  hoursSinceLastDelivery: number | null;
  /** No delivery for STALE_AFTER_HOURS: either nothing happened or delivery is failing. */
  possiblyStale: boolean;
  /** The range includes today, which is not over. */
  partialDay: boolean;
  definition: string;
  caveats: string[];
}

export const STALE_AFTER_HOURS = 48;

export const STORE_TRIAL_DEFINITION =
  'Free trials started, as RevenueCat reported them: first purchases in production with a trial period (Family Sharing copies and promotional grants left out), dated by the store’s event time in the report time zone. Counts every source together: organic, every ad channel, links and invites. It is not a ChatGPT (or any channel’s) conversion count.';

const PLATFORM_STORES: Record<AdsFunnelPlatform, readonly string[] | null> = {
  all: null,
  ios: ['APP_STORE', 'MAC_APP_STORE'],
  android: ['PLAY_STORE'],
};

const storeOf = (e: RevenueEvent) => String(e.store ?? e.raw?.store ?? 'UNKNOWN').toUpperCase();

/** RevenueCat's trial-start rule, shared with the sign-up cohort (metrics.ts). */
export function isStoreTrialStart(e: RevenueEvent): boolean {
  return e.type === 'INITIAL_PURCHASE' && isProduction(e) && classifyEvent(e).excluded === 'trial';
}

/** Not tied to a FitCircle account: no user_id, or RevenueCat's anonymous app user id. */
export function isUnlinked(e: RevenueEvent): boolean {
  if (!e.user_id) return true;
  const appUser = String(e.raw?.app_user_id ?? '');
  return appUser.startsWith('$RCAnonymousID');
}

/** One store transaction = one trial start, whichever event id or user it arrived under. */
export function trialKey(e: RevenueEvent): string {
  const raw = e.raw ?? {};
  const tx = raw.original_transaction_id ?? raw.transaction_id ?? null;
  if (tx !== null && tx !== undefined && String(tx) !== '') return `${storeOf(e)}:${String(tx)}`;
  return `id:${e.id ?? ''}`;
}

/**
 * The instant range to query so no event dated in [start, end] (report time zone) is missed,
 * whatever the zone's offset: one day of padding on each side. Rows are then placed by their own
 * calendar date. Received-time (processed_at) is not used for placement: a trial started on the
 * 14th and delivered on the 16th belongs to the 14th.
 */
export function storeTrialQueryWindow(start: string, end: string): { from: string; to: string } {
  return { from: `${addDays(start, -1)}T00:00:00Z`, to: `${addDays(end, 2)}T00:00:00Z` };
}

export interface BuildStoreTrialsInput {
  /** Rows of type INITIAL_PURCHASE whose event time may fall in the range (see storeTrialQueryWindow), or null if loading failed. */
  rows: StoreTrialEventRow[] | null;
  /** processed_at of the newest subscription_events row of any kind, or null if there are none (undefined = load failed). */
  lastReceivedAt: string | null | undefined;
  start: string;
  end: string;
  today: string;
  timeZone: string;
  platform: AdsFunnelPlatform;
  now: Date;
}

export function buildStoreTrialStarts(input: BuildStoreTrialsInput): StoreTrialStarts {
  const { start, end, today, timeZone, platform, now } = input;
  const allowed = PLATFORM_STORES[platform];
  const stores = allowed ? [...allowed] : ['all'];
  const partialDay = start <= today && today <= end;
  const lastReceivedAt = input.lastReceivedAt ?? null;
  const lastMs = lastReceivedAt ? Date.parse(lastReceivedAt) : NaN;
  const hoursSinceLastDelivery = Number.isFinite(lastMs) ? Math.max(0, Math.round(((now.getTime() - lastMs) / 3_600_000) * 10) / 10) : null;
  const possiblyStale = hoursSinceLastDelivery === null || hoursSinceLastDelivery >= STALE_AFTER_HOURS;

  const base = {
    scope: 'all_sources' as const,
    stores,
    lastReceivedAt,
    hoursSinceLastDelivery,
    possiblyStale,
    partialDay,
    definition: STORE_TRIAL_DEFINITION,
  };

  if (input.rows === null || input.lastReceivedAt === undefined) {
    return {
      ...base,
      status: 'unknown',
      unknownReason: 'load_failed',
      observed: null,
      linked: null,
      unlinked: null,
      byStore: {},
      duplicatesMerged: 0,
      undated: 0,
      caveats: ['RevenueCat events could not be loaded, so trial starts are unknown (not zero).'],
    };
  }
  if (input.lastReceivedAt === null) {
    return {
      ...base,
      status: 'unknown',
      unknownReason: 'no_deliveries',
      observed: null,
      linked: null,
      unlinked: null,
      byStore: {},
      duplicatesMerged: 0,
      undated: 0,
      caveats: ['No RevenueCat event has ever been received, so trial starts are unknown (not zero).'],
    };
  }

  // Earliest event first, so a re-delivery is the one dropped.
  const candidates = input.rows
    .filter(isStoreTrialStart)
    .filter((e) => !allowed || allowed.includes(storeOf(e)))
    .sort((a, b) => (eventTime(a) ?? Infinity) - (eventTime(b) ?? Infinity) || String(a.id).localeCompare(String(b.id)));

  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();
  let duplicatesMerged = 0;
  let undated = 0;
  let linked = 0;
  let unlinked = 0;
  const byStore: Record<string, number> = {};
  for (const e of candidates) {
    const key = trialKey(e);
    if ((e.id && seenIds.has(e.id)) || seenKeys.has(key)) {
      duplicatesMerged += 1;
      continue;
    }
    if (e.id) seenIds.add(e.id);
    seenKeys.add(key);
    const t = eventTime(e);
    if (t === null) {
      undated += 1;
      continue;
    }
    const day = ymdInTz(t, timeZone);
    if (day < start || day > end) continue;
    if (isUnlinked(e)) unlinked += 1;
    else linked += 1;
    const s = storeOf(e);
    byStore[s] = (byStore[s] ?? 0) + 1;
  }
  const observed = linked + unlinked;

  const caveats = [
    'All sources together (organic, every ad channel, links, invites): not a ChatGPT or campaign conversion count.',
    'Observed so far, a floor: trials RevenueCat has not delivered are missing, so this is never a total or an upper bound, and 0 observed does not mean none started.',
  ];
  if (possiblyStale) {
    caveats.push(
      `No RevenueCat event of any kind received for ${hoursSinceLastDelivery}h: either nothing happened or webhook delivery is failing. Check RevenueCat → Project → Integrations → Webhooks (delivery log) before reading this as a count.`
    );
  }
  if (partialDay) caveats.push(`The range includes today (${today}), which is not over.`);
  if (unlinked > 0) caveats.push(`${unlinked} of these are not linked to a FitCircle account (bought before signing in), so they cannot be tied to any sign-up.`);
  if (undated > 0) caveats.push(`${undated} trial event(s) have no event time and are not placed in any day.`);
  if (duplicatesMerged > 0) caveats.push(`${duplicatesMerged} re-delivered event(s) of an already counted transaction were merged.`);

  return { ...base, status: 'observed', unknownReason: null, observed, linked, unlinked, byStore, duplicatesMerged, undated, caveats };
}

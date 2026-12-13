/**
 * Rewarded video ("Video ads") math for the Ads Console revenue tab
 * (GET /api/admin/ads/revenue/video). Pure: no I/O, no clock reads.
 *
 * Three sources, never mixed silently:
 *  - AdMob (ad_revenue_daily rows with format REWARDED): money, requests, impressions, clicks.
 *  - reward_claims (docs/REWARDED_PRO_SPEC.md): who tapped Watch, finished, got the reward.
 *  - Amplitude `Rewarded Offer Viewed` / `Rewarded Ad Failed`: who saw an offer, why ads failed.
 *
 * Every ratio is null when its denominator is 0 or unknown.
 */
import { type AdRevenueMetrics, type AdRevenueRow, sumRevenue } from './ad-revenue';
import { eachDay } from './dates';
import { ratio } from './metrics';

const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

/** AdMob FORMAT values for rewarded video (REWARDED, REWARDED_INTERSTITIAL), any case. */
export const isRewardedFormat = (format: string | null | undefined): boolean => !!format && format.trim().toUpperCase().startsWith('REWARDED');

/** Offers a user watches a video for (winner_pro has no ad and never counts here). */
export const VIDEO_OFFERS = ['pro_pass', 'fitzy_messages', 'streak_shield'] as const;
export type VideoOffer = (typeof VIDEO_OFFERS)[number];
export const isVideoOffer = (v: unknown): v is VideoOffer => (VIDEO_OFFERS as readonly string[]).includes(String(v));

export const OFFER_LABEL: Record<string, string> = {
  pro_pass: 'Pro pass',
  fitzy_messages: 'Fitzy messages',
  streak_shield: 'Streak shield',
  unknown: 'Unknown offer',
};

export const PLACEMENT_LABEL: Record<string, string> = {
  onboarding_paywall: 'Onboarding paywall',
  feed_card: 'Home feed card',
  fitzy_limit: 'Fitzy limit',
  paywall: 'Paywall',
  pro_pass_chip: 'Pro pass chip',
  circle_round: 'Circle round',
  workout_plan: 'Workout plan',
  food_scan_limit: 'Food scan limit',
  unknown: 'Unknown placement',
};

const labelOf = (dim: VideoDimension, key: string) => (dim === 'offer' ? OFFER_LABEL : PLACEMENT_LABEL)[key] ?? key.replace(/_/g, ' ');

export type VideoPlatform = 'ios' | 'android' | 'unknown';

/** A rewarded-video claim as the report reads it (test users already removed unless includeTest). */
export interface VideoClaim {
  id: string;
  userId: string;
  offer: VideoOffer;
  /** Null when the client sent no / an unknown placement. */
  placement: string | null;
  /** Effective status: open claims past expires_at count as expired (the service expires them lazily). */
  status: 'pending' | 'pending_verification' | 'granted' | 'rejected' | 'expired';
  reward: Record<string, unknown>;
  adUnitId: string | null;
  ssvVerifiedAt: string | null;
  clientCompletedAt: string | null;
  /** created_at as a report-time-zone day. */
  date: string;
  platform: VideoPlatform;
}

/** Finished the video: the client reported completion or AdMob's server-side verification arrived. */
export const isFinished = (c: VideoClaim) => !!(c.clientCompletedAt || c.ssvVerifiedAt);
export const isGranted = (c: VideoClaim) => c.status === 'granted';

const distinct = (claims: VideoClaim[]) => new Set(claims.map((c) => c.userId)).size;

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

export interface VideoMoney extends AdRevenueMetrics {
  /** Distinct real users who finished at least one video (reward_claims). */
  viewers: number;
  /** AdMob earnings ÷ viewers. */
  earningsPerViewer: number | null;
  /** Granted video rewards (reward_claims). */
  grants: number;
  /** AdMob earnings ÷ granted rewards. */
  earningsPerGrant: number | null;
}

export function videoMoney(rows: AdRevenueRow[], claims: VideoClaim[]): VideoMoney {
  const m = sumRevenue(rows);
  const viewers = distinct(claims.filter(isFinished));
  const grants = claims.filter(isGranted).length;
  return { ...m, viewers, earningsPerViewer: ratio(m.earnings, viewers), grants, earningsPerGrant: ratio(m.earnings, grants) };
}

// ---------------------------------------------------------------------------
// People funnel
// ---------------------------------------------------------------------------

export type FunnelStepKey = 'offer_seen' | 'tapped_watch' | 'finished' | 'granted';

export interface VideoFunnelStep {
  key: FunnelStepKey;
  label: string;
  source: 'amplitude' | 'claims';
  /** Distinct users; null when the source is unavailable. */
  users: number | null;
  /** Events / claims; null when the source is unavailable. */
  count: number | null;
  /** users ÷ previous step's users (null for the first step or when either is unknown). */
  conversion: number | null;
}

export const FUNNEL_LABEL: Record<FunnelStepKey, string> = {
  offer_seen: 'Saw an offer',
  tapped_watch: 'Tapped Watch',
  finished: 'Finished video',
  granted: 'Reward granted',
};

export interface Audience {
  users: number | null;
  count: number | null;
}

export function funnelSteps(seen: Audience | null, claims: VideoClaim[]): VideoFunnelStep[] {
  const finished = claims.filter(isFinished);
  const granted = claims.filter(isGranted);
  const raw: Omit<VideoFunnelStep, 'conversion'>[] = [
    { key: 'offer_seen', label: FUNNEL_LABEL.offer_seen, source: 'amplitude', users: seen?.users ?? null, count: seen?.count ?? null },
    { key: 'tapped_watch', label: FUNNEL_LABEL.tapped_watch, source: 'claims', users: distinct(claims), count: claims.length },
    { key: 'finished', label: FUNNEL_LABEL.finished, source: 'claims', users: distinct(finished), count: finished.length },
    { key: 'granted', label: FUNNEL_LABEL.granted, source: 'claims', users: distinct(granted), count: granted.length },
  ];
  return raw.map((s, i) => {
    const prev = i > 0 ? raw[i - 1].users : null;
    return { ...s, conversion: s.users === null || prev === null ? null : ratio(s.users, prev) };
  });
}

export type VideoDimension = 'offer' | 'placement';

export interface VideoFunnelSlice {
  key: string;
  label: string;
  steps: VideoFunnelStep[];
  /** Granted users ÷ users who saw an offer (null when "seen" is unknown). */
  overallConversion: number | null;
  /** Rewarded earnings credited to the slice (see the report's earningsAllocation); null without AdMob data. */
  earnings: number | null;
}

const keyOf = (dim: VideoDimension) => (c: VideoClaim) => (dim === 'offer' ? c.offer : (c.placement ?? 'unknown'));

/**
 * Funnel per offer / placement. `seen` is the Amplitude audience per key (null when Amplitude
 * is unavailable: the first step is then unknown everywhere).
 */
export function funnelBy(dim: VideoDimension, claims: VideoClaim[], seen: Map<string, Audience> | null, earnings: Map<string, number> | null): VideoFunnelSlice[] {
  const k = keyOf(dim);
  const keys = new Set<string>([...claims.map(k), ...(seen ? [...seen.keys()] : [])]);
  return [...keys]
    .map((key) => {
      const steps = funnelSteps(seen ? (seen.get(key) ?? { users: 0, count: 0 }) : null, claims.filter((c) => k(c) === key));
      const first = steps[0].users;
      const last = steps[steps.length - 1].users;
      return {
        key,
        label: labelOf(dim, key),
        steps,
        overallConversion: first === null || last === null ? null : ratio(last, first),
        earnings: earnings ? round6(earnings.get(key) ?? 0) : null,
      };
    })
    .sort((a, b) => (b.steps[1].users ?? 0) - (a.steps[1].users ?? 0) || (b.steps[0].users ?? 0) - (a.steps[0].users ?? 0) || a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------------------
// Earnings by offer / placement (AdMob only reports per ad unit)
// ---------------------------------------------------------------------------

export interface EarningsAllocation {
  /**
   * ad_unit: every rewarded ad unit with earnings served exactly one offer / placement, so the
   *          split is AdMob's own number.
   * estimate: units are shared; each unit's earnings are split by finished videos per key
   *           (videos with no ad unit recorded share the remainder by the same rule). ESTIMATE.
   * none: no rewarded earnings in range.
   */
  method: 'ad_unit' | 'estimate' | 'none';
  byKey: Map<string, number>;
  /** Earnings no finished video could be matched to (no finished videos at all). */
  unallocated: number;
}

export function allocateVideoEarnings(rows: AdRevenueRow[], claims: VideoClaim[], dim: VideoDimension): EarningsAllocation {
  const k = keyOf(dim);
  const finished = claims.filter(isFinished);
  const unitEarnings = new Map<string, number>();
  for (const r of rows) unitEarnings.set(r.ad_unit_id, (unitEarnings.get(r.ad_unit_id) ?? 0) + (Number(r.estimated_earnings) || 0));
  const total = [...unitEarnings.values()].reduce((s, v) => s + v, 0);
  const byKey = new Map<string, number>();
  if (total === 0) return { method: 'none', byKey, unallocated: 0 };

  const split = (amount: number, list: VideoClaim[]) => {
    for (const c of list) byKey.set(k(c), (byKey.get(k(c)) ?? 0) + amount / list.length);
  };
  let exact = true;
  let pool = 0;
  for (const [unit, e] of unitEarnings) {
    if (e === 0) continue;
    const onUnit = finished.filter((c) => c.adUnitId === unit);
    if (!onUnit.length) {
      pool += e;
      exact = false;
      continue;
    }
    if (new Set(onUnit.map(k)).size > 1) exact = false;
    split(e, onUnit);
  }
  let unallocated = 0;
  if (pool) {
    if (finished.length) split(pool, finished);
    else unallocated = pool;
  }
  for (const [key, v] of byKey) byKey.set(key, round6(v));
  return { method: exact ? 'ad_unit' : 'estimate', byKey, unallocated: round6(unallocated) };
}

// ---------------------------------------------------------------------------
// Verification, rewards, days
// ---------------------------------------------------------------------------

export interface VideoVerification {
  finished: number;
  /** Finished videos AdMob confirmed server-side (SSV callback). */
  ssvVerified: number;
  /** Finished videos only the app reported (no SSV callback yet / ever). */
  clientOnly: number;
  byStatus: Record<VideoClaim['status'], number>;
  rejectedReasons: { reason: string; count: number }[];
}

export function verification(claims: VideoClaim[]): VideoVerification {
  const byStatus: VideoVerification['byStatus'] = { pending: 0, pending_verification: 0, granted: 0, rejected: 0, expired: 0 };
  const reasons = new Map<string, number>();
  let ssv = 0;
  let clientOnly = 0;
  for (const c of claims) {
    byStatus[c.status] += 1;
    if (c.ssvVerifiedAt) ssv += 1;
    else if (c.clientCompletedAt) clientOnly += 1;
    if (c.status === 'rejected') {
      const r = typeof c.reward.reason === 'string' && c.reward.reason ? c.reward.reason : 'unknown';
      reasons.set(r, (reasons.get(r) ?? 0) + 1);
    }
  }
  return {
    finished: ssv + clientOnly,
    ssvVerified: ssv,
    clientOnly,
    byStatus,
    rejectedReasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}

export interface RewardsGiven {
  grants: number;
  proPassGrants: number;
  /** Σ reward.hours of granted Pro passes. */
  proPassHours: number;
  fitzyGrants: number;
  /** Σ reward.count of granted Fitzy bonus messages. */
  fitzyMessages: number;
  shieldGrants: number;
  /** Σ reward.count of granted streak shields. */
  streakShields: number;
  /** Distinct users who finished at least one video. */
  watchers: number;
  finishedVideos: number;
  /** Finished videos ÷ watchers. */
  avgVideosPerWatcher: number | null;
  /** Distinct users with at least one granted reward. */
  rewardedUsers: number;
  /** Users with two or more granted rewards in the range. */
  repeatWatchers: number;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

export function rewardsGiven(claims: VideoClaim[]): RewardsGiven {
  const granted = claims.filter(isGranted);
  const finished = claims.filter(isFinished);
  const perUser = new Map<string, number>();
  for (const c of granted) perUser.set(c.userId, (perUser.get(c.userId) ?? 0) + 1);
  const of = (offer: VideoOffer) => granted.filter((c) => c.offer === offer);
  const watchers = distinct(finished);
  return {
    grants: granted.length,
    proPassGrants: of('pro_pass').length,
    proPassHours: of('pro_pass').reduce((s, c) => s + num(c.reward.hours), 0),
    fitzyGrants: of('fitzy_messages').length,
    fitzyMessages: of('fitzy_messages').reduce((s, c) => s + num(c.reward.count), 0),
    shieldGrants: of('streak_shield').length,
    streakShields: of('streak_shield').reduce((s, c) => s + num(c.reward.count || 1), 0),
    watchers,
    finishedVideos: finished.length,
    avgVideosPerWatcher: ratio(finished.length, watchers),
    rewardedUsers: perUser.size,
    repeatWatchers: [...perUser.values()].filter((n) => n >= 2).length,
  };
}

export interface VideoDayPoint {
  date: string;
  /** AdMob rewarded earnings (Pacific day); null when AdMob is not connected. */
  earnings: number | null;
  adRequests: number;
  matchedRequests: number;
  impressions: number;
  clicks: number;
  /** Claims created (report-time-zone day). */
  tapped: number;
  finished: number;
  granted: number;
}

export function videoDays(start: string, end: string, rows: AdRevenueRow[], claims: VideoClaim[], adConnected: boolean): VideoDayPoint[] {
  const ad = new Map<string, AdRevenueRow[]>();
  for (const r of rows) ad.set(r.date, [...(ad.get(r.date) ?? []), r]);
  const cl = new Map<string, VideoClaim[]>();
  for (const c of claims) cl.set(c.date, [...(cl.get(c.date) ?? []), c]);
  return eachDay(start, end).map((date) => {
    const m = sumRevenue(ad.get(date) ?? []);
    const c = cl.get(date) ?? [];
    return {
      date,
      earnings: adConnected ? m.earnings : null,
      adRequests: m.adRequests,
      matchedRequests: m.matchedRequests,
      impressions: m.impressions,
      clicks: m.clicks,
      tapped: c.length,
      finished: c.filter(isFinished).length,
      granted: c.filter(isGranted).length,
    };
  });
}

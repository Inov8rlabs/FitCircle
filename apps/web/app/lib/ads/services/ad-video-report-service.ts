/**
 * GET /api/admin/ads/revenue/video: rewarded video ("Video ads") for the Ads Console revenue tab.
 * What the videos earn (AdMob, format REWARDED), who sees / taps / finishes them and what they get
 * (reward_claims, docs/REWARDED_PRO_SPEC.md), and the offer audience + failures (Amplitude).
 *
 *  - ad_revenue_daily (AdMob sync, Pacific days), rewarded formats only
 *  - reward_claims (video offers only: winner_pro has no ad), created_at in the report time zone,
 *    test / internal users removed with the same rules as the rest of the console (lib/ads/test-users.ts)
 *  - Amplitude Dashboard API (time-boxed, optional: the report renders without it)
 *
 * Read-only. Never calls AdMob (the sync does).
 */
import { type AdRevenueSlice, groupRevenue } from '../ad-revenue';
import { ADMOB_REPORT_TIME_ZONE } from '../admob/client';
import { type AmplitudeStatus, fetchVideoAudience, type FetchLike, type VideoAudience } from '../amplitude-segmentation';
import { addDays, ymdInTz } from '../dates';
import type { TestUserReason } from '../test-users';
import type { ExcludedUsers } from '../types';
import {
  allocateVideoEarnings,
  type EarningsAllocation,
  funnelBy,
  funnelSteps,
  isRewardedFormat,
  isVideoOffer,
  rewardsGiven,
  type RewardsGiven,
  verification,
  type VideoClaim,
  videoDays,
  type VideoDayPoint,
  type VideoFunnelSlice,
  type VideoFunnelStep,
  type VideoMoney,
  videoMoney,
  type VideoPlatform,
  type VideoVerification,
} from '../video-ads';

import { AdRevenueReportService, type RevenuePlatform } from './ad-revenue-report-service';
import { AdRevenueSyncService, type AdRevenueSyncStatus } from './ad-revenue-sync-service';
import { db, selectAll } from './db';
import { AdsReportService, type RangeQuery } from './report-service';

export interface AdsVideoReport {
  range: { start: string; end: string; timeZone: string };
  /** AdMob reports Pacific days only. */
  adRevenueTimeZone: string;
  platform: RevenuePlatform | null;
  /** AdMob sync state; rowsInRange counts rewarded rows only. */
  source: AdRevenueSyncStatus & { rowsInRange: number; firstDate: string | null; lastDate: string | null };
  /** False when reward_claims could not be read (the people sections are then empty). */
  claimsAvailable: boolean;
  amplitude: { status: AmplitudeStatus; error: string | null };
  /** AdMob earnings are estimates until AdMob finalises the month. */
  estimated: true;
  totals: VideoMoney;
  byPlatform: AdRevenueSlice[];
  byAdUnit: AdRevenueSlice[];
  days: VideoDayPoint[];
  funnel: { steps: VideoFunnelStep[]; byOffer: VideoFunnelSlice[]; byPlacement: VideoFunnelSlice[] };
  /** How rewarded earnings were split across offers / placements. */
  earningsAllocation: {
    byOffer: EarningsAllocation['method'];
    byPlacement: EarningsAllocation['method'];
    /** Earnings no finished video could be credited to. */
    unallocated: number;
  };
  verification: VideoVerification;
  /** `Rewarded Ad Failed` (Amplitude); null when Amplitude is unavailable. */
  failures: { total: number; byReason: { reason: string; count: number }[] } | null;
  rewards: RewardsGiven;
  /** Claims whose platform could not be told (left out when a platform filter is set). */
  unknownPlatformClaims: number;
  /** Users with rewarded claims left out as internal / test accounts. */
  excludedUsers: ExcludedUsers;
  notes: string[];
  definitions: Record<string, string>;
}

export const VIDEO_DEFINITIONS: Record<string, string> = {
  earnings: 'AdMob estimated earnings from rewarded video ad units (FORMAT = REWARDED), USD. AdMob revises estimates; finalised amounts appear in AdMob → Payments after the month closes.',
  adRequests: 'Rewarded ads the apps asked AdMob for. Both apps preload a video for free users and again after every show, so this counts loads, not chances to watch.',
  matchedRequests: 'Rewarded requests AdMob answered with a video (a video was loaded and ready).',
  matchRate: 'Match (fill) rate = matched requests ÷ ad requests.',
  showRate: 'Show rate = impressions ÷ matched requests: of the videos loaded, how many were actually played. Loaded videos that are never shown earn nothing.',
  impressions: 'Rewarded videos shown, as AdMob counts them.',
  clicks: 'Taps on the ad inside a rewarded video.',
  ctr: 'Click-through rate = clicks ÷ impressions.',
  ecpm: 'eCPM = estimated earnings ÷ impressions × 1,000.',
  viewers: 'People who watched: distinct real users with at least one finished video (reward_claims: the app reported completion or AdMob verified it).',
  earningsPerViewer: 'Rewarded earnings ÷ people who finished at least one video.',
  earningsPerGrant: 'Rewarded earnings ÷ rewards granted.',
  offer_seen: 'Saw an offer: users / events of Amplitude "Rewarded Offer Viewed" (any offer card, sheet or chip shown, including ones shown as unavailable because a cap was reached). Amplitude includes internal / test users and uses the Amplitude project’s day boundaries.',
  tapped_watch: 'Tapped Watch: rewarded claims created (the app creates one when the user taps Watch, before the video loads). Real users only.',
  finished: 'Finished video: claims the app marked complete or AdMob verified server-side (SSV).',
  granted: 'Reward granted: claims with status granted (the reward was given).',
  conversion: 'Step conversion = users at this step ÷ users at the previous step. Saw → Tapped mixes Amplitude (all users) with claims (real users), so it can read slightly low.',
  ssvVerified: 'Finished videos AdMob confirmed with its server-side verification callback.',
  clientOnly: 'Finished videos only the app reported (no AdMob callback). Granted only while server verification is not required.',
  expired: 'Claims not completed within 30 minutes of tapping Watch (closed the video early, ad failed to load or show, app left).',
  rejected: 'Claims the server refused (reason in the reward payload).',
  failures: 'Amplitude "Rewarded Ad Failed" events by reason (load / show errors reported by the apps).',
  proPassHours: 'Σ hours of Pro granted through rewarded Pro passes.',
  fitzyMessages: 'Σ bonus Fitzy messages granted.',
  streakShields: 'Σ streak shields granted.',
  repeatWatchers: 'Users granted two or more rewards in the range.',
  avgVideosPerWatcher: 'Finished videos ÷ people who finished at least one.',
  offerEarnings: 'AdMob reports earnings per ad unit, not per offer. When each rewarded ad unit served exactly one offer the split is exact; otherwise each unit’s earnings are divided by finished videos per offer (ESTIMATE).',
};

const OPEN = new Set(['pending', 'pending_verification']);
const STATUSES = new Set(['pending', 'pending_verification', 'granted', 'rejected', 'expired']);

interface ClaimRow {
  id: string;
  user_id: string;
  offer: string;
  placement: string | null;
  status: string;
  reward: Record<string, unknown> | null;
  ad_unit_id: string | null;
  ssv_verified_at: string | null;
  client_completed_at: string | null;
  expires_at: string | null;
  created_at: string;
}

export class AdVideoReportService {
  /** Amplitude transport (tests replace it). */
  static fetch: FetchLike | undefined = undefined;

  /** Rewarded-video claims created in [start, end] (report-time-zone days). Null when the table can't be read. */
  static async loadClaims(range: RangeQuery): Promise<ClaimRow[] | null> {
    const from = new Date(Date.parse(`${range.start}T00:00:00Z`) - 14 * 3600_000).toISOString();
    const to = new Date(Date.parse(`${addDays(range.end, 1)}T00:00:00Z`) + 14 * 3600_000).toISOString();
    try {
      const rows = await selectAll<ClaimRow>(() =>
        db()
          .from('reward_claims')
          .select('id, user_id, offer, placement, status, reward, ad_unit_id, ssv_verified_at, client_completed_at, expires_at, created_at')
          .gte('created_at', from)
          .lt('created_at', to)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
      );
      return rows.filter((r) => {
        const day = ymdInTz(r.created_at, range.timeZone);
        return day >= range.start && day <= range.end;
      });
    } catch (e) {
      console.warn('[ads/revenue/video] reward_claims unavailable:', e instanceof Error ? e.message : e);
      return null;
    }
  }

  static async report(range: RangeQuery, platform: RevenuePlatform | null = null): Promise<AdsVideoReport> {
    const now = range.now ?? new Date();
    const [revenueAll, status, claimRows, audience] = await Promise.all([
      AdRevenueReportService.loadRevenue(range.start, range.end),
      AdRevenueSyncService.status(),
      this.loadClaims(range),
      fetchVideoAudience({ start: range.start, end: range.end }, platform, { fetch: this.fetch }),
    ]);

    // AdMob: rewarded formats only. Ad unit → platform also tells a claim's platform.
    const rewardedAll = revenueAll.filter((r) => isRewardedFormat(r.format));
    const unitPlatform = new Map<string, VideoPlatform>();
    for (const r of revenueAll) unitPlatform.set(r.ad_unit_id, r.platform);
    const rewarded = platform ? rewardedAll.filter((r) => r.platform === platform) : rewardedAll;

    // Claims: video offers only, test users out (same rules as the rest of the console).
    const videoRows = (claimRows ?? []).filter((r) => isVideoOffer(r.offer));
    const verdicts = await AdsReportService.classifyUsers(videoRows.map((r) => r.user_id));
    const byReason: Partial<Record<TestUserReason, number>> = {};
    const testUsers = new Set<string>();
    for (const id of new Set(videoRows.map((r) => r.user_id))) {
      const reason = verdicts.get(id)?.testReason;
      if (!reason) continue;
      testUsers.add(id);
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
    const excludedUsers: ExcludedUsers = { total: testUsers.size, byReason, included: range.includeTest === true };
    const kept = range.includeTest ? videoRows : videoRows.filter((r) => verdicts.has(r.user_id) && !testUsers.has(r.user_id));

    // Platform per claim: its ad unit if AdMob knows it, else the user's only platform on Home that range.
    const needPlatform = kept.filter((r) => !r.ad_unit_id || !unitPlatform.has(r.ad_unit_id)).map((r) => r.user_id);
    const userPlatforms = new Map<string, Set<VideoPlatform>>();
    if (needPlatform.length) {
      const days = await AdRevenueReportService.loadUserDays(range.start, range.end, { userIds: needPlatform, includeTest: true });
      for (const d of days) {
        if (d.platform === 'unknown') continue;
        userPlatforms.set(d.userId, (userPlatforms.get(d.userId) ?? new Set()).add(d.platform));
      }
    }
    const platformOf = (r: ClaimRow): VideoPlatform => {
      const p = r.ad_unit_id ? unitPlatform.get(r.ad_unit_id) : undefined;
      if (p && p !== 'unknown') return p;
      const set = userPlatforms.get(r.user_id);
      return set && set.size === 1 ? [...set][0] : 'unknown';
    };

    const claimsAll: VideoClaim[] = kept.map((r) => {
      const expired = OPEN.has(r.status) && !r.ssv_verified_at && !!r.expires_at && Date.parse(r.expires_at) <= now.getTime();
      return {
        id: r.id,
        userId: r.user_id,
        offer: r.offer as VideoClaim['offer'],
        placement: r.placement || null,
        status: (expired ? 'expired' : STATUSES.has(r.status) ? r.status : 'pending') as VideoClaim['status'],
        reward: r.reward && typeof r.reward === 'object' ? r.reward : {},
        adUnitId: r.ad_unit_id,
        ssvVerifiedAt: r.ssv_verified_at,
        clientCompletedAt: r.client_completed_at,
        date: ymdInTz(r.created_at, range.timeZone),
        platform: platformOf(r),
      };
    });
    const unknownPlatformClaims = claimsAll.filter((c) => c.platform === 'unknown').length;
    const claims = platform ? claimsAll.filter((c) => c.platform === platform) : claimsAll;

    const adConnected = status.configured || revenueAll.length > 0;
    const offerAlloc = allocateVideoEarnings(rewarded, claims, 'offer');
    const placementAlloc = allocateVideoEarnings(rewarded, claims, 'placement');
    const withEarnings = adConnected && rewarded.length > 0;

    const failures = audience.failures
      ? {
          total: audience.failures.total,
          byReason: [...audience.failures.byReason].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
        }
      : null;

    const totals = videoMoney(rewarded, claims);
    const dates = rewarded.map((r) => r.date).sort();
    const notes = this.notes({ range, platform, status, claimsAvailable: claimRows !== null, audience, totals, offerMethod: offerAlloc.method, unknownPlatformClaims, hasRewardedRows: rewarded.length > 0 });

    return {
      range: { start: range.start, end: range.end, timeZone: range.timeZone },
      adRevenueTimeZone: ADMOB_REPORT_TIME_ZONE,
      platform,
      source: { ...status, rowsInRange: rewarded.length, firstDate: dates[0] ?? null, lastDate: dates[dates.length - 1] ?? null },
      claimsAvailable: claimRows !== null,
      amplitude: { status: audience.status, error: audience.error },
      estimated: true,
      totals,
      byPlatform: groupRevenue(rewarded, 'platform'),
      byAdUnit: groupRevenue(rewarded, 'ad_unit'),
      days: videoDays(range.start, range.end, rewarded, claims, adConnected),
      funnel: {
        steps: funnelSteps(audience.seen, claims),
        byOffer: funnelBy('offer', claims, audience.seenByOffer, withEarnings ? offerAlloc.byKey : null),
        byPlacement: funnelBy('placement', claims, audience.seenByPlacement, withEarnings ? placementAlloc.byKey : null),
      },
      earningsAllocation: { byOffer: offerAlloc.method, byPlacement: placementAlloc.method, unallocated: offerAlloc.unallocated },
      verification: verification(claims),
      failures,
      rewards: rewardsGiven(claims),
      unknownPlatformClaims,
      excludedUsers,
      notes,
      definitions: VIDEO_DEFINITIONS,
    };
  }

  private static notes(input: {
    range: RangeQuery;
    platform: RevenuePlatform | null;
    status: AdRevenueSyncStatus;
    claimsAvailable: boolean;
    audience: VideoAudience;
    totals: VideoMoney;
    offerMethod: EarningsAllocation['method'];
    unknownPlatformClaims: number;
    hasRewardedRows: boolean;
  }): string[] {
    const { range, platform, status, audience, totals } = input;
    const notes: string[] = [];
    if (!status.configured && !input.hasRewardedRows) notes.push('AdMob is not connected yet (ADMOB_OAUTH_* env vars missing). Video ad earnings show as — until the first sync.');
    if (!input.claimsAvailable) notes.push('reward_claims could not be read: the people funnel and rewards are empty.');
    if (audience.status === 'not_configured') notes.push('Amplitude not configured (AMPLITUDE_SECRET_KEY missing): "Saw an offer" and failure reasons are unavailable; the rest comes from AdMob and reward_claims.');
    else if (audience.status === 'unavailable') notes.push(`Amplitude unavailable right now (${audience.error ?? 'unknown error'}): "Saw an offer" and failure reasons are missing; the rest comes from AdMob and reward_claims.`);
    else if (audience.status === 'partial') notes.push(`Some Amplitude numbers are missing (${audience.error ?? 'unknown error'}).`);
    if (totals.matchedRequests > 0 && totals.showRate !== null && totals.showRate < 0.5) {
      notes.push(
        `Only ${(totals.showRate * 100).toFixed(totals.showRate < 0.1 ? 1 : 0)}% of loaded rewarded videos were shown (${totals.impressions} impressions of ${totals.matchedRequests} matched). The apps preload a video for every free user and again after each show; only shown videos earn.`
      );
    }
    notes.push(
      'AdMob earnings are estimates; AdMob revises them for a few days and finalises the month after it closes.',
      `AdMob days are Pacific (${ADMOB_REPORT_TIME_ZONE}); claims use created_at in ${range.timeZone}; Amplitude uses its project's day boundaries. A day's money and people can be a few hours apart.`,
      'Claims exclude internal / test users (same rules as the rest of the console). AdMob and Amplitude cannot: they count every device and user.'
    );
    if (input.offerMethod === 'ad_unit') notes.push('Earnings by offer / placement: each rewarded ad unit served exactly one offer, so the split by offer is AdMob’s own number.');
    else if (input.offerMethod === 'estimate')
      notes.push('Earnings by offer / placement are an ESTIMATE: AdMob reports per ad unit only and the offers share one rewarded ad unit per platform, so each unit’s earnings are split by finished videos per offer / placement.');
    if (platform) {
      notes.push(`Filtered to ${platform === 'ios' ? 'iOS' : 'Android'}: AdMob rows by app platform, Amplitude by its platform property, claims by the ad unit they finished on (else the user’s only platform on Home in the range).`);
      if (input.unknownPlatformClaims) notes.push(`${input.unknownPlatformClaims} claim${input.unknownPlatformClaims === 1 ? '' : 's'} with no known platform are left out of this view (shown under All platforms).`);
    }
    return notes;
  }
}


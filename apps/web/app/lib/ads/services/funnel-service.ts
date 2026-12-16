/**
 * Read side of Ads → Funnel (docs/ADS_METRICS_METHODOLOGY.md §12): the
 * overview's delivery, entities and sign-up cohort (AdsReportService — same
 * range, time zone, attribution, FX and test-user exclusion), the Virality
 * outcomes (circles, invites) and manual workouts of that cohort, handed to the
 * pure lib/ads/funnel.ts. Read-only: never calls a network or writes anything.
 */
import { CampaignError } from '@/lib/campaigns/http';
import { completedOnly, withWorkoutSessionColumns } from '@/lib/workouts/session-columns';

import { CHANNEL_FUNNEL_DEFINITIONS } from '../definitions';
import { buildChannelFunnel, type LoadedCoreEventKey } from '../funnel';
import { ACTIVATION_DAYS, type CohortUser } from '../metrics';
import { AppStoreCampaignService } from './app-store-campaign-service';
import { buildStoreTrialStarts, storeTrialQueryWindow, type StoreTrialEventRow, type StoreTrialStarts } from '../store-trials';
import { ADS_FUNNEL_CHANNELS, ADS_FUNNEL_PLATFORMS, type AdChannel, type AdsFunnel, type AdsFunnelChannel, type AdsFunnelPlatform } from '../types';
import { type ViralityOutcome, viralityOutcomes } from '../virality';

import { chunk, db, selectAll } from './db';
import { AdsReportService, type RangeQuery } from './report-service';
import { AdsSyncService } from './sync-service';
import { AdsViralityService } from './virality-service';

const DAY_MS = 86_400_000;
const GRACE_MS = 60_000;

export function parseFunnelChannelParam(v: string | null): AdsFunnelChannel {
  if (!v) return 'all';
  if (!(ADS_FUNNEL_CHANNELS as string[]).includes(v)) throw new CampaignError(400, 'VALIDATION_ERROR', `channel must be one of ${ADS_FUNNEL_CHANNELS.join(', ')}`);
  return v as AdsFunnelChannel;
}

export function parseFunnelPlatform(v: string | null): AdsFunnelPlatform {
  if (!v) return 'all';
  if (!(ADS_FUNNEL_PLATFORMS as string[]).includes(v)) throw new CampaignError(400, 'VALIDATION_ERROR', `platform must be one of ${ADS_FUNNEL_PLATFORMS.join(', ')}`);
  return v as AdsFunnelPlatform;
}

type CoreEventSets = Partial<Record<LoadedCoreEventKey, ReadonlySet<string> | null>>;

export class AdsFunnelService {
  /**
   * Cohort users who logged a workout by hand within 7 × 24 h of sign-up
   * (exercise_logs source manual, completed, not deleted). Health imports
   * (source healthkit, incl. Health Connect) never count.
   */
  static async workoutUsers(cohort: CohortUser[]): Promise<Set<string>> {
    const out = new Set<string>();
    const signup = new Map(cohort.map((u) => [u.userId, Date.parse(u.signupAt)]));
    const sorted = [...cohort].sort((a, b) => a.signupAt.localeCompare(b.signupAt));
    for (const part of chunk(sorted, 150)) {
      const ids = part.map((u) => u.userId);
      const from = new Date(Date.parse(part[0].signupAt) - GRACE_MS).toISOString();
      const to = new Date(Date.parse(part[part.length - 1].signupAt) + ACTIVATION_DAYS * DAY_MS).toISOString();
      const res = await withWorkoutSessionColumns(async (has) => {
        try {
          const data = await selectAll<{ id: string; user_id: string; created_at: string }>(() =>
            completedOnly(
              db()
                .from('exercise_logs')
                .select('id, user_id, created_at')
                .in('user_id', ids)
                .eq('source', 'manual')
                .eq('is_deleted', false)
                .gte('created_at', from)
                .lt('created_at', to),
              has
            ).order('id', { ascending: true })
          );
          return { data, error: null };
        } catch (e: any) {
          return { data: null, error: { message: String(e?.message ?? e) } };
        }
      });
      if (res.error) throw new Error(res.error.message);
      for (const r of res.data ?? []) {
        const s = signup.get(r.user_id);
        const t = Date.parse(r.created_at);
        if (s !== undefined && Number.isFinite(t) && t >= s - GRACE_MS && t - s < ACTIVATION_DAYS * DAY_MS) out.add(r.user_id);
      }
    }
    return out;
  }

  /**
   * Core events from other tables. A source that fails to load is reported as
   * unavailable (null) instead of failing the whole funnel.
   */
  static async coreEventUsers(cohort: CohortUser[], includeTest: boolean): Promise<CoreEventSets> {
    const [workouts, virality] = await Promise.all([
      this.workoutUsers(cohort).catch((e) => {
        console.warn('[ads/funnel] workouts unavailable:', e?.message ?? e);
        return null;
      }),
      AdsViralityService.loadFacts(cohort, includeTest)
        .then(({ facts }) => viralityOutcomes(cohort, facts))
        .catch((e) => {
          console.warn('[ads/funnel] virality facts unavailable:', e?.message ?? e);
          return null;
        }),
    ]);
    const pick = (f: (o: ViralityOutcome) => boolean) => (virality ? new Set([...virality.values()].filter(f).map((o) => o.userId)) : null);
    return {
      loggedWorkout: workouts,
      joinedCircle: pick((o) => o.circleState === 'social' || o.circleState === 'soloPrivate'),
      circleWithFriend: pick((o) => o.sociallyActivated),
      invitedFriend: pick((o) => o.invited),
    };
  }

  /**
   * All-source store trial starts for the range (store-trials.ts): RevenueCat INITIAL_PURCHASE rows
   * whose event time may fall in it (rows without an event time are included by received time so
   * they can be reported as undated), plus when the newest RevenueCat event of any kind arrived.
   * A failed load yields status 'unknown', never 0.
   */
  static async storeTrialStarts(range: RangeQuery, platform: AdsFunnelPlatform): Promise<StoreTrialStarts> {
    const { from, to } = storeTrialQueryWindow(range.start, range.end);
    const [rows, lastReceivedAt] = await Promise.all([
      selectAll<StoreTrialEventRow>(() =>
        db()
          .from('subscription_events')
          .select('id, user_id, type, store, environment, event_timestamp, processed_at, raw')
          .eq('type', 'INITIAL_PURCHASE')
          .or(`and(event_timestamp.gte.${from},event_timestamp.lt.${to}),and(event_timestamp.is.null,processed_at.gte.${from})`)
          .order('id', { ascending: true })
      ).catch((e) => {
        console.warn('[ads/funnel] store trial starts unavailable:', e?.message ?? e);
        return null;
      }),
      Promise.resolve(db().from('subscription_events').select('processed_at').order('processed_at', { ascending: false }).limit(1))
        .then(({ data, error }: { data: Array<{ processed_at: string | null }> | null; error: { message: string } | null }) => {
          if (error) throw new Error(error.message);
          return data?.[0]?.processed_at ?? null;
        })
        .catch((e: any) => {
          console.warn('[ads/funnel] RevenueCat freshness unavailable:', e?.message ?? e);
          return undefined;
        }),
    ]);
    return buildStoreTrialStarts({
      rows,
      lastReceivedAt,
      start: range.start,
      end: range.end,
      today: range.today,
      timeZone: range.timeZone,
      platform,
      now: range.now ?? new Date(),
    });
  }

  static async report(range: RangeQuery, channel: AdsFunnelChannel, platform: AdsFunnelPlatform): Promise<AdsFunnel> {
    const [metricRows, entities, cohortResult, status, storeTrialStarts, appStoreCampaigns] = await Promise.all([
      AdsReportService.loadMetrics(range.start, range.end),
      AdsReportService.loadEntities(),
      AdsReportService.reportCohort(range),
      AdsSyncService.status(),
      this.storeTrialStarts(range, platform),
      // iOS-only source; its own block (never merged into the stages or the RevenueCat panel).
      platform === 'android' ? Promise.resolve(null) : AppStoreCampaignService.report({ start: range.start, end: range.end }),
    ]);
    const { cohort, excluded } = cohortResult;
    const coreEventUsers = await this.coreEventUsers(cohort, range.includeTest === true);
    const configured: Partial<Record<AdChannel, boolean>> = Object.fromEntries(status.map((s) => [s.channel, s.configured]));
    const built = buildChannelFunnel({ metricRows, entities, cohort, rangeEnd: range.end, today: range.today, channel, platform, configured, coreEventUsers });
    return {
      range: { start: range.start, end: range.end, timeZone: range.timeZone },
      channel,
      platform,
      ...built,
      excludedUsers: excluded,
      lastSync: status,
      definitions: CHANNEL_FUNNEL_DEFINITIONS,
      storeTrialStarts,
      appStoreCampaigns,
    };
  }
}

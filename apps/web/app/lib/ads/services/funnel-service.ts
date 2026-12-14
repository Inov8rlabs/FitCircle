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

  static async report(range: RangeQuery, channel: AdsFunnelChannel, platform: AdsFunnelPlatform): Promise<AdsFunnel> {
    const [metricRows, entities, cohortResult, status] = await Promise.all([
      AdsReportService.loadMetrics(range.start, range.end),
      AdsReportService.loadEntities(),
      AdsReportService.reportCohort(range),
      AdsSyncService.status(),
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
    };
  }
}

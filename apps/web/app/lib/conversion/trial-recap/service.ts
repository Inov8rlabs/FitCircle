/**
 * Trial recap reads (docs/CONVERSION_SPRINT_SPEC.md §7.1): the timing gate of the Home card, and
 * the facts both the card and the push state. Everything here only READS (the feed is a GET, and a
 * dry run of the cron must change nothing); the rules are in ./rules.ts.
 *
 * What is counted, always the person's own rows inside the trial dates:
 *  - meals: confirmed food entries (`confirmedOnly`), deleted rows excluded. A draft meal is never
 *    counted as a logged meal.
 *  - workouts: completed sessions (`completedOnly` + `withWorkoutSessionColumns`), deleted rows
 *    excluded.
 *  - streak: the stored engagement streak when it is at least 2 and still alive (`recapStreak`).
 *  - rank: the live board of one of the person's Circles, under the rule of §1.2
 *    (`recapRankPosition`). Used on the card only; read last and inside its own time limit, so a
 *    slow board costs the card its rank line and nothing else.
 *
 * Only counts, a Circle name and a date leave this module. No meal contents, no measurements.
 */
import { ConversionFlags } from '@/lib/conversion/flags';
import { confirmedOnly } from '@/lib/meal-drafts/config';
import type { JourneyTrialRecap } from '@/lib/promos/types';
import { isValidTimezone, localDayOf } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { completedOnly, withWorkoutSessionColumns } from '@/lib/workouts/session-columns';

import {
  RECAP_RANK_MIN_ACTIVE_MEMBERS,
  preferencesOrDefaults,
  recapCardPhase,
  recapDayNumber,
  recapEndsOn,
  recapPossible,
  recapRankPosition,
  recapStreak,
  recapVariant,
  recapWindow,
  reminderTimezone,
  type RecapPreferences,
  type RecapTrialFields,
  type TrialRecapPlan,
  type TrialRecapRequest,
} from './rules';

type Db = ReturnType<typeof createAdminSupabase>;

/** The profile columns the recap reads (the feed and the cron both hold them already). */
export interface TrialRecapProfile extends RecapTrialFields {
  id: string;
  timezone?: string | null;
}

export interface TrialRecapCounts {
  mealsLogged: number;
  workoutsCompleted: number;
}

export interface TrialRecapRank {
  position: number;
  circleName: string;
}

/** The live board read may take this long inside the feed's promo round; past it the card has no rank. */
export const RECAP_RANK_TIMEOUT_MS = 300;
/** Boards looked at for one person (most people are in one or two Circles). */
export const RECAP_RANK_MAX_CIRCLES = 3;

const message = (error: unknown): string => (error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error));

/** `run`'s value, or null when it throws or takes longer than `ms`. Never throws. */
async function within<T>(ms: number, run: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class TrialRecapService {
  /**
   * The person's quiet-hours columns, read without creating the row (NotificationPreferencesService
   * .getPreferences would create it). No row reads as the defaults the reminder will create.
   * Throws when the read fails: the timing cannot be known then.
   */
  static async preferences(userId: string, db: Db = createAdminSupabase()): Promise<RecapPreferences> {
    const { data, error } = await db
      .from('notification_preferences')
      .select('quiet_hours_start, quiet_hours_end, quiet_hours_timezone')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw new Error(`notification_preferences read failed: ${message(error)}`);
    return preferencesOrDefaults(data as Partial<RecapPreferences> | null);
  }

  /**
   * Is the recap card live for this feed request? In order, cheapest first:
   *  1. the profile is in a trial that could have a recap now (no read);
   *  2. reach: `trial_recap` is `all_clients`, or `conversion_clients` and the request declared
   *     conversion@1 (the cached remote-config snapshot);
   *  3. recapAt has passed and the trial has not ended, in the reminder's zone (one read).
   * Null = no card, and the counts are not read.
   */
  static async cardPlan(profile: TrialRecapProfile, request: TrialRecapRequest): Promise<TrialRecapPlan | null> {
    if (!recapPossible(profile, request.now)) return null;
    const flags = await ConversionFlags.resolve({ userId: profile.id, platform: request.platform, appVersion: request.appVersion, country: request.country });
    if (flags.trialRecap === 'off') return null;
    const allClients = flags.trialRecap === 'all_clients';
    if (!allClients && !request.conversionClient) return null;
    const prefs = await this.preferences(profile.id);
    const window = recapWindow(profile, reminderTimezone(prefs.quiet_hours_timezone, profile.timezone));
    if (!window.eligible || recapCardPhase(window, request.now) !== 'live') return null;
    return {
      allClients,
      startedAt: window.startedAt,
      endsAt: window.endsAt,
      willRenew: profile.subscription_will_renew ?? null,
      timezone: request.timezone,
      now: request.now,
    };
  }

  /** The card's facts for a live recap. Throws when the counts cannot be read (then there is no card). */
  static async cardFacts(userId: string, plan: TrialRecapPlan): Promise<JourneyTrialRecap> {
    const timezone = isValidTimezone(plan.timezone) ? plan.timezone : 'UTC';
    const [counts, streakDays] = await Promise.all([
      this.counts(userId, { startedAt: plan.startedAt, until: plan.now < plan.endsAt ? plan.now : plan.endsAt, timezone }),
      // A streak that cannot be read is a streak that is not mentioned.
      this.streakDays(userId, plan.now, timezone).catch((error: unknown) => {
        console.warn('[trial-recap] streak could not be read; the card names none:', message(error));
        return null;
      }),
    ]);
    const variant = recapVariant({ willRenew: plan.willRenew, ...counts });
    // The kickstart card shows no activity line, so its board is not read.
    const rank = variant === 'kickstart' ? null : await within(RECAP_RANK_TIMEOUT_MS, () => this.liveRank(userId, plan.now));
    return {
      variant,
      dayNumber: recapDayNumber(plan.startedAt, plan.now, timezone),
      mealsLogged: counts.mealsLogged,
      workoutsCompleted: counts.workoutsCompleted,
      ...(streakDays !== null ? { streakDays } : {}),
      ...(rank ? { rank } : {}),
      ...(variant === 'renewal_off' ? { endsOn: recapEndsOn(plan.endsAt, timezone) } : {}),
      ...(plan.allClients ? { allClients: true } : {}),
    };
  }

  /**
   * Meals logged and workouts completed from the trial's start until `until`. Meals by the instant
   * they were logged; workouts by their local date (exercise_logs has a date, not an instant).
   * Throws when a read fails.
   */
  static async counts(userId: string, range: { startedAt: Date; until: Date; timezone: string }, db: Db = createAdminSupabase()): Promise<TrialRecapCounts> {
    const startIso = range.startedAt.toISOString();
    const untilIso = range.until.toISOString();
    const [meals, workouts] = await Promise.all([
      confirmedOnly(db.from('food_log_entries').select('id', { count: 'exact', head: true }))
        .eq('user_id', userId)
        .eq('entry_type', 'food')
        .is('deleted_at', null)
        .gte('logged_at', startIso)
        .lte('logged_at', untilIso),
      withWorkoutSessionColumns((has) =>
        completedOnly(db.from('exercise_logs').select('id', { count: 'exact', head: true }).eq('user_id', userId), has)
          .eq('is_deleted', false)
          .gte('exercise_date', localDayOf(range.startedAt, range.timezone))
          .lte('exercise_date', localDayOf(range.until, range.timezone))
      ),
    ]);
    if (meals.error) throw new Error(`food_log_entries count failed: ${message(meals.error)}`);
    if (workouts.error) throw new Error(`exercise_logs count failed: ${message(workouts.error)}`);
    return { mealsLogged: Math.max(0, meals.count ?? 0), workoutsCompleted: Math.max(0, workouts.count ?? 0) };
  }

  /** The streak the card may state (`recapStreak`), or null. One read; throws when it fails. */
  static async streakDays(userId: string, now: Date, timezone: string, db: Db = createAdminSupabase()): Promise<number | null> {
    const { data, error } = await db.from('engagement_streaks').select('current_streak, last_engagement_date').eq('user_id', userId).maybeSingle();
    if (error) throw new Error(`engagement_streaks read failed: ${message(error)}`);
    return recapStreak(data as { current_streak?: unknown; last_engagement_date?: unknown } | null, localDayOf(now, timezone));
  }

  /**
   * The person's best position on the live board of one of their Circles, when the rule of §1.2
   * allows it to be shown, else null. The Circles are the live private ones the leaderboard push
   * also uses (lib/circles/live-circles.ts); "real, recently active" is that push's test
   * (UserAudienceService: no test account, seen within the last week). The board is built as this
   * person sees it. A Circle whose board cannot be read is skipped.
   */
  static async liveRank(userId: string, now: Date): Promise<TrialRecapRank | null> {
    // Lazy: the board builders carry the notification stack; a feed without this card never loads them.
    const { loadLiveCircles } = await import('@/lib/circles/live-circles');
    const circles = (await loadLiveCircles({ userIds: [userId], now })).filter((c) => c.memberIds.includes(userId)).slice(0, RECAP_RANK_MAX_CIRCLES);
    if (circles.length === 0) return null;
    const [{ LeaderboardOvertakeService }, { UserAudienceService }] = await Promise.all([
      import('@/lib/services/leaderboard-overtake-service'),
      import('@/lib/services/user-audience-service'),
    ]);
    let best: TrialRecapRank | null = null;
    for (const circle of circles) {
      try {
        const audiences = await UserAudienceService.loadMany(circle.memberIds, now);
        const realRecentlyActiveMembers = circle.memberIds.filter((id) => {
          const audience = audiences.get(id);
          return !!audience && !audience.testReason && (audience.stage === 'active' || audience.stage === 'lapsed_3');
        }).length;
        // Checked before the board is built: a Circle that cannot show a rank costs no board read.
        if (realRecentlyActiveMembers < RECAP_RANK_MIN_ACTIVE_MEMBERS) continue;
        const board = await LeaderboardOvertakeService.boardFor({ ...circle, memberIds: [userId, ...circle.memberIds.filter((id) => id !== userId)] });
        if (!board) continue;
        const position = recapRankPosition({ userId, entries: board.entries, realRecentlyActiveMembers });
        if (position !== null && (best === null || position < best.position)) best = { position, circleName: circle.name };
      } catch (error: unknown) {
        console.warn('[trial-recap] a Circle board could not be read; no rank from it:', message(error));
      }
    }
    return best;
  }
}

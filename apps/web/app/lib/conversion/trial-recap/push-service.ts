/**
 * Trial recap cron (docs/CONVERSION_SPRINT_SPEC.md §7.1): GET /api/cron/trial-recap, hourly at :35.
 * Sends the `trial_recap` push, one day before the trial-ending reminder.
 *
 *  - Who: people in a trial of at least 5 days with at least one ACTIVE push device that declared
 *    `conversion@1`. Everyone else is counted (`skipped_no_capable_device`) and nothing more
 *    happens for them: no orchestrator call, no log row, no Push Sent event. Without that filter a
 *    trialist whose devices are all on shipped apps would collect a failed log row on every hourly
 *    run of the window.
 *  - When: from recapAt (24 h before the reminder, in the reminder's zone) until 6 h before the
 *    reminder. Later is `missed`: no push. During the person's quiet hours the run does nothing
 *    and a later run of the window sends.
 *  - What: `active` (at least 2 meals or workouts in the trial) or `kickstart` (0 or 1). A trial
 *    that will not renew (`renewal_off`) gets the Home card and no push.
 *  - Once per trial: the orchestrator's dedupe key `trial_recap:{trial_ends_at}`, plus this run's
 *    own look at notification_log for that key (the backstop): a delivered row ends it; so does a
 *    suppression that a later hour cannot change (the journey toggle off, a test account), or
 *    three attempts that reached nobody.
 *  - Switch: `trial_recap_push` (off whenever `trial_recap` or the master is off).
 *
 * The push is category `journey` (toggle, quiet hours and the daily cap apply), opens Home
 * (`screen: 'dashboard'`, no deep link) and carries counts only. Nothing here grants anything, and
 * nothing here touches the trial-ending reminder.
 *
 * `dryRun` returns the same decisions and sends nothing. The run writes nothing itself in either
 * mode: the only writes are the orchestrator's own log rows for a real send.
 */
import { usersWithConversionDevice } from '@/lib/conversion/comeback-push-service';
import { ConversionFlags } from '@/lib/conversion/flags';
import { PUSH_MAX_ATTEMPTS, earlierPushAttempts } from '@/lib/notifications/push-attempts';
import { DEFAULT_NOTIFICATION_TZ, localClockIn, resolveNotificationTimezone } from '@/lib/notifications/user-timezone';
import { NotificationOrchestrator, isWithinQuietWindow } from '@/lib/services/notification-orchestrator';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';

import {
  RECAP_MAX_LEAD_MS,
  RECAP_PUSH_MIN_LEAD_MS,
  recapDayNumber,
  recapPushPhase,
  recapVariant,
  recapWindow,
  reminderTimezone,
  trialRecapDedupeKey,
  type RecapPreferences,
  type TrialRecapVariant,
} from './rules';
import { TrialRecapService, type TrialRecapProfile } from './service';

export const TRIAL_RECAP_PUSH_TYPE = 'trial_recap' as const;

const CANDIDATE_LIMIT = 2000;
/** Attempts that reached nobody (quiet hours and the daily cap aside) before the run stops trying for this trial. */
export const TRIAL_RECAP_PUSH_MAX_ATTEMPTS = PUSH_MAX_ATTEMPTS;

type Db = ReturnType<typeof createAdminSupabase>;
type Row = Record<string, unknown>;

/** What the run decided for one trialist. Counts and times only: no health detail, no free text. */
export interface TrialRecapPushDecision {
  userId: string;
  /** The key counted in `outcomes`. */
  outcome: string;
  variant?: TrialRecapVariant;
  dayNumber?: number;
  recapAt?: string;
  pushClosesAt?: string;
}

export interface TrialRecapPushRunResult {
  dryRun: boolean;
  /** People in a trial whose end is near enough for a recap push in some time zone. */
  candidates: number;
  sent: number;
  /** Candidates with no active device that declared conversion@1: nothing was done for them. */
  skipped_no_capable_device: number;
  outcomes: Record<string, number>;
  /** One entry per candidate with a capable device. */
  decisions: TrialRecapPushDecision[];
}

interface Candidate extends TrialRecapProfile {
  subscription_platform?: string | null;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error));

/** The platform of the store the trial runs on, for platform-scoped remote-config rules. */
function storePlatform(subscriptionPlatform: string | null | undefined): 'ios' | 'android' | 'web' | null {
  if (subscriptionPlatform === 'app_store') return 'ios';
  if (subscriptionPlatform === 'play_store') return 'android';
  if (subscriptionPlatform === 'stripe') return 'web';
  return null;
}

/**
 * The zone the orchestrator times this person's pushes in (NotificationOrchestrator.timingFor):
 * the day number and the quiet-hours check here use the same one.
 */
export function recapPersonTimezone(prefs: Pick<RecapPreferences, 'quiet_hours_timezone'>, profileTimezone: string | null | undefined): string {
  const zone = resolveNotificationTimezone({ quietHoursTimezone: prefs.quiet_hours_timezone, profileTimezone: profileTimezone ?? null });
  return isValidTimezone(zone) ? zone : DEFAULT_NOTIFICATION_TZ;
}

/** Is `now` inside the person's quiet hours? The orchestrator's own test, on the same zone. */
export function recapInQuietHours(prefs: RecapPreferences, now: Date, timezone: string): boolean {
  if (!prefs.quiet_hours_start || !prefs.quiet_hours_end) return false;
  return isWithinQuietWindow(localClockIn(now, timezone).minutes, prefs.quiet_hours_start, prefs.quiet_hours_end);
}

export class TrialRecapPushService {
  static async run(opts: { now?: Date; userId?: string; dryRun?: boolean } = {}): Promise<TrialRecapPushRunResult> {
    const now = opts.now ?? new Date();
    const dryRun = opts.dryRun === true;
    const result: TrialRecapPushRunResult = { dryRun, candidates: 0, sent: 0, skipped_no_capable_device: 0, outcomes: {}, decisions: [] };
    const count = (outcome: string) => (result.outcomes[outcome] = (result.outcomes[outcome] ?? 0) + 1);

    const db = createAdminSupabase();
    const all = await this.candidates(db, now, opts.userId);
    result.candidates = all.length;
    if (all.length === 0) return result;

    // The capable-device filter comes before anything is read or sent for a person.
    const capable = await usersWithConversionDevice(all.map((c) => c.id), db);
    for (const c of all) {
      if (!capable.has(c.id)) {
        result.skipped_no_capable_device += 1;
        count('skipped_no_capable_device');
        continue;
      }
      let decision: TrialRecapPushDecision;
      try {
        decision = await this.decideOne(db, c, now, dryRun);
      } catch (error: unknown) {
        console.warn('[trial-recap] one person failed:', message(error));
        decision = { userId: c.id, outcome: 'error' };
      }
      if (decision.outcome === 'sent') result.sent += 1;
      count(decision.outcome);
      result.decisions.push(decision);
    }
    if (result.sent > 0 || dryRun) console.log('[trial-recap] run', JSON.stringify({ dryRun, candidates: result.candidates, sent: result.sent, outcomes: result.outcomes }));
    return result;
  }

  /**
   * People in a trial that ends between RECAP_PUSH_MIN_LEAD_MS and RECAP_MAX_LEAD_MS from now: the
   * widest span in which a recap push can be due in any time zone. The exact window is decided
   * per person.
   */
  private static async candidates(db: Db, now: Date, userId?: string): Promise<Candidate[]> {
    let query = db
      .from('profiles')
      .select('id, timezone, subscription_status, subscription_will_renew, subscription_platform, trial_started_at, trial_ends_at')
      .eq('subscription_status', 'trialing')
      .gt('trial_ends_at', new Date(now.getTime() + RECAP_PUSH_MIN_LEAD_MS).toISOString())
      .lte('trial_ends_at', new Date(now.getTime() + RECAP_MAX_LEAD_MS).toISOString());
    if (userId) query = query.eq('id', userId);
    const { data, error } = await query.order('trial_ends_at', { ascending: true }).limit(CANDIDATE_LIMIT);
    if (error) throw new Error(`trial recap candidates read failed: ${message(error)}`);
    return ((data ?? []) as Row[]).filter((r) => typeof r.id === 'string' && r.id) as unknown as Candidate[];
  }

  private static async decideOne(db: Db, c: Candidate, now: Date, dryRun: boolean): Promise<TrialRecapPushDecision> {
    const prefs = await TrialRecapService.preferences(c.id, db);
    const window = recapWindow(c, reminderTimezone(prefs.quiet_hours_timezone, c.timezone));
    if (!window.eligible) return { userId: c.id, outcome: window.reason };
    const base = { userId: c.id, recapAt: window.recapAt.toISOString(), pushClosesAt: window.pushClosesAt.toISOString() };

    const phase = recapPushPhase(window, now);
    if (phase !== 'open') return { ...base, outcome: phase };
    // A trial that will not renew gets the card only.
    if (c.subscription_will_renew === false) return { ...base, variant: 'renewal_off', outcome: 'renewal_off' };
    const flags = await ConversionFlags.resolve({ userId: c.id, platform: storePlatform(c.subscription_platform) });
    if (!flags.trialRecapPush) return { ...base, outcome: 'push_off' };

    const zone = recapPersonTimezone(prefs, c.timezone);
    if (recapInQuietHours(prefs, now, zone)) return { ...base, outcome: 'quiet_hours' };

    const dedupeKey = trialRecapDedupeKey(window.endsAt);
    const earlier = await earlierPushAttempts(db, { userId: c.id, type: TRIAL_RECAP_PUSH_TYPE, dedupeKey, since: window.startedAt });
    if (earlier !== 'none') return { ...base, outcome: earlier };

    const counts = await TrialRecapService.counts(c.id, { startedAt: window.startedAt, until: now, timezone: zone }, db);
    const variant = recapVariant({ willRenew: c.subscription_will_renew, ...counts });
    const dayNumber = recapDayNumber(window.startedAt, now, zone);
    if (dryRun) return { ...base, variant, dayNumber, outcome: 'would_send' };

    const sent = await NotificationOrchestrator.send(c.id, TRIAL_RECAP_PUSH_TYPE, {
      dedupeKey,
      variant,
      dayNumber,
      mealsLogged: counts.mealsLogged,
      workoutsCompleted: counts.workoutsCompleted,
    });
    return { ...base, variant, dayNumber, outcome: sent.sent ? 'sent' : (sent.reason ?? 'not_sent') };
  }
}

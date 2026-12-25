/**
 * `workouts_trial_ended` push (docs/WORKOUTS_SPEC.md §10.6; WORKOUTS_PRO_GATE_CONTRACT §2):
 * ONE push the local day after a Pro trial or a video Pro pass ends, only when the user has a
 * saved plan. Title "Your plan is saved", body "Pick up {next_day_name} where you left off."
 * (no next day → "Pick up where you left off."), deep link `fitcircle://workouts`.
 *
 * - Env kill switch WORKOUTS_TRIAL_ENDED_PUSH_ENABLED (default OFF until the 1.2.0 release).
 * - Hourly cron; sends from 10:00 local on the day after the end (the orchestrator still applies
 *   the journey toggle, quiet hours, the daily cap, audience gating and Push Sent tracking; only
 *   devices that declared workouts@1 receive it).
 * - Once per ended episode: dedupe key `workouts_trial_ended:{ended_at}` (24 h window) plus a
 *   notification_log backstop on data.endedAt.
 * - Only while the `workouts_training` gate is live (an open gate = nothing was taken away).
 * - Paid subscriptions that lapse (`lapsed`) are not targeted.
 * - One post-trial push per person (docs/CONVERSION_SPRINT_SPEC.md §7.2): a TRIAL-ended episode is
 *   left to the `trial_comeback` push only when a comeback offer row exists for exactly that ended
 *   trial and that push can go out for it (ComebackPushService.coversTrialEnd: `trial_comeback_push`
 *   on, variant `saved_plan`, a device that declared conversion@1). Outcome `comeback_push`.
 *   Pass-ended episodes are never skipped, and an offer row of an earlier trial never silences a
 *   later episode. With the comeback push off, or for people whose devices are all on shipped apps,
 *   this push is unchanged.
 */
import { NotificationOrchestrator } from '@/lib/services/notification-orchestrator';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { addDays, localDateOf } from '@/lib/workouts/engine';
import { WORKOUTS_DEFAULT_TIMEZONE, WORKOUTS_TRIAL_ENDED_PUSH_ENV, type WorkoutsAccessState } from '@/lib/workouts/types';

import { WorkoutAccessService, type PlanSnapshot } from './access-service';
import { localParts } from './sessions-common';

export const TRIAL_ENDED_PUSH_TYPE = 'workouts_trial_ended' as const;
export const TRIAL_ENDED_DEEP_LINK = 'fitcircle://workouts';
/** First local hour the push may go out on the day after the end. */
export const TRIAL_ENDED_SEND_FROM_HOUR = 10;
/** Ends this far back are still candidates (covers the latest time zones + a missed cron run). */
export const TRIAL_ENDED_LOOKBACK_MS = 3 * 86_400_000;

export function trialEndedPushEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return ['1', 'true', 'on', 'yes'].includes((env[WORKOUTS_TRIAL_ENDED_PUSH_ENV] ?? '').trim().toLowerCase());
}

export type TrialEndedSkip = 'gate_open' | 'not_ended' | 'no_end' | 'no_plan' | 'too_early' | 'too_late' | 'already_sent';

export interface TrialEndedFacts {
  state: WorkoutsAccessState;
  endedAt: string | null;
  hasPlan: boolean;
  timezone: string;
  gateLive: boolean;
  alreadySent: boolean;
}

/** Pure: send now, or why not. */
export function trialEndedPushDecision(f: TrialEndedFacts, now: Date): { send: true } | { send: false; reason: TrialEndedSkip } {
  if (!f.gateLive) return { send: false, reason: 'gate_open' };
  if (f.state !== 'trial_ended' && f.state !== 'pass_ended') return { send: false, reason: 'not_ended' };
  if (!f.endedAt) return { send: false, reason: 'no_end' };
  if (!f.hasPlan) return { send: false, reason: 'no_plan' };
  if (f.alreadySent) return { send: false, reason: 'already_sent' };
  const tz = isValidTimezone(f.timezone) ? f.timezone : WORKOUTS_DEFAULT_TIMEZONE;
  const dayAfter = addDays(localDateOf(f.endedAt, tz), 1);
  const local = localParts(now, tz);
  if (local.date < dayAfter || (local.date === dayAfter && local.hour < TRIAL_ENDED_SEND_FROM_HOUR)) return { send: false, reason: 'too_early' };
  if (local.date > dayAfter) return { send: false, reason: 'too_late' };
  return { send: true };
}

/**
 * Is this ended trial the comeback push's to announce (§7.2)? Loaded only when a trial-ended push
 * is about to go out, so every other path of this service loads nothing new. A failure answers
 * false: the push then goes out as it always did.
 */
async function comebackPushCovers(userId: string, endedAt: string, now: Date): Promise<boolean> {
  try {
    const { ComebackPushService } = await import('@/lib/conversion/comeback-push-service');
    return await ComebackPushService.coversTrialEnd(userId, endedAt, { now });
  } catch (err) {
    console.warn('[workouts-trial-ended] comeback push check failed; sending as before:', (err as Error)?.message ?? err);
    return false;
  }
}

export interface TrialEndedRunResult {
  enabled: boolean;
  candidates: number;
  sent: number;
  outcomes: Record<string, number>;
}

export class WorkoutTrialEndedPushService {
  /** Users whose trial (profiles.trial_ends_at) or Pro pass (reward_claims) ended in the lookback window. */
  static async candidateIds(now: Date, userId?: string): Promise<string[]> {
    if (userId) return [userId];
    const sb = createAdminSupabase();
    const since = new Date(now.getTime() - TRIAL_ENDED_LOOKBACK_MS).toISOString();
    const until = now.toISOString();
    const [trials, passes] = await Promise.all([
      sb.from('profiles').select('id').gte('trial_ends_at', since).lte('trial_ends_at', until).limit(5000),
      sb
        .from('reward_claims')
        .select('user_id')
        .eq('offer', 'pro_pass')
        .eq('status', 'granted')
        .gte('reward->>expiresAt', since)
        .lte('reward->>expiresAt', until)
        .limit(5000),
    ]);
    if (trials.error) throw trials.error;
    if (passes.error) throw passes.error;
    const ids = new Set<string>();
    for (const r of (trials.data ?? []) as Array<{ id: string }>) ids.add(r.id);
    for (const r of (passes.data ?? []) as Array<{ user_id: string }>) ids.add(r.user_id);
    return [...ids];
  }

  /** notification_log backstop: was this end already announced (beyond the 24 h dedupe window)? */
  static async alreadySent(userId: string, endedAt: string): Promise<boolean> {
    const { data, error } = await createAdminSupabase()
      .from('notification_log')
      .select('id')
      .eq('user_id', userId)
      .eq('notification_type', TRIAL_ENDED_PUSH_TYPE)
      .eq('data->>endedAt', endedAt)
      .eq('suppressed', false)
      .limit(1);
    if (error) throw error;
    return (data ?? []).length > 0;
  }

  static async run(opts: { now?: Date; userId?: string; dryRun?: boolean } = {}): Promise<TrialEndedRunResult> {
    const now = opts.now ?? new Date();
    const outcomes: Record<string, number> = {};
    const bump = (k: string) => (outcomes[k] = (outcomes[k] ?? 0) + 1);
    if (!trialEndedPushEnabled()) return { enabled: false, candidates: 0, sent: 0, outcomes };
    const gateLive = await WorkoutAccessService.gateLive();
    if (!gateLive) return { enabled: true, candidates: 0, sent: 0, outcomes: { gate_open: 1 } };

    const ids = await this.candidateIds(now, opts.userId);
    let sent = 0;
    for (const id of ids) {
      try {
        const loaded = await WorkoutAccessService.load(id, { now });
        const profileTz = loaded.profile?.timezone;
        const tz = isValidTimezone(profileTz) ? profileTz : WORKOUTS_DEFAULT_TIMEZONE;
        const { state, endedAt } = loaded.result;
        // Cheap checks first; the plan + log reads only for a real candidate.
        const pre = trialEndedPushDecision({ state, endedAt, hasPlan: true, timezone: tz, gateLive, alreadySent: false }, now);
        if (!pre.send) {
          bump(pre.reason);
          continue;
        }
        const plan: PlanSnapshot = await WorkoutAccessService.planSnapshot(id, localParts(now, tz).date);
        const already = plan.has_plan ? await this.alreadySent(id, endedAt!) : false;
        const decision = trialEndedPushDecision({ state, endedAt, hasPlan: plan.has_plan, timezone: tz, gateLive, alreadySent: already }, now);
        if (!decision.send) {
          bump(decision.reason);
          continue;
        }
        // One post-trial push per person: this ended trial belongs to the `trial_comeback` push.
        // Only a trial that ended; an ended pass is always announced here.
        if (state === 'trial_ended' && (await comebackPushCovers(id, endedAt!, now))) {
          bump('comeback_push');
          continue;
        }
        if (opts.dryRun) {
          bump('dry_run');
          continue;
        }
        const res = await NotificationOrchestrator.send(id, TRIAL_ENDED_PUSH_TYPE, {
          dedupeKey: `${TRIAL_ENDED_PUSH_TYPE}:${endedAt}`,
          deepLink: TRIAL_ENDED_DEEP_LINK,
          endedAt: endedAt!,
          accessState: state,
          planName: plan.plan_name ?? '',
          nextDayName: plan.next_day_name ?? '',
        });
        if (res.sent) {
          sent++;
          bump('sent');
        } else bump(res.reason ?? 'not_sent');
      } catch (err) {
        console.warn('[workouts-trial-ended] user failed:', (err as Error)?.message ?? err);
        bump('error');
      }
    }
    return { enabled: true, candidates: ids.length, sent, outcomes };
  }
}

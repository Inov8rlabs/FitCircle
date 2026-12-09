/**
 * Training-day reminder + weekly recap pushes (docs/WORKOUTS_SPEC.md §3.14, §11.7).
 *
 * Reminder (`workout_reminder`, cron every 15 min): users with `reminders_enabled` whose
 * `preferred_time` falls in the current 15-minute local window, with an active plan, who have not
 * trained today, have no in-progress session, have not skipped today, and:
 *   fixed mode → today has a plan day;
 *   rotation → remaining = days_per_week − sessions this week > 0 and
 *              (remaining ≥ days left in the week incl. today, or no session yesterday).
 * Recap (`workout_recap`, weekly cron at Sunday 17:00–17:59 local): only when ≥ 1 session that week.
 *
 * Sends go through NotificationOrchestrator (category toggle, quiet hours, daily cap, dedupe,
 * audience gating, logging); both types only reach devices that declared `workouts@1`.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { NotificationOrchestrator } from '@/lib/services/notification-orchestrator';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { addDays, mondayOf } from '@/lib/workouts/engine';
import type { PlanDayRow, ScheduleMode, WorkoutPlanRow } from '@/lib/workouts/types';
import { WORKOUTS_DEFAULT_TIMEZONE } from '@/lib/workouts/types';

import { WorkoutFitzyService } from './fitzy-workout-service';
import { WorkoutRecapService } from './recap-service';
import { check, chunks, localParts, workoutsEnabled } from './sessions-common';
import { dayEstimateMinutes, dueDay, loadActivePlan, loadPlanTree } from './sessions-plan';

export const REMINDER_WINDOW_MINUTES = 15;

export type ReminderSkip =
  | 'outside_window'
  | 'no_plan'
  | 'skipped_today'
  | 'trained_today'
  | 'in_progress'
  | 'rest_day'
  | 'week_done'
  | 'not_urgent';

export interface ReminderFacts {
  localDate: string;
  isoWeekday: number;
  minutesNow: number;
  /** 'HH:MM' or 'HH:MM:SS' (Postgres TIME). */
  preferredTime: string;
  plan: Pick<WorkoutPlanRow, 'schedule_mode' | 'skipped_on'> | null;
  /** The day due today (rotation day / fixed weekday / swap), or null. */
  day: Pick<PlanDayRow, 'id' | 'name'> | null;
  scheduleMode: ScheduleMode;
  daysPerWeek: number | null;
  trainedToday: boolean;
  inProgress: boolean;
  sessionsThisWeek: number;
  trainedYesterday: boolean;
}

export function parseTimeMinutes(t: string): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(t ?? '');
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** In [preferred, preferred + 15 min) local time (wraps past midnight). */
export function inReminderWindow(minutesNow: number, preferredTime: string): boolean {
  const pref = parseTimeMinutes(preferredTime);
  if (pref === null) return false;
  const delta = (((minutesNow - pref) % 1440) + 1440) % 1440;
  return delta < REMINDER_WINDOW_MINUTES;
}

/** Pure §11.7 decision. */
export function decideWorkoutReminder(f: ReminderFacts): { send: true } | { send: false; skip: ReminderSkip } {
  if (!inReminderWindow(f.minutesNow, f.preferredTime)) return { send: false, skip: 'outside_window' };
  if (!f.plan) return { send: false, skip: 'no_plan' };
  if (f.plan.skipped_on === f.localDate) return { send: false, skip: 'skipped_today' };
  if (f.inProgress) return { send: false, skip: 'in_progress' };
  if (f.trainedToday) return { send: false, skip: 'trained_today' };
  if (!f.day) return { send: false, skip: 'rest_day' };
  if (f.scheduleMode === 'rotation') {
    const remaining = (f.daysPerWeek ?? 0) - f.sessionsThisWeek;
    if (remaining <= 0) return { send: false, skip: 'week_done' };
    const daysLeft = 8 - f.isoWeekday; // incl. today (Mon = 7 … Sun = 1)
    if (!(remaining >= daysLeft || !f.trainedYesterday)) return { send: false, skip: 'not_urgent' };
  }
  return { send: true };
}

export interface ReminderRunSummary {
  enabled: boolean;
  candidates: number;
  due: number;
  sent: number;
  skipped: Record<string, number>;
}

interface ProfileRow {
  user_id: string;
  preferred_time: string | null;
  timezone: string | null;
  days_per_week: number | null;
}

export class WorkoutReminderService {
  static async run(opts: { now?: Date; userId?: string } = {}, sb: SupabaseClient = createAdminSupabase()): Promise<ReminderRunSummary> {
    const now = opts.now ?? new Date();
    const summary: ReminderRunSummary = { enabled: workoutsEnabled(), candidates: 0, due: 0, sent: 0, skipped: {} };
    if (!summary.enabled) return summary;
    const bump = (k: string) => (summary.skipped[k] = (summary.skipped[k] ?? 0) + 1);

    let q = sb.from('training_profiles').select('user_id, preferred_time, timezone, days_per_week').eq('reminders_enabled', true).not('preferred_time', 'is', null);
    if (opts.userId) q = q.eq('user_id', opts.userId);
    const profiles = (check(await q.limit(50_000), 'reminders.profiles') as ProfileRow[] | null) ?? [];
    summary.candidates = profiles.length;
    if (profiles.length === 0) return summary;

    const zones = await this.fallbackZones(sb, profiles.filter((p) => !isValidTimezone(p.timezone)).map((p) => p.user_id));
    const due: Array<ProfileRow & { tz: string; local: ReturnType<typeof localParts> }> = [];
    for (const p of profiles) {
      const tz = isValidTimezone(p.timezone) ? p.timezone : zones.get(p.user_id) ?? WORKOUTS_DEFAULT_TIMEZONE;
      const local = localParts(now, tz);
      if (!p.preferred_time || !inReminderWindow(local.minutes, p.preferred_time)) continue;
      due.push({ ...p, tz, local });
    }
    summary.due = due.length;

    for (const u of due) {
      try {
        const plan = await loadActivePlan(sb, u.user_id);
        const tree = plan ? await loadPlanTree(sb, plan) : null;
        const day = tree ? dueDay(tree, u.local.date, u.local.isoWeekday) : null;
        const facts = await this.activityFacts(sb, u.user_id, u.local.date);
        const decision = decideWorkoutReminder({
          localDate: u.local.date,
          isoWeekday: u.local.isoWeekday,
          minutesNow: u.local.minutes,
          preferredTime: u.preferred_time!,
          plan,
          day,
          scheduleMode: plan?.schedule_mode ?? 'rotation',
          daysPerWeek: u.days_per_week ?? tree?.days.length ?? null,
          ...facts,
        });
        if (!decision.send) {
          bump(decision.skip);
          continue;
        }
        const minutes = tree && day ? dayEstimateMinutes(tree.exercisesByDay.get(day.id) ?? []) : null;
        const res = await NotificationOrchestrator.send(u.user_id, 'workout_reminder', {
          dayName: day!.name,
          minutes: minutes ?? undefined,
          planDayId: day!.id,
          localDate: u.local.date,
          deepLink: 'workouts/today',
          dedupeKey: `workout_reminder:${u.local.date}`,
        });
        if (res.sent) summary.sent += 1;
        else bump(res.reason ?? 'not_sent');
      } catch (err) {
        console.error('[WorkoutReminderService] failed for', u.user_id, (err as Error)?.message ?? err);
        bump('error');
      }
    }
    if (summary.sent || Object.keys(summary.skipped).length) console.log('[WorkoutReminderService] run', JSON.stringify(summary));
    return summary;
  }

  /**
   * Weekly cron (§3.14): users whose local time is Sunday 17:00–17:59 → build + cache the recap and
   * send `workout_recap` when ≥ 1 session that week. Idempotent per (user, week) via the dedupe key.
   * Pro: weekly proposals (§6.11) before the recap and the recap Fitzy note (§8.7) after it.
   */
  static async weekly(opts: { now?: Date; userId?: string } = {}, sb: SupabaseClient = createAdminSupabase()): Promise<ReminderRunSummary> {
    const now = opts.now ?? new Date();
    const summary: ReminderRunSummary = { enabled: workoutsEnabled(), candidates: 0, due: 0, sent: 0, skipped: {} };
    if (!summary.enabled) return summary;
    const bump = (k: string) => (summary.skipped[k] = (summary.skipped[k] ?? 0) + 1);

    let q = sb.from('training_profiles').select('user_id, preferred_time, timezone, days_per_week').not('completed_at', 'is', null);
    if (opts.userId) q = q.eq('user_id', opts.userId);
    const profiles = (check(await q.limit(50_000), 'weekly.profiles') as ProfileRow[] | null) ?? [];
    summary.candidates = profiles.length;
    const zones = await this.fallbackZones(sb, profiles.filter((p) => !isValidTimezone(p.timezone)).map((p) => p.user_id));
    for (const p of profiles) {
      const tz = isValidTimezone(p.timezone) ? p.timezone : zones.get(p.user_id) ?? WORKOUTS_DEFAULT_TIMEZONE;
      const local = localParts(now, tz);
      if (!opts.userId && !(local.isoWeekday === 7 && local.hour === 17)) continue;
      summary.due += 1;
      try {
        const week = mondayOf(local.date);
        // Pro (§6.11): deterministic weekly proposals first, so the recap lists them.
        await WorkoutFitzyService.weeklyProposals(p.user_id, week, tz, now).catch((err) =>
          console.error('[WorkoutReminderService.weekly] proposals failed for', p.user_id, (err as Error)?.message ?? err)
        );
        const recap = await WorkoutRecapService.weekly(p.user_id, week, tz, { now }, sb);
        // Pro (§8.7): the recap Fitzy note (template when AI is off / no consent / invalid output).
        if (!recap.locked.fitzy_note && recap.sessions_done > 0) {
          await WorkoutFitzyService.recapNote(p.user_id, recap, { now }).catch((err) =>
            console.error('[WorkoutReminderService.weekly] recap note failed for', p.user_id, (err as Error)?.message ?? err)
          );
        }
        if (recap.sessions_done < 1) {
          bump('no_sessions');
          continue;
        }
        const res = await NotificationOrchestrator.send(p.user_id, 'workout_recap', {
          done: recap.sessions_done,
          planned: recap.sessions_planned ?? undefined,
          week,
          deepLink: `workouts/recap?week=${week}`,
          dedupeKey: `workout_recap:${week}`,
        });
        if (res.sent) summary.sent += 1;
        else bump(res.reason ?? 'not_sent');
      } catch (err) {
        console.error('[WorkoutReminderService.weekly] failed for', p.user_id, (err as Error)?.message ?? err);
        bump('error');
      }
    }
    return summary;
  }

  /** Trained today / yesterday, sessions this week, in-progress session. */
  static async activityFacts(
    sb: SupabaseClient,
    userId: string,
    today: string
  ): Promise<Pick<ReminderFacts, 'trainedToday' | 'trainedYesterday' | 'sessionsThisWeek' | 'inProgress'>> {
    const monday = mondayOf(today);
    const from = monday < addDays(today, -1) ? monday : addDays(today, -1);
    const res = await sb
      .from('exercise_logs')
      .select('id, exercise_date, has_exercise_log, status, is_deleted')
      .eq('user_id', userId)
      .eq('is_deleted', false)
      .in('status', ['completed', 'in_progress'])
      .gte('exercise_date', from)
      .lte('exercise_date', today);
    const rows = (check(res, 'reminders.logs') as Array<{ exercise_date: string; has_exercise_log: boolean | null; status: string }> | null) ?? [];
    const done = rows.filter((r) => r.status === 'completed');
    return {
      trainedToday: done.some((r) => r.exercise_date === today),
      trainedYesterday: done.some((r) => r.exercise_date === addDays(today, -1)),
      sessionsThisWeek: done.filter((r) => r.has_exercise_log && r.exercise_date >= monday).length,
      inProgress: rows.some((r) => r.status === 'in_progress'),
    };
  }

  /** profiles.timezone for users whose training profile has no zone. */
  private static async fallbackZones(sb: SupabaseClient, userIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const part of chunks(userIds)) {
      const res = await sb.from('profiles').select('id, timezone').in('id', part);
      for (const r of ((res.data ?? []) as { id: string; timezone: string | null }[])) if (isValidTimezone(r.timezone)) out.set(r.id, r.timezone);
    }
    return out;
  }
}

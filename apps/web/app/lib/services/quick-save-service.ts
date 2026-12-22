/**
 * QuickSaveService — Wave 0 Pillar 3 (docs/WAVE0_Q5_SPRINT_SPEC.md §5).
 *
 * Powers the "5-Minute Save" Anti-Quitter Home Feed card (`quick_save@1`) and
 * `POST /api/mobile/quick-save/complete`, claiming today's streak cleanly for
 * express movement saves and keeping everything 100% Free.
 */
import { z } from 'zod';

import { localDateIn } from '../onboarding/blueprint';
import { buildQuickSaveCard } from '../quick-save/rules';
import {
  QUICK_SAVE_ACTION_KINDS,
  QUICK_SAVE_SOURCES,
  type QuickSaveActionKind,
  type QuickSaveCardProps,
  type QuickSaveCompleteResult,
  type QuickSaveSource,
} from '../quick-save/types';
import { type RemoteConfigContext } from '../remote-config';
import { addDays, isValidTimezone } from '../streaks/streak-calculator';
import { createAdminSupabase } from '../supabase-admin';
import { Wave0Flags } from '../wave0/flags';
import { completedOnly, withWorkoutSessionColumns } from '../workouts/session-columns';

import { CommitmentService } from './commitment-service';
import { StreakClaimingService } from './streak-claiming-service';

export const quickSaveCompleteSchema = z
  .object({
    actionKind: z.enum(QUICK_SAVE_ACTION_KINDS),
    source: z.enum(QUICK_SAVE_SOURCES).optional(),
  })
  .strip();

const isMissingTable = (e: { code?: string } | null | undefined) =>
  !!e && ['42P01', 'PGRST205', 'PGRST204', '42703'].includes(e.code ?? '');

export class QuickSaveService {
  /** Home Feed loader for quick_save@1. Returns null when user is not in a slip-risk window. */
  static async feedCard(
    profile: Record<string, any> & { id: string },
    info: {
      platform: 'ios' | 'android' | 'web' | null;
      appVersion: string | null;
      timezone: string;
      localDate: string;
      localHour: number;
      checkedInToday: boolean | null;
    },
    now: Date = new Date()
  ): Promise<QuickSaveCardProps | null> {
    if (info.checkedInToday === true) return null;

    const rcCtx: RemoteConfigContext = {
      userId: profile.id,
      platform: info.platform,
      appVersion: info.appVersion,
      country: null,
    };
    const flags = await Wave0Flags.resolve(rcCtx);
    const enabled = flags.quickSave;
    if (!enabled) return null;

    const db = createAdminSupabase();
    const yesterday = addDays(info.localDate, -1);
    const todayStartIso = new Date(now.getTime() - 24 * 3600_000).toISOString();

    const [
      { data: recentClaims },
      { data: savedRows, error: savedErr },
      { data: dismissedRows },
      { data: streakRow },
      commitment,
    ] = await Promise.all([
      db
        .from('streak_claims')
        .select('claim_date')
        .eq('user_id', profile.id)
        .order('claim_date', { ascending: false })
        .limit(5),
      db
        .from('quick_save_logs')
        .select('id')
        .eq('user_id', profile.id)
        .eq('local_date', info.localDate)
        .limit(1),
      db
        .from('home_feed_events')
        .select('id')
        .eq('user_id', profile.id)
        .eq('card_type', 'quick_save')
        .eq('event', 'dismiss')
        .gte('created_at', todayStartIso)
        .limit(1),
      db
        .from('engagement_streaks')
        .select('current_streak')
        .eq('user_id', profile.id)
        .maybeSingle(),
      CommitmentService.getActive(profile.id, info.timezone, now),
    ]);

    // getActive returns the row until its stored status changes; past the end date it is hydrated
    // as 'completed' with dayNumber clamped to the last day, so only a live commitment counts here.
    const activeCommitment = commitment?.status === 'active' ? commitment : null;
    const dates = new Set((recentClaims ?? []).map((r: any) => String(r.claim_date).slice(0, 10)));
    const checkedInToday = dates.has(info.localDate);
    const hasPriorActivity = dates.size > 0;
    const missedYesterday = !dates.has(yesterday);
    const alreadySavedToday = !savedErr && (savedRows ?? []).length > 0;
    const dismissedToday = (dismissedRows ?? []).length > 0;
    const currentStreak = Number(streakRow?.current_streak) || 0;

    return buildQuickSaveCard({
      enabled,
      checkedInToday,
      alreadySavedToday,
      dismissedToday,
      missedYesterday,
      hasPriorActivity,
      localHour: info.localHour,
      currentStreak,
      commitmentDay: activeCommitment?.dayNumber ?? null,
      commitmentTotalDays: activeCommitment?.durationDays ?? null,
    });
  }

  /** Complete a 5-Minute Save micro-action (idempotent per day & kind). */
  static async complete(
    userId: string,
    opts: {
      actionKind: QuickSaveActionKind;
      source?: QuickSaveSource;
      timezone?: string | null;
      inAppCelebration?: boolean;
      now?: Date;
    }
  ): Promise<QuickSaveCompleteResult> {
    const now = opts.now ?? new Date();
    const tz = isValidTimezone(opts.timezone) ? opts.timezone : 'America/New_York';
    const localDate = localDateIn(tz, now);
    const source: QuickSaveSource = opts.source ?? 'home_feed';
    const db = createAdminSupabase();

    let streakClaimed = false;
    let currentStreak = 0;

    // For express_move / walk_10, log a lightweight 5-minute manual exercise entry and claim today's streak.
    if (opts.actionKind === 'express_move' || opts.actionKind === 'walk_10') {
      const duration = opts.actionKind === 'walk_10' ? 10 : 5;
      const exerciseType = opts.actionKind === 'walk_10' ? 'Walking' : '5-Min Express Reset';
      const category = opts.actionKind === 'walk_10' ? 'cardio' : 'strength';

      // Completed rows only: never attach today's save to a live or abandoned session (§3.12.1).
      const { data: existingLog } = await withWorkoutSessionColumns((has) =>
        completedOnly(
          db
            .from('exercise_logs')
            .select('id')
            .eq('user_id', userId)
            .eq('exercise_date', localDate)
            .eq('exercise_type', exerciseType),
          has
        ).limit(1)
      );

      let exerciseId: string | undefined = existingLog?.[0]?.id;
      if (!exerciseId) {
        const { data: inserted } = await db
          .from('exercise_logs')
          .insert({
            user_id: userId,
            exercise_type: exerciseType,
            category,
            duration_minutes: duration,
            exercise_date: localDate,
            source: 'manual',
            notes: 'Completed via 5-Minute Save',
          })
          .select('id')
          .maybeSingle();
        exerciseId = inserted?.id ? String(inserted.id) : undefined;
      }

      try {
        const claim = await StreakClaimingService.claimStreak(userId, localDate, tz, 'manual_entry', {
          source: 'exercise_log',
          referenceId: exerciseId,
          inAppCelebration: opts.inAppCelebration === true,
        });
        streakClaimed = true;
        currentStreak = claim.streakCount ?? 1;
      } catch {
        // Already claimed today — still treat the save as completed cleanly.
        const { data: st } = await db
          .from('engagement_streaks')
          .select('current_streak')
          .eq('user_id', userId)
          .maybeSingle();
        currentStreak = Number(st?.current_streak) || 0;
      }
    } else {
      const { data: st } = await db
        .from('engagement_streaks')
        .select('current_streak')
        .eq('user_id', userId)
        .maybeSingle();
      currentStreak = Number(st?.current_streak) || 0;
    }

    // Record idempotently in quick_save_logs (fail-soft before migration 150)
    const { error: logErr } = await db.from('quick_save_logs').upsert(
      {
        user_id: userId,
        local_date: localDate,
        action_kind: opts.actionKind,
        source,
        streak_claimed: streakClaimed,
      },
      { onConflict: 'user_id,local_date,action_kind' }
    );
    if (logErr && !isMissingTable(logErr)) {
      console.warn('[QuickSaveService.complete] quick_save_logs upsert failed:', logErr.message);
    }

    const commitment = await CommitmentService.getActive(userId, tz, now);

    return {
      saved: true,
      actionKind: opts.actionKind,
      streakClaimed,
      currentStreak,
      commitmentDay: commitment?.status === 'active' ? commitment.dayNumber : null,
    };
  }
}

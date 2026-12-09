/**
 * Share a finished session to circles (docs/WORKOUTS_SPEC.md §3.7 share, §11.2 F5a).
 *
 * Per circle where the caller is an active member:
 * - the session's own `workout_done` post (system_event_ref = log id, single actor) gains
 *   `render_hint: "workout_card"` + `workout: WorkoutCardPayload` in place (realtime UPDATE);
 * - otherwise (capped / bundled / older session) a member-content `workout_done` post is inserted,
 *   bypassing the routine caps like meal posts, with a chat push per the meal-post rules.
 * Sets and weights stay private unless `includeSets` (off by default). Old clients fall back to the
 * text body for the unknown render hint.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { ChatNotificationService, type SystemPushIntent } from '@/lib/services/chat-notification-service';
import { CircleChatService } from '@/lib/services/circle-chat-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import type { RenderHint } from '@/lib/types/circle-chat';
import type { SessionShareInput } from '@/lib/workouts/schemas';
import { PR_DISPLAY_PRIORITY, WORKOUT_CARD_RENDER_HINT, type PrKind, type Session, type SessionShareResponse, type SessionSummary, type WorkoutCardPayload } from '@/lib/workouts/types';

import { WorkoutHttpError, check } from './sessions-common';
import { WorkoutSessionService } from './sessions-service';
import { findLogByClientId, isWorkingSet } from './sessions-store';

/** Pushes only for a session that ended recently (same window as meal posts). */
const RECENT_SHARE_PUSH_MS = 2 * 3_600_000;
const MAX_CARD_MUSCLES = 6;

/** The card payload (pure). Working sets only; sets/weights only with `includeSets`. */
export function buildWorkoutCard(session: Session, summary: SessionSummary, includeSets: boolean): WorkoutCardPayload {
  const badges = new Map<string, { exercise_name: string; kind: PrKind }>();
  for (const kind of PR_DISPLAY_PRIORITY) {
    for (const pr of summary.prs) {
      if (pr.kind === kind && !badges.has(pr.exercise.id)) badges.set(pr.exercise.id, { exercise_name: pr.exercise.name, kind });
    }
  }
  const exercises = includeSets
    ? session.exercises
        .map((e) => ({
          name: e.exercise.name,
          sets: e.sets.filter((s) => isWorkingSet(s)).map((s) => ({ reps: s.reps, weight_kg: s.weight_kg })),
        }))
        .filter((e) => e.sets.length > 0)
    : null;
  return {
    exercise_log_id: summary.exercise_log_id,
    title: summary.day_name ?? 'Workout',
    duration_minutes: summary.duration_minutes,
    exercise_count: summary.exercises_completed,
    set_count: summary.working_sets,
    pr_badges: [...badges.values()],
    muscles: summary.muscles.slice(0, MAX_CARD_MUSCLES).map((m) => m.muscle),
    sets_visible: includeSets,
    exercises,
  };
}

export function shareBody(actorName: string, dayName: string | null): string {
  return dayName ? `${actorName} finished ${dayName}` : `${actorName} finished a workout`;
}

export class WorkoutShareService {
  static async share(
    userId: string,
    clientSessionId: string,
    input: SessionShareInput,
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<SessionShareResponse> {
    const log = await findLogByClientId(sb, userId, clientSessionId);
    if (!log || log.is_deleted) throw new WorkoutHttpError(404, 'SESSION_NOT_FOUND', 'Session not found');
    if (log.status !== 'completed') throw new WorkoutHttpError(400, 'VALIDATION_ERROR', 'Finish the workout before sharing it', { status: log.status });
    const { session, summary } = await WorkoutSessionService.detail(userId, log.id, sb);
    if (!summary) throw new WorkoutHttpError(400, 'VALIDATION_ERROR', 'Nothing to share', {});
    const card = buildWorkoutCard(session, summary, input.includeSets);

    const memberships = (check(
      await sb.from('fitcircle_members').select('fitcircle_id').eq('user_id', userId).eq('status', 'active').in('fitcircle_id', input.circleIds),
      'share.members'
    ) as { fitcircle_id: string }[] | null) ?? [];
    const active = new Set(memberships.map((m) => m.fitcircle_id));
    const actorName = await this.actorName(sb, userId);
    const body = shareBody(actorName, summary.day_name);

    const shared: SessionShareResponse['shared'] = [];
    const skipped: SessionShareResponse['skipped'] = [];
    const intents: SystemPushIntent[] = [];
    for (const circleId of input.circleIds) {
      if (!active.has(circleId)) {
        skipped.push({ circle_id: circleId, reason: 'not_member' });
        continue;
      }
      try {
        const existing = await this.ownWorkoutPost(sb, circleId, log.id, userId);
        if (existing) {
          check(
            await sb
              .from('circle_messages')
              .update({
                system_payload: { ...(existing.system_payload ?? {}), render_hint: WORKOUT_CARD_RENDER_HINT, workout: card },
                updated_at: new Date().toISOString(),
              })
              .eq('id', existing.id),
            'share.update'
          );
          shared.push({ circle_id: circleId, message_id: existing.id });
          continue;
        }
        const post = await CircleChatService.emitSystemPost({
          fitcircleId: circleId,
          eventType: 'workout_done',
          priority: 'p1',
          renderHint: WORKOUT_CARD_RENDER_HINT as RenderHint,
          body,
          refId: log.id,
          actorUserIds: [userId],
          systemPayload: { workout: card },
        });
        shared.push({ circle_id: circleId, message_id: post.id });
        intents.push({
          kind: 'member_post',
          eventKey: `workout_shared:${userId}:${log.id}`,
          circleId,
          circleName: await this.circleName(sb, circleId),
          body: body.replace(`${actorName} `, ''),
          eventType: 'workout_done',
          actorUserIds: [userId],
          actorName,
          senderUserId: userId,
          messageId: post.id,
        });
      } catch (err) {
        console.error('[WorkoutShareService.share] circle', circleId, (err as Error)?.message ?? err);
        skipped.push({ circle_id: circleId, reason: 'error' });
      }
    }
    const endedMs = Date.parse(log.ended_at ?? '');
    if (intents.length > 0 && Number.isFinite(endedMs) && Date.now() - endedMs <= RECENT_SHARE_PUSH_MS) {
      void ChatNotificationService.notifySystemEvent(intents).catch(() => {});
    }
    return { shared, skipped };
  }

  /** The session's own (non-bundled, single-actor) workout_done post in a circle. */
  private static async ownWorkoutPost(
    sb: SupabaseClient,
    circleId: string,
    logId: string,
    userId: string
  ): Promise<{ id: string; system_payload: Record<string, unknown> | null } | null> {
    const rows = (check(
      await sb
        .from('circle_messages')
        .select('id, system_payload')
        .eq('fitcircle_id', circleId)
        .eq('system_event_type', 'workout_done')
        .eq('system_event_ref', logId)
        .is('deleted_at', null),
      'share.posts'
    ) as { id: string; system_payload: Record<string, unknown> | null }[] | null) ?? [];
    return (
      rows.find((r) => {
        const p = r.system_payload ?? {};
        const actors = Array.isArray(p.actors) ? (p.actors as { id?: string }[]) : [];
        const bundled = Array.isArray(p.bundle_of_ref_ids) && (p.bundle_of_ref_ids as unknown[]).length > 1;
        return !bundled && actors.every((a) => a.id === userId);
      }) ?? null
    );
  }

  private static async actorName(sb: SupabaseClient, userId: string): Promise<string> {
    const { data } = await sb.from('profiles').select('display_name').eq('id', userId).maybeSingle();
    return ((data as { display_name?: string | null } | null)?.display_name ?? '').trim() || 'Someone';
  }

  private static async circleName(sb: SupabaseClient, circleId: string): Promise<string> {
    const { data } = await sb.from('fitcircles').select('name').eq('id', circleId).maybeSingle();
    return (data as { name?: string | null } | null)?.name ?? 'your circle';
  }
}

/**
 * Circle rounds (docs/CIRCLE_ROUNDS_SPEC.md): start the next round of a finished
 * circle with the same members, sit a round out / rejoin, and the round fields of
 * circle payloads.
 */
import { circleViewFor, localTodayIn, startedAnywhere, addDays } from '@/lib/circles/circle-days';
import {
  currentRoundOf,
  isOptedOut,
  nextRoundDefaults,
  pastRoundsOf,
  resolveRoundInput,
  roundParticipants,
  roundViews,
  stepsTemplateId,
  winnerNamesOf,
  type NextRoundView,
  type PastRoundMeta,
  type RoundInput,
  type RoundView,
} from '@/lib/circles/circle-rounds';
import { isSnapshot } from '@/lib/circles/circle-wrapup';
import { localMidnight } from '@/lib/circles/challenge-steps';
import { challengeDailyStepGoal } from '@/lib/circles/steps-leaderboard';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { NotificationOrchestrator } from './notification-orchestrator';

type Row = Record<string, any>;
type CircleRow = Row & { id: string; start_date: string; end_date: string };
const lower = (s: string | null | undefined) => (s ?? '').toLowerCase();

export class RoundError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface CircleRoundFields {
  round: RoundView;
  past_rounds: ReturnType<typeof roundViews>['past_rounds'];
  next_round: NextRoundView | null;
  can_start_round: boolean;
}

export class CircleRoundService {
  /** Round fields for a circle payload, for `viewerId` on their local day. */
  static async fieldsFor(circle: CircleRow, viewerId: string | null, timezone: string | null | undefined, memberIds?: string[]): Promise<CircleRoundFields> {
    const members = memberIds ?? (await this.activeMemberIds(circle.id));
    const { round, past_rounds } = roundViews(circle, members, viewerId);
    if (round.daily_goal_steps === null) round.daily_goal_steps = await this.dailyGoalOf(circle);
    const view = circleViewFor(circle.start_date, circle.end_date, timezone ?? circle.timezone);
    const completed = circle.status !== 'cancelled' && view.status === 'completed';
    const isMember = !!viewerId && members.some((m) => lower(m) === lower(viewerId));
    return {
      round,
      past_rounds,
      next_round: completed ? nextRoundDefaults(circle, view.today, members.length, round.daily_goal_steps) : null,
      can_start_round: completed && isMember,
    };
  }

  /** Start the next round (any active member, once the circle is over for them). */
  static async startRound(circleId: string, userId: string, input: RoundInput, timezone: string | null): Promise<void> {
    const db = createAdminSupabase();
    const { data: circle } = await db.from('fitcircles').select('*').eq('id', circleId).maybeSingle();
    if (!circle) throw new RoundError(404, 'CIRCLE_NOT_FOUND', 'Circle not found');
    const members = await this.activeMemberIds(circleId);
    if (!members.some((m) => lower(m) === lower(userId))) throw new RoundError(403, 'FORBIDDEN', 'You must be a member of this circle');
    if (circle.status === 'cancelled') throw new RoundError(409, 'CIRCLE_CANCELLED', 'This circle was cancelled');

    const tz = timezone ?? (await this.profileTimezone(userId)) ?? circle.timezone;
    const view = circleViewFor(circle.start_date, circle.end_date, tz);
    if (view.status !== 'completed') throw new RoundError(409, 'ROUND_IN_PROGRESS', 'This round is still going. Start the next one after it ends.');

    const isSteps = await this.isStepsCircle(circle);
    const dailyGoal = await this.dailyGoalOf(circle);
    const defaults = nextRoundDefaults(circle, view.today, members.length, isSteps ? dailyGoal ?? 8000 : null);
    const resolved = resolveRoundInput(input, defaults, isSteps);
    if (!resolved.ok) throw new RoundError(400, 'VALIDATION_ERROR', resolved.message);

    // Archive the finished round with its final standings (frozen now if the hourly job hasn't yet).
    const current = currentRoundOf(circle.metadata);
    let snapshot = isSnapshot(circle.metadata?.wrapup) ? circle.metadata.wrapup : null;
    if (!snapshot) {
      try {
        const { CircleWrapupService } = await import('./circle-wrapup-service');
        snapshot = await CircleWrapupService.computeSnapshot(circle, new Date());
      } catch (err: any) {
        console.warn('[CircleRoundService] archive snapshot failed:', circleId, err?.message);
      }
    }
    const archived: PastRoundMeta = {
      number: current.number,
      name: current.name,
      first_day: view.first_day,
      last_day: view.last_day,
      total_days: view.total_days,
      winner_names: winnerNamesOf(snapshot),
      wrapup: snapshot ? { ...snapshot, round: { number: current.number, name: current.name } } as any : null,
    };

    const next = defaults.number;
    const { wrapup: _done, lobby: _lobby, ...rest } = circle.metadata ?? {};
    const metadata = {
      ...rest,
      round: {
        number: next,
        name: resolved.name,
        started_by: userId,
        started_at: new Date().toISOString(),
        challenge_id: null as string | null,
        daily_goal_steps: resolved.daily_goal_steps,
        opted_out: [] as string[],
      },
      rounds: [archived, ...pastRoundsOf(circle.metadata).filter((r) => r.number !== current.number)],
    };

    // Compare-and-set on end_date: two members tapping at once start one round.
    const { data: updated, error } = await db
      .from('fitcircles')
      .update({
        start_date: resolved.first_day,
        end_date: resolved.last_day,
        status: startedAnywhere(resolved.first_day) ? 'active' : 'upcoming',
        metadata,
        updated_at: new Date().toISOString(),
      })
      .eq('id', circleId)
      .eq('end_date', circle.end_date)
      .select('id');
    if (error) throw error;
    if (!updated?.length) throw new RoundError(409, 'ROUND_IN_PROGRESS', 'Someone just started the next round.');

    // Everyone sees the new round's celebration later, not the old one.
    await this.clearWrapupSeen(circleId);

    // Steps circles: the round's challenge with every member in (daily goal for the board).
    if (resolved.daily_goal_steps) {
      try {
        const challengeId = await this.createStepsChallenge(circle, userId, members, resolved.first_day, resolved.last_day, resolved.daily_goal_steps, tz);
        const { data: fresh } = await db.from('fitcircles').select('metadata').eq('id', circleId).maybeSingle();
        await db.from('fitcircles').update({ metadata: { ...(fresh?.metadata ?? metadata), round: { ...(fresh?.metadata?.round ?? metadata.round), challenge_id: challengeId } } }).eq('id', circleId);
      } catch (err: any) {
        console.error('[CircleRoundService] round challenge failed:', circleId, err?.message);
      }
    }

    // Everyone else: "{circle} is back on".
    const { data: starter } = await db.from('profiles').select('display_name').eq('id', userId).maybeSingle();
    const starterName = (starter?.display_name ?? '').trim().split(/\s+/)[0] || 'Someone';
    for (const memberId of members.filter((m) => lower(m) !== lower(userId))) {
      const memberToday = localTodayIn(await this.profileTimezone(memberId), new Date());
      NotificationOrchestrator.send(memberId, 'circle_round_started', {
        circleId,
        circleName: circle.name,
        roundName: resolved.name,
        starterName,
        startsPhrase: startsPhrase(resolved.first_day, memberToday),
        dedupeKey: `circle_round_started:${circleId}:${next}`,
      }).catch((err: any) => console.error('[CircleRoundService] push failed:', memberId, err?.message));
    }
  }

  /** Sit the current round out (true) or rejoin it (false). */
  static async setOptOut(circleId: string, userId: string, optOut: boolean): Promise<RoundView> {
    const db = createAdminSupabase();
    const { data: circle } = await db.from('fitcircles').select('id, start_date, end_date, timezone, type, metadata').eq('id', circleId).maybeSingle();
    if (!circle) throw new RoundError(404, 'CIRCLE_NOT_FOUND', 'Circle not found');
    const members = await this.activeMemberIds(circleId);
    if (!members.some((m) => lower(m) === lower(userId))) throw new RoundError(403, 'FORBIDDEN', 'You must be a member of this circle');

    const cur = currentRoundOf(circle.metadata);
    if (isOptedOut(circle.metadata, userId) !== optOut) {
      const optedOut = optOut ? [...cur.opted_out!, userId] : cur.opted_out!.filter((id) => lower(id) !== lower(userId));
      const round = { ...(circle.metadata?.round ?? { number: cur.number, name: cur.name }), opted_out: optedOut };
      const { error } = await db.from('fitcircles').update({ metadata: { ...(circle.metadata ?? {}), round } }).eq('id', circleId);
      if (error) throw error;
      circle.metadata = { ...(circle.metadata ?? {}), round };

      // Keep the round's challenge in step (best effort).
      if (cur.challenge_id) {
        const { error: pErr } = await db
          .from('challenge_participants')
          .upsert(
            { challenge_id: cur.challenge_id, user_id: userId, fitcircle_id: circleId, status: optOut ? 'withdrawn' : 'active', updated_at: new Date().toISOString() },
            { onConflict: 'challenge_id,user_id' }
          );
        if (pErr) console.warn('[CircleRoundService] challenge participant sync failed:', pErr.message);
        else await this.refreshParticipantCount(cur.challenge_id);
      }
    }
    return (await this.fieldsFor(circle, userId, null, members)).round;
  }

  // ------------------------------------------------------------------ helpers

  static async activeMemberIds(circleId: string): Promise<string[]> {
    const db = createAdminSupabase();
    const { data, error } = await db.from('fitcircle_members').select('user_id').eq('fitcircle_id', circleId).eq('status', 'active');
    if (error) throw error;
    return (data ?? []).map((m) => m.user_id as string);
  }

  private static async profileTimezone(userId: string): Promise<string | null> {
    const db = createAdminSupabase();
    const { data } = await db.from('profiles').select('timezone').eq('id', userId).maybeSingle();
    return data?.timezone && data.timezone !== 'UTC' ? data.timezone : null;
  }

  private static async stepsChallenges(circleId: string): Promise<Row[]> {
    const db = createAdminSupabase();
    const { data } = await db.from('challenges').select('id, template_id, unit, status, starts_at').eq('fitcircle_id', circleId);
    return (data ?? []).filter((c) => (c.unit ?? '').trim().toLowerCase() === 'steps' && c.status !== 'cancelled');
  }

  private static async isStepsCircle(circle: Row): Promise<boolean> {
    return circle.type === 'step_count' || (await this.stepsChallenges(circle.id)).length > 0;
  }

  /** The daily step goal of the circle's latest steps challenge (current round's when set). */
  private static async dailyGoalOf(circle: Row): Promise<number | null> {
    const fromRound = currentRoundOf(circle.metadata).daily_goal_steps;
    if (fromRound) return fromRound;
    const list = await this.stepsChallenges(circle.id);
    list.sort((a, b) => String(b.starts_at ?? '').localeCompare(String(a.starts_at ?? '')));
    for (const c of list) {
      const g = challengeDailyStepGoal(c);
      if (g) return g;
    }
    return null;
  }

  private static async createStepsChallenge(
    circle: Row,
    creatorId: string,
    members: string[],
    firstDay: string,
    lastDay: string,
    goal: number,
    timezone: string | null
  ): Promise<string> {
    const db = createAdminSupabase();
    const tz = timezone ?? 'UTC';
    const days = Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / 86_400_000) + 1;
    const startsAt = localMidnight(firstDay, tz).toISOString();
    const endsAt = localMidnight(addDays(lastDay, 1), tz).toISOString(); // exclusive
    const { data: challenge, error } = await db
      .from('challenges')
      .insert({
        fitcircle_id: circle.id,
        creator_id: creatorId,
        template_id: stepsTemplateId(goal),
        name: `${goal.toLocaleString('en-US')} Steps Daily`,
        description: `${goal.toLocaleString('en-US')} steps a day for ${days} days.`,
        category: 'cardio',
        goal_amount: goal * days,
        unit: 'steps',
        logging_prompt: 'How many steps today?',
        is_open: true,
        status: new Date(startsAt) <= new Date() ? 'active' : 'scheduled',
        starts_at: startsAt,
        ends_at: endsAt,
        participant_count: members.length,
      })
      .select('id')
      .single();
    if (error) throw error;
    const rows = members.map((id) => ({
      challenge_id: challenge.id,
      user_id: id,
      fitcircle_id: circle.id,
      invited_by: creatorId,
      status: 'active',
    }));
    const { error: pErr } = await db.from('challenge_participants').upsert(rows, { onConflict: 'challenge_id,user_id', ignoreDuplicates: true });
    if (pErr) throw pErr;

    // "New challenge just dropped" in chat (same hook as a member-created challenge).
    const { ChatActivityHooks } = await import('./chat-activity-hooks');
    await ChatActivityHooks.onNewChallenge(circle.id, challenge.id, `${goal.toLocaleString('en-US')} Steps Daily`).catch(() => {});
    return challenge.id as string;
  }

  private static async refreshParticipantCount(challengeId: string): Promise<void> {
    const db = createAdminSupabase();
    const { count } = await db.from('challenge_participants').select('id', { count: 'exact', head: true }).eq('challenge_id', challengeId).eq('status', 'active');
    await db.from('challenges').update({ participant_count: count ?? 0 }).eq('id', challengeId);
  }

  private static async clearWrapupSeen(circleId: string): Promise<void> {
    const db = createAdminSupabase();
    const { data } = await db.from('fitcircle_members').select('id, metadata').eq('fitcircle_id', circleId);
    for (const m of data ?? []) {
      if (!m.metadata?.wrapup_seen_at) continue;
      const { wrapup_seen_at: _seen, ...metadata } = m.metadata;
      await db.from('fitcircle_members').update({ metadata }).eq('id', m.id);
    }
  }
}

/** "today" | "tomorrow" | "on Dec 1" for the member's own day. */
export function startsPhrase(firstDay: string, memberToday: string): string {
  if (firstDay <= memberToday) return firstDay === memberToday ? 'first day is today' : 'it already counts your steps since ' + shortDay(firstDay);
  if (firstDay === addDays(memberToday, 1)) return 'first day is tomorrow';
  return `first day is ${shortDay(firstDay)}`;
}

const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export { roundParticipants };

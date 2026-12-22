/**
 * StarterSquadService — Wave 0 Pillar 2 (docs/WAVE0_Q5_SPRINT_SPEC.md §4).
 *
 * Auto-matches solo installers into real 5–8 person 21-day FitCircles (`is_official = true`,
 * `metadata.is_starter_squad = true`) so chat, leaderboards, Circle Streak, Circle Wrap-Up
 * and Round 2 work natively on iOS, Android, and Web.
 */
import { primaryGoalOf } from '../analytics/user-properties';
import { localDateIn } from '../onboarding/blueprint';
import { RemoteConfigService, type RemoteConfigContext } from '../remote-config';
import {
  cohortKeyForDate,
  isSquadTrack,
  pickBestPod,
  SQUAD_TRACK_DEFS,
  squadDateRange,
  trackForGoal,
  type CandidatePod,
} from '../squads/matching';
import {
  SQUAD_MAX_MEMBERS,
  SQUAD_MIN_ACTIVE_MEMBERS,
  type SquadJoinResult,
  type SquadMatchPreview,
  type SquadTrack,
  type StarterSquadCardProps,
} from '../squads/types';
import { addDays, isValidTimezone } from '../streaks/streak-calculator';
import { createAdminSupabase } from '../supabase-admin';
import { Wave0Flags } from '../wave0/flags';

import { ChatActivityHooks } from './chat-activity-hooks';
import { CircleService } from './circle-service';
import { NotificationOrchestrator } from './notification-orchestrator';

type Row = Record<string, any>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The account that owns every starter squad, from STARTER_SQUAD_OWNER_ID (a profile id).
 *
 * `fitcircles.creator_id` is NOT NULL and the apps treat whoever it names as the circle's
 * owner: they show that person "Creator: You" and remove-member controls and hide Leave.
 * Without an owner account the creator is simply the first person matched in, who then
 * cannot leave from the app (the server allows it, and refuses the owner actions, but the
 * buttons are decided on the device). With it set, no member is the creator.
 */
export function starterSquadOwnerId(env: Record<string, string | undefined> = process.env): string | null {
  const id = (env.STARTER_SQUAD_OWNER_ID ?? '').trim();
  return UUID_RE.test(id) ? id.toLowerCase() : null;
}

export interface RebalanceResult {
  enabled: boolean;
  dryRun: boolean;
  inspectedPods: number;
  movedMembers: number;
  moves: Array<{ userId: string; fromCircleId: string; toCircleId: string; track: SquadTrack }>;
}

export class StarterSquadService {
  /** Resolve the user's preferred squad track from explicit arg, active commitment, or profile. */
  static async resolveTrack(userId: string, explicitTrack?: string | null): Promise<SquadTrack> {
    if (isSquadTrack(explicitTrack)) return explicitTrack;
    const db = createAdminSupabase();
    const [{ data: commitment }, { data: profile }] = await Promise.all([
      db.from('user_commitments').select('goal').eq('user_id', userId).eq('status', 'active').maybeSingle(),
      // profiles has `goals` (strings or { type } objects); there is no primary_goal / fitness_goal column.
      db.from('profiles').select('goals').eq('id', userId).maybeSingle(),
    ]);
    const goal = (commitment?.goal as string | null) ?? primaryGoalOf(profile?.goals) ?? null;
    return trackForGoal(goal);
  }

  /** Find an active starter squad the user already belongs to, if any. */
  static async findUserActiveSquad(userId: string, localDate: string): Promise<Row | null> {
    const db = createAdminSupabase();
    const { data: memberships } = await db
      .from('fitcircle_members')
      .select('fitcircle_id')
      .eq('user_id', userId)
      .eq('status', 'active');
    const ids = (memberships ?? []).map((m: Row) => String(m.fitcircle_id));
    if (ids.length === 0) return null;

    const { data: circles } = await db
      .from('fitcircles')
      .select('id, name, start_date, end_date, participant_count, metadata')
      .in('id', ids)
      .eq('is_official', true)
      .gte('end_date', localDate);

    const starter = (circles ?? []).find((c: Row) => c.metadata?.is_starter_squad === true);
    return starter ?? null;
  }

  /** Preview the user's matched 21-day starter squad without joining. */
  static async previewMatch(
    userId: string,
    opts: { track?: string | null; timezone?: string | null; now?: Date } = {}
  ): Promise<SquadMatchPreview> {
    const now = opts.now ?? new Date();
    const tz = isValidTimezone(opts.timezone) ? opts.timezone : 'America/New_York';
    const today = localDateIn(tz, now);
    const track = await this.resolveTrack(userId, opts.track);
    const def = SQUAD_TRACK_DEFS[track];

    const existing = await this.findUserActiveSquad(userId, today);
    if (existing) {
      const existingTrack: SquadTrack = isSquadTrack(existing.metadata?.squad_track) ? existing.metadata.squad_track : track;
      const existingDef = SQUAD_TRACK_DEFS[existingTrack];
      return {
        eligible: false,
        already_in_squad_id: String(existing.id),
        already_in_squad_name: String(existing.name),
        track: existingTrack,
        title: existingDef.title,
        subtitle: existingDef.subtitle,
        cohort_label: '21-day round',
        spots_filled: Number(existing.participant_count) || 1,
        max_members: SQUAD_MAX_MEMBERS,
        first_day: String(existing.start_date).slice(0, 10),
        last_day: String(existing.end_date).slice(0, 10),
      };
    }

    const cohortKey = cohortKeyForDate(today);
    const pods = await this.loadOpenPods(cohortKey, track);
    const best = pickBestPod(pods, today);
    const range = best ? { firstDay: best.startDate, lastDay: best.endDate } : squadDateRange(today);

    return {
      eligible: true,
      already_in_squad_id: null,
      already_in_squad_name: null,
      track,
      title: def.title,
      subtitle: def.subtitle,
      cohort_label: best ? '21-day round · active now' : '21-day round · starts today',
      spots_filled: best ? best.memberCount : 0,
      max_members: SQUAD_MAX_MEMBERS,
      first_day: range.firstDay,
      last_day: range.lastDay,
    };
  }

  /** Enroll the user in the best open starter squad pod (or spin up a fresh pod). Idempotent. */
  static async joinMatch(
    userId: string,
    opts: { track?: string | null; timezone?: string | null; now?: Date; env?: Record<string, string | undefined> } = {}
  ): Promise<SquadJoinResult> {
    const now = opts.now ?? new Date();
    const tz = isValidTimezone(opts.timezone) ? opts.timezone : 'America/New_York';
    const today = localDateIn(tz, now);
    const track = await this.resolveTrack(userId, opts.track);
    const def = SQUAD_TRACK_DEFS[track];

    const existing = await this.findUserActiveSquad(userId, today);
    if (existing) {
      const existingTrack: SquadTrack = isSquadTrack(existing.metadata?.squad_track) ? existing.metadata.squad_track : track;
      const count = await this.activeMemberCount(String(existing.id));
      return {
        circle_id: String(existing.id),
        circle_name: String(existing.name),
        member_count: count,
        max_members: SQUAD_MAX_MEMBERS,
        first_day: String(existing.start_date).slice(0, 10),
        last_day: String(existing.end_date).slice(0, 10),
        track: existingTrack,
        already_member: true,
      };
    }

    const cohortKey = cohortKeyForDate(today);
    const pods = await this.loadOpenPods(cohortKey, track);
    const best = pickBestPod(pods, today);
    const db = createAdminSupabase();

    if (best) {
      await this.enrollMember(userId, best.id);
      const count = await this.activeMemberCount(best.id);
      await db.from('fitcircles').update({ participant_count: count }).eq('id', best.id);
      return {
        circle_id: best.id,
        circle_name: best.name,
        member_count: count,
        max_members: SQUAD_MAX_MEMBERS,
        first_day: best.startDate,
        last_day: best.endDate,
        track,
        already_member: false,
      };
    }

    // Create a fresh official starter pod for this cohort + track
    const podNumber = pods.length + 1;
    const { firstDay, lastDay } = squadDateRange(today);
    const inviteCode = await CircleService.generateInviteCode();
    const podName = `${def.title} #${podNumber}`;

    const { data: created, error } = await db
      .from('fitcircles')
      .insert({
        name: podName,
        description: def.subtitle,
        // The owner account when one is configured; otherwise the first person matched in
        // (who gets no owner powers: see isStarterSquadCircle and its callers).
        creator_id: starterSquadOwnerId(opts.env) ?? userId,
        type: def.circleType,
        start_date: firstDay,
        end_date: lastDay,
        invite_code: inviteCode,
        is_official: true,
        visibility: 'private',
        privacy_mode: true,
        auto_accept_invites: true,
        allow_late_join: true,
        late_join_deadline: 5,
        participant_count: 1,
        status: 'active',
        timezone: tz,
        metadata: {
          is_starter_squad: true,
          squad_cohort_key: cohortKey,
          squad_track: track,
          squad_max_members: SQUAD_MAX_MEMBERS,
          squad_min_active_members: SQUAD_MIN_ACTIVE_MEMBERS,
          ...(def.dailyGoalSteps ? { daily_goal_steps: def.dailyGoalSteps } : {}),
        },
      })
      .select('id, name, start_date, end_date')
      .single();

    if (error || !created) {
      throw new Error(`Starter squad creation failed: ${error?.message ?? 'unknown'}`);
    }

    await this.enrollMember(userId, String(created.id));

    // Kickoff post through the chat engine (a `circle_kickoff` system event; never throws, never pushes).
    await ChatActivityHooks.onCircleKickoff(String(created.id), podName, 1, 'manual');

    return {
      circle_id: String(created.id),
      circle_name: String(created.name),
      member_count: 1,
      max_members: SQUAD_MAX_MEMBERS,
      first_day: String(created.start_date).slice(0, 10),
      last_day: String(created.end_date).slice(0, 10),
      track,
      already_member: false,
    };
  }

  /** Home Feed loader for starter_squad@1. Returns null when ineligible or dismissed. */
  static async feedCard(
    profile: Record<string, any> & { id: string },
    info: { platform: 'ios' | 'android' | 'web' | null; appVersion: string | null; clientTimezone: string | null },
    now: Date = new Date()
  ): Promise<StarterSquadCardProps | null> {
    const rcCtx: RemoteConfigContext = {
      userId: profile.id,
      platform: info.platform,
      appVersion: info.appVersion,
      country: null,
    };
    const [flags, cooldownDays] = await Promise.all([
      Wave0Flags.resolve(rcCtx),
      RemoteConfigService.value('starter_squad_cooldown_days', rcCtx),
    ]);
    if (!flags.starterSquad) return null;

    // Only for users in their first 21 days with 0 active circles
    const createdAt = profile.created_at ? Date.parse(String(profile.created_at)) : NaN;
    if (!Number.isNaN(createdAt)) {
      const days = Math.floor((now.getTime() - createdAt) / 86_400_000);
      if (days > 21) return null;
    }

    const db = createAdminSupabase();
    const { count: circleCount } = await db
      .from('fitcircle_members')
      .select('fitcircle_id', { count: 'exact', head: true })
      .eq('user_id', profile.id)
      .eq('status', 'active');
    if ((circleCount ?? 0) > 0) return null;

    // Check dismiss cooldown via home_feed_events
    const since = new Date(now.getTime() - cooldownDays * 86_400_000).toISOString();
    const { data: dismissed } = await db
      .from('home_feed_events')
      .select('id')
      .eq('user_id', profile.id)
      .eq('card_type', 'starter_squad')
      .eq('event', 'dismiss')
      .gte('created_at', since)
      .limit(1);
    if ((dismissed ?? []).length > 0) return null;

    const tz = info.clientTimezone ?? (isValidTimezone(profile.timezone) ? profile.timezone : 'America/New_York');
    const preview = await this.previewMatch(profile.id, { timezone: tz, now });
    if (!preview.eligible) return null;

    return {
      track: preview.track,
      title: preview.title,
      subtitle: preview.subtitle,
      cohort_label: preview.cohort_label,
      spots_filled: preview.spots_filled,
      max_members: preview.max_members,
      cta_label: 'Join a 21-day circle',
    };
  }

  /**
   * Day-4 quiet-squad rebalancer (cron /api/cron/squads-rebalance).
   * Moves active members stuck in quiet pods (< 3 active members) into active pods of the
   * same cohort and track. Safe dryRun mode for pre-launch checks.
   */
  static async rebalanceQuietSquads(opts: { now?: Date; dryRun?: boolean; env?: Record<string, string | undefined> } = {}): Promise<RebalanceResult> {
    const now = opts.now ?? new Date();
    const dryRun = !!opts.dryRun;
    const env = opts.env ?? process.env;
    const flags = await Wave0Flags.resolve({ userId: null, platform: null, appVersion: null, country: null });
    const enabled = flags.starterSquad && env.STARTER_SQUAD_REBALANCE_ENABLED === 'true';
    const out: RebalanceResult = { enabled, dryRun, inspectedPods: 0, movedMembers: 0, moves: [] };
    if (!enabled && !dryRun) return out;

    const db = createAdminSupabase();
    const todayUtc = now.toISOString().slice(0, 10);
    const minStart = addDays(todayUtc, -6);
    const maxStart = addDays(todayUtc, -3);

    const { data: pods } = await db
      .from('fitcircles')
      .select('id, name, start_date, end_date, metadata')
      .eq('is_official', true)
      .gte('start_date', minStart)
      .lte('start_date', maxStart);

    const starterPods = (pods ?? []).filter((p: Row) => p.metadata?.is_starter_squad === true && !p.metadata?.rebalanced_at);
    out.inspectedPods = starterPods.length;
    if (starterPods.length === 0) return out;

    // Group by cohort + track
    const groups = new Map<string, Row[]>();
    for (const p of starterPods) {
      const key = `${p.metadata?.squad_cohort_key ?? ''}|${p.metadata?.squad_track ?? ''}`;
      groups.set(key, [...(groups.get(key) ?? []), p]);
    }

    for (const [, groupPods] of groups) {
      if (groupPods.length < 2) continue;

      const podStats: Array<{ pod: Row; allMembers: string[]; activeMembers: string[] }> = [];
      for (const pod of groupPods) {
        const { data: members } = await db
          .from('fitcircle_members')
          .select('user_id')
          .eq('fitcircle_id', pod.id)
          .eq('status', 'active');
        const memberIds = (members ?? []).map((m: Row) => String(m.user_id));
        if (memberIds.length === 0) {
          podStats.push({ pod, allMembers: [], activeMembers: [] });
          continue;
        }
        const { data: claims } = await db
          .from('streak_claims')
          .select('user_id')
          .in('user_id', memberIds)
          .gte('claim_date', String(pod.start_date).slice(0, 10));
        const activeSet = new Set((claims ?? []).map((c: Row) => String(c.user_id)));
        podStats.push({ pod, allMembers: memberIds, activeMembers: memberIds.filter((id) => activeSet.has(id)) });
      }

      const quietPods = podStats.filter((s) => s.activeMembers.length > 0 && s.activeMembers.length < SQUAD_MIN_ACTIVE_MEMBERS);
      const targetPods = podStats
        .filter((s) => s.activeMembers.length >= SQUAD_MIN_ACTIVE_MEMBERS && s.allMembers.length < SQUAD_MAX_MEMBERS)
        .sort((a, b) => b.activeMembers.length - a.activeMembers.length);

      for (const quiet of quietPods) {
        for (const userId of quiet.activeMembers) {
          const target = targetPods.find((t) => t.pod.id !== quiet.pod.id && t.allMembers.length < SQUAD_MAX_MEMBERS);
          if (!target) break;
          const track = isSquadTrack(quiet.pod.metadata?.squad_track) ? quiet.pod.metadata.squad_track : 'consistency_habit';
          out.moves.push({ userId, fromCircleId: String(quiet.pod.id), toCircleId: String(target.pod.id), track });
          out.movedMembers++;
          target.allMembers.push(userId);
          target.activeMembers.push(userId);

          if (!dryRun) {
            // 'dropped' is the status a member who leaves gets (the CHECK has no 'left'). If the
            // move out fails, stop: enrolling anyway would leave this user active in two squads.
            const leftAt = now.toISOString();
            const { error: leaveErr } = await db
              .from('fitcircle_members')
              .update({ status: 'dropped', dropped_at: leftAt, updated_at: leftAt })
              .eq('fitcircle_id', quiet.pod.id)
              .eq('user_id', userId);
            if (leaveErr) {
              console.error('[starter-squad] rebalance: could not move member out of quiet pod:', leaveErr.message);
              out.moves.pop();
              out.movedMembers--;
              target.allMembers.pop();
              target.activeMembers.pop();
              continue;
            }
            quiet.allMembers = quiet.allMembers.filter((id) => id !== userId);
            await this.enrollMember(userId, String(target.pod.id));
            await db.from('fitcircles').update({ participant_count: target.allMembers.length }).eq('id', target.pod.id);
            await db.from('fitcircles').update({ participant_count: quiet.allMembers.length }).eq('id', quiet.pod.id);
            await NotificationOrchestrator.send(userId, 'squad_rebalanced', {
              circleId: String(target.pod.id),
              circleName: String(target.pod.name),
              activeCount: target.activeMembers.length,
              dedupeKey: `squad_rebalanced:${userId}:${target.pod.id}`,
            }).catch(() => {});
          }
        }
        if (!dryRun) {
          await db
            .from('fitcircles')
            .update({ metadata: { ...(quiet.pod.metadata ?? {}), rebalanced_at: now.toISOString() } })
            .eq('id', quiet.pod.id);
        }
      }
    }

    return out;
  }

  private static async loadOpenPods(cohortKey: string, track: SquadTrack): Promise<CandidatePod[]> {
    const db = createAdminSupabase();
    const { data, error } = await db
      .from('fitcircles')
      .select('id, name, start_date, end_date, participant_count, metadata')
      .eq('is_official', true)
      .eq('metadata->>is_starter_squad', 'true')
      .eq('metadata->>squad_cohort_key', cohortKey)
      .eq('metadata->>squad_track', track)
      .order('created_at', { ascending: true })
      .limit(50);
    if (error || !data) return [];

    return (data as Row[]).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      memberCount: Number(r.participant_count) || 0,
      maxMembers: Number(r.metadata?.squad_max_members) || SQUAD_MAX_MEMBERS,
      startDate: String(r.start_date).slice(0, 10),
      endDate: String(r.end_date).slice(0, 10),
    }));
  }

  private static async activeMemberCount(circleId: string): Promise<number> {
    const db = createAdminSupabase();
    const { count } = await db
      .from('fitcircle_members')
      .select('user_id', { count: 'exact', head: true })
      .eq('fitcircle_id', circleId)
      .eq('status', 'active');
    return count ?? 1;
  }

  private static async enrollMember(userId: string, circleId: string): Promise<void> {
    const db = createAdminSupabase();
    const { data: existing } = await db
      .from('fitcircle_members')
      .select('id, status')
      .eq('fitcircle_id', circleId)
      .eq('user_id', userId)
      .maybeSingle();
    if (existing) {
      if (existing.status !== 'active') {
        await db.from('fitcircle_members').update({ status: 'active', dropped_at: null }).eq('id', existing.id);
      }
      return;
    }
    const { error } = await db.from('fitcircle_members').insert({
      fitcircle_id: circleId,
      user_id: userId,
      invited_by: userId,
      progress_percentage: 0,
      status: 'active',
    });
    if (error && error.code !== '23505') {
      throw new Error(`Starter squad enroll failed: ${error.message}`);
    }
  }
}

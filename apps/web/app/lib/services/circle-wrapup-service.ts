/**
 * Circle wrap-up (docs/CIRCLE_WRAPUP_SPEC.md §2).
 *
 *  - refreshStatuses(): fitcircles.status follows the circle-days rule — active once
 *    first_day has begun anywhere, completed once last_day has ended for EVERY member
 *    (each in their own timezone).
 *  - runDue(): hourly. Circles whose last day ended for everyone at least
 *    FINALIZE_GRACE_MS ago (late step syncs) get final standings frozen into
 *    fitcircles.metadata.wrapup, then each member gets an email + push. Delivery is
 *    behind CIRCLE_WRAPUPS_ENABLED=true; finalizing alone is always on.
 *  - forViewer / pending / markSeen: the app celebration endpoints.
 */
import { circleDays, endedEverywhere, startedAnywhere } from '@/lib/circles/circle-days';
import {
  compactNumber,
  dateRangeLabel,
  firstNameOf,
  fmtInt,
  isSnapshot,
  rankStandings,
  roundTitle,
  roundWinners,
  wrapupFor,
  type WrapupResponse,
  type WrapupSnapshot,
  type WrapupStanding,
} from '@/lib/circles/circle-wrapup';
import { currentRoundOf, pastRoundsOf, roundParticipants } from '@/lib/circles/circle-rounds';
import { APEX_HOST, openPath } from '@/lib/app-links';
import { campaignUnsubscribeUrl } from '@/lib/campaigns/unsubscribe';
import { circleWrapupEmail, CIRCLE_WRAPUP_EMAIL_TEMPLATE } from '@/lib/email/circle-wrapup-email';
import { emailPostalAddress } from '@/lib/email/compliance';
import { sendEmail } from '@/lib/email/email-service';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { CircleService } from './circle-service';
import { CircleStepsLeaderboardService, showsProgress } from './circle-steps-leaderboard-service';
import { NotificationOrchestrator } from './notification-orchestrator';
import { RewardedProService } from './rewarded-pro-service';

type Row = Record<string, any>;

/** Late step syncs: finalize this long after the last member's midnight. */
export const FINALIZE_GRACE_MS = 6 * 3_600_000;
/** Never wrap up circles that ended longer ago than this (no surprise emails for old circles). */
export const WRAPUP_LOOKBACK_DAYS = 14;
/** The app shows a wrap-up as "pending" for this long after it was finalized. */
export const PENDING_DAYS = 30;
export const MIN_WRAPUP_MEMBERS = 2;

export const wrapupDeliveryEnabled = (): boolean => process.env.CIRCLE_WRAPUPS_ENABLED === 'true';

const lower = (s: string | null | undefined) => (s ?? '').toLowerCase();

export interface FinalizeResult {
  circleId: string;
  outcome: 'finalized' | 'already_final' | 'not_ended' | 'too_small' | 'not_found';
  snapshot?: WrapupSnapshot;
}

export interface DeliverOptions {
  /** Only these members (preview). */
  onlyUserIds?: string[];
  /** Send the email to this address instead of the member's (preview). */
  overrideEmail?: string;
  push?: boolean;
  email?: boolean;
  dryRun?: boolean;
  /** Deliver a finished earlier round's results (its snapshot in metadata.rounds[]). */
  round?: number;
}

export class CircleWrapupService {
  // ------------------------------------------------------------------ status

  static async refreshStatuses(now: Date = new Date()): Promise<{ activated: number; completed: string[] }> {
    const db = createAdminSupabase();
    const nowIso = now.toISOString();
    let activated = 0;

    // upcoming → active: first_day has begun somewhere (UTC+14 is first).
    const soon = new Date(now.getTime() + 15 * 3_600_000).toISOString();
    const { data: upcoming, error: upErr } = await db.from('fitcircles').select('id, start_date').eq('status', 'upcoming').lte('start_date', soon);
    if (upErr) throw upErr;
    for (const c of upcoming ?? []) {
      if (!startedAnywhere(circleDays(c.start_date, c.start_date).first_day, now)) continue;
      const { error } = await db.from('fitcircles').update({ status: 'active', updated_at: nowIso }).eq('id', c.id).eq('status', 'upcoming');
      if (!error) activated++;
    }

    // active → completed: last_day has ended for every member. The stored end_date
    // (00:00Z of last_day) is in the past for every candidate.
    const { data: active, error: actErr } = await db.from('fitcircles').select('id, start_date, end_date').eq('status', 'active').lt('end_date', nowIso);
    if (actErr) throw actErr;
    const completed: string[] = [];
    for (const c of active ?? []) {
      const { last_day } = circleDays(c.start_date, c.end_date);
      const zones = await this.memberZones(c.id);
      if (!endedEverywhere(last_day, zones, now)) continue;
      const { error } = await db.from('fitcircles').update({ status: 'completed', updated_at: nowIso }).eq('id', c.id).eq('status', 'active');
      if (!error) completed.push(c.id);
    }
    return { activated, completed };
  }

  // ------------------------------------------------------------------ cron

  static async runDue(now: Date = new Date()): Promise<Row> {
    const statuses = await this.refreshStatuses(now);
    const db = createAdminSupabase();
    const since = new Date(now.getTime() - (WRAPUP_LOOKBACK_DAYS + 1) * 86_400_000).toISOString();
    const { data: candidates, error } = await db
      .from('fitcircles')
      .select('id, metadata')
      .eq('status', 'completed')
      .gte('end_date', since)
      .lt('end_date', now.toISOString());
    if (error) throw error;

    const finalized: string[] = [];
    const delivered: Row[] = [];
    for (const c of candidates ?? []) {
      const existing = c.metadata?.wrapup;
      if (isSnapshot(existing)) {
        // Finalized while delivery was off: deliver once it's on (never twice: `delivery` is recorded).
        if (wrapupDeliveryEnabled() && !existing.delivery) delivered.push({ circleId: c.id, ...(await this.deliver(c.id, {})) });
        continue;
      }
      const res = await this.finalize(c.id, { now: new Date(now.getTime() - FINALIZE_GRACE_MS) });
      if (res.outcome !== 'finalized') continue;
      finalized.push(c.id);
      if (wrapupDeliveryEnabled()) delivered.push({ circleId: c.id, ...(await this.deliver(c.id, {})) });
    }
    return { ...statuses, finalized, delivered, deliveryEnabled: wrapupDeliveryEnabled() };
  }

  // ------------------------------------------------------------------ finalize

  /** Freeze final standings into fitcircles.metadata.wrapup. `now` = the instant the circle must have ended by. */
  static async finalize(circleId: string, opts: { now?: Date; force?: boolean } = {}): Promise<FinalizeResult> {
    const db = createAdminSupabase();
    const { data: circle } = await db.from('fitcircles').select('id, name, type, start_date, end_date, metadata').eq('id', circleId).maybeSingle();
    if (!circle) return { circleId, outcome: 'not_found' };
    if (isSnapshot(circle.metadata?.wrapup) && !opts.force) return { circleId, outcome: 'already_final', snapshot: circle.metadata.wrapup };

    const days = circleDays(circle.start_date, circle.end_date);
    const zones = await this.memberZones(circleId);
    if (!endedEverywhere(days.last_day, zones, opts.now ?? new Date())) return { circleId, outcome: 'not_ended' };

    const computed = await this.computeSnapshot(circle, new Date());
    if (!computed) return { circleId, outcome: 'too_small' };
    // Winner Pro days (REWARDED_PRO_SPEC §3.5): idempotent per (circle, round, user), never throws.
    const winners = roundWinners(computed);
    const winnerRewards = winners.length ? await RewardedProService.grantWinners(circleId, computed.round?.number ?? 1, winners) : {};
    const snapshot: WrapupSnapshot = Object.keys(winnerRewards).length ? { ...computed, winner_rewards: winnerRewards } : computed;

    // Re-read metadata so a concurrent writer's keys survive.
    const { data: fresh } = await db.from('fitcircles').select('metadata').eq('id', circleId).maybeSingle();
    const metadata = { ...(fresh?.metadata ?? {}), wrapup: snapshot };
    const { error } = await db.from('fitcircles').update({ metadata }).eq('id', circleId);
    if (error) throw error;
    return { circleId, outcome: 'finalized', snapshot };
  }

  /** Final standings, computed now. Null for circles with fewer than MIN_WRAPUP_MEMBERS. */
  static async computeSnapshot(circle: Row, now: Date): Promise<WrapupSnapshot | null> {
    const db = createAdminSupabase();
    const days = circleDays(circle.start_date, circle.end_date);
    const { data: memberRows, error } = await db.from('fitcircle_members').select('user_id').eq('fitcircle_id', circle.id).eq('status', 'active');
    if (error) throw error;
    // Members who sat this round out are not part of its results.
    const memberIds = roundParticipants(circle.metadata, (memberRows ?? []).map((m) => m.user_id as string));
    if (memberIds.length < MIN_WRAPUP_MEMBERS) return null;
    const cur = currentRoundOf(circle.metadata);

    const base = {
      version: 1 as const,
      finalized_at: now.toISOString(),
      ...days,
      member_count: memberIds.length,
      round: { number: cur.number, name: cur.name },
    };

    // Steps circles: the steps board, read from a viewer whose today is after last_day.
    const steps = await CircleStepsLeaderboardService.build(circle.id, memberIds[0], 'Etc/GMT-14');
    if (steps.ok && steps.board.is_steps_circle) {
      const rows = steps.board.members.filter((m) => m.steps_visible);
      const ranked = rankStandings(
        rows.map((m) => ({
          user_id: m.user_id,
          display_name: m.display_name,
          avatar_url: m.avatar_url,
          value: m.total_steps,
          days_goal_met: m.days_goal_met,
        }))
      );
      const standings: WrapupStanding[] = ranked.map((r) => ({
        ...r,
        value_label: r.value === null ? 'No steps synced' : `${fmtInt(r.value)} steps`,
      }));
      const total = rows.reduce((s, m) => s + (m.total_steps ?? 0), 0);
      const goalDays = rows.some((m) => m.days_goal_met !== null) ? rows.reduce((s, m) => s + (m.days_goal_met ?? 0), 0) : null;
      return {
        ...base,
        metric: { key: 'total_steps', label: 'Total steps', unit: 'steps' },
        daily_goal_label: steps.board.daily_goal ? `${fmtInt(steps.board.daily_goal.steps)} steps a day` : null,
        combined_value: total,
        combined_label: `${compactNumber(total)} steps`,
        combined_goal_days: goalDays,
        standings,
      };
    }

    // Other circles: the goal-progress leaderboard.
    const board = await CircleService.getLeaderboard(circle.id);
    const profiles = await this.profiles(board.map((e) => e.user_id));
    const visible = board.filter((e) => showsProgress(profiles.get(lower(e.user_id))?.preferences));
    const ranked = rankStandings(
      visible.map((e) => ({
        user_id: e.user_id,
        display_name: (e.display_name ?? '').trim() || 'Member',
        avatar_url: e.avatar_url ?? null,
        value: typeof e.progress_percentage === 'number' ? Math.round(e.progress_percentage) : null,
        days_goal_met: null,
      }))
    );
    const avg = visible.length ? Math.round(visible.reduce((s, e) => s + (e.progress_percentage ?? 0), 0) / visible.length) : 0;
    return {
      ...base,
      metric: { key: 'progress', label: 'Goal progress', unit: '%' },
      daily_goal_label: null,
      combined_value: avg,
      combined_label: `${avg}% average progress`,
      combined_goal_days: null,
      standings: ranked.map((r) => ({ ...r, value_label: r.value === null ? 'No progress logged' : `${r.value}% of goal` })),
    };
  }

  // ------------------------------------------------------------------ deliver

  static async deliver(circleId: string, opts: DeliverOptions): Promise<{ emails: number; pushes: number; skipped: number; log: string[] }> {
    const db = createAdminSupabase();
    const { data: circle } = await db.from('fitcircles').select('id, name, type, metadata').eq('id', circleId).maybeSingle();
    // A finished earlier round (after the next one started) or the current round's results.
    const pastRound = opts.round ? pastRoundsOf(circle?.metadata).find((r) => r.number === opts.round) : undefined;
    const snap = pastRound ? pastRound.wrapup : circle?.metadata?.wrapup;
    if (!circle || !isSnapshot(snap)) throw new Error(`circle ${circleId} has no finalized wrap-up${opts.round ? ` for round ${opts.round}` : ''}`);

    const { data: memberRows, error } = await db.from('fitcircle_members').select('user_id').eq('fitcircle_id', circleId).eq('status', 'active');
    if (error) throw error;
    const activeIds = (memberRows ?? []).map((m) => m.user_id as string);
    // A past round: the members who were ranked in it; the current round: everyone not sitting it out.
    let recipients = pastRound
      ? activeIds.filter((id) => snap.standings.some((s) => lower(s.user_id) === lower(id)))
      : roundParticipants(circle.metadata, activeIds);
    if (opts.onlyUserIds) recipients = recipients.filter((id) => opts.onlyUserIds!.some((o) => lower(o) === lower(id)));
    const profiles = await this.profiles(recipients);

    const ctaUrl = `${APEX_HOST}${openPath({ utm: { utm_source: 'email', utm_medium: 'lifecycle', utm_campaign: 'circle_wrapup' } })}`;
    const postalAddress = emailPostalAddress();
    const log: string[] = [];
    let emails = 0;
    let pushes = 0;
    let skipped = 0;

    for (const userId of recipients) {
      const p = profiles.get(lower(userId)) ?? {};
      const mine = snap.standings.find((s) => lower(s.user_id) === lower(userId));

      if (opts.email !== false) {
        const to = opts.overrideEmail ?? p.email;
        const optedOut = p.preferences?.marketingEmails === false;
        if (!to || (optedOut && !opts.overrideEmail)) {
          skipped++;
          log.push(`${userId}: email skipped (${to ? 'opted out' : 'no email'})`);
        } else {
          const unsubscribeUrl = campaignUnsubscribeUrl(userId);
          const rendered = circleWrapupEmail({
            recipientUserId: userId,
            recipientFirstName: firstNameOf(p.display_name),
            circleName: roundTitle(circle.name, snap),
            dateRange: dateRangeLabel(snap.first_day, snap.last_day),
            totalDays: snap.total_days,
            memberCount: snap.member_count,
            dailyGoalLabel: snap.daily_goal_label,
            combinedLabel: snap.combined_label,
            combinedGoalDays: snap.combined_goal_days,
            metricLabel: snap.metric.label,
            standings: snap.standings,
            ctaUrl,
            unsubscribeUrl,
            postalAddress,
          });
          if (opts.dryRun) {
            log.push(`${userId}: would email (${rendered.subject})`);
          } else {
            const res = await sendEmail({
              to,
              subject: rendered.subject,
              html: rendered.html,
              text: rendered.text,
              category: 'circle_wrapup',
              idempotencyKey: opts.overrideEmail ? undefined : `circle-wrapup:${circleId}:${snap.round?.number ?? 1}:${lower(userId)}`,
              headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
              tags: { template: CIRCLE_WRAPUP_EMAIL_TEMPLATE, circle_id: circleId },
            });
            if (res.success) emails++;
            else skipped++;
            log.push(`${userId}: email ${res.success ? 'sent' : `failed (${res.errorName ?? res.error})`}`);
          }
        }
      }

      if (opts.push !== false) {
        if (opts.dryRun) {
          log.push(`${userId}: would push`);
        } else {
          const res = await NotificationOrchestrator.send(userId, 'circle_wrapup', {
            circleId,
            circleName: roundTitle(circle.name, snap),
            rank: mine?.rank,
            memberCount: snap.member_count,
            dedupeKey: `circle_wrapup:${circleId}:${snap.round?.number ?? 1}`,
          });
          if (res.sent) pushes++;
          log.push(`${userId}: push ${res.sent ? 'sent' : `not sent (${res.reason})`}`);
        }
      }
    }

    if (!opts.dryRun && !opts.onlyUserIds && !pastRound) {
      const { data: fresh } = await db.from('fitcircles').select('metadata').eq('id', circleId).maybeSingle();
      const wrapup = { ...(fresh?.metadata?.wrapup ?? snap), delivery: { at: new Date().toISOString(), emails, pushes, skipped } };
      await db.from('fitcircles').update({ metadata: { ...(fresh?.metadata ?? {}), wrapup } }).eq('id', circleId);
    }
    return { emails, pushes, skipped, log };
  }

  // ------------------------------------------------------------------ app

  /** The viewer's wrap-up. Final snapshot if frozen; otherwise computed live once the circle ended everywhere. */
  static async forViewer(circleId: string, viewerId: string, round?: number | null): Promise<{ ok: true; wrapup: WrapupResponse } | { ok: false; code: 'NOT_FOUND' | 'FORBIDDEN' | 'NOT_FINAL' }> {
    const db = createAdminSupabase();
    const { data: circle } = await db.from('fitcircles').select('id, name, type, start_date, end_date, creator_id, metadata').eq('id', circleId).maybeSingle();
    if (!circle) return { ok: false, code: 'NOT_FOUND' };
    const { data: member } = await db.from('fitcircle_members').select('user_id, metadata').eq('fitcircle_id', circleId).eq('user_id', viewerId).maybeSingle();
    if (!member && lower(circle.creator_id) !== lower(viewerId)) return { ok: false, code: 'FORBIDDEN' };

    const seenCurrent = !!member?.metadata?.wrapup_seen_at;
    const curNumber = currentRoundOf(circle.metadata).number;
    // A past round (or, while a new round runs, the latest finished one).
    const past = pastRoundsOf(circle.metadata);
    if (round && round !== curNumber) {
      const hit = past.find((r) => r.number === round);
      if (!hit?.wrapup) return { ok: false, code: 'NOT_FINAL' };
      return { ok: true, wrapup: wrapupFor(circle, hit.wrapup, viewerId, true) };
    }

    let snap: WrapupSnapshot | null = isSnapshot(circle.metadata?.wrapup) ? circle.metadata.wrapup : null;
    if (!snap && !round && past[0]?.wrapup) {
      const days = circleDays(circle.start_date, circle.end_date);
      if (!endedEverywhere(days.last_day, await this.memberZones(circleId))) {
        return { ok: true, wrapup: wrapupFor(circle, past[0].wrapup, viewerId, true) };
      }
    }
    if (!snap) {
      const days = circleDays(circle.start_date, circle.end_date);
      if (!endedEverywhere(days.last_day, await this.memberZones(circleId))) return { ok: false, code: 'NOT_FINAL' };
      snap = await this.computeSnapshot(circle, new Date());
      if (!snap) return { ok: false, code: 'NOT_FINAL' };
    }
    return { ok: true, wrapup: wrapupFor(circle, snap, viewerId, seenCurrent) };
  }

  /** Finalized wrap-ups the viewer hasn't dismissed, newest first (max 5). */
  static async pending(viewerId: string, now: Date = new Date()): Promise<WrapupResponse[]> {
    const db = createAdminSupabase();
    const { data: memberships, error } = await db
      .from('fitcircle_members')
      .select('fitcircle_id, metadata')
      .eq('user_id', viewerId)
      .eq('status', 'active');
    if (error) throw error;
    const unseen = (memberships ?? []).filter((m) => !m.metadata?.wrapup_seen_at).map((m) => m.fitcircle_id as string);
    if (unseen.length === 0) return [];
    const { data: circles, error: cErr } = await db
      .from('fitcircles')
      .select('id, name, type, metadata, end_date')
      .in('id', unseen)
      .eq('status', 'completed')
      .gte('end_date', new Date(now.getTime() - (PENDING_DAYS + 1) * 86_400_000).toISOString());
    if (cErr) throw cErr;
    const cutoff = now.getTime() - PENDING_DAYS * 86_400_000;
    return (circles ?? [])
      .filter((c) => isSnapshot(c.metadata?.wrapup) && Date.parse(c.metadata.wrapup.finalized_at) >= cutoff)
      .sort((a, b) => Date.parse(b.metadata.wrapup.finalized_at) - Date.parse(a.metadata.wrapup.finalized_at))
      .slice(0, 5)
      .map((c) => wrapupFor(c, c.metadata.wrapup, viewerId, false));
  }

  static async markSeen(circleId: string, viewerId: string): Promise<boolean> {
    const db = createAdminSupabase();
    const { data: member } = await db.from('fitcircle_members').select('id, metadata').eq('fitcircle_id', circleId).eq('user_id', viewerId).maybeSingle();
    if (!member) return false;
    if (member.metadata?.wrapup_seen_at) return true;
    const { error } = await db
      .from('fitcircle_members')
      .update({ metadata: { ...(member.metadata ?? {}), wrapup_seen_at: new Date().toISOString() } })
      .eq('id', member.id);
    if (error) throw error;
    return true;
  }

  // ------------------------------------------------------------------ helpers

  private static async memberZones(circleId: string): Promise<string[]> {
    const db = createAdminSupabase();
    const { data, error } = await db.from('fitcircle_members').select('user_id').eq('fitcircle_id', circleId).eq('status', 'active');
    if (error) throw error;
    const profiles = await this.profiles((data ?? []).map((m) => m.user_id));
    return [...profiles.values()].map((p) => p.timezone).filter((z) => typeof z === 'string' && z && z !== 'UTC');
  }

  private static async profiles(ids: string[]): Promise<Map<string, Row>> {
    const out = new Map<string, Row>();
    if (ids.length === 0) return out;
    const db = createAdminSupabase();
    const { data, error } = await db.from('profiles').select('id, email, display_name, timezone, preferences').in('id', ids);
    if (error) throw error;
    for (const p of data ?? []) out.set(lower(p.id), p);
    return out;
  }
}

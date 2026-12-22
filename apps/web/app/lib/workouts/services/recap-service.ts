/**
 * Weekly training recap (docs/WORKOUTS_SPEC.md §3.10, §6.9, §8.7 recap note, §10.2).
 *
 * Free: sessions done vs planned, consistency, PRs, template note; volume / e1RM trends / proposals
 * locked (null / []). Pro: + muscle volume vs band, e1RM trends, `ready_to_increase` /
 * `deload_done` highlights, live pending proposals, cached Fitzy note. Cached per (user, week) in
 * `workout_weekly_recaps` (payload without proposals; proposals are read live).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { addDays, mondayOf, volumeBand, volumeReport, workingSets, epley, type PerformedSet } from '@/lib/workouts/engine';
import type {
  ExerciseProgressRow,
  FitzyTrainingProposalRow,
  PersonalRecordRow,
  Proposal,
  RecapHighlight,
  WeeklyRecap,
} from '@/lib/workouts/types';

import { check, loadExercises, localParts, round2, toExerciseRef, unknownExerciseRef, type ExerciseRecord } from './sessions-common';
import { loadActivePlan, loadPlanTree, loadTrainingProfile, sessionsPlanned } from './sessions-plan';
import { hardSetsOf, loadLogsInRange, resolveWeek, type RangeLog } from './volume-service';

export const RECAP_TEMPLATE_NOTE = 'Solid week. Keep showing up and the numbers will follow.';
const CONSISTENCY_LOOKBACK_WEEKS = 52;
const E1RM_TREND_LOOKBACK_DAYS = 56;
const MAX_TRENDS = 5;
const INCREASE_REASONS = new Set(['increase', 'increase_double', 'linear_increase', 'cap_applied']);

/**
 * Default recap week (§3.10): the most recent completed week; from Sunday 17:00 local the
 * current week counts as complete.
 */
export function defaultRecapWeek(now: Date, timezone: string): string {
  const local = localParts(now, timezone);
  const monday = mondayOf(local.date);
  return local.isoWeekday === 7 && local.hour >= 17 ? monday : addDays(monday, -7);
}

/** Consecutive Monday-weeks ending with `week` that have ≥ 1 completed session (pure). */
export function consistencyWeeks(sessionDates: readonly string[], week: string): number {
  const weeks = new Set(sessionDates.map((d) => mondayOf(d)));
  let n = 0;
  for (let w = week; weeks.has(w); w = addDays(w, -7)) n += 1;
  return n;
}

function bestE1rm(logs: readonly RangeLog[], exerciseId: string): number | null {
  let best: number | null = null;
  for (const l of logs) {
    for (const t of l.tree) {
      if (t.row.exercise_id !== exerciseId || t.exercise?.tracking_type !== 'weight_reps') continue;
      for (const s of workingSets(t.sets as PerformedSet[])) {
        const e = epley(Number(s.weight_kg ?? 0), Number(s.reps ?? 0));
        if (e !== null && (best === null || e > best)) best = e;
      }
    }
  }
  return best === null ? null : round2(best);
}

const PREVIEW_KINDS = new Set<string>(['new_plan', 'new_block', 'reduce_days']);

export function proposalDto(row: FitzyTrainingProposalRow): Proposal {
  const diff = row.diff as { ops?: Proposal['ops']; profile?: { changes?: unknown } } | null;
  const changes = diff?.profile?.changes;
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    status: row.status,
    plan_id: row.plan_id,
    week_of: row.week_of,
    title: row.title,
    rationale: row.rationale,
    ops: Array.isArray(diff?.ops) ? diff.ops : [],
    // PlanDraft previews (new_plan / new_block / reduce_days) are built by the proposals service.
    preview: null,
    profile_changes: Array.isArray(changes) ? (changes as Proposal['profile_changes']) : [],
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

export class WorkoutRecapService {
  static async weekly(
    userId: string,
    weekParam: string | undefined,
    timezone: string,
    opts: { now?: Date; cache?: boolean } = {},
    sb: SupabaseClient = createAdminSupabase()
  ): Promise<WeeklyRecap> {
    const now = opts.now ?? new Date();
    const week = weekParam ? resolveWeek(weekParam, timezone, now) : defaultRecapWeek(now, timezone);
    const weekEnd = addDays(week, 6);
    const [analytics, progression, profile, plan] = await Promise.all([
      EntitlementService.isFeatureAllowed(userId, 'workouts_analytics').catch(() => false),
      EntitlementService.isFeatureAllowed(userId, 'workouts_progression').catch(() => false),
      loadTrainingProfile(sb, userId).catch(() => null),
      loadActivePlan(sb, userId).catch(() => null),
    ]);

    const weekLogs = await loadLogsInRange(sb, userId, week, weekEnd, { structuredOnly: true });
    const weekLogIds = weekLogs.map((l) => l.id);

    // Consistency: completed structured sessions over the last year.
    const histRes = await sb
      .from('exercise_logs')
      .select('exercise_date')
      .eq('user_id', userId)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .eq('has_exercise_log', true)
      .gte('exercise_date', addDays(week, -7 * CONSISTENCY_LOOKBACK_WEEKS))
      .lte('exercise_date', weekEnd)
      .limit(2000);
    const dates = ((check(histRes, 'recap.history') as { exercise_date: string }[] | null) ?? []).map((r) => r.exercise_date);

    // PRs of the week (non-baseline).
    const prRows: PersonalRecordRow[] = [];
    if (weekLogIds.length > 0) {
      const res = await sb
        .from('personal_records')
        .select('exercise_id, kind, value, previous_value, exercise_log_id, achieved_at')
        .eq('user_id', userId)
        .in('exercise_log_id', weekLogIds)
        .not('previous_value', 'is', null);
      prRows.push(...((check(res, 'recap.prs') as PersonalRecordRow[] | null) ?? []));
    }

    const exerciseIds = new Set<string>(prRows.map((r) => r.exercise_id));
    for (const l of weekLogs) for (const t of l.tree) exerciseIds.add(t.row.exercise_id);
    const exercises = await loadExercises(sb, [...exerciseIds]);
    const ref = (id: string) => {
      const e = exercises.get(id);
      return e ? toExerciseRef(e) : unknownExerciseRef(id);
    };

    const tree = plan ? await loadPlanTree(sb, plan).catch(() => null) : null;
    const band = volumeBand(profile?.experience ?? null);

    // Pro: e1RM trends (best e1RM this week vs the best in the preceding 8 weeks).
    let trends: WeeklyRecap['e1rm_trends'] = null;
    if (analytics) {
      const before = await loadLogsInRange(sb, userId, addDays(week, -E1RM_TREND_LOOKBACK_DAYS), addDays(week, -1), { structuredOnly: true });
      trends = [...exerciseIds]
        .map((id) => ({ id, end: bestE1rm(weekLogs, id), start: bestE1rm(before, id) }))
        .filter((t): t is { id: string; end: number; start: number } => t.end !== null && t.start !== null)
        .sort((a, b) => b.end - b.start - (a.end - a.start))
        .slice(0, MAX_TRENDS)
        .map((t) => ({ exercise: ref(t.id), start_kg: t.start, end_kg: t.end }));
    }

    // Highlights (informational).
    const highlights: RecapHighlight[] = [];
    const prByExercise = new Map<string, PersonalRecordRow>();
    for (const r of prRows) if (!prByExercise.has(r.exercise_id)) prByExercise.set(r.exercise_id, r);
    for (const r of [...prByExercise.values()].slice(0, 3)) {
      highlights.push({ kind: 'pr', exercise: ref(r.exercise_id), text: `New best on ${ref(r.exercise_id).name}.` });
    }
    if (progression && weekLogIds.length > 0) {
      const res = await sb
        .from('exercise_progress')
        .select('exercise_id, last_decision, last_evaluated_log_id, last_deload_at')
        .eq('user_id', userId)
        .in('last_evaluated_log_id', weekLogIds);
      const rows = (check(res, 'recap.progress') as Pick<ExerciseProgressRow, 'exercise_id' | 'last_decision' | 'last_deload_at'>[] | null) ?? [];
      const missing = rows.map((r) => r.exercise_id).filter((id) => !exercises.has(id));
      if (missing.length > 0) for (const [k, v] of await loadExercises(sb, missing)) exercises.set(k, v);
      const seen = new Set<string>();
      for (const r of rows) {
        if (seen.has(r.exercise_id)) continue;
        if (r.last_decision && INCREASE_REASONS.has(r.last_decision.reason)) {
          seen.add(r.exercise_id);
          highlights.push({ kind: 'ready_to_increase', exercise: ref(r.exercise_id), text: `${ref(r.exercise_id).name} is ready to go up next session.` });
        }
      }
      if (rows.some((r) => r.last_deload_at && r.last_deload_at >= week && r.last_deload_at <= weekEnd)) {
        highlights.push({ kind: 'deload_done', exercise: null, text: 'Lighter reset done. Time to build back up.' });
      }
    }

    // Proposals (Pro; read live).
    let proposals: Proposal[] = [];
    if (progression) {
      const res = await sb
        .from('fitzy_training_proposals')
        .select('*')
        .eq('user_id', userId)
        .eq('status', 'pending')
        .eq('week_of', week)
        .order('created_at', { ascending: true });
      const rows = ((check(res, 'recap.proposals') as FitzyTrainingProposalRow[] | null) ?? []).filter(
        (p) => !p.expires_at || Date.parse(p.expires_at) > now.getTime()
      );
      proposals = rows.map(proposalDto);
      // PlanDraft previews (new_plan / new_block / reduce_days) come from the proposals service, which
      // imports this module — hence the lazy import. A preview failure keeps `preview: null`.
      if (rows.some((r) => PREVIEW_KINDS.has(r.kind))) {
        try {
          const { WorkoutProposalService } = await import('./proposals-service');
          const ctx = { experience: profile?.experience ?? null, timezone };
          proposals = await Promise.all(rows.map((r) => (PREVIEW_KINDS.has(r.kind) ? WorkoutProposalService.toDto(userId, r, ctx) : proposalDto(r))));
        } catch (err) {
          console.warn('[WorkoutRecapService] proposal previews failed:', (err as Error)?.message ?? err);
        }
      }
    }

    // Recap note: cached Fitzy note for Pro, else the template.
    const cached = await sb.from('workout_weekly_recaps').select('fitzy_note, note_source').eq('user_id', userId).eq('week_of', week).maybeSingle();
    const cachedRow = cached.data as { fitzy_note: string | null; note_source: 'fitzy' | 'template' | null } | null;
    const note =
      progression && cachedRow?.fitzy_note && cachedRow.note_source === 'fitzy'
        ? { text: cachedRow.fitzy_note, source: 'fitzy' as const }
        : { text: RECAP_TEMPLATE_NOTE, source: 'template' as const };

    const recap: WeeklyRecap = {
      week_of: week,
      sessions_done: weekLogs.length,
      sessions_planned: tree ? sessionsPlanned(tree, profile) : null,
      consistency_weeks: consistencyWeeks(dates, week),
      prs: prRows.map((r) => ({ exercise: ref(r.exercise_id), kind: r.kind, value: Number(r.value) })),
      volume: analytics ? { band: { min: band.min, max: band.max }, muscles: volumeReport(hardSetsOf(weekLogs), band).map((m) => ({ muscle: m.muscle, hard_sets: m.hard_sets, status: m.status })) } : null,
      e1rm_trends: trends,
      highlights,
      proposals,
      fitzy_note: note,
      locked: { volume: !analytics, e1rm_trends: !analytics, proposals: !progression, fitzy_note: !progression },
    };

    // Cache completed weeks (payload without proposals).
    if (opts.cache !== false && weekEnd < localParts(now, timezone).date) {
      const { proposals: _p, ...payload } = recap;
      void _p;
      await sb
        .from('workout_weekly_recaps')
        .upsert(
          { user_id: userId, week_of: week, payload, ...(cachedRow ? {} : { fitzy_note: null, note_source: null }), updated_at: now.toISOString() },
          { onConflict: 'user_id,week_of' }
        )
        .then(({ error }) => error && console.error('[WorkoutRecapService] cache write failed:', error.message));
    }
    return recap;
  }
}

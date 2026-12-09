/**
 * Workout history (docs/WORKOUTS_SPEC.md §3.9): `GET /api/mobile/workouts/history`.
 *
 * Completed, non-deleted structured logs (`has_exercise_log = true`: live sessions and legacy
 * structured logs), newest first, offset cursor (same opaque codec as the library). Per item:
 * - live sessions with a stored v1 summary → working sets / volume / day name from the summary;
 * - legacy structured logs (no summary) → computed from their sets on read (never stored), with
 *   the same rules as the summary (§3.8: completed working sets, warm-ups and assisted excluded);
 * - `pr_count` = non-baseline `personal_records` rows of the log (same rule as `summary.prs`);
 * - `plan_name` from `workout_plans`, `day_name` from the summary, else the plan day.
 * Detail of one item = `GET /workouts/sessions/{id}` (§3.7).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createAdminSupabase } from '@/lib/supabase-admin';
import type { HistoryQuery } from '@/lib/workouts/schemas';
import type { ExerciseSetRow, HistoryItem, HistoryResponse, WorkoutExerciseRow } from '@/lib/workouts/types';

import { decodeCursor, encodeCursor } from './library-service';
import { check, chunks, loadExercises } from './sessions-common';
import { loadSetsFor, storedSummary, type SessionLog, type TreeExercise } from './sessions-store';
import { sessionVolumeKg, workingSetCount } from './summary-service';

const HISTORY_COLUMNS =
  'id, user_id, client_session_id, status, session_mode, plan_id, plan_day_id, started_at, ended_at, duration_minutes, ' +
  'perceived_effort, summary, exercise_date, is_deleted, created_at, has_exercise_log';

type HistoryLog = Pick<
  SessionLog,
  'id' | 'client_session_id' | 'plan_id' | 'plan_day_id' | 'duration_minutes' | 'summary' | 'exercise_date' | 'created_at' | 'started_at'
>;

/** Names of the user's own plans by id (another user's plan id resolves to nothing). */
async function planNames(sb: SupabaseClient, userId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const part of chunks([...new Set(ids.filter(Boolean))])) {
    const res = await sb.from('workout_plans').select('id, name').eq('user_id', userId).in('id', part);
    const rows = (check(res, 'history.workout_plans') as { id: string; name: string | null }[] | null) ?? [];
    for (const r of rows) if (r.name) out.set(r.id, r.name);
  }
  return out;
}

/** Names of plan days that belong to one of the user's plans. */
async function dayNames(sb: SupabaseClient, userId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const days: { id: string; name: string | null; plan_id: string }[] = [];
  for (const part of chunks([...new Set(ids.filter(Boolean))])) {
    const res = await sb.from('plan_days').select('id, name, plan_id').in('id', part);
    days.push(...((check(res, 'history.plan_days') as typeof days | null) ?? []));
  }
  const owned = new Set<string>();
  for (const part of chunks([...new Set(days.map((d) => d.plan_id))])) {
    const res = await sb.from('workout_plans').select('id').eq('user_id', userId).in('id', part);
    for (const r of (check(res, 'history.day_owners') as { id: string }[] | null) ?? []) owned.add(r.id);
  }
  const out = new Map<string, string>();
  for (const d of days) if (d.name && owned.has(d.plan_id)) out.set(d.id, d.name);
  return out;
}

/** Non-baseline PR rows per log. */
async function prCounts(sb: SupabaseClient, userId: string, logIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const part of chunks(logIds)) {
    const res = await sb
      .from('personal_records')
      .select('exercise_log_id, previous_value')
      .eq('user_id', userId)
      .in('exercise_log_id', part);
    const rows = (check(res, 'history.prs') as { exercise_log_id: string; previous_value: number | null }[] | null) ?? [];
    for (const r of rows) {
      if (r.previous_value === null || r.previous_value === undefined) continue;
      out.set(r.exercise_log_id, (out.get(r.exercise_log_id) ?? 0) + 1);
    }
  }
  return out;
}

/** Trees (sets + exercise records) for the logs that have no stored summary. */
async function legacyTrees(sb: SupabaseClient, logIds: readonly string[]): Promise<Map<string, TreeExercise[]>> {
  const out = new Map<string, TreeExercise[]>();
  if (logIds.length === 0) return out;
  const weRows: WorkoutExerciseRow[] = [];
  for (const part of chunks(logIds)) {
    const res = await sb.from('workout_exercises').select('id, exercise_log_id, exercise_id, position').in('exercise_log_id', part);
    weRows.push(...((check(res, 'history.we') as unknown as WorkoutExerciseRow[] | null) ?? []));
  }
  if (weRows.length === 0) return out;
  const sets = await loadSetsFor(sb, weRows.map((w) => w.id));
  const exercises = await loadExercises(sb, weRows.map((w) => w.exercise_id));
  for (const row of weRows) {
    const list = out.get(row.exercise_log_id) ?? [];
    list.push({ row, sets: (sets.get(row.id) ?? []), exercise: exercises.get(row.exercise_id) ?? null });
    out.set(row.exercise_log_id, list);
  }
  return out;
}

export const WorkoutHistoryService = {
  async list(userId: string, query: HistoryQuery, sb: SupabaseClient = createAdminSupabase()): Promise<HistoryResponse> {
    const limit = query.limit;
    const offset = decodeCursor(query.cursor);
    const res = await sb
      .from('exercise_logs')
      .select(HISTORY_COLUMNS)
      .eq('user_id', userId)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .eq('has_exercise_log', true)
      .order('exercise_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit); // one extra row → next_cursor
    const rows = ((check(res, 'history.logs') as unknown as HistoryLog[] | null) ?? []).slice();
    // Stable newest-first order even where the store ignores the secondary sort.
    rows.sort(
      (a, b) =>
        b.exercise_date.localeCompare(a.exercise_date) ||
        String(b.started_at ?? b.created_at).localeCompare(String(a.started_at ?? a.created_at))
    );
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    if (page.length === 0) return { items: [], next_cursor: null };

    const ids = page.map((r) => r.id);
    const withoutSummary = page.filter((r) => !storedSummary(r as SessionLog)).map((r) => r.id);
    const [plans, days, prs, trees] = await Promise.all([
      planNames(sb, userId, page.map((r) => r.plan_id).filter((x): x is string => !!x)),
      dayNames(sb, userId, page.map((r) => r.plan_day_id).filter((x): x is string => !!x)),
      prCounts(sb, userId, ids),
      legacyTrees(sb, withoutSummary),
    ]);

    const items: HistoryItem[] = page.map((log) => {
      const summary = storedSummary(log as SessionLog);
      const tree = trees.get(log.id) ?? [];
      return {
        id: log.id,
        client_session_id: log.client_session_id ?? null,
        date: log.exercise_date,
        day_name: summary?.day_name ?? (log.plan_day_id ? (days.get(log.plan_day_id) ?? null) : null),
        plan_name: log.plan_id ? (plans.get(log.plan_id) ?? null) : null,
        duration_minutes: Number(log.duration_minutes ?? 0),
        working_sets: summary ? Number(summary.working_sets ?? 0) : workingSetCount(tree),
        volume_kg: summary ? Number(summary.volume_kg ?? 0) : sessionVolumeKg(tree),
        pr_count: prs.get(log.id) ?? 0,
        source: log.client_session_id ? 'session' : 'log',
      };
    });
    return { items, next_cursor: hasMore ? encodeCursor(offset + limit) : null };
  },
};

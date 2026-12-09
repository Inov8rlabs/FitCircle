/**
 * Personal records persistence (docs/WORKOUTS_SPEC.md §7.2, §7.3) on top of the pure detector
 * (`@/lib/workouts/engine` prs.ts).
 *
 * - `recordForLog(userId, logId)`: lazy baseline chain for exercises with no rows yet, then the
 *   log's records versus the current bests (every OTHER completed log of that exercise), written
 *   idempotently (this log's rows are replaced). Used by finish, the legacy create and the legacy
 *   update (§3.12.3, §3.12.5).
 * - `recomputeForExercises` / `deleteForLog`: rebuild whole chains after a legacy edit / delete.
 * - `timeline`: GET /workouts/prs.
 *
 * The chain math lives in `buildChainRows` (pure; shared with scripts/workouts/backfill-prs.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createAdminSupabase } from '@/lib/supabase-admin';
import { buildPrChain, detectPrs, historyFromLogs, prKindsFor, type PerformedSet, type PrRecord, type TrackingType } from '@/lib/workouts/engine';
import type { CurrentPr, PersonalRecordRow, PrKind, PrTimelineItem, PrsResponse } from '@/lib/workouts/types';

import { check, chunks, loadExercises, localNoonIso, toExerciseRef, unknownExerciseRef } from './sessions-common';
import { loadSetsFor } from './sessions-store';

/** Lazy baseline / recompute cap (§7.3). */
export const PR_CHAIN_MAX_LOGS = 500;
/** Upper bound of completed structured logs read per user for history. */
const HISTORY_LOG_LIMIT = 5000;

export interface HistoryLog {
  log_id: string;
  exercise_date: string;
  started_at: string | null;
  created_at: string | null;
  ended_at: string | null;
  sets: PerformedSet[];
}

export interface RecordedPr {
  exercise_id: string;
  kind: PrKind;
  value: number;
  previous_value: number | null;
  weight_kg: number | null;
  reps: number | null;
  set_id: string | null;
  achieved_at: string;
}

type PrInsert = Omit<PersonalRecordRow, 'id' | 'created_at'>;

/** Chronological order for chains (§7.3): exercise_date, started_at, created_at. */
export function chronological<T extends Pick<HistoryLog, 'exercise_date' | 'started_at' | 'created_at'>>(logs: readonly T[]): T[] {
  const key = (l: T) => `${l.exercise_date}|${l.started_at ?? ''}|${l.created_at ?? ''}`;
  return [...logs].sort((a, b) => key(a).localeCompare(key(b)));
}

function achievedAt(rec: Pick<PrRecord, 'completed_at'>, log: Pick<HistoryLog, 'ended_at' | 'exercise_date'>, timezone: string): string {
  return rec.completed_at ?? log.ended_at ?? localNoonIso(log.exercise_date, timezone);
}

function toRow(userId: string, exerciseId: string, log: HistoryLog, rec: PrRecord, isBackfill: boolean, timezone: string): PrInsert {
  return {
    user_id: userId,
    exercise_id: exerciseId,
    kind: rec.kind,
    value: rec.value,
    weight_kg: rec.weight_kg,
    reps: rec.reps,
    previous_value: rec.previous_value,
    set_id: rec.set_id,
    exercise_log_id: log.log_id,
    achieved_at: achievedAt(rec, log, timezone),
    is_backfill: isBackfill,
  };
}

/** Every record event of an exercise's chain (pure; §7.3 lazy baseline / recompute / bulk backfill). */
export function buildChainRows(
  userId: string,
  exerciseId: string,
  tracking: TrackingType,
  logs: readonly HistoryLog[],
  timezone: string
): PrInsert[] {
  const ordered = chronological(logs).slice(-PR_CHAIN_MAX_LOGS);
  const byId = new Map(ordered.map((l) => [l.log_id, l]));
  const out: PrInsert[] = [];
  for (const { log_id, records } of buildPrChain(tracking, ordered)) {
    for (const rec of records) out.push(toRow(userId, exerciseId, byId.get(log_id)!, rec, true, timezone));
  }
  return out;
}

/**
 * Completed structured logs of a user, grouped per exercise (only `exerciseIds`), each log with
 * the sets of that exercise in it (an exercise listed twice in one log is merged).
 */
export async function loadExerciseHistory(
  sb: SupabaseClient,
  userId: string,
  exerciseIds: readonly string[]
): Promise<Map<string, HistoryLog[]>> {
  const out = new Map<string, HistoryLog[]>();
  if (exerciseIds.length === 0) return out;
  const logsRes = await sb
    .from('exercise_logs')
    .select('id, exercise_date, started_at, created_at, ended_at')
    .eq('user_id', userId)
    .eq('status', 'completed')
    .eq('is_deleted', false)
    .eq('has_exercise_log', true)
    .order('exercise_date', { ascending: false })
    .limit(HISTORY_LOG_LIMIT);
  const logs = (check(logsRes, 'history.logs') as Array<{ id: string; exercise_date: string; started_at: string | null; created_at: string | null; ended_at: string | null }> | null) ?? [];
  if (logs.length === 0) return out;
  const logById = new Map(logs.map((l) => [l.id, l]));

  const weRows: Array<{ id: string; exercise_log_id: string; exercise_id: string }> = [];
  for (const part of chunks(logs.map((l) => l.id))) {
    const res = await sb
      .from('workout_exercises')
      .select('id, exercise_log_id, exercise_id')
      .in('exercise_log_id', part)
      .in('exercise_id', [...exerciseIds]);
    weRows.push(...((check(res, 'history.we') as typeof weRows | null) ?? []));
  }
  const sets = await loadSetsFor(sb, weRows.map((w) => w.id));

  const grouped = new Map<string, Map<string, HistoryLog>>();
  for (const we of weRows) {
    const log = logById.get(we.exercise_log_id);
    if (!log) continue;
    const perEx = grouped.get(we.exercise_id) ?? new Map<string, HistoryLog>();
    const entry =
      perEx.get(log.id) ??
      ({ log_id: log.id, exercise_date: log.exercise_date, started_at: log.started_at, created_at: log.created_at, ended_at: log.ended_at, sets: [] } as HistoryLog);
    entry.sets.push(...((sets.get(we.id) ?? []) as PerformedSet[]));
    perEx.set(log.id, entry);
    grouped.set(we.exercise_id, perEx);
  }
  for (const [exId, perEx] of grouped) out.set(exId, chronological([...perEx.values()]));
  return out;
}

export class PersonalRecordService {
  /**
   * PRs for one log (§7.2). Returns the non-baseline records (for the session summary).
   * Idempotent: the log's own rows are replaced on every call.
   */
  static async recordForLog(
    userId: string,
    logId: string,
    opts: { supabase?: SupabaseClient; timezone?: string } = {}
  ): Promise<RecordedPr[]> {
    const sb = opts.supabase ?? createAdminSupabase();
    const timezone = opts.timezone ?? 'UTC';
    const logRes = await sb
      .from('exercise_logs')
      .select('id, user_id, exercise_date, started_at, created_at, ended_at, status, is_deleted')
      .eq('id', logId)
      .eq('user_id', userId)
      .maybeSingle();
    const log = check(logRes, 'prs.log') as { id: string; exercise_date: string; started_at: string | null; created_at: string | null; ended_at: string | null; status?: string; is_deleted?: boolean } | null;
    if (!log || log.is_deleted === true || (log.status && log.status !== 'completed')) return [];

    const weRes = await sb.from('workout_exercises').select('id, exercise_id').eq('exercise_log_id', logId);
    const weRows = (check(weRes, 'prs.we') as Array<{ id: string; exercise_id: string }> | null) ?? [];
    if (weRows.length === 0) {
      check(await sb.from('personal_records').delete().eq('exercise_log_id', logId), 'prs.clear');
      return [];
    }
    const setsByWe = await loadSetsFor(sb, weRows.map((w) => w.id));
    const exercises = await loadExercises(sb, weRows.map((w) => w.exercise_id));

    const current = new Map<string, PerformedSet[]>();
    for (const we of weRows) current.set(we.exercise_id, [...(current.get(we.exercise_id) ?? []), ...((setsByWe.get(we.id) ?? []) as PerformedSet[])]);
    const eligible = [...current.keys()].filter((id) => prKindsFor((exercises.get(id)?.tracking_type ?? 'weight_reps') as TrackingType).length > 0);

    // Rows from an earlier finish of this log are replaced (re-finish / late finish / legacy edit).
    check(await sb.from('personal_records').delete().eq('exercise_log_id', logId), 'prs.replace');
    if (eligible.length === 0) return [];

    const history = await loadExerciseHistory(sb, userId, eligible);
    const existingRes = await sb.from('personal_records').select('exercise_id').eq('user_id', userId).in('exercise_id', eligible).limit(10_000);
    const hasRows = new Set(((check(existingRes, 'prs.existing') as Array<{ exercise_id: string }> | null) ?? []).map((r) => r.exercise_id));

    const thisLog: HistoryLog = { log_id: log.id, exercise_date: log.exercise_date, started_at: log.started_at, created_at: log.created_at, ended_at: log.ended_at, sets: [] };
    const inserts: PrInsert[] = [];
    const out: RecordedPr[] = [];
    for (const exerciseId of eligible) {
      const tracking = (exercises.get(exerciseId)?.tracking_type ?? 'weight_reps') as TrackingType;
      const others = (history.get(exerciseId) ?? []).filter((l) => l.log_id !== logId);
      // Lazy baseline (§7.3): first time this exercise meets the PR table.
      if (!hasRows.has(exerciseId) && others.length > 0) {
        const chain = buildChainRows(userId, exerciseId, tracking, others, timezone);
        for (const part of chunks(chain, 500)) {
          check(
            await sb.from('personal_records').upsert(part, { onConflict: 'exercise_log_id,exercise_id,kind', ignoreDuplicates: true }),
            'prs.baseline'
          );
        }
      }
      const records = detectPrs(tracking, current.get(exerciseId) ?? [], historyFromLogs(tracking, others.slice(-PR_CHAIN_MAX_LOGS)));
      for (const rec of records) {
        const row = toRow(userId, exerciseId, thisLog, rec, false, timezone);
        inserts.push(row);
        if (!rec.is_baseline) {
          out.push({
            exercise_id: exerciseId,
            kind: rec.kind,
            value: rec.value,
            previous_value: rec.previous_value,
            weight_kg: rec.weight_kg,
            reps: rec.reps,
            set_id: rec.set_id,
            achieved_at: row.achieved_at,
          });
        }
      }
    }
    if (inserts.length > 0) {
      check(await sb.from('personal_records').upsert(inserts, { onConflict: 'exercise_log_id,exercise_id,kind' }), 'prs.insert');
    }
    return out;
  }

  /** Rebuild whole chains (§7.3 recompute): legacy edit or delete of a log. */
  static async recomputeForExercises(
    userId: string,
    exerciseIds: readonly string[],
    opts: { supabase?: SupabaseClient; timezone?: string } = {}
  ): Promise<number> {
    const sb = opts.supabase ?? createAdminSupabase();
    const ids = [...new Set(exerciseIds)];
    if (ids.length === 0) return 0;
    const exercises = await loadExercises(sb, ids);
    const history = await loadExerciseHistory(sb, userId, ids);
    let written = 0;
    for (const exerciseId of ids) {
      check(await sb.from('personal_records').delete().eq('user_id', userId).eq('exercise_id', exerciseId), 'prs.recompute.delete');
      const tracking = (exercises.get(exerciseId)?.tracking_type ?? 'weight_reps') as TrackingType;
      if (prKindsFor(tracking).length === 0) continue;
      const rows = buildChainRows(userId, exerciseId, tracking, history.get(exerciseId) ?? [], opts.timezone ?? 'UTC');
      for (const part of chunks(rows, 500)) {
        check(await sb.from('personal_records').upsert(part, { onConflict: 'exercise_log_id,exercise_id,kind', ignoreDuplicates: true }), 'prs.recompute.insert');
      }
      written += rows.length;
    }
    return written;
  }

  /** A log was deleted / discarded: drop its rows and rebuild the affected chains (§3.12.4). */
  static async deleteForLog(userId: string, logId: string, opts: { supabase?: SupabaseClient; timezone?: string } = {}): Promise<void> {
    const sb = opts.supabase ?? createAdminSupabase();
    const res = await sb.from('personal_records').select('exercise_id').eq('user_id', userId).eq('exercise_log_id', logId);
    const affected = [...new Set(((check(res, 'prs.forLog') as Array<{ exercise_id: string }> | null) ?? []).map((r) => r.exercise_id))];
    check(await sb.from('personal_records').delete().eq('user_id', userId).eq('exercise_log_id', logId), 'prs.deleteLog');
    if (affected.length > 0) await this.recomputeForExercises(userId, affected, { supabase: sb, timezone: opts.timezone });
  }

  /** Non-baseline records of one log (summary computed on read). */
  static async recordsForLog(sb: SupabaseClient, userId: string, logId: string): Promise<RecordedPr[]> {
    const res = await sb
      .from('personal_records')
      .select('exercise_id, kind, value, previous_value, weight_kg, reps, set_id, achieved_at')
      .eq('user_id', userId)
      .eq('exercise_log_id', logId)
      .not('previous_value', 'is', null);
    return ((check(res, 'prs.recordsForLog') as RecordedPr[] | null) ?? []).map((r) => ({
      ...r,
      value: Number(r.value),
      previous_value: r.previous_value == null ? null : Number(r.previous_value),
      weight_kg: r.weight_kg == null ? null : Number(r.weight_kg),
    }));
  }

  /** GET /workouts/prs (§3.9): timeline (newest first, baselines excluded) + current bests. */
  static async timeline(userId: string, query: { exerciseId?: string; limit: number }, sb: SupabaseClient = createAdminSupabase()): Promise<PrsResponse> {
    let q = sb
      .from('personal_records')
      .select('exercise_id, kind, value, weight_kg, reps, previous_value, achieved_at, exercise_log_id')
      .eq('user_id', userId)
      .not('previous_value', 'is', null);
    if (query.exerciseId) q = q.eq('exercise_id', query.exerciseId);
    const timelineRows = (check(await q.order('achieved_at', { ascending: false }).limit(query.limit), 'prs.timeline') as PersonalRecordRow[] | null) ?? [];

    let c = sb.from('personal_records').select('exercise_id, kind, value, weight_kg, reps, achieved_at, created_at').eq('user_id', userId);
    if (query.exerciseId) c = c.eq('exercise_id', query.exerciseId);
    const allRows = (check(await c.order('achieved_at', { ascending: false }).limit(10_000), 'prs.current') as PersonalRecordRow[] | null) ?? [];
    const currentByKey = new Map<string, PersonalRecordRow>();
    for (const r of allRows) {
      const key = `${r.exercise_id}:${r.kind}`;
      const prev = currentByKey.get(key);
      // Newest row per (exercise, kind); ties on achieved_at → the larger value.
      if (!prev || r.achieved_at > prev.achieved_at || (r.achieved_at === prev.achieved_at && Number(r.value) > Number(prev.value))) currentByKey.set(key, r);
    }

    const exercises = await loadExercises(sb, timelineRows.map((r) => r.exercise_id));
    const items: PrTimelineItem[] = timelineRows.map((r) => {
      const ex = exercises.get(r.exercise_id);
      return {
        exercise: ex ? toExerciseRef(ex) : unknownExerciseRef(r.exercise_id),
        kind: r.kind,
        value: Number(r.value),
        weight_kg: r.weight_kg == null ? null : Number(r.weight_kg),
        reps: r.reps ?? null,
        previous_value: r.previous_value == null ? null : Number(r.previous_value),
        achieved_at: r.achieved_at,
        exercise_log_id: r.exercise_log_id,
      };
    });
    const current: CurrentPr[] = [...currentByKey.values()]
      .sort((a, b) => b.achieved_at.localeCompare(a.achieved_at))
      .map((r) => ({
        exercise_id: r.exercise_id,
        kind: r.kind,
        value: Number(r.value),
        weight_kg: r.weight_kg == null ? null : Number(r.weight_kg),
        reps: r.reps ?? null,
        achieved_at: r.achieved_at,
      }));
    return { items, current };
  }
}

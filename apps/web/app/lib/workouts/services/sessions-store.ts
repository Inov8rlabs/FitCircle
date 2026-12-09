/**
 * Live-session persistence (docs/WORKOUTS_SPEC.md §3.7): exercise_logs header rows addressed by
 * `client_session_id`, client-id upserts of workout_exercises / exercise_sets, ownership checks
 * (`ID_CONFLICT`), rollups, and the Session DTO.
 *
 * No nested PostgREST selects: every relation is read with its own query so the service is
 * testable with the in-memory fake and never depends on FK embed names.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type {
  EndedReason,
  Effort,
  ExerciseSetRow,
  Session,
  SessionExercise,
  SessionExerciseWriteInput,
  SessionMode,
  SessionStatus,
  SessionSummary,
  WorkoutExerciseRow,
  WorkoutSetType,
} from '@/lib/workouts/types';
import { WORKING_SET_TYPES } from '@/lib/workouts/types';

import {
  WorkoutHttpError,
  badRequest,
  check,
  chunks,
  exerciseVisibleTo,
  loadExercises,
  num,
  round2,
  toExerciseRef,
  unknownExerciseRef,
  type ExerciseRecord,
} from './sessions-common';

// ============================================================================
// Rows
// ============================================================================

export const SESSION_LOG_COLUMNS =
  'id, user_id, client_session_id, status, session_mode, plan_id, plan_day_id, started_at, ended_at, last_activity_at, ' +
  'duration_minutes, perceived_effort, summary, exercise_date, is_deleted, created_at, notes, healthkit_workout_id, ' +
  'source, source_platform, exercise_type, category, counts_as_checkin, has_exercise_log, total_sets, total_volume_kg';

export interface SessionLog {
  id: string;
  user_id: string;
  client_session_id: string | null;
  status: SessionStatus;
  session_mode: SessionMode | null;
  plan_id: string | null;
  plan_day_id: string | null;
  started_at: string | null;
  ended_at: string | null;
  last_activity_at: string | null;
  duration_minutes: number;
  perceived_effort: number | null;
  /** Finished: SessionSummary (version 1). In progress: `{ pending: true, shortened_to_minutes }` or null. */
  summary: (Partial<SessionSummary> & { pending?: boolean }) | null;
  exercise_date: string;
  is_deleted: boolean;
  created_at: string;
  notes: string | null;
  healthkit_workout_id: string | null;
  source: string | null;
  source_platform?: string | null;
  exercise_type: string;
  category: string;
  counts_as_checkin: boolean;
  has_exercise_log: boolean | null;
  total_sets?: number | null;
  total_volume_kg?: number | null;
}

export interface TreeExercise {
  row: WorkoutExerciseRow;
  sets: ExerciseSetRow[];
  exercise: ExerciseRecord | null;
}

const WE_COLUMNS =
  'id, exercise_log_id, exercise_id, position, superset_group, notes, rest_seconds, created_at, plan_exercise_id, effort, ' +
  'swapped_from_exercise_id, ended_reason, updated_at';
const SET_COLUMNS =
  'id, workout_exercise_id, set_number, set_type, reps, weight_kg, duration_seconds, distance_meters, rpe, is_completed, ' +
  'created_at, target_reps, target_weight_kg, target_rir, target_seconds, completed_at, pain_flag, updated_at';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID_RE.test(s);

// ============================================================================
// Reads
// ============================================================================

export async function findLogByClientId(sb: SupabaseClient, userId: string, clientSessionId: string): Promise<SessionLog | null> {
  const res = await sb
    .from('exercise_logs')
    .select(SESSION_LOG_COLUMNS)
    .eq('user_id', userId)
    .eq('client_session_id', clientSessionId)
    .maybeSingle();
  return (check(res, 'findLogByClientId') as unknown as SessionLog | null) ?? null;
}

/** Server log id or client session id (§3.7 GET). */
export async function findLogByIdOrClientId(sb: SupabaseClient, userId: string, id: string): Promise<SessionLog | null> {
  const byId = await sb.from('exercise_logs').select(SESSION_LOG_COLUMNS).eq('user_id', userId).eq('id', id).maybeSingle();
  const row = check(byId, 'findLogById') as unknown as SessionLog | null;
  if (row) return row;
  return findLogByClientId(sb, userId, id);
}

/** The user's in-progress session (not deleted), optionally excluding one client session id. */
export async function findActiveLog(sb: SupabaseClient, userId: string, exceptClientSessionId?: string): Promise<SessionLog | null> {
  const res = await sb
    .from('exercise_logs')
    .select(SESSION_LOG_COLUMNS)
    .eq('user_id', userId)
    .eq('status', 'in_progress')
    .eq('is_deleted', false)
    .order('last_activity_at', { ascending: false })
    .limit(5);
  const rows = (check(res, 'findActiveLog') as unknown as SessionLog[] | null) ?? [];
  return rows.find((r) => r.client_session_id !== exceptClientSessionId) ?? null;
}

export async function loadTree(sb: SupabaseClient, logId: string): Promise<TreeExercise[]> {
  const weRes = await sb.from('workout_exercises').select(WE_COLUMNS).eq('exercise_log_id', logId);
  const weRows = ((check(weRes, 'loadTree.we') as unknown as WorkoutExerciseRow[] | null) ?? []).slice();
  if (weRows.length === 0) return [];
  const sets = await loadSetsFor(sb, weRows.map((w) => w.id));
  const exercises = await loadExercises(sb, weRows.map((w) => w.exercise_id));
  return weRows
    .sort((a, b) => a.position - b.position || String(a.created_at).localeCompare(String(b.created_at)))
    .map((row) => ({
      row,
      sets: (sets.get(row.id) ?? []).sort((a, b) => a.set_number - b.set_number),
      exercise: exercises.get(row.exercise_id) ?? null,
    }));
}

export async function loadSetsFor(sb: SupabaseClient, weIds: readonly string[]): Promise<Map<string, ExerciseSetRow[]>> {
  const out = new Map<string, ExerciseSetRow[]>();
  for (const part of chunks([...new Set(weIds)])) {
    const res = await sb.from('exercise_sets').select(SET_COLUMNS).in('workout_exercise_id', part);
    for (const s of (check(res, 'loadSets') as unknown as ExerciseSetRow[] | null) ?? []) {
      const list = out.get(s.workout_exercise_id) ?? [];
      list.push(normalizeSet(s));
      out.set(s.workout_exercise_id, list);
    }
  }
  return out;
}

function normalizeSet(s: ExerciseSetRow): ExerciseSetRow {
  return {
    ...s,
    reps: num(s.reps),
    weight_kg: num(s.weight_kg),
    duration_seconds: num(s.duration_seconds),
    distance_meters: num(s.distance_meters),
    rpe: num(s.rpe),
    target_reps: num(s.target_reps),
    target_weight_kg: num(s.target_weight_kg),
    target_rir: num(s.target_rir),
    target_seconds: num(s.target_seconds),
    is_completed: s.is_completed !== false,
    pain_flag: s.pain_flag === true,
    set_type: (s.set_type ?? 'normal'),
  };
}

/** The plan day's name, only when the day belongs to one of `userId`'s plans (never another user's). */
export async function dayNameOf(sb: SupabaseClient, planDayId: string | null, userId: string): Promise<string | null> {
  if (!planDayId) return null;
  const { data } = await sb.from('plan_days').select('name, plan_id').eq('id', planDayId).maybeSingle();
  const day = data as { name?: string | null; plan_id?: string | null } | null;
  if (!day?.name || !day.plan_id) return null;
  const owner = await sb.from('workout_plans').select('id').eq('id', day.plan_id).eq('user_id', userId).maybeSingle();
  return owner.data ? day.name : null;
}

export const isWorkingSet = (s: Pick<ExerciseSetRow, 'set_type' | 'is_completed'>) =>
  s.is_completed !== false && (WORKING_SET_TYPES as readonly string[]).includes(s.set_type ?? 'normal');

// ============================================================================
// DTO
// ============================================================================

export function toSession(log: SessionLog, tree: TreeExercise[], dayName: string | null): Session {
  const exercises: SessionExercise[] = tree.map(({ row, sets, exercise }) => ({
    id: row.id,
    exercise: exercise ? toExerciseRef(exercise) : unknownExerciseRef(row.exercise_id),
    plan_exercise_id: row.plan_exercise_id ?? null,
    position: row.position,
    superset_group: row.superset_group ?? null,
    rest_seconds: row.rest_seconds ?? null,
    effort: (row.effort) ?? null,
    swapped_from_exercise_id: row.swapped_from_exercise_id ?? null,
    ended_reason: (row.ended_reason) ?? null,
    notes: row.notes ?? null,
    sets: sets.map((s) => ({
      id: s.id,
      set_number: s.set_number,
      set_type: s.set_type,
      reps: s.reps,
      weight_kg: s.weight_kg,
      duration_seconds: s.duration_seconds,
      distance_meters: s.distance_meters,
      rpe: s.rpe,
      is_completed: s.is_completed !== false,
      completed_at: s.completed_at ?? null,
      target_reps: s.target_reps,
      target_weight_kg: s.target_weight_kg,
      target_rir: s.target_rir,
      target_seconds: s.target_seconds,
      pain_flag: s.pain_flag === true,
    })),
  }));
  return {
    id: log.id,
    client_session_id: log.client_session_id ?? null,
    status: log.status ?? 'completed',
    mode: log.session_mode ?? null,
    plan_id: log.plan_id ?? null,
    plan_day_id: log.plan_day_id ?? null,
    day_name: dayName,
    started_at: log.started_at ?? null,
    ended_at: log.ended_at ?? null,
    last_activity_at: log.last_activity_at ?? null,
    duration_minutes: Number(log.duration_minutes ?? 1),
    perceived_effort: log.perceived_effort ?? null,
    shortened_to_minutes: (log.summary?.shortened_to_minutes) ?? null,
    exercises,
  };
}

/** A finished summary (version 1) or null (pending stub / legacy). */
export function storedSummary(log: SessionLog): SessionSummary | null {
  const s = log.summary;
  if (!s || s.pending || s.version !== 1) return null;
  return s as SessionSummary;
}

// ============================================================================
// Writes
// ============================================================================

interface WriteOptions {
  /** Finish: skip sets with isCompleted = false (they are deleted, §3.7 step 2). */
  completedOnly?: boolean;
}

export interface WriteResult {
  exerciseIds: string[];
  setIds: string[];
  /** Incomplete working-type sets dropped by a finish snapshot (→ summary.planned_sets). */
  droppedPlannedSets: number;
}

/**
 * Upsert session-exercises + sets by their client ids (last write wins in request order).
 * Ownership: an existing row with that id must belong to this session → else `409 ID_CONFLICT`.
 */
export async function applyExerciseWrites(
  sb: SupabaseClient,
  userId: string,
  logId: string,
  writes: readonly SessionExerciseWriteInput[],
  opts: WriteOptions = {}
): Promise<WriteResult> {
  const result: WriteResult = { exerciseIds: [], setIds: [], droppedPlannedSets: 0 };
  if (writes.length === 0) return result;

  // 1. Exercise ids: visible catalog rows, or find-or-create the user's custom exercise.
  const catalog = await loadExercises(sb, [
    ...writes.map((w) => w.exerciseId).filter((x): x is string => !!x),
    ...writes.map((w) => w.swappedFromExerciseId).filter((x): x is string => !!x),
  ]);
  const errors: Record<string, string> = {};
  const resolved = new Map<string, string>(); // write id → exercise id
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i];
    if (w.exerciseId) {
      const row = catalog.get(w.exerciseId);
      if (!row || !exerciseVisibleTo(row, userId)) errors[`exercises.${i}.exerciseId`] = 'Unknown exercise';
      else resolved.set(w.id, row.id);
    } else if (w.customName) {
      resolved.set(w.id, await findOrCreateCustomExercise(sb, userId, w.customName, w.trackingType ?? 'weight_reps'));
    }
  }
  if (Object.keys(errors).length > 0) throw badRequest('Unknown exercise', errors);

  // 2. Plan exercise links must be the user's own (else dropped: an archived/edited plan must not block sync).
  const ownedPlanExercises = await ownedPlanExerciseIds(
    sb,
    userId,
    writes.map((w) => w.planExerciseId).filter((x): x is string => !!x)
  );

  // 3. Ownership of client ids.
  const weIds = writes.map((w) => w.id);
  const setIds = writes.flatMap((w) => w.sets.map((s) => s.id));
  const conflicts: string[] = [];
  const existingWe = new Map<string, string>(); // id → exercise_log_id
  for (const part of chunks(weIds)) {
    const res = await sb.from('workout_exercises').select('id, exercise_log_id').in('id', part);
    for (const r of (check(res, 'ownership.we') as { id: string; exercise_log_id: string }[] | null) ?? []) {
      existingWe.set(r.id, r.exercise_log_id);
      if (r.exercise_log_id !== logId) conflicts.push(r.id);
    }
  }
  if (setIds.length > 0) {
    const ownWe = new Set(await logWorkoutExerciseIds(sb, logId));
    for (const id of weIds) ownWe.add(id);
    for (const part of chunks(setIds)) {
      const res = await sb.from('exercise_sets').select('id, workout_exercise_id').in('id', part);
      for (const r of (check(res, 'ownership.sets') as { id: string; workout_exercise_id: string }[] | null) ?? []) {
        if (!ownWe.has(r.workout_exercise_id)) conflicts.push(r.id);
      }
    }
  }
  if (conflicts.length > 0) {
    throw new WorkoutHttpError(409, 'ID_CONFLICT', 'Some ids belong to another session', { ids: [...new Set(conflicts)] });
  }

  // 4. Upsert session-exercises, then sets.
  const now = new Date().toISOString();
  const weRows = writes.map((w) => ({
    id: w.id,
    exercise_log_id: logId,
    exercise_id: resolved.get(w.id)!,
    position: w.position,
    superset_group: w.supersetGroup ?? null,
    notes: w.notes ?? null,
    rest_seconds: w.restSeconds ?? null,
    plan_exercise_id: w.planExerciseId && ownedPlanExercises.has(w.planExerciseId) ? w.planExerciseId : null,
    effort: w.effort ?? null,
    swapped_from_exercise_id:
      w.swappedFromExerciseId && catalog.has(w.swappedFromExerciseId) && exerciseVisibleTo(catalog.get(w.swappedFromExerciseId)!, userId)
        ? w.swappedFromExerciseId
        : null,
    ended_reason: w.endedReason ?? null,
    updated_at: now,
  }));
  check(await sb.from('workout_exercises').upsert(weRows, { onConflict: 'id' }), 'upsert.we');
  result.exerciseIds = weRows.map((r) => r.id);

  const setRows: Record<string, unknown>[] = [];
  for (const w of writes) {
    for (const s of w.sets) {
      if (opts.completedOnly && !s.isCompleted) {
        if ((WORKING_SET_TYPES as readonly string[]).includes(s.setType)) result.droppedPlannedSets += 1;
        continue;
      }
      setRows.push({
        id: s.id,
        workout_exercise_id: w.id,
        set_number: s.setNumber,
        set_type: s.setType,
        reps: s.reps ?? null,
        weight_kg: s.weightKg ?? null,
        duration_seconds: s.durationSeconds ?? null,
        distance_meters: s.distanceMeters ?? null,
        rpe: s.rpe ?? null,
        is_completed: s.isCompleted,
        completed_at: s.completedAt ?? null,
        target_reps: s.targetReps ?? null,
        target_weight_kg: s.targetWeightKg ?? null,
        target_rir: s.targetRir ?? null,
        target_seconds: s.targetSeconds ?? null,
        pain_flag: s.painFlag === true,
        updated_at: now,
      });
    }
  }
  for (const part of chunks(setRows, 500)) {
    check(await sb.from('exercise_sets').upsert(part, { onConflict: 'id' }), 'upsert.sets');
  }
  result.setIds = setRows.map((r) => r.id as string);
  return result;
}

export async function logWorkoutExerciseIds(sb: SupabaseClient, logId: string): Promise<string[]> {
  const res = await sb.from('workout_exercises').select('id').eq('exercise_log_id', logId);
  return ((check(res, 'logWorkoutExerciseIds') as { id: string }[] | null) ?? []).map((r) => r.id);
}

/**
 * Delete this session's session-exercises (and their sets) by id. Ids that are not this log's rows
 * are ignored: the set delete has no log filter of its own, so caller-supplied ids are narrowed first.
 */
export async function deleteExercises(sb: SupabaseClient, logId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const own = new Map((await logWorkoutExerciseIds(sb, logId)).map((id) => [id.toLowerCase(), id]));
  const scoped = [...new Set(ids.map((id) => own.get(id.toLowerCase())).filter((id): id is string => !!id))];
  if (scoped.length === 0) return;
  for (const part of chunks(scoped)) {
    // Sets cascade in Postgres; deleted explicitly too so nothing depends on the FK action.
    check(await sb.from('exercise_sets').delete().in('workout_exercise_id', part), 'delete.sets');
    check(await sb.from('workout_exercises').delete().eq('exercise_log_id', logId).in('id', part), 'delete.we');
  }
}

/** Delete sets by id, only within this session's session-exercises. */
export async function deleteSets(sb: SupabaseClient, logId: string, setIds: readonly string[]): Promise<void> {
  if (setIds.length === 0) return;
  const own = await logWorkoutExerciseIds(sb, logId);
  if (own.length === 0) return;
  for (const part of chunks(setIds)) {
    check(await sb.from('exercise_sets').delete().in('id', part).in('workout_exercise_id', own), 'delete.setIds');
  }
}

/** Finish reconciliation (§3.7 step 2): drop rows of this session that are not in the snapshot. */
export async function pruneToSnapshot(sb: SupabaseClient, logId: string, keepExerciseIds: readonly string[], keepSetIds: readonly string[]): Promise<void> {
  // Postgres returns uuids lowercase; compare case-insensitively (ids are client-generated).
  const keepWe = new Set(keepExerciseIds.map((id) => id.toLowerCase()));
  const existing = await logWorkoutExerciseIds(sb, logId);
  await deleteExercises(sb, logId, existing.filter((id) => !keepWe.has(id.toLowerCase())));
  const remaining = existing.filter((id) => keepWe.has(id.toLowerCase()));
  if (remaining.length === 0) return;
  const keepSets = new Set(keepSetIds.map((id) => id.toLowerCase()));
  const sets = await loadSetsFor(sb, remaining);
  const doomed = [...sets.values()].flat().filter((s) => !keepSets.has(s.id.toLowerCase())).map((s) => s.id);
  for (const part of chunks(doomed)) check(await sb.from('exercise_sets').delete().in('id', part), 'prune.sets');
}

/** Rollups on exercise_logs (same definition as ExerciseService.recomputeRollups). */
export function rollupsFor(tree: TreeExercise[]): { exercise_count: number; total_sets: number; total_volume_kg: number; has_exercise_log: boolean } {
  let totalSets = 0;
  let volume = 0;
  for (const t of tree) {
    // Assisted: weight_kg is the assistance, never volume (§3.8, same as summary volume).
    const counts = t.exercise?.tracking_type !== 'assisted';
    for (const s of t.sets) {
      totalSets += 1;
      if (counts && s.set_type !== 'warmup' && s.is_completed !== false && s.reps != null && s.weight_kg != null) volume += s.reps * s.weight_kg;
    }
  }
  return { exercise_count: tree.length, total_sets: totalSets, total_volume_kg: round2(volume), has_exercise_log: tree.length > 0 };
}

// ============================================================================
// Helpers
// ============================================================================

async function ownedPlanExerciseIds(sb: SupabaseClient, userId: string, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return out;
  const pe = (check(await sb.from('plan_exercises').select('id, plan_day_id').in('id', unique), 'pe') as { id: string; plan_day_id: string }[] | null) ?? [];
  if (pe.length === 0) return out;
  const days = (check(await sb.from('plan_days').select('id, plan_id').in('id', [...new Set(pe.map((p) => p.plan_day_id))]), 'pd') as { id: string; plan_id: string }[] | null) ?? [];
  const plans = (check(await sb.from('workout_plans').select('id, user_id').in('id', [...new Set(days.map((d) => d.plan_id))]), 'wp') as { id: string; user_id: string }[] | null) ?? [];
  const ownedPlans = new Set(plans.filter((p) => p.user_id === userId).map((p) => p.id));
  const ownedDays = new Set(days.filter((d) => ownedPlans.has(d.plan_id)).map((d) => d.id));
  for (const p of pe) if (ownedDays.has(p.plan_day_id)) out.add(p.id);
  return out;
}

/** Same slug rule as ExerciseService.findOrCreateCustomExercise (legacy nested write). */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function findOrCreateCustomExercise(sb: SupabaseClient, userId: string, name: string, trackingType: string): Promise<string> {
  const slug = slugify(name);
  const existing = await sb
    .from('exercises')
    .select('id')
    .eq('created_by', userId)
    .eq('is_custom', true)
    .eq('is_deleted', false)
    .eq('slug', slug)
    .maybeSingle();
  const found = check(existing, 'custom.find') as { id: string } | null;
  if (found) return found.id;
  const created = await sb
    .from('exercises')
    .insert({ name, slug, tracking_type: trackingType, is_custom: true, is_public: false, created_by: userId })
    .select('id')
    .single();
  const row = check(created, 'custom.create') as { id: string } | null;
  if (!row) throw new Error('custom exercise create failed');
  return row.id;
}

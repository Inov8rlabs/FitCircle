/**
 * Today (docs/WORKOUTS_SPEC.md §3.6, §5): which day is due, its prescriptions (engine §6.7;
 * free users get last time, never an engine number), shorten preview (§5.6), Not today and
 * Swap day. On-the-fly re-adaptation (§5.5): exercises the current equipment / limitations
 * rule out are shown as their substitute (plan unchanged) or dropped with `no_equipment`.
 *
 * Recovery (Pro `workouts_analytics`, §6.10): on a workout day, `recovery.warnings` lists the
 * day's primary muscles that are fatigued and those exercises carry `caution: recovering`
 * (a pain caution wins). Fail-soft: a recovery error never breaks Today.
 */
import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import {
  adaptPlanFields,
  addDays,
  daysBetween,
  estimateDaySeconds,
  isOk,
  localDateOf,
  prescribeDay,
  recoveryReport,
  repSchemeKey,
  roundUpTo5Minutes,
  selectSubstitute,
  shortenDay,
  type DayPrescriptionInput,
  type ExercisePrescription,
  type PerformedSet,
  type ProgressState,
  type ShortenExercise,
} from '@/lib/workouts/engine';
import { MUSCLE_LABELS } from '@/lib/workouts/taxonomy';
import type {
  ActiveSessionRef,
  EndedReason,
  ExerciseProgressRow,
  ExerciseRow,
  LastTime,
  MuscleGroup,
  PlanDayRow,
  PlanExerciseRow,
  Prescription,
  SubstitutionReason,
  TodayResponse,
  WorkoutSetType,
} from '@/lib/workouts/types';

import { WorkoutAccessService } from './access-service';
import { WorkoutLibraryService, engineCatalog, toEngineExercise, toExerciseRef, type GlobalCatalog } from './library-service';
import { focusMuscles } from './plans-build';
import { badRequest, check, notFound } from './plans-http';
import { WorkoutPlanService, type LoadedPlan } from './plans-service';
import { TrainingProfileService, type TrainingContext } from './profile-service';
import { recoveryInputs } from './recovery-service';
import { isDeloadWeek, planWeekNumber, resolveSchedule } from './today-schedule';
import { loadLogsInRange } from './volume-service';

/** Completed logs scanned for "last time" (§5.3) and seeding (§6.3). */
const HISTORY_LOGS = 120;
const SEED_WINDOW_DAYS = 90;

export interface TodayOptions {
  minutes?: number;
  now?: Date;
}

// ============================================================================
// Data access
// ============================================================================

interface InProgressRow {
  id: string;
  client_session_id: string | null;
  started_at: string | null;
  created_at: string;
  plan_id: string | null;
  plan_day_id: string | null;
}

export interface LastSession {
  exercise_log_id: string;
  date: string;
  ended_reason: EndedReason | null;
  sets: (PerformedSet & { set_type: WorkoutSetType; duration_seconds: number | null })[];
}

/** Most recent completed session per exercise (any plan or freestyle), its completed sets in order. */
export async function lastSessionsFor(userId: string, exerciseIds: readonly string[]): Promise<Map<string, LastSession>> {
  const out = new Map<string, LastSession>();
  const ids = [...new Set(exerciseIds)];
  if (!ids.length) return out;
  const supabase = createAdminSupabase();
  const logs = (check(
    await supabase
      .from('exercise_logs')
      .select('id, exercise_date, started_at, created_at')
      .eq('user_id', userId)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .eq('has_exercise_log', true)
      .order('exercise_date', { ascending: false })
      .limit(HISTORY_LOGS)
  ) ?? []) as { id: string; exercise_date: string; started_at: string | null; created_at: string }[];
  if (!logs.length) return out;
  const logRank = new Map(
    [...logs]
      .sort(
        (a, b) =>
          b.exercise_date.localeCompare(a.exercise_date) ||
          String(b.started_at ?? b.created_at).localeCompare(String(a.started_at ?? a.created_at))
      )
      .map((l, i) => [l.id, i])
  );
  const logById = new Map(logs.map((l) => [l.id, l]));
  const wex = (check(
    await supabase
      .from('workout_exercises')
      .select('id, exercise_log_id, exercise_id, ended_reason')
      .in(
        'exercise_log_id',
        logs.map((l) => l.id)
      )
      .in('exercise_id', ids)
  ) ?? []) as { id: string; exercise_log_id: string; exercise_id: string; ended_reason?: EndedReason | null }[];

  const chosen = new Map<string, (typeof wex)[number]>();
  for (const w of wex) {
    const cur = chosen.get(w.exercise_id);
    if (!cur || (logRank.get(w.exercise_log_id) ?? 1e9) < (logRank.get(cur.exercise_log_id) ?? 1e9)) chosen.set(w.exercise_id, w);
  }
  if (!chosen.size) return out;
  const sets = (check(
    await supabase
      .from('exercise_sets')
      .select('*')
      .in(
        'workout_exercise_id',
        [...chosen.values()].map((w) => w.id)
      )
  ) ?? []) as Record<string, any>[];

  for (const [exerciseId, w] of chosen) {
    const own = sets
      .filter((s) => s.workout_exercise_id === w.id && s.is_completed !== false)
      .sort((a, b) => Number(a.set_number) - Number(b.set_number))
      .map((s) => ({
        id: s.id,
        set_number: Number(s.set_number),
        set_type: (s.set_type ?? 'normal') as WorkoutSetType,
        reps: s.reps == null ? null : Number(s.reps),
        weight_kg: s.weight_kg == null ? null : Number(s.weight_kg),
        duration_seconds: s.duration_seconds == null ? null : Number(s.duration_seconds),
        rpe: s.rpe == null ? null : Number(s.rpe),
        is_completed: true,
        completed_at: s.completed_at ?? null,
        pain_flag: s.pain_flag === true,
      }));
    out.set(exerciseId, {
      exercise_log_id: w.exercise_log_id,
      date: logById.get(w.exercise_log_id)!.exercise_date,
      ended_reason: w.ended_reason ?? null,
      sets: own,
    });
  }
  return out;
}

function toProgressState(row: ExerciseProgressRow): ProgressState {
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    rep_scheme: row.rep_scheme,
    mode: row.mode,
    calibrated: row.calibrated === true,
    working_weight_kg: n(row.working_weight_kg),
    e1rm_kg: n(row.e1rm_kg),
    rep_min: n(row.rep_min),
    rep_max: n(row.rep_max),
    next_target_reps: n(row.next_target_reps),
    next_target_seconds: n(row.next_target_seconds),
    best_total_reps_at_weight: n(row.best_total_reps_at_weight),
    stall_count: Number(row.stall_count ?? 0),
    linear_miss_count: Number(row.linear_miss_count ?? 0),
    top_of_range_streak: Number(row.top_of_range_streak ?? 0),
    increment_kg_override: n(row.increment_kg_override),
    last_evaluated_log_id: row.last_evaluated_log_id ?? null,
    last_performed_at: row.last_performed_at ?? null,
    last_deload_at: row.last_deload_at ?? null,
    last_decision: (row.last_decision as ProgressState['last_decision']) ?? null,
  };
}

async function progressStates(userId: string, exerciseIds: readonly string[]): Promise<ExerciseProgressRow[]> {
  if (!exerciseIds.length) return [];
  const supabase = createAdminSupabase();
  return (check(
    await supabase
      .from('exercise_progress')
      .select('*')
      .eq('user_id', userId)
      .in('exercise_id', [...new Set(exerciseIds)])
  ) ?? []) as ExerciseProgressRow[];
}

async function inProgressSession(userId: string): Promise<InProgressRow | null> {
  const supabase = createAdminSupabase();
  const rows = (check(
    await supabase
      .from('exercise_logs')
      .select('id, client_session_id, started_at, created_at, plan_id, plan_day_id')
      .eq('user_id', userId)
      .eq('status', 'in_progress')
      .eq('is_deleted', false)
      .order('created_at', { ascending: false })
      .limit(1)
  ) ?? []) as InProgressRow[];
  return rows[0] ?? null;
}

async function doneTodayLog(userId: string, planId: string, today: string): Promise<string | null> {
  const supabase = createAdminSupabase();
  const rows = (check(
    await supabase
      .from('exercise_logs')
      .select('id')
      .eq('user_id', userId)
      .eq('plan_id', planId)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .eq('exercise_date', today)
      .order('created_at', { ascending: false })
      .limit(1)
  ) ?? []) as { id: string }[];
  return rows[0]?.id ?? null;
}

// ============================================================================
// Prescriptions (pure given the loaded data)
// ============================================================================

export interface DayPrescriptionData {
  catalog: GlobalCatalog;
  /** plan exercise rows (sorted by position) of the day. */
  planExercises: readonly PlanExerciseRow[];
  /** exercises by id (plan rows + any substitutes). */
  exercises: ReadonlyMap<string, ExerciseRow>;
  states: readonly ExerciseProgressRow[];
  lastSessions: ReadonlyMap<string, LastSession>;
}

interface Resolved {
  pe: PlanExerciseRow;
  original: ExerciseRow;
  target: ExerciseRow | null;
  reason: SubstitutionReason | null;
  fields: {
    target_sets: number;
    rep_min: number | null;
    rep_max: number | null;
    target_seconds: number | null;
    progression_rule: PlanExerciseRow['progression_rule'];
  };
}

/** §5.5: apply §4.3 against the CURRENT equipment / limitations / experience. */
export function resolveDayExercises(
  planExercises: readonly PlanExerciseRow[],
  exercises: ReadonlyMap<string, ExerciseRow>,
  catalog: GlobalCatalog,
  ctx: Pick<TrainingContext, 'equipment' | 'limitations' | 'experience'>
): Resolved[] {
  const pool = engineCatalog(catalog);
  const user = { equipment: ctx.equipment, limitations: ctx.limitations, experience: ctx.experience };
  const out: Resolved[] = [];
  for (const pe of [...planExercises].sort((a, b) => a.position - b.position)) {
    const original = exercises.get(pe.exercise_id);
    if (!original) continue;
    const fields = {
      target_sets: Number(pe.target_sets),
      rep_min: pe.rep_min == null ? null : Number(pe.rep_min),
      rep_max: pe.rep_max == null ? null : Number(pe.rep_max),
      target_seconds: pe.target_seconds == null ? null : Number(pe.target_seconds),
      progression_rule: pe.progression_rule,
    };
    // Custom exercises carry no taxonomy: always ok. User-chosen plan exercises are not
    // re-checked for level (they picked it); equipment + contraindications are.
    const res = selectSubstitute({
      exercise: { ...toEngineExercise(original), level: null },
      catalog: pool,
      user,
      isMain: pe.is_main,
    });
    if (res.kept) {
      out.push({ pe, original, target: original, reason: null, fields });
    } else if (res.to) {
      const target = catalog.byId.get(res.to.id) ?? null;
      out.push({
        pe,
        original,
        target,
        reason: res.reason,
        fields: target ? adaptPlanFields(fields, toEngineExercise(original), toEngineExercise(target)) : fields,
      });
    } else {
      out.push({ pe, original, target: null, reason: res.reason, fields });
    }
  }
  return out;
}

function lastTimeDto(s: LastSession | undefined): LastTime | null {
  if (!s) return null;
  return {
    exercise_log_id: s.exercise_log_id,
    date: s.date,
    sets: s.sets.map((x) => ({
      set_type: x.set_type,
      reps: x.reps ?? null,
      weight_kg: x.weight_kg ?? null,
      duration_seconds: x.duration_seconds,
    })),
  };
}

export interface BuildDayOptions {
  unit: TrainingContext['unit'];
  timezone: string;
  today: string;
  progressionAllowed: boolean;
  isDeloadWeek: boolean;
  minutes?: number | null;
  ctx: Pick<TrainingContext, 'equipment' | 'limitations' | 'experience'>;
  /** Pro recovery (§6.10): fatigued muscles; exercises hitting one as a primary get `caution: recovering`. */
  fatiguedMuscles?: ReadonlySet<MuscleGroup> | null;
}

const SINGULAR_MUSCLES: ReadonlySet<MuscleGroup> = new Set<MuscleGroup>(['chest', 'upper_back', 'lower_back']);

/** §3.0 `caution.kind = recovering` for the first fatigued primary muscle of the exercise, else null. */
export function recoveringCaution(
  primary: readonly MuscleGroup[] | null | undefined,
  fatigued: ReadonlySet<MuscleGroup> | null | undefined
): Prescription['caution'] {
  if (!fatigued?.size) return null;
  const m = (primary ?? []).find((x) => fatigued.has(x));
  if (!m) return null;
  const verb = SINGULAR_MUSCLES.has(m) ? 'is' : 'are';
  return { kind: 'recovering', text: `Your ${MUSCLE_LABELS[m].toLowerCase()} ${verb} still recovering.` };
}

/**
 * Today's `recovery` (§3.6): fatigued primary muscles of the day's main exercises (all
 * exercises when the day has no mains; dropped rows ignored), or null when none.
 */
export function recoveryWarnings(
  exercises: readonly Prescription[],
  fatigued: ReadonlySet<MuscleGroup> | null | undefined
): TodayResponse['recovery'] {
  if (!fatigued?.size) return null;
  const live = exercises.filter((e) => !e.dropped);
  const mains = live.filter((e) => e.is_main);
  const source = mains.length ? mains : live;
  const muscles = [...new Set(source.flatMap((e) => e.exercise.primary_muscle_groups ?? []))].filter((m) => fatigued.has(m));
  return muscles.length ? { warnings: muscles.map((muscle) => ({ muscle, state: 'fatigued' as const })) } : null;
}

export interface BuiltDay {
  exercises: Prescription[];
  estimated_minutes: number;
  shortened_to_minutes: number | null;
  focus_muscles: Prescription['exercise']['primary_muscle_groups'];
}

/** Prescriptions for one plan day (§6.7 + §5.5 + §5.6). */
export function buildDayPrescriptions(data: DayPrescriptionData, opts: BuildDayOptions): BuiltDay {
  const resolved = resolveDayExercises(data.planExercises, data.exercises, data.catalog, opts.ctx);
  const live = resolved.filter((r) => r.target);

  const statesByExercise = new Map<string, ProgressState[]>();
  for (const row of data.states) {
    const list = statesByExercise.get(row.exercise_id) ?? [];
    list.push(toProgressState(row));
    statesByExercise.set(row.exercise_id, list);
  }

  const inputFor = (r: Resolved, overrides: { target_sets?: number; allow_warmup?: boolean } = {}): DayPrescriptionInput => {
    const target = r.target!;
    const rule = r.fields.progression_rule;
    const key = repSchemeKey(rule, r.fields.rep_min, r.fields.rep_max);
    const all = statesByExercise.get(target.id) ?? [];
    const state = key ? (all.find((s) => s.rep_scheme === key) ?? null) : null;
    const last = data.lastSessions.get(target.id);
    const harderSlug = target.variations?.harder?.[0];
    const harder = harderSlug ? data.catalog.bySlug.get(harderSlug) : undefined;
    const recent = last && daysBetween(last.date, opts.today) < SEED_WINDOW_DAYS ? { date: last.date, sets: last.sets } : null;
    return {
      plan: {
        target_sets: overrides.target_sets ?? r.fields.target_sets,
        rep_min: r.fields.rep_min,
        rep_max: r.fields.rep_max,
        target_seconds: r.fields.target_seconds,
        target_rir: Number(r.pe.target_rir),
        rest_seconds: Number(r.pe.rest_seconds),
        progression_rule: rule,
        is_main: r.pe.is_main,
        set_type_defaults: r.pe.set_type_defaults ?? null,
      },
      exercise: toEngineExercise(target),
      state,
      unit: opts.unit,
      today: opts.today,
      time_zone: opts.timezone,
      progression_allowed: opts.progressionAllowed,
      is_deload_week: opts.progressionAllowed && opts.isDeloadWeek,
      seed: { other_states: all.filter((s) => s !== state), recent_session: recent },
      last_time: last ? { sets: last.sets, ended_reason: last.ended_reason } : null,
      harder_variation:
        harder && isOk(toEngineExercise(harder), { ...opts.ctx }) ? { id: harder.id, slug: harder.slug, name: harder.name } : null,
      ...(overrides.allow_warmup === false ? { allow_warmup: false } : {}),
    };
  };

  // Pass 1: full day (warm-up counts feed the estimate).
  let rx = prescribeDay(live.map((r) => inputFor(r)));
  const warmups = (p: ExercisePrescription) => p.sets.filter((s) => s.set_type === 'warmup').length;
  const shortenInput: ShortenExercise[] = live.map((r, i) => ({
    key: r.pe.id,
    position: i,
    is_main: r.pe.is_main,
    target_sets: rx[i].target_sets,
    rep_max: rx[i].rep_max,
    target_seconds: rx[i].target_seconds,
    rest_seconds: Number(r.pe.rest_seconds),
    superset_group: r.pe.superset_group ?? null,
    warmup_sets: warmups(rx[i]),
  }));
  const shortened = shortenDay(shortenInput, opts.minutes ?? null);
  const byKey = new Map(shortened.exercises.map((e) => [e.key, e]));
  const droppedKeys = new Set(shortened.dropped_keys);

  // Pass 2 (only when shortening changed something): dropped rows lose the warm-up,
  // mains with fewer sets get fewer working sets.
  let estimateSeconds = shortened.estimated_seconds;
  if (shortened.shortened_to_minutes != null) {
    rx = prescribeDay(
      live.map((r, i) => {
        const s = byKey.get(r.pe.id)!;
        const reduced = s.target_sets < rx[i].target_sets;
        return inputFor(r, {
          ...(reduced && !opts.isDeloadWeek ? { target_sets: s.target_sets } : {}),
          ...(droppedKeys.has(r.pe.id) ? { allow_warmup: false } : {}),
        });
      })
    );
    estimateSeconds = estimateDaySeconds(
      live.map((r, i) => {
        const s = byKey.get(r.pe.id)!;
        return { ...s, target_sets: rx[i].target_sets, warmup_sets: warmups(rx[i]) };
      })
    );
  }

  const liveIndex = new Map(live.map((r, i) => [r.pe.id, i]));
  const exercises: Prescription[] = resolved.map((r, position) => {
    const i = liveIndex.get(r.pe.id);
    if (i === undefined || !r.target) {
      // §5.5: nothing safe to substitute → dropped, never prescribed.
      return {
        plan_exercise_id: r.pe.id,
        position,
        superset_group: r.pe.superset_group ?? null,
        is_main: r.pe.is_main,
        exercise: toExerciseRef(r.original),
        target_sets: r.fields.target_sets,
        rep_min: r.fields.rep_min,
        rep_max: r.fields.rep_max,
        target_seconds: r.fields.target_seconds,
        target_rir: Number(r.pe.target_rir),
        rest_seconds: Number(r.pe.rest_seconds),
        progression_rule: r.fields.progression_rule,
        load: {
          mode: 'none',
          weight_kg: null,
          display_unit: opts.unit,
          display_weight: null,
          reason: null,
          reason_text: null,
          locked: false,
        },
        sets: [],
        last_time: null,
        caution: null,
        dropped: true,
        drop_reason: 'no_equipment',
      };
    }
    const p = rx[i];
    const s = byKey.get(r.pe.id)!;
    const suggest = p.suggest_variation ? data.catalog.byId.get(p.suggest_variation.id) : undefined;
    const out: Prescription = {
      plan_exercise_id: r.pe.id,
      position,
      superset_group: r.pe.superset_group ?? null,
      is_main: r.pe.is_main,
      exercise: toExerciseRef(r.target),
      target_sets: p.target_sets,
      rep_min: p.rep_min,
      rep_max: p.rep_max,
      target_seconds: p.target_seconds,
      target_rir: p.target_rir,
      rest_seconds: s.rest_seconds,
      progression_rule: p.mode,
      load: p.load,
      sets: p.sets,
      last_time: lastTimeDto(data.lastSessions.get(r.target.id)),
      caution: p.caution ?? recoveringCaution(r.target.primary_muscle_groups, opts.fatiguedMuscles),
      dropped: droppedKeys.has(r.pe.id),
      ...(droppedKeys.has(r.pe.id) ? { drop_reason: 'shortened' as const } : {}),
    };
    if (r.target.id !== r.original.id) {
      out.substituted_from = toExerciseRef(r.original);
      out.substitution_reason = r.reason ?? 'equipment';
    }
    if (suggest) out.suggest_variation = toExerciseRef(suggest);
    return out;
  });

  const kept = live.filter((r) => !droppedKeys.has(r.pe.id));
  return {
    exercises,
    estimated_minutes: roundUpTo5Minutes(estimateSeconds),
    shortened_to_minutes: shortened.shortened_to_minutes,
    focus_muscles: focusMuscles(
      kept.map((r) => ({
        exercise: r.target!,
        is_main: r.pe.is_main,
        target_sets: r.fields.target_sets,
        rep_max: r.fields.rep_max,
        target_seconds: r.fields.target_seconds,
        rest_seconds: Number(r.pe.rest_seconds),
        superset_group: r.pe.superset_group ?? null,
      }))
    ),
  };
}

// ============================================================================
// Service
// ============================================================================

function emptyToday(date: string, kind: TodayResponse['kind'], progressionAllowed: boolean): TodayResponse {
  return {
    date,
    kind,
    plan: null,
    day: null,
    exercises: [],
    next: null,
    active_session: null,
    recovery: null,
    auto_targets: { enabled: progressionAllowed, locked: !progressionAllowed },
    actions: { can_shorten: false, can_swap: false, can_skip: false },
  };
}

export class WorkoutTodayService {
  static async get(userId: string, headerTz: string | null, opts: TodayOptions = {}): Promise<TodayResponse> {
    const ctx = await TrainingProfileService.context(userId, headerTz);
    return this.forContext(ctx, opts);
  }

  /**
   * Today for one user. 1.2.0 Pro gate (§10.4): without `workouts_training` the kind is still
   * computed and `locked: true` + `paywall` (`workout_start`) are added — never for `in_progress`
   * (a running session is always resumable). `locked` is omitted when the gate is open.
   */
  static async forContext(ctx: TrainingContext, opts: TodayOptions = {}): Promise<TodayResponse> {
    const [res, trainingAllowed] = await Promise.all([this.compute(ctx, opts), WorkoutAccessService.allowed(ctx.userId)]);
    if (trainingAllowed) return res;
    if (res.kind === 'in_progress') return { ...res, locked: false };
    return { ...res, locked: true, paywall: await WorkoutAccessService.paywall(ctx.userId, 'workout_start') };
  }

  private static async compute(ctx: TrainingContext, opts: TodayOptions = {}): Promise<TodayResponse> {
    const userId = ctx.userId;
    const now = opts.now ?? new Date();
    const today = localDateOf(now.toISOString(), ctx.timezone);
    const progressionAllowed = await EntitlementService.isFeatureAllowed(userId, 'workouts_progression');

    if (!ctx.profileComplete) return emptyToday(today, 'needs_profile', progressionAllowed);

    const [session, loaded] = await Promise.all([inProgressSession(userId), WorkoutPlanService.activePlan(userId)]);

    if (session) {
      const res = emptyToday(today, 'in_progress', progressionAllowed);
      const day = loaded?.days.find((d) => d.id === session.plan_day_id) ?? null;
      res.active_session = activeSessionRef(session, day);
      if (loaded) res.plan = planHeader(loaded, today, false);
      return res;
    }
    if (!loaded) return emptyToday(today, 'no_plan', progressionAllowed);

    const plan = loaded.plan;
    const doneId = await doneTodayLog(userId, plan.id, today);
    const days = [...loaded.days].sort((a, b) => a.position - b.position);
    const schedule = resolveSchedule({
      today,
      schedule_mode: plan.schedule_mode,
      rotation_index: Number(plan.rotation_index ?? 0),
      today_override: plan.today_override ?? null,
      skipped_on: plan.skipped_on ?? null,
      days,
      in_progress: false,
      done_today: doneId !== null,
    });

    const mains = loaded.exercises.filter((e) => e.is_main).map((e) => e.exercise_id);
    const exerciseIds = [...new Set(loaded.exercises.map((e) => e.exercise_id))];
    const dueExercises = schedule.day
      ? loaded.exercises.filter((e) => e.plan_day_id === schedule.day!.id).sort((a, b) => a.position - b.position)
      : [];

    const [catalog, rows] = await Promise.all([
      WorkoutLibraryService.globalCatalog(),
      WorkoutLibraryService.byIds(exerciseIds, userId),
    ]);

    let deload = false;
    let statesForDay: ExerciseProgressRow[] = [];
    let lastSessions = new Map<string, LastSession>();
    let resolvedIds: string[] = [];
    if (schedule.kind === 'workout' && dueExercises.length) {
      resolvedIds = resolveDayExercises(dueExercises, rows, catalog, ctx)
        .map((r) => r.target?.id)
        .filter((x): x is string => !!x);
    }
    const stateIds = [...new Set([...resolvedIds, ...(progressionAllowed ? mains : [])])];
    if (stateIds.length) statesForDay = await progressStates(userId, stateIds);
    if (progressionAllowed) {
      const mainSet = new Set(mains);
      const lastDeload = statesForDay
        .filter((s) => mainSet.has(s.exercise_id) && s.last_deload_at)
        .map((s) => s.last_deload_at!)
        .sort()
        .pop() ?? null;
      deload = isDeloadWeek({
        today,
        started_on: plan.started_on ?? null,
        deload_every_weeks: plan.deload_every_weeks == null ? null : Number(plan.deload_every_weeks),
        deload_week_of: plan.deload_week_of ?? null,
        last_deload_at: lastDeload,
      });
    }

    const res = emptyToday(today, schedule.kind, progressionAllowed);
    res.plan = planHeader(loaded, today, deload);
    res.next = schedule.next
      ? { day_id: schedule.next.day.id, day_name: schedule.next.day.name, date: schedule.next.date }
      : null;
    if (schedule.kind === 'done') res.done_session_id = doneId!;

    if (schedule.kind === 'workout' && schedule.day) {
      const [sessions, fatigued] = await Promise.all([
        resolvedIds.length ? lastSessionsFor(userId, resolvedIds) : Promise.resolve(lastSessions),
        fatiguedMusclesFor(userId, today, now),
      ]);
      lastSessions = sessions;
      const built = buildDayPrescriptions(
        { catalog, planExercises: dueExercises, exercises: rows, states: statesForDay, lastSessions },
        {
          unit: ctx.unit,
          timezone: ctx.timezone,
          today,
          progressionAllowed,
          isDeloadWeek: deload,
          minutes: opts.minutes ?? null,
          ctx,
          fatiguedMuscles: fatigued,
        }
      );
      const day = schedule.day as PlanDayRow;
      res.day = {
        id: day.id,
        name: day.name,
        position: day.position,
        focus_muscles: built.focus_muscles,
        estimated_minutes: built.estimated_minutes,
        shortened_to_minutes: built.shortened_to_minutes,
      };
      res.exercises = built.exercises;
      res.recovery = recoveryWarnings(built.exercises, fatigued);
    }
    res.actions = {
      can_shorten: schedule.kind === 'workout' && res.exercises.length > 0,
      can_swap: days.length > 1 && (schedule.kind === 'workout' || schedule.kind === 'rest' || schedule.kind === 'skipped'),
      can_skip: schedule.kind === 'workout',
    };
    return res;
  }

  /** POST /today/skip: "Not today" (rotation does not advance). */
  static async skip(userId: string, headerTz: string | null, now: Date = new Date()): Promise<TodayResponse> {
    const ctx = await TrainingProfileService.context(userId, headerTz);
    const loaded = await WorkoutPlanService.activePlan(userId);
    if (!loaded) throw notFound('No active plan');
    const today = localDateOf(now.toISOString(), ctx.timezone);
    const patch: Record<string, unknown> = { skipped_on: today, updated_at: now.toISOString() };
    if (loaded.plan.today_override?.date === today) patch.today_override = null;
    check(await createAdminSupabase().from('workout_plans').update(patch).eq('id', loaded.plan.id).eq('user_id', userId));
    return this.forContext(ctx, { now });
  }

  /** POST /today/swap: do another plan day today; `null` clears the override. */
  static async swap(userId: string, planDayId: string | null, headerTz: string | null, now: Date = new Date()): Promise<TodayResponse> {
    const ctx = await TrainingProfileService.context(userId, headerTz);
    const loaded = await WorkoutPlanService.activePlan(userId);
    if (!loaded) throw notFound('No active plan');
    const today = localDateOf(now.toISOString(), ctx.timezone);
    const patch: Record<string, unknown> = { updated_at: now.toISOString() };
    if (planDayId === null) {
      patch.today_override = null;
    } else {
      if (!loaded.days.some((d) => d.id === planDayId)) {
        throw badRequest('Not a day of your active plan', { planDayId: 'Unknown plan day' });
      }
      patch.today_override = { date: today, plan_day_id: planDayId };
      if (loaded.plan.skipped_on === today) patch.skipped_on = null;
    }
    check(await createAdminSupabase().from('workout_plans').update(patch).eq('id', loaded.plan.id).eq('user_id', userId));
    return this.forContext(ctx, { now });
  }
}

/**
 * Fatigued muscles now (§6.10) for Pro `workouts_analytics` users; null for everyone else
 * and on any error (Today must never fail because of recovery).
 */
async function fatiguedMusclesFor(userId: string, today: string, now: Date): Promise<Set<MuscleGroup> | null> {
  try {
    if (!(await EntitlementService.isFeatureAllowed(userId, 'workouts_analytics'))) return null;
    const logs = await loadLogsInRange(createAdminSupabase(), userId, addDays(today, -4), addDays(today, 1));
    const report = recoveryReport({ now: now.toISOString(), ...recoveryInputs(logs) });
    return new Set(report.filter((m) => m.state === 'fatigued').map((m) => m.muscle));
  } catch (err) {
    console.warn('[workouts/today] recovery skipped', err instanceof Error ? err.message : err);
    return null;
  }
}

function planHeader(loaded: LoadedPlan, today: string, deload: boolean): TodayResponse['plan'] {
  return {
    id: loaded.plan.id,
    name: loaded.plan.name,
    source: loaded.plan.source,
    week_number: planWeekNumber(loaded.plan.started_on, today),
    is_deload_week: deload,
  };
}

function activeSessionRef(s: InProgressRow, day: PlanDayRow | null): ActiveSessionRef {
  return {
    client_session_id: s.client_session_id ?? s.id,
    id: s.id,
    started_at: s.started_at ?? s.created_at,
    plan_day_id: s.plan_day_id ?? null,
    day_name: day?.name ?? null,
  };
}


/**
 * Workout plans (docs/WORKOUTS_SPEC.md §3.5): CRUD, activate, reorder, quick edits /
 * "swap always", "save last workout as a routine", the free saved-plan limit (§10.1) and
 * the Plan DTO.
 *
 * Ownership is enforced here (service-role client; RLS is the backstop). Plans are written
 * as plan → days → exercises without a transaction: a failed child insert deletes the new
 * plan row (cascade) so no half-plan is left behind.
 */
import { randomUUID } from 'crypto';

import { RemoteConfigService } from '@/lib/remote-config/service';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { adaptPlanFields, localDateOf, workingSets, type PerformedSet } from '@/lib/workouts/engine';
import type {
  PlanActivateInput,
  PlanExercisePatchInput,
  PlanFromLogInput,
  PlanReorderInput,
  PlanReplaceInput,
  PlanWriteInput,
} from '@/lib/workouts/schemas';
import {
  WORKOUTS_FREE_PLAN_LIMIT_DEFAULT,
  type ExerciseRow,
  type Plan,
  type PlanDayRow,
  type PlanExerciseRow,
  type PlanListItem,
  type PlanStatus,
  type PlansListResponse,
  type WorkoutPlanRow,
} from '@/lib/workouts/types';

import { WorkoutLibraryService, toEngineExercise } from './library-service';
import {
  type PlanBuild,
  type PlanBuildDay,
  rowsToPlan,
  writeDaysToBuild,
  writeExerciseToBuild,
} from './plans-build';
import { WorkoutHttpError, badRequest, check, notFound, workoutPaywall } from './plans-http';
import type { TrainingContext } from './profile-service';

export interface LoadedPlan {
  plan: WorkoutPlanRow;
  days: PlanDayRow[];
  exercises: PlanExerciseRow[];
}

const todayIn = (ctx: Pick<TrainingContext, 'timezone'>, now: Date = new Date()) => localDateOf(now.toISOString(), ctx.timezone);

export class WorkoutPlanService {
  // ------------------------------------------------------------------ limits

  static async freePlanLimit(userId: string): Promise<number> {
    try {
      return await RemoteConfigService.value('workouts_free_plan_limit', { userId });
    } catch {
      return WORKOUTS_FREE_PLAN_LIMIT_DEFAULT;
    }
  }

  static async savedCount(userId: string): Promise<number> {
    const supabase = createAdminSupabase();
    const rows = check(
      await supabase.from('workout_plans').select('id').eq('user_id', userId).in('status', ['active', 'inactive'])
    ) as { id: string }[] | null;
    return (rows ?? []).length;
  }

  /** null = unlimited (Pro). */
  static async maxSaved(userId: string): Promise<number | null> {
    const unlimited = await EntitlementService.isFeatureAllowed(userId, 'workouts_unlimited_plans');
    return unlimited ? null : this.freePlanLimit(userId);
  }

  /** 403 PREMIUM_REQUIRED when a free user already has `limit` non-archived plans (§3.4). */
  static async assertCanAddPlan(userId: string): Promise<void> {
    const [max, used] = await Promise.all([this.maxSaved(userId), this.savedCount(userId)]);
    if (max !== null && used >= max) {
      throw new WorkoutHttpError(
        403,
        'PREMIUM_REQUIRED',
        `Free accounts can keep ${max} saved plans`,
        { feature: 'workouts_unlimited_plans', limit: max, used },
        null,
        workoutPaywall('workout_plan_limit')
      );
    }
  }

  // ------------------------------------------------------------------ reads

  static async load(userId: string, planId: string): Promise<LoadedPlan> {
    const supabase = createAdminSupabase();
    const plan = check(
      await supabase.from('workout_plans').select('*').eq('id', planId).eq('user_id', userId).maybeSingle()
    );
    if (!plan) throw notFound('Plan not found');
    const days = (check(await supabase.from('plan_days').select('*').eq('plan_id', plan.id)) ?? []) as PlanDayRow[];
    const exercises = days.length
      ? ((check(
          await supabase
            .from('plan_exercises')
            .select('*')
            .in(
              'plan_day_id',
              days.map((d) => d.id)
            )
        ) ?? []) as PlanExerciseRow[])
      : [];
    return { plan, days, exercises };
  }

  static async activePlan(userId: string): Promise<LoadedPlan | null> {
    const supabase = createAdminSupabase();
    const plan = check(
      await supabase.from('workout_plans').select('id').eq('user_id', userId).eq('status', 'active').maybeSingle()
    );
    return plan ? this.load(userId, plan.id) : null;
  }

  static async toDto(userId: string, loaded: LoadedPlan, ctx: Pick<TrainingContext, 'timezone'>): Promise<Plan> {
    const ids = loaded.exercises.flatMap((e) => [e.exercise_id, e.substituted_from_exercise_id ?? '']);
    const rows = await WorkoutLibraryService.byIds(ids, userId);
    return rowsToPlan(loaded.plan, loaded.days, loaded.exercises, rows, todayIn(ctx));
  }

  static async get(userId: string, planId: string, ctx: TrainingContext): Promise<Plan> {
    return this.toDto(userId, await this.load(userId, planId), ctx);
  }

  static async list(userId: string, statuses: PlanStatus[], ctx: TrainingContext): Promise<PlansListResponse> {
    const supabase = createAdminSupabase();
    const plans = (check(
      await supabase
        .from('workout_plans')
        .select('*')
        .eq('user_id', userId)
        .in('status', statuses)
        .order('updated_at', { ascending: false })
    ) ?? []) as WorkoutPlanRow[];
    const planIds = plans.map((p) => p.id);
    const days = planIds.length
      ? ((check(await supabase.from('plan_days').select('*').in('plan_id', planIds)) ?? []) as PlanDayRow[])
      : [];
    const exercises = days.length
      ? ((check(
          await supabase
            .from('plan_exercises')
            .select('id, plan_day_id')
            .in(
              'plan_day_id',
              days.map((d) => d.id)
            )
        ) ?? []) as Pick<PlanExerciseRow, 'id' | 'plan_day_id'>[])
      : [];
    const today = todayIn(ctx);
    const exByDay = new Map<string, number>();
    for (const e of exercises) exByDay.set(e.plan_day_id, (exByDay.get(e.plan_day_id) ?? 0) + 1);

    const items: PlanListItem[] = plans
      .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || (a.updated_at < b.updated_at ? 1 : -1))
      .map((p) => {
        const own = days.filter((d) => d.plan_id === p.id);
        const { days: _days, ...rest } = rowsToPlan(p, own, [], new Map(), today);
        return {
          ...rest,
          day_count: own.length,
          exercise_count: own.reduce((n, d) => n + (exByDay.get(d.id) ?? 0), 0),
        };
      });
    const [maxSaved, saved] = await Promise.all([this.maxSaved(userId), this.savedCount(userId)]);
    return { items, limits: { max_saved: maxSaved, saved } };
  }

  // ------------------------------------------------------------------ writes

  /** Insert a plan from an in-memory build (template instantiate, manual, history). */
  static async createFromBuild(
    userId: string,
    build: PlanBuild,
    opts: { activate: boolean; startOn?: string | null },
    ctx: TrainingContext
  ): Promise<Plan> {
    await this.assertCanAddPlan(userId);
    const supabase = createAdminSupabase();
    const planId = randomUUID();
    const nowIso = new Date().toISOString();
    check(
      await supabase.from('workout_plans').insert({
        id: planId,
        user_id: userId,
        name: build.name.slice(0, 60),
        source: build.source,
        template_key: build.template_key,
        template_version: build.template_version,
        goal: build.goal,
        status: 'inactive',
        schedule_mode: build.schedule_mode,
        rotation_index: 0,
        block_weeks: build.block_weeks,
        deload_every_weeks: build.deload_every_weeks,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso,
      })
    );
    try {
      await this.insertDays(planId, build.days, build.schedule_mode);
    } catch (err) {
      await supabase.from('workout_plans').delete().eq('id', planId);
      throw err;
    }
    if (opts.activate) return this.activate(userId, planId, { startOn: opts.startOn ?? undefined }, ctx);
    return this.get(userId, planId, ctx);
  }

  private static async insertDays(planId: string, days: readonly PlanBuildDay[], mode: PlanBuild['schedule_mode']) {
    const supabase = createAdminSupabase();
    const dayRows = days.map((d, i) => ({
      id: randomUUID(),
      plan_id: planId,
      position: i,
      name: d.name.slice(0, 30),
      weekday: mode === 'fixed' ? d.weekday : null,
      notes: d.notes,
    }));
    if (dayRows.length) check(await supabase.from('plan_days').insert(dayRows));
    const exRows = days.flatMap((d, i) => d.exercises.map((e, j) => exerciseRow(e, dayRows[i].id, j)));
    if (exRows.length) check(await supabase.from('plan_exercises').insert(exRows));
  }

  static async createFromWrite(userId: string, input: PlanWriteInput, ctx: TrainingContext): Promise<Plan> {
    const rows = await WorkoutLibraryService.visibleByIds(
      input.days.flatMap((d) => d.exercises.map((e) => e.exerciseId)),
      userId
    );
    const build: PlanBuild = {
      name: input.name,
      goal: input.goal ?? ctx.profile?.goal ?? null,
      source: 'manual',
      template_key: null,
      template_version: null,
      schedule_mode: input.scheduleMode,
      block_weeks: input.blockWeeks,
      deload_every_weeks: input.deloadEveryWeeks ?? null,
      days: writeDaysToBuild(input.days, rows, ctx.experience),
    };
    return this.createFromBuild(userId, build, { activate: input.activate }, ctx);
  }

  /** "Save last workout as a routine" (§3.5): one day, exercises in logged order. */
  static async createFromLog(userId: string, input: PlanFromLogInput, ctx: TrainingContext): Promise<Plan> {
    const supabase = createAdminSupabase();
    const log = check(
      await supabase
        .from('exercise_logs')
        .select('*')
        .eq('id', input.fromExerciseLogId)
        .eq('user_id', userId)
        .eq('is_deleted', false)
        .maybeSingle()
    );
    if (!log || (log.status && log.status !== 'completed')) throw notFound('Workout not found');
    const wex = (check(await supabase.from('workout_exercises').select('*').eq('exercise_log_id', log.id)) ?? []) as Record<
      string,
      any
    >[];
    wex.sort((a, b) => Number(a.position) - Number(b.position));
    const sets = wex.length
      ? ((check(
          await supabase
            .from('exercise_sets')
            .select('*')
            .in(
              'workout_exercise_id',
              wex.map((w) => w.id)
            )
        ) ?? []) as Record<string, any>[])
      : [];
    const rows = await WorkoutLibraryService.visibleByIds(
      wex.map((w) => w.exercise_id),
      userId
    );

    const seen = new Set<string>();
    const exercises: PlanBuildDay['exercises'] = [];
    for (const w of wex) {
      const row = rows.get(w.exercise_id);
      if (!row || seen.has(row.id)) continue;
      const own = workingSets(
        sets
          .filter((s) => s.workout_exercise_id === w.id && s.is_completed !== false)
          .map((s) => ({ ...s, set_number: Number(s.set_number) }) as PerformedSet)
      );
      if (own.length === 0) continue;
      const fields = fieldsFromLoggedSets(row, own);
      if (!fields) continue;
      seen.add(row.id);
      exercises.push(
        writeExerciseToBuild(
          {
            exerciseId: row.id,
            targetSets: Math.min(10, own.length),
            repMin: fields.repMin,
            repMax: fields.repMax,
            targetSeconds: fields.targetSeconds,
            targetRir: 2,
            isMain: false,
            supersetGroup: null,
          },
          row,
          { experience: ctx.experience, inSupersetNotLast: false }
        )
      );
      if (exercises.length >= 12) break;
    }
    if (exercises.length === 0) throw badRequest('That workout has no completed sets to save', { fromExerciseLogId: 'No completed sets' });

    const dayName =
      (typeof log.summary?.day_name === 'string' && log.summary.day_name.trim()) || input.name || 'Workout';
    const build: PlanBuild = {
      name: input.name ?? dayName,
      goal: ctx.profile?.goal ?? null,
      source: 'history',
      template_key: null,
      template_version: null,
      schedule_mode: 'rotation',
      block_weeks: 6,
      deload_every_weeks: null,
      days: [{ name: dayName.slice(0, 30), weekday: null, notes: null, exercises }],
    };
    return this.createFromBuild(userId, build, { activate: false }, ctx);
  }

  /** PUT: full replace with optimistic concurrency (§3.5). */
  static async replace(userId: string, planId: string, input: PlanReplaceInput, ctx: TrainingContext): Promise<Plan> {
    const supabase = createAdminSupabase();
    const loaded = await this.load(userId, planId);
    if (Number(loaded.plan.version) !== input.version) {
      throw new WorkoutHttpError(409, 'VERSION_CONFLICT', 'This plan changed on another device', { version: loaded.plan.version }, {
        plan: await this.toDto(userId, loaded, ctx),
      });
    }

    const existingDayIds = new Set(loaded.days.map((d) => d.id));
    const existingExercise = new Map(loaded.exercises.map((e) => [e.id, e]));
    const errors: Record<string, string> = {};
    input.days.forEach((d, di) => {
      if (d.id && !existingDayIds.has(d.id)) errors[`days.${di}.id`] = 'Not a day of this plan';
      d.exercises.forEach((e, ei) => {
        if (e.id && !existingExercise.has(e.id)) errors[`days.${di}.exercises.${ei}.id`] = 'Not an exercise of this plan';
      });
    });
    if (Object.keys(errors).length) throw badRequest('Unknown ids in plan', errors);

    // Visible exercises, plus unchanged references of existing rows (a since-deleted exercise may stay).
    const ids = input.days.flatMap((d) => d.exercises.map((e) => e.exerciseId));
    const visible = await WorkoutLibraryService.visibleByIds(ids, userId);
    const unchanged = input.days.flatMap((d) =>
      d.exercises.filter((e) => e.id && existingExercise.get(e.id)?.exercise_id === e.exerciseId).map((e) => e.exerciseId)
    );
    const missingUnchanged = unchanged.filter((id) => !visible.has(id));
    if (missingUnchanged.length) {
      const all = await WorkoutLibraryService.byIds(missingUnchanged, userId);
      for (const [id, row] of all) visible.set(id, row);
    }
    const days = writeDaysToBuild(input.days, visible, ctx.experience);

    // Header first, guarded by version (concurrent PUTs: one wins).
    const updated = check(
      await supabase
        .from('workout_plans')
        .update({
          name: input.name,
          goal: input.goal ?? loaded.plan.goal ?? null,
          schedule_mode: input.scheduleMode,
          block_weeks: input.blockWeeks,
          deload_every_weeks: input.deloadEveryWeeks ?? null,
          version: input.version + 1,
          updated_at: new Date().toISOString(),
        })
        .eq('id', planId)
        .eq('user_id', userId)
        .eq('version', input.version)
        .select('id')
    );
    if (!updated || updated.length === 0) {
      const current = await this.load(userId, planId);
      throw new WorkoutHttpError(409, 'VERSION_CONFLICT', 'This plan changed on another device', {}, {
        plan: await this.toDto(userId, current, ctx),
      });
    }

    // Days: update kept / insert new.
    const keptDayIds = new Set<string>();
    const dayIdByIndex: string[] = [];
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const fields = {
        position: i,
        name: d.name.slice(0, 30),
        weekday: input.scheduleMode === 'fixed' ? d.weekday : null,
        notes: d.notes,
      };
      if (d.id) {
        check(await supabase.from('plan_days').update(fields).eq('id', d.id).eq('plan_id', planId));
        keptDayIds.add(d.id);
        dayIdByIndex.push(d.id);
      } else {
        const id = randomUUID();
        check(await supabase.from('plan_days').insert({ id, plan_id: planId, ...fields }));
        dayIdByIndex.push(id);
      }
    }
    // Exercises: update kept (incl. moves between days) / insert new.
    const keptExerciseIds = new Set<string>();
    for (let i = 0; i < days.length; i++) {
      for (let j = 0; j < days[i].exercises.length; j++) {
        const e = days[i].exercises[j];
        const row = exerciseRow(e, dayIdByIndex[i], j);
        if (e.id) {
          const { id: _id, ...patch } = row;
          const prev = existingExercise.get(e.id)!;
          const swapped = prev.exercise_id !== e.exercise.id;
          check(
            await supabase
              .from('plan_exercises')
              .update({
                ...patch,
                substituted_from_exercise_id: swapped ? prev.exercise_id : prev.substituted_from_exercise_id,
              })
              .eq('id', e.id)
          );
          keptExerciseIds.add(e.id);
        } else {
          check(await supabase.from('plan_exercises').insert(row));
        }
      }
    }
    const doomedExercises = loaded.exercises.filter((e) => !keptExerciseIds.has(e.id)).map((e) => e.id);
    if (doomedExercises.length) check(await supabase.from('plan_exercises').delete().in('id', doomedExercises));
    const doomedDays = loaded.days.filter((d) => !keptDayIds.has(d.id)).map((d) => d.id);
    if (doomedDays.length) check(await supabase.from('plan_days').delete().in('id', doomedDays));

    // A swap-day override pointing at a deleted day is meaningless now.
    if (loaded.plan.today_override && doomedDays.includes(loaded.plan.today_override.plan_day_id)) {
      check(await supabase.from('workout_plans').update({ today_override: null }).eq('id', planId));
    }

    const plan = await this.get(userId, planId, ctx);
    if (input.activate && plan.status !== 'active') return this.activate(userId, planId, {}, ctx);
    return plan;
  }

  /** PATCH one plan exercise: quick edits + "swap always" (§3.5). */
  static async patchExercise(
    userId: string,
    planId: string,
    planExerciseId: string,
    input: PlanExercisePatchInput,
    ctx: TrainingContext
  ): Promise<Plan> {
    const supabase = createAdminSupabase();
    const loaded = await this.load(userId, planId);
    const pe = loaded.exercises.find((e) => e.id === planExerciseId);
    if (!pe) throw notFound('Plan exercise not found');

    const next: Partial<PlanExerciseRow> = {};
    let fields = {
      target_sets: Number(pe.target_sets),
      rep_min: pe.rep_min == null ? null : Number(pe.rep_min),
      rep_max: pe.rep_max == null ? null : Number(pe.rep_max),
      target_seconds: pe.target_seconds == null ? null : Number(pe.target_seconds),
      progression_rule: pe.progression_rule,
    };

    if (input.exerciseId && input.exerciseId !== pe.exercise_id) {
      const rows = await WorkoutLibraryService.byIds([pe.exercise_id, input.exerciseId], userId);
      const to = rows.get(input.exerciseId);
      if (!to || to.is_deleted) throw badRequest('Exercise not available', { exerciseId: 'Unknown exercise' });
      const from = rows.get(pe.exercise_id);
      if (from) fields = adaptPlanFields(fields, toEngineExercise(from), toEngineExercise(to));
      next.exercise_id = to.id;
      next.substituted_from_exercise_id = pe.exercise_id;
    }
    if (input.targetSets !== undefined) fields.target_sets = input.targetSets;
    if (input.repMin !== undefined) fields.rep_min = input.repMin;
    if (input.repMax !== undefined) fields.rep_max = input.repMax;
    if (input.targetSeconds !== undefined) fields.target_seconds = input.targetSeconds;
    if (fields.rep_min != null && fields.rep_max != null && fields.rep_max < fields.rep_min) {
      throw badRequest('repMax must be ≥ repMin', { repMax: 'repMax must be ≥ repMin' });
    }
    if (fields.rep_min == null && fields.target_seconds == null) {
      throw badRequest('Set a rep range or a time target', { repMin: 'Set a rep range (repMin) or a time target (targetSeconds)' });
    }
    Object.assign(next, fields);
    if (input.targetRir !== undefined) next.target_rir = input.targetRir;
    if (input.restSeconds !== undefined) next.rest_seconds = input.restSeconds;
    if (input.isMain !== undefined) next.is_main = input.isMain;

    check(await supabase.from('plan_exercises').update(next).eq('id', pe.id));
    await this.bumpVersion(loaded.plan);
    return this.get(userId, planId, ctx);
  }

  /** POST reorder: day order = array order; exerciseIds optional per day (§3.5). */
  static async reorder(userId: string, planId: string, input: PlanReorderInput, ctx: TrainingContext): Promise<Plan> {
    const supabase = createAdminSupabase();
    const loaded = await this.load(userId, planId);
    const dayIds = new Set(loaded.days.map((d) => d.id));
    const bodyDayIds = input.days.map((d) => d.id);
    if (bodyDayIds.length !== dayIds.size || bodyDayIds.some((id) => !dayIds.has(id))) {
      throw badRequest('Days must be exactly the plan days', { days: 'Send every day of the plan once' });
    }
    const errors: Record<string, string> = {};
    input.days.forEach((d, i) => {
      if (!d.exerciseIds) return;
      const own = new Set(loaded.exercises.filter((e) => e.plan_day_id === d.id).map((e) => e.id));
      if (d.exerciseIds.length !== own.size || d.exerciseIds.some((id) => !own.has(id))) {
        errors[`days.${i}.exerciseIds`] = 'Send every exercise of this day once';
      }
    });
    if (Object.keys(errors).length) throw badRequest('Exercises must be exactly the day exercises', errors);

    for (let i = 0; i < input.days.length; i++) {
      const d = input.days[i];
      const current = loaded.days.find((x) => x.id === d.id)!;
      if (Number(current.position) !== i) check(await supabase.from('plan_days').update({ position: i }).eq('id', d.id));
      if (d.exerciseIds) {
        for (let j = 0; j < d.exerciseIds.length; j++) {
          const pe = loaded.exercises.find((e) => e.id === d.exerciseIds![j])!;
          if (Number(pe.position) !== j) check(await supabase.from('plan_exercises').update({ position: j }).eq('id', pe.id));
        }
      }
    }
    await this.bumpVersion(loaded.plan);
    return this.get(userId, planId, ctx);
  }

  /** POST activate (§3.5). */
  static async activate(userId: string, planId: string, input: PlanActivateInput, ctx: TrainingContext): Promise<Plan> {
    const supabase = createAdminSupabase();
    const loaded = await this.load(userId, planId);
    const plan = loaded.plan;
    if (plan.status === 'archived') await this.assertCanAddPlan(userId);

    const today = todayIn(ctx);
    const firstActivation = !plan.started_on;
    const patch: Partial<WorkoutPlanRow> = { status: 'active', updated_at: new Date().toISOString() };
    if (firstActivation || plan.status === 'archived') patch.started_on = input.startOn ?? today;
    if (firstActivation) patch.rotation_index = 0;

    if (plan.status !== 'active') {
      check(
        await supabase
          .from('workout_plans')
          .update({ status: 'inactive', updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .eq('status', 'active')
          .neq('id', planId)
      );
    }
    if (plan.status !== 'active' || patch.started_on) {
      check(await supabase.from('workout_plans').update(patch).eq('id', planId).eq('user_id', userId));
    }
    return this.get(userId, planId, ctx);
  }

  /** DELETE = archive (soft). History keeps plan_id; archived plans don't count (§3.5). */
  static async archive(userId: string, planId: string): Promise<{ archived: true }> {
    const supabase = createAdminSupabase();
    const loaded = await this.load(userId, planId);
    if (loaded.plan.status !== 'archived') {
      check(
        await supabase
          .from('workout_plans')
          .update({ status: 'archived', today_override: null, skipped_on: null, updated_at: new Date().toISOString() })
          .eq('id', planId)
          .eq('user_id', userId)
      );
    }
    return { archived: true };
  }

  private static async bumpVersion(plan: WorkoutPlanRow): Promise<void> {
    const supabase = createAdminSupabase();
    check(
      await supabase
        .from('workout_plans')
        .update({ version: Number(plan.version) + 1, updated_at: new Date().toISOString() })
        .eq('id', plan.id)
    );
  }
}

// ============================================================================
// Pure helpers
// ============================================================================

function exerciseRow(e: PlanBuildDay['exercises'][number], planDayId: string, position: number) {
  return {
    id: e.id ?? randomUUID(),
    plan_day_id: planDayId,
    exercise_id: e.exercise.id,
    position,
    superset_group: e.superset_group,
    target_sets: e.target_sets,
    rep_min: e.rep_min,
    rep_max: e.rep_max,
    target_seconds: e.target_seconds,
    target_rir: e.target_rir,
    rest_seconds: e.rest_seconds,
    progression_rule: e.progression_rule,
    is_main: e.is_main,
    set_type_defaults: e.set_type_defaults,
    notes: e.notes,
    substituted_from_exercise_id: e.substituted_from?.id ?? null,
  };
}

/**
 * §3.5 "from history": rep range = [min reps, max reps] of the completed working sets
 * (equal → [r, r + 2]); timed exercises → target_seconds = shortest hold. null = can't be
 * expressed as a plan target (no reps and no time).
 */
export function fieldsFromLoggedSets(
  row: Pick<ExerciseRow, 'tracking_type'>,
  sets: readonly { reps?: number | null; duration_seconds?: number | null }[]
): { repMin: number | null; repMax: number | null; targetSeconds: number | null } | null {
  if (row.tracking_type === 'duration' || row.tracking_type === 'distance_duration') {
    const secs = sets.map((s) => Number(s.duration_seconds ?? 0)).filter((n) => n > 0);
    if (!secs.length) return null;
    return { repMin: null, repMax: null, targetSeconds: Math.min(3600, Math.max(5, Math.min(...secs))) };
  }
  const reps = sets.map((s) => Number(s.reps ?? 0)).filter((n) => n > 0);
  if (!reps.length) return null;
  const lo = Math.min(100, Math.min(...reps));
  let hi = Math.min(100, Math.max(...reps));
  if (hi === lo) hi = Math.min(100, lo + 2);
  return { repMin: lo, repMax: hi, targetSeconds: null };
}


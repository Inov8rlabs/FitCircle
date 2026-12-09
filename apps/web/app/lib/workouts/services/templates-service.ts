/**
 * Templates (docs/WORKOUTS_SPEC.md §3.4, §4): list with "fits you", detail = the template
 * adapted to the caller's active equipment, limitations and experience (§4.3), and
 * instantiate (creates a `template` plan from the adapted preview).
 */
import {
  adaptPlanFields,
  beginnerLinearRule,
  defaultProgressionRule,
  selectSubstitute,
  type EngineExercise,
} from '@/lib/workouts/engine';
import type { TemplateInstantiateInput } from '@/lib/workouts/schemas';
import {
  TEMPLATE_KEYS,
  type ExerciseRow,
  type Plan,
  type TemplateAdaptation,
  type TemplateDetailResponse,
  type TemplateSummary,
  type TemplatesListResponse,
} from '@/lib/workouts/types';

import { WorkoutLibraryService, engineCatalog, toEngineExercise, toExerciseRef, type GlobalCatalog } from './library-service';
import { type PlanBuild, type PlanBuildDay, type PlanBuildExercise, buildToDraft, normalizeSupersets } from './plans-build';
import { badRequest, notFound } from './plans-http';
import { WorkoutPlanService } from './plans-service';
import type { TrainingContext } from './profile-service';
import { FIXED_WEEKDAYS_BY_DAYS, TEMPLATES, TEMPLATES_BY_KEY, type TemplateDef } from './templates-data';

export interface AdaptedTemplate {
  def: TemplateDef;
  build: PlanBuild;
  adaptations: TemplateAdaptation[];
}

type Ctx = Pick<TrainingContext, 'equipment' | 'limitations' | 'experience' | 'profile'>;

/**
 * §4.3 applied to every template exercise. Slugs missing from the catalog (143 not applied
 * yet) are skipped with a warning — never invented.
 */
export function adaptTemplate(def: TemplateDef, catalog: GlobalCatalog, ctx: Ctx): AdaptedTemplate {
  const pool: EngineExercise[] = engineCatalog(catalog);
  const user = { equipment: ctx.equipment, limitations: ctx.limitations, experience: ctx.experience };
  const adaptations: TemplateAdaptation[] = [];

  const days: PlanBuildDay[] = def.days.map((day, dayPosition) => {
    const exercises: PlanBuildExercise[] = [];
    day.exercises.forEach((t, position) => {
      const original = catalog.bySlug.get(t.slug);
      if (!original) {
        console.warn(`[workouts/templates] ${def.key}: slug ${t.slug} not in catalog`);
        return;
      }
      const origEngine = toEngineExercise(original);
      const baseRule = t.rule ?? defaultProgressionRule(origEngine, { templateKey: def.key });
      const result = selectSubstitute({
        exercise: origEngine,
        catalog: pool,
        user,
        isMain: t.main,
        preferredSubstitutes: t.preferred ?? null,
      });
      let row: ExerciseRow = original;
      let fields = {
        target_sets: t.sets,
        rep_min: t.rep_min,
        rep_max: t.rep_max,
        target_seconds: t.target_seconds,
        progression_rule: baseRule,
      };
      if (!result.kept) {
        const to = result.to ? catalog.byId.get(result.to.id) ?? null : null;
        adaptations.push({
          day_position: dayPosition,
          position,
          from: toExerciseRef(original),
          to: to ? toExerciseRef(to) : null,
          reason: result.reason ?? 'equipment',
        });
        if (!to) return;
        fields = adaptPlanFields(fields, origEngine, toEngineExercise(to));
        row = to;
      }
      // Linear for beginners (§6.1) — only where the template did not pin a rule.
      const rule = fields.progression_rule === 'double' && !t.rule
        ? beginnerLinearRule('double', toEngineExercise(row), t.main, ctx.experience)
        : fields.progression_rule;
      exercises.push({
        exercise: row,
        superset_group: t.superset_group,
        target_sets: fields.target_sets,
        rep_min: fields.rep_min,
        rep_max: fields.rep_max,
        target_seconds: fields.target_seconds,
        target_rir: t.target_rir,
        rest_seconds: t.rest_seconds,
        progression_rule: rule,
        is_main: t.main,
        set_type_defaults: null,
        notes: null,
        substituted_from: row.id === original.id ? null : original,
        substitution_reason: row.id === original.id ? null : (result.reason ?? 'equipment'),
      });
    });
    return { name: day.name, weekday: null, notes: null, exercises: normalizeSupersets(exercises) };
  });

  const weekdays = def.schedule_mode === 'fixed' ? defaultWeekdays(def) : [];
  const build: PlanBuild = {
    name: def.name,
    goal: pickGoal(def, ctx),
    source: 'template',
    template_key: def.key,
    template_version: def.version,
    schedule_mode: def.schedule_mode,
    block_weeks: def.block_weeks,
    deload_every_weeks: def.deload_every_weeks,
    days: def.schedule_mode === 'fixed' ? assignWeekdays(days, weekdays) : days,
  };
  return { def, build, adaptations };
}

function pickGoal(def: TemplateDef, ctx: Ctx) {
  const goal = ctx.profile?.goal ?? null;
  return goal && def.goal_fit.includes(goal) ? goal : def.goal_fit[0] ?? null;
}

export function defaultWeekdays(def: TemplateDef): number[] {
  return def.default_weekdays ?? FIXED_WEEKDAYS_BY_DAYS[def.days_per_week] ?? FIXED_WEEKDAYS_BY_DAYS[def.days.length];
}

/**
 * Fixed mode: one plan day per weekday, template days cycled in order (A/B templates on
 * 3 weekdays → A, B, A). Fewer weekdays than template days → 400.
 */
export function assignWeekdays(days: readonly PlanBuildDay[], weekdays: readonly number[]): PlanBuildDay[] {
  const sorted = [...new Set(weekdays)].sort((a, b) => a - b);
  if (sorted.length < days.length) {
    throw badRequest(`Pick at least ${days.length} weekdays for this plan`, { weekdays: `At least ${days.length} weekdays` });
  }
  return sorted.map((weekday, i) => {
    const src = days[i % days.length];
    return { ...src, weekday, exercises: src.exercises.map((e) => ({ ...e })) };
  });
}

export function summarize(adapted: AdaptedTemplate, ctx: Ctx): TemplateSummary {
  const { def, build, adaptations } = adapted;
  const draft = buildToDraft(build);
  const minutes = draft.days.reduce((m, d) => Math.max(m, d.estimated_minutes), 0);
  const profileDays = ctx.profile?.days_per_week ?? null;
  const daysFit = profileDays == null || Math.abs(def.days_per_week - profileDays) <= 1;
  return {
    key: def.key,
    version: def.version,
    name: def.name,
    tagline: def.tagline,
    days_per_week: def.days_per_week,
    schedule_mode: def.schedule_mode,
    level: def.level,
    goal_fit: [...def.goal_fit],
    equipment_fit: def.equipment_fit,
    estimated_minutes: minutes,
    fits_profile: daysFit && adaptations.length <= 2,
    adaptations_needed: adaptations.length,
  };
}

export function listTemplates(catalog: GlobalCatalog, ctx: Ctx): TemplatesListResponse {
  const order = new Map<string, number>(TEMPLATE_KEYS.map((k, i) => [k, i]));
  const items = TEMPLATES.map((def) => summarize(adaptTemplate(def, catalog, ctx), ctx)).sort(
    (a, b) => Number(b.fits_profile) - Number(a.fits_profile) || order.get(a.key)! - order.get(b.key)!
  );
  return { items };
}

export class WorkoutTemplateService {
  static async list(ctx: TrainingContext): Promise<TemplatesListResponse> {
    return listTemplates(await WorkoutLibraryService.globalCatalog(), ctx);
  }

  static async detail(key: string, ctx: TrainingContext): Promise<TemplateDetailResponse> {
    const def = TEMPLATES_BY_KEY.get(key);
    if (!def) throw notFound('Template not found');
    const adapted = adaptTemplate(def, await WorkoutLibraryService.globalCatalog(), ctx);
    return { template: summarize(adapted, ctx), preview: buildToDraft(adapted.build), adaptations: adapted.adaptations };
  }

  static async instantiate(userId: string, key: string, input: TemplateInstantiateInput, ctx: TrainingContext): Promise<Plan> {
    const def = TEMPLATES_BY_KEY.get(key);
    if (!def) throw notFound('Template not found');
    const adapted = adaptTemplate(def, await WorkoutLibraryService.globalCatalog(), ctx);
    if (adapted.build.days.every((d) => d.exercises.length === 0)) {
      throw badRequest('This template has no exercises you can do with your equipment', { key: 'No usable exercises' });
    }
    const mode = input.scheduleMode ?? def.schedule_mode;
    let days = adapted.build.days;
    if (mode === 'fixed') {
      // Start from the template days (fixed templates already cycled their default weekdays).
      const baseDays = def.schedule_mode === 'fixed' ? days.slice(0, def.days.length) : days;
      days = assignWeekdays(baseDays, input.weekdays ?? defaultWeekdays(def));
    } else if (def.schedule_mode === 'fixed') {
      days = days.slice(0, def.days.length).map((d) => ({ ...d, weekday: null }));
    }
    const build: PlanBuild = { ...adapted.build, name: input.name ?? def.name, schedule_mode: mode, days };
    return WorkoutPlanService.createFromBuild(userId, build, { activate: input.activate }, ctx);
  }
}

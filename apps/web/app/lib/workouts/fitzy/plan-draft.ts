/**
 * Fitzy plan JSON (§8.3 propose_plan) → server-built plan, with the deterministic auto-repair of
 * §8.4 and the fallback template of §8.5. Pure (no I/O).
 *
 * The model picks structure and catalog slugs and enums only; every number (sets, rep range, RIR,
 * rest, rule) is mapped here from those enums and the exercise row (§8.3, §6.1, §6.12).
 */
import {
  beginnerLinearRule,
  defaultProgressionRule,
  defaultRestSeconds,
  plannedWeeklyVolume,
  shortenDay,
  volumeBand,
} from '@/lib/workouts/engine';
import type { ProposePlanOutput } from '@/lib/workouts/schemas';
import { toEngineExercise, type GlobalCatalog } from '@/lib/workouts/services/library-service';
import {
  type PlanBuild,
  type PlanBuildDay,
  type PlanBuildExercise,
  normalizeSupersets,
  toShortenExercises,
} from '@/lib/workouts/services/plans-build';
import type { TrainingContext } from '@/lib/workouts/services/profile-service';
import { FIXED_WEEKDAYS_BY_DAYS, TEMPLATES_BY_KEY } from '@/lib/workouts/services/templates-data';
import { assignWeekdays, adaptTemplate } from '@/lib/workouts/services/templates-service';
import type {
  ExerciseRow,
  RepRangeKey,
  ScheduleMode,
  SessionMinutes,
  TemplateKey,
  TrainingProfileRow,
  ValidationError,
} from '@/lib/workouts/types';

import { candidateIds } from './prompts';
import {
  MAX_EXERCISES_PER_DAY,
  MIN_EXERCISES_PER_DAY,
  dayCountBounds,
  effectiveExperience,
  exerciseErrors,
  type ValidatorProfile,
} from './validator';

export type LlmVolume = 'low' | 'normal' | 'high';

/** Everything plan generation needs about the user (TrainingContext + request overrides). */
export interface FitzyPlanCtx extends ValidatorProfile {
  /** ISO weekdays for fixed mode (profile), possibly empty. */
  weekdays: number[];
}

export const FALLBACK_RATIONALE = "Here's a proven plan that fits your schedule and equipment.";

export function planCtxFrom(
  ctx: Pick<TrainingContext, 'profile' | 'equipment' | 'limitations' | 'experience' | 'needsClearance'>,
  overrides: { daysPerWeek?: number; sessionMinutes?: SessionMinutes | number; scheduleMode?: ScheduleMode } = {}
): FitzyPlanCtx {
  const p = ctx.profile;
  return {
    days_per_week: overrides.daysPerWeek ?? p?.days_per_week ?? null,
    session_minutes: overrides.sessionMinutes ?? p?.session_minutes ?? null,
    goal: p?.goal ?? null,
    experience: ctx.needsClearance ? 'beginner' : ctx.experience,
    needs_clearance: ctx.needsClearance,
    equipment: [...ctx.equipment],
    limitations: [...ctx.limitations],
    schedule_mode: overrides.scheduleMode ?? p?.schedule_mode ?? 'rotation',
    weekdays: overrides.daysPerWeek && overrides.daysPerWeek !== p?.days_per_week ? [] : [...(p?.weekdays ?? [])],
  };
}

// ============================================================================
// Enum → number mapping (§8.3)
// ============================================================================

const FALLBACK_RANGES: Record<RepRangeKey, { compound: [number, number]; isolation: [number, number] }> = {
  strength: { compound: [3, 6], isolation: [3, 6] },
  hypertrophy: { compound: [6, 12], isolation: [10, 15] },
  endurance: { compound: [12, 20], isolation: [12, 20] },
};

export function repRangeFor(row: Pick<ExerciseRow, 'default_rep_ranges' | 'mechanic'>, key: RepRangeKey): [number, number] {
  const own = row.default_rep_ranges?.[key];
  if (Array.isArray(own) && own.length === 2 && own[0] > 0 && own[1] >= own[0]) return [own[0], own[1]];
  return FALLBACK_RANGES[key][row.mechanic === 'isolation' ? 'isolation' : 'compound'];
}

export function setsFor(main: boolean, volume: LlmVolume): number {
  if (main) return volume === 'low' ? 2 : volume === 'high' ? 4 : 3;
  return volume === 'low' ? 2 : 3;
}

export function rirFor(row: Pick<ExerciseRow, 'mechanic'>, key: RepRangeKey, ctx: Pick<ValidatorProfile, 'experience' | 'needs_clearance'>): number {
  const cautious = ctx.needs_clearance || effectiveExperience(ctx) === 'beginner';
  const base = row.mechanic === 'isolation' && key !== 'strength' ? 1 : 2;
  return cautious ? Math.max(2, base) : base;
}

export const DURATION_DEFAULT_SECONDS = 30;

/** One model exercise → plan exercise with engine numbers. */
/**
 * Conservative profiles (needs_clearance, pregnancy, hypertension_valsalva — §2.2, §8.8 "choose
 * conservative options") never get the heavy strength range: it maps to hypertrophy.
 */
export function safeRepRange(key: RepRangeKey, ctx: Pick<ValidatorProfile, 'needs_clearance'> & { limitations?: readonly string[] }): RepRangeKey {
  const conservative = ctx.needs_clearance || (ctx.limitations ?? []).some((l) => l === 'pregnancy' || l === 'hypertension_valsalva');
  return conservative && key === 'strength' ? 'hypertrophy' : key;
}

export function llmExerciseToBuild(
  row: ExerciseRow,
  rawPick: { main: boolean; rep_range: RepRangeKey; volume: LlmVolume },
  ctx: Pick<ValidatorProfile, 'experience' | 'needs_clearance'> & { limitations?: readonly string[] },
  opts: { supersetGroup: number | null; inSupersetNotLast: boolean }
): PlanBuildExercise {
  const pick = { ...rawPick, rep_range: safeRepRange(rawPick.rep_range, ctx) };
  const engine = toEngineExercise(row);
  const isDuration = row.tracking_type === 'duration';
  const [lo, hi] = repRangeFor(row, pick.rep_range);
  const repMax = isDuration ? null : hi;
  let rule = defaultProgressionRule(engine);
  rule = beginnerLinearRule(rule, engine, pick.main, effectiveExperience(ctx));
  return {
    exercise: row,
    superset_group: opts.supersetGroup,
    target_sets: setsFor(pick.main, pick.volume),
    rep_min: isDuration ? null : lo,
    rep_max: repMax,
    target_seconds: isDuration ? DURATION_DEFAULT_SECONDS : null,
    target_rir: rirFor(row, pick.rep_range, ctx),
    rest_seconds: defaultRestSeconds({ exercise: engine, isMain: pick.main, repMax, inSupersetNotLast: opts.inSupersetNotLast }),
    progression_rule: rule,
    is_main: pick.main,
    set_type_defaults: null,
    notes: null,
    substituted_from: null,
    substitution_reason: null,
  };
}

// ============================================================================
// propose_plan → PlanBuild with auto-repair (§8.4)
// ============================================================================

export interface DraftResult {
  build: PlanBuild;
  /** Problems found (and repaired) — fed to the retry prompt if validation still fails. */
  repairs: ValidationError[];
}

interface Picked {
  row: ExerciseRow;
  main: boolean;
  rep_range: RepRangeKey;
  volume: LlmVolume;
  superset_with_next: boolean;
}

export function fixedWeekdays(ctx: Pick<FitzyPlanCtx, 'weekdays' | 'days_per_week'>, n: number): number[] {
  const own = [...new Set(ctx.weekdays)].sort((a, b) => a - b);
  if (own.length === n) return own;
  return FIXED_WEEKDAYS_BY_DAYS[n] ?? FIXED_WEEKDAYS_BY_DAYS[Math.min(7, Math.max(1, n))];
}

export function outputToBuild(
  out: ProposePlanOutput,
  catalog: GlobalCatalog,
  ctx: FitzyPlanCtx,
  /** Exercise ids the model may use (the candidates it was shown); defaults to `candidateIds`. */
  allowed: ReadonlySet<string> = candidateIds(catalog, ctx)
): DraftResult {
  const repairs: ValidationError[] = [];
  const mode: ScheduleMode = ctx.schedule_mode;
  const [, maxDays] = dayCountBounds({ schedule_mode: mode, days_per_week: ctx.days_per_week });

  let days = out.days.map((d, di) => {
    const seen = new Set<string>();
    const picked: Picked[] = [];
    for (const e of d.exercises) {
      const row = catalog.bySlug.get(e.exercise);
      if (!row || !allowed.has(row.id)) {
        repairs.push({ code: 'V02_UNKNOWN_EXERCISE', message: `${e.exercise} is not in the catalog`, ref: e.exercise });
        continue;
      }
      // Candidates are global, not-deleted rows that already pass V02–V05/V12; re-checked anyway.
      const errs = exerciseErrors({ exercise: row }, ctx);
      if (errs.length) {
        repairs.push(...errs);
        continue;
      }
      if (seen.has(row.id)) {
        repairs.push({ code: 'V09_DUPLICATE', message: `${e.exercise} appears twice on ${d.name}`, ref: `d${di + 1}` });
        continue;
      }
      seen.add(row.id);
      picked.push({ row, main: e.main === true, rep_range: e.rep_range, volume: e.volume, superset_with_next: e.superset_with_next === true });
    }
    // Trim to 8: drop accessories from the end first, then mains.
    while (picked.length > MAX_EXERCISES_PER_DAY) {
      let idx = -1;
      for (let i = picked.length - 1; i >= 0; i--) if (!picked[i].main) { idx = i; break; }
      const drop = idx >= 0 ? idx : picked.length - 1;
      repairs.push({ code: 'V07_EXERCISES_PER_DAY', message: `${d.name} had more than ${MAX_EXERCISES_PER_DAY} exercises`, ref: `d${di + 1}` });
      picked.splice(drop, 1);
    }
    // V08 repair: a non-compound "main" becomes an accessory; a day left without a main promotes its
    // first compound exercise. Then mains first (stable).
    for (const p of picked) {
      if (p.main && p.row.mechanic !== 'compound') {
        p.main = false;
        repairs.push({ code: 'V08_MAINS', message: `${p.row.slug} is not a compound lift, so it cannot be a main lift`, ref: `d${di + 1}` });
      }
    }
    if (!picked.some((p) => p.main)) {
      const first = picked.find((p) => p.row.mechanic === 'compound');
      if (first) first.main = true;
    }
    const ordered = [...picked.filter((p) => p.main), ...picked.filter((p) => !p.main)];
    return { name: d.name.trim().slice(0, 24), picked: ordered };
  });

  if (days.length > maxDays) {
    repairs.push({ code: 'V06_DAY_COUNT', message: `plan had ${days.length} days; at most ${maxDays}` });
    days = days.slice(0, maxDays);
  }
  // Fixed: exactly days_per_week plan days, cycling the model's days (A/B on three weekdays → A, B, A).
  let weekdays: number[] = [];
  if (mode === 'fixed') {
    const n = ctx.days_per_week ?? days.length;
    weekdays = fixedWeekdays(ctx, n);
    if (days.length > 0 && days.length < n) days = weekdays.map((_, i) => ({ ...days[i % days.length] }));
  }

  const buildDays: PlanBuildDay[] = days.map((d, di) => {
    // Supersets: consecutive non-main pairs only.
    const groups: (number | null)[] = d.picked.map(() => null);
    let g = 0;
    for (let i = 0; i < d.picked.length - 1; i++) {
      const a = d.picked[i];
      const b = d.picked[i + 1];
      if (a.superset_with_next && !a.main && !b.main && groups[i] == null && groups[i + 1] == null) {
        g += 1;
        groups[i] = g;
        groups[i + 1] = g;
      }
    }
    const exercises = d.picked.map((p, i) =>
      llmExerciseToBuild(p.row, p, ctx, { supersetGroup: groups[i], inSupersetNotLast: groups[i] != null && groups[i + 1] === groups[i] })
    );
    return { name: d.name || `Day ${di + 1}`, weekday: mode === 'fixed' ? weekdays[di] ?? null : null, notes: null, exercises: normalizeSupersets(exercises) };
  });

  return {
    build: {
      name: out.name.trim().slice(0, 40),
      goal: ctx.goal,
      source: 'fitzy',
      template_key: null,
      template_version: null,
      schedule_mode: mode,
      block_weeks: 6,
      deload_every_weeks: null,
      days: buildDays,
    },
    repairs,
  };
}

// ============================================================================
// V11 cap repair (deterministic)
// ============================================================================

/**
 * Over-cap muscles (V11: > band max + 4) lose accessory sets first (3 → 2, last day first), then
 * high-volume mains go back to normal. Numbers stay engine-mapped; exercises are never removed.
 */
export function repairVolumeCap(build: PlanBuild, ctx: FitzyPlanCtx): ValidationError[] {
  const repairs: ValidationError[] = [];
  const cap = volumeBand(effectiveExperience(ctx)).max + 4;
  const totals = () =>
    plannedWeeklyVolume({
      schedule_mode: build.schedule_mode,
      days_per_week: ctx.days_per_week ?? build.days.length,
      days: build.days.map((d) => ({ exercises: d.exercises.map((e) => ({ exercise: e.exercise, target_sets: e.target_sets })) })),
    });
  for (let guard = 0; guard < 40; guard++) {
    const over = (Object.entries(totals())).filter(([, v]) => v > cap).sort((a, b) => b[1] - a[1])[0];
    if (!over) break;
    const [muscle] = over;
    const hits = build.days
      .slice()
      .reverse()
      .flatMap((d) => d.exercises.slice().reverse())
      .filter((e) => (e.exercise.primary_muscle_groups ?? []).includes(muscle as never) || (e.exercise.secondary_muscle_groups ?? []).includes(muscle as never));
    const target = hits.find((e) => !e.is_main && e.target_sets > 2) ?? hits.find((e) => e.is_main && e.target_sets > 3);
    if (!target) break;
    target.target_sets -= 1;
    repairs.push({ code: 'V11_VOLUME', message: `${muscle} was above ${cap} weekly hard sets; ${target.exercise.slug} lost a set` });
  }
  return repairs;
}

// ============================================================================
// Fallback template (§8.5)
// ============================================================================

export type EquipmentClass = 'gym' | 'dumbbell' | 'bodyweight';

export function equipmentClass(equipment: readonly string[]): EquipmentClass {
  if (equipment.includes('barbell') || (equipment.includes('cable') && equipment.includes('machine'))) return 'gym';
  if (equipment.includes('dumbbell')) return 'dumbbell';
  return 'bodyweight';
}

/** §8.5 closest-template table (also the §6.11 P2 reduce_days target). */
export function fallbackTemplateKey(ctx: Pick<FitzyPlanCtx, 'days_per_week' | 'session_minutes' | 'goal' | 'experience' | 'needs_clearance' | 'equipment'>): TemplateKey {
  const cls = equipmentClass(ctx.equipment);
  if (cls === 'dumbbell') return 'home_dumbbell_3x';
  if (cls === 'bodyweight') return 'bodyweight_beginner_3x';
  if ((ctx.session_minutes ?? 60) <= 30) return 'express_30';
  const days = ctx.days_per_week ?? 3;
  const exp = effectiveExperience(ctx);
  if (days <= 2) return 'express_30';
  if (days === 3) return ctx.goal === 'get_stronger' && exp !== 'advanced' ? 'strength_5x5' : 'full_body_3x';
  if (days === 4) return exp === 'beginner' ? 'full_body_3x' : 'upper_lower_4x';
  return exp === 'beginner' ? 'full_body_3x' : 'ppl_6x';
}

/**
 * The fallback plan: the closest template adapted with §4.3, put on the user's schedule
 * (fixed: one day per weekday, cycling), exercises that still fail V02–V05/V12 dropped (the
 * main-lift level relaxation of §4.3 must not leak past §8.4), and each day shortened with the
 * engine's §5.6 shorten to the session length (V10).
 */
export function fallbackBuild(catalog: GlobalCatalog, ctx: FitzyPlanCtx): { build: PlanBuild; key: TemplateKey } {
  const key = fallbackTemplateKey(ctx);
  const def = TEMPLATES_BY_KEY.get(key)!;
  const profile = { goal: ctx.goal } as TrainingProfileRow;
  const adapted = adaptTemplate(def, catalog, { equipment: [...ctx.equipment], limitations: [...ctx.limitations], experience: effectiveExperience(ctx), profile });
  let days = adapted.build.days.slice(0, def.days.length).map((d) => ({
    ...d,
    weekday: null as number | null,
    exercises: normalizeSupersets(d.exercises.filter((e) => exerciseErrors(e, ctx).length === 0)),
  }));
  if (ctx.schedule_mode === 'fixed') {
    const n = ctx.days_per_week ?? days.length;
    // Fewer training weekdays than template days: keep the first n days (A/B/C on two weekdays → A, B).
    days = assignWeekdays(days.slice(0, Math.max(1, n)), fixedWeekdays(ctx, n));
  }
  if (ctx.session_minutes) {
    const limit = ctx.session_minutes;
    days = days.map((d) => {
      const res = shortenDay(toShortenExercises(d.exercises), limit);
      if (res.shortened_to_minutes == null) return d;
      const kept: PlanBuildExercise[] = [];
      res.exercises.forEach((s, i) => {
        if (s.dropped) return;
        const e = d.exercises[Number(s.key)] ?? d.exercises[i];
        kept.push({ ...e, target_sets: s.target_sets, rest_seconds: s.rest_seconds });
      });
      // Never below the V07 floor when the template had enough: keep the first dropped accessories back.
      for (const s of res.exercises) {
        if (kept.length >= MIN_EXERCISES_PER_DAY) break;
        if (s.dropped) kept.push(d.exercises[Number(s.key)]);
      }
      return { ...d, exercises: normalizeSupersets(kept) };
    });
  }
  return {
    key,
    build: { ...adapted.build, name: def.name, goal: ctx.goal ?? adapted.build.goal, source: 'fitzy', schedule_mode: ctx.schedule_mode, days },
  };
}

// ============================================================================
// PlanBuild → propose_plan JSON (revision context)
// ============================================================================

/** The closest enum picks for an already-built plan (so a revision can show the model its last answer). */
export function buildToOutput(build: PlanBuild, rationale: string | null): ProposePlanOutput {
  return {
    name: build.name.slice(0, 40),
    rationale: (rationale ?? 'Plan').slice(0, 280),
    schedule_mode: build.schedule_mode,
    days: build.days.map((d) => ({
      name: d.name.slice(0, 24),
      exercises: d.exercises.map((e, i) => ({
        exercise: e.exercise.slug ?? e.exercise.name,
        main: e.is_main,
        rep_range: closestRange(e),
        volume: e.target_sets <= 2 ? 'low' : e.is_main && e.target_sets >= 4 ? 'high' : 'normal',
        superset_with_next: e.superset_group != null && d.exercises[i + 1]?.superset_group === e.superset_group,
      })),
    })),
  };
}

function closestRange(e: PlanBuildExercise): RepRangeKey {
  if (e.rep_max == null) return 'endurance';
  let best: RepRangeKey = 'hypertrophy';
  let bestD = Infinity;
  for (const k of ['strength', 'hypertrophy', 'endurance'] as const) {
    const [lo, hi] = repRangeFor(e.exercise, k);
    const d = Math.abs(lo - (e.rep_min ?? lo)) + Math.abs(hi - e.rep_max);
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  return best;
}

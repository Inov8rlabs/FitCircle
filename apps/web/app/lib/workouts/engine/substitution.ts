/**
 * Adaptation / substitution ranking (docs/WORKOUTS_SPEC.md §4.3). Pure.
 *
 * `ok(X)` ⇔ `X.equipment_needed ⊆ equipment ∪ {bodyweight}` and
 * `X.contraindications ∩ limitations = ∅` and
 * `rank(X.level) ≤ rank(experience) + (experience = beginner ? 0 : 1)`
 * (null level = beginner).
 */
import { isUnloaded } from './rules';
import type {
  EngineExercise,
  EnginePlanExercise,
  Equipment,
  Experience,
  Level,
  Limitation,
  ProgressionRule,
  TrackingType,
} from './types';

export interface UserContext {
  equipment: ReadonlySet<Equipment> | readonly Equipment[];
  limitations: ReadonlySet<Limitation> | readonly Limitation[];
  experience: Experience | null | undefined;
}

/** Endpoint / caller reason for a swap (§3.3 substitutes). */
export type SubstitutionRequestReason = 'equipment' | 'busy' | 'pain' | 'preference';
/** Adaptation record reason (§4.3 step 5). */
export type AdaptationReason = 'limitation' | 'equipment' | 'level';
export type RankReason = 'same_group' | 'same_pattern';

const LEVEL_RANK: Readonly<Record<Level, number>> = { beginner: 0, intermediate: 1, advanced: 2 };
const PAIN_FRIENDLY_EQUIPMENT: ReadonlySet<Equipment> = new Set<Equipment>(['machine', 'cable', 'band']);

export function levelRank(level: Level | null | undefined): number {
  return level ? LEVEL_RANK[level] : 0;
}

function toSet<T>(x: ReadonlySet<T> | readonly T[]): ReadonlySet<T> {
  return x instanceof Set ? x : new Set(x as readonly T[]);
}

export function equipmentOk(x: Pick<EngineExercise, 'equipment_needed'>, ctx: Pick<UserContext, 'equipment'>): boolean {
  const have = toSet(ctx.equipment);
  return (x.equipment_needed ?? []).every((e) => e === 'bodyweight' || have.has(e));
}

export function contraindicationOk(x: Pick<EngineExercise, 'contraindications'>, ctx: Pick<UserContext, 'limitations'>): boolean {
  const lim = toSet(ctx.limitations);
  return !(x.contraindications ?? []).some((c) => lim.has(c));
}

export function levelOk(x: Pick<EngineExercise, 'level'>, ctx: Pick<UserContext, 'experience'>): boolean {
  const exp = ctx.experience ?? 'beginner';
  return levelRank(x.level) <= levelRank(exp) + (exp === 'beginner' ? 0 : 1);
}

export function isOk(x: EngineExercise, ctx: UserContext, opts: { ignoreLevel?: boolean } = {}): boolean {
  return equipmentOk(x, ctx) && contraindicationOk(x, ctx) && (opts.ignoreLevel === true || levelOk(x, ctx));
}

/** §4.3 step 5: why E needs adapting (null when ok). */
export function adaptationReason(e: EngineExercise, ctx: UserContext): AdaptationReason | null {
  if (!contraindicationOk(e, ctx)) return 'limitation';
  if (!equipmentOk(e, ctx)) return 'equipment';
  if (!levelOk(e, ctx)) return 'level';
  return null;
}

type TrackingFamily = 'load' | 'reps' | 'duration' | 'distance';
export function trackingFamily(t: TrackingType): TrackingFamily {
  if (t === 'weight_reps' || t === 'assisted') return 'load';
  if (t === 'reps_only') return 'reps';
  if (t === 'duration') return 'duration';
  return 'distance';
}

export interface RankOptions {
  reason?: SubstitutionRequestReason | null;
  /** Template-provided order; listed slugs first, in order. */
  preferredSubstitutes?: readonly string[] | null;
}

/** §4.3 step 3 comparator (a) … (i), relative to the original E. */
export function compareCandidates(e: EngineExercise, opts: RankOptions = {}) {
  const pref = opts.preferredSubstitutes ?? [];
  const prefIdx = (x: EngineExercise) => {
    const i = x.slug ? pref.indexOf(x.slug) : -1;
    return i === -1 ? Number.POSITIVE_INFINITY : i;
  };
  const fam = trackingFamily(e.tracking_type);
  const eRank = levelRank(e.level);
  const b = (v: boolean) => (v ? 0 : 1);
  const pain = opts.reason === 'pain';

  return (x: EngineExercise, y: EngineExercise): number => {
    const keys: Array<[number, number]> = [
      [prefIdx(x), prefIdx(y)], // (a)
      [b(!!x.is_core), b(!!y.is_core)], // (b) is_core desc
      [b(trackingFamily(x.tracking_type) === fam), b(trackingFamily(y.tracking_type) === fam)], // (c)
      [b(x.mechanic === e.mechanic), b(y.mechanic === e.mechanic)], // (d)
      [b(x.laterality === e.laterality), b(y.laterality === e.laterality)], // (e)
      [Math.abs(levelRank(x.level) - eRank), Math.abs(levelRank(y.level) - eRank)], // (f)
    ];
    if (pain) {
      // (g) beginner level first, then machine / cable / band first.
      keys.push([b(levelRank(x.level) === 0), b(levelRank(y.level) === 0)]);
      const friendly = (z: EngineExercise) => (z.equipment_needed ?? []).some((q) => PAIN_FRIENDLY_EQUIPMENT.has(q));
      keys.push([b(friendly(x)), b(friendly(y))]);
    }
    keys.push([x.sort_rank ?? 1000, y.sort_rank ?? 1000]); // (h)
    for (const [p, q] of keys) {
      if (p !== q) return p < q ? -1 : 1;
    }
    const sx = x.slug ?? x.id;
    const sy = y.slug ?? y.id;
    return sx < sy ? -1 : sx > sy ? 1 : 0; // (i)
  };
}

function eligiblePool(e: EngineExercise, catalog: readonly EngineExercise[]): EngineExercise[] {
  return catalog.filter((x) => x.id !== e.id && x.is_deleted !== true && x.is_custom !== true);
}

function overlaps(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const s = new Set(b ?? []);
  return (a ?? []).some((v) => s.has(v));
}

export interface SubstitutionResult {
  /** The exercise to use: E itself (kept), a substitute, or null (dropped). */
  to: EngineExercise | null;
  kept: boolean;
  /** §4.3 step 5 adaptation reason (null when E was ok). */
  reason: AdaptationReason | null;
  rank_reason: RankReason | null;
}

/**
 * §4.3 steps 1–5: choose a substitute for E for this user.
 * `isMain` enables the main-lift retry that ignores the level rule.
 */
export function selectSubstitute(input: {
  exercise: EngineExercise;
  catalog: readonly EngineExercise[];
  user: UserContext;
  isMain?: boolean;
  reason?: SubstitutionRequestReason | null;
  preferredSubstitutes?: readonly string[] | null;
}): SubstitutionResult {
  const { exercise: e, catalog, user } = input;
  const adaptReason = adaptationReason(e, user);
  // 1. Keep E when it is ok and no swap was requested.
  if (adaptReason === null && !input.reason) return { to: e, kept: true, reason: null, rank_reason: null };

  const cmp = compareCandidates(e, { reason: input.reason, preferredSubstitutes: input.preferredSubstitutes });
  const pool = eligiblePool(e, catalog);

  // 2–3. Same substitution group.
  if (e.substitution_group) {
    const group = pool.filter((x) => x.substitution_group === e.substitution_group && isOk(x, user)).sort(cmp);
    if (group.length > 0) return { to: group[0], kept: false, reason: adaptReason, rank_reason: 'same_group' };
  }

  // 4. Same movement pattern + overlapping primary muscles.
  const patternPool = (ignoreLevel: boolean) =>
    e.movement_pattern
      ? pool
          .filter(
            (x) =>
              x.movement_pattern === e.movement_pattern &&
              overlaps(x.primary_muscle_groups, e.primary_muscle_groups) &&
              isOk(x, user, { ignoreLevel }),
          )
          .sort(cmp)
      : [];
  const byPattern = patternPool(false);
  if (byPattern.length > 0) return { to: byPattern[0], kept: false, reason: adaptReason, rank_reason: 'same_pattern' };
  if (input.isMain) {
    const relaxed = patternPool(true);
    if (relaxed.length > 0) return { to: relaxed[0], kept: false, reason: adaptReason, rank_reason: 'same_pattern' };
  }
  return { to: null, kept: false, reason: adaptReason, rank_reason: null };
}

export interface RankedSubstitute {
  exercise: EngineExercise;
  available: boolean;
  contraindicated: boolean;
  rank_reason: RankReason;
}

/**
 * Ordered substitutes list for `GET /library/{id}/substitutes` (§3.3): same
 * group first, then same pattern + overlapping primary muscles, each sorted
 * by §4.3. `pain` never returns an exercise sharing all of E's
 * contraindications. Contraindicated items are excluded unless requested.
 * Equipment / level misses are kept but flagged `available: false` and sorted
 * after available ones within each tier.
 */
export function rankSubstitutes(input: {
  exercise: EngineExercise;
  catalog: readonly EngineExercise[];
  user: UserContext;
  reason?: SubstitutionRequestReason | null;
  preferredSubstitutes?: readonly string[] | null;
  includeContraindicated?: boolean;
  limit?: number;
}): RankedSubstitute[] {
  const { exercise: e, user } = input;
  const cmp = compareCandidates(e, { reason: input.reason, preferredSubstitutes: input.preferredSubstitutes });
  const eContra = e.contraindications ?? [];
  const pool = eligiblePool(e, input.catalog).filter((x) => {
    if (!input.includeContraindicated && !contraindicationOk(x, user)) return false;
    if (input.reason === 'pain' && eContra.length > 0) {
      const xc = new Set(x.contraindications ?? []);
      if (eContra.every((c) => xc.has(c))) return false;
    }
    return true;
  });
  const tier = (list: EngineExercise[], rank_reason: RankReason): RankedSubstitute[] =>
    list
      .map((x) => ({
        exercise: x,
        available: equipmentOk(x, user) && levelOk(x, user),
        contraindicated: !contraindicationOk(x, user),
        rank_reason,
      }))
      .sort((a, b) => (a.available === b.available ? cmp(a.exercise, b.exercise) : a.available ? -1 : 1));

  const group = e.substitution_group ? pool.filter((x) => x.substitution_group === e.substitution_group) : [];
  const groupIds = new Set(group.map((x) => x.id));
  const pattern = e.movement_pattern
    ? pool.filter(
        (x) =>
          !groupIds.has(x.id) &&
          x.movement_pattern === e.movement_pattern &&
          overlaps(x.primary_muscle_groups, e.primary_muscle_groups),
      )
    : [];
  const all = [...tier(group, 'same_group'), ...tier(pattern, 'same_pattern')];
  return input.limit != null ? all.slice(0, Math.max(0, input.limit)) : all;
}

export interface AdaptedPlanFields {
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
  progression_rule: ProgressionRule;
}

/**
 * §4.3 step 6: plan-exercise fields for substitute X replacing E. Copied from
 * the original except:
 * - X duration, E not → target_seconds 30, rep range null, rule duration.
 * - X reps_only / bodyweight, E weighted → rule reps, rep range widened to
 *   [rep_min, max(rep_max, rep_min + 6)], capped at 20.
 * Additive (unspecified) cases, see the spec's Deviations log:
 * - X assisted, E not → rule assisted.
 * - X weighted, E unloaded/duration → rule double (rep range kept, or 8–12 when E had none).
 */
export function adaptPlanFields(
  pe: Pick<EnginePlanExercise, 'target_sets' | 'rep_min' | 'rep_max' | 'target_seconds' | 'progression_rule'>,
  from: EngineExercise,
  to: EngineExercise,
): AdaptedPlanFields {
  const copy: AdaptedPlanFields = {
    target_sets: pe.target_sets,
    rep_min: pe.rep_min,
    rep_max: pe.rep_max,
    target_seconds: pe.target_seconds,
    progression_rule: pe.progression_rule,
  };
  const fromWeighted = from.tracking_type === 'weight_reps' && !isUnloaded(from);
  const toWeighted = to.tracking_type === 'weight_reps' && !isUnloaded(to);

  if (to.tracking_type === 'duration' && from.tracking_type !== 'duration') {
    return { ...copy, target_seconds: 30, rep_min: null, rep_max: null, progression_rule: 'duration' };
  }
  if (isUnloaded(to) && fromWeighted) {
    const min = pe.rep_min ?? pe.rep_max ?? 8;
    const max = Math.min(20, Math.max(pe.rep_max ?? min, min + 6));
    return { ...copy, rep_min: Math.min(min, max), rep_max: max, progression_rule: 'reps' };
  }
  if (to.tracking_type === 'assisted' && from.tracking_type !== 'assisted') {
    return { ...copy, progression_rule: 'assisted' };
  }
  if (toWeighted && (!fromWeighted || pe.progression_rule === 'reps' || pe.progression_rule === 'duration')) {
    const hasRange = pe.rep_min != null;
    return {
      ...copy,
      rep_min: hasRange ? pe.rep_min : 8,
      rep_max: hasRange ? (pe.rep_max ?? pe.rep_min) : 12,
      target_seconds: hasRange ? pe.target_seconds : null,
      progression_rule: pe.progression_rule === 'linear' ? 'linear' : 'double',
    };
  }
  return copy;
}

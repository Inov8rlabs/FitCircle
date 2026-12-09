/**
 * Duration estimate and shorten-to-N-minutes (docs/WORKOUTS_SPEC.md §5.6). Pure.
 *
 * Per working set: work time `w` = target_seconds if set, else 30 s when
 * rep_max ≤ 6, else 45 s. Rest after each set = rest_seconds (superset rule:
 * 15 s after a non-last exercise of a superset group), none after the
 * exercise's last set. Transition between exercises: 60 s. Warm-ups: 25 s
 * work + 60 s rest each.
 *
 * `exerciseSeconds = sets × w + (sets − 1) × rest + 60`;
 * `dayMinutes = ceil((Σ exerciseSeconds + warmupSeconds) / 60 / 5) × 5`.
 */

export const TRANSITION_SECONDS = 60;
export const WARMUP_SET_SECONDS = 25 + 60;
export const SUPERSET_INNER_REST_SECONDS = 15;
export const SHORTEN_REST_CAP_SECONDS = 90;
export const SHORTEN_MIN_MAIN_SETS = 2;

export interface ShortenExercise {
  /** Stable key for the caller (plan_exercise_id). */
  key: string;
  position: number;
  is_main: boolean;
  target_sets: number;
  rep_max: number | null;
  target_seconds: number | null;
  rest_seconds: number;
  superset_group: number | null;
  /** Warm-up sets attached to this exercise (§6.8), counted while it is kept. */
  warmup_sets?: number;
}

export interface ShortenedExercise extends ShortenExercise {
  dropped: boolean;
}

export interface ShortenResult {
  exercises: ShortenedExercise[];
  estimated_minutes: number;
  /** Seconds before rounding. */
  estimated_seconds: number;
  /** null when no shortening was requested or needed. */
  shortened_to_minutes: number | null;
  dropped_keys: string[];
}

/** Working-set work time (§5.6). */
export function workSeconds(ex: Pick<ShortenExercise, 'target_seconds' | 'rep_max'>): number {
  if (ex.target_seconds != null && ex.target_seconds > 0) return ex.target_seconds;
  return ex.rep_max != null && ex.rep_max <= 6 ? 30 : 45;
}

/** Round seconds up to the next 5 minutes. */
export function roundUpTo5Minutes(seconds: number): number {
  if (!(seconds > 0)) return 0;
  return Math.ceil(seconds / 300 - 1e-9) * 5;
}

/**
 * Effective rest per exercise: 15 s when it is in a superset group and is not
 * the last remaining (non-dropped) exercise of that group, else rest_seconds.
 */
function effectiveRests(list: readonly ShortenedExercise[]): Map<string, number> {
  const kept = list.filter((e) => !e.dropped).sort((a, b) => a.position - b.position);
  const lastOfGroup = new Map<number, string>();
  for (const e of kept) if (e.superset_group != null) lastOfGroup.set(e.superset_group, e.key);
  const out = new Map<string, number>();
  for (const e of kept) {
    const inner = e.superset_group != null && lastOfGroup.get(e.superset_group) !== e.key;
    out.set(e.key, inner ? Math.min(SUPERSET_INNER_REST_SECONDS, e.rest_seconds) : e.rest_seconds);
  }
  return out;
}

export function exerciseSeconds(ex: Pick<ShortenExercise, 'target_sets' | 'target_seconds' | 'rep_max'>, rest: number): number {
  const sets = Math.max(0, ex.target_sets);
  if (sets === 0) return 0;
  return sets * workSeconds(ex) + (sets - 1) * rest + TRANSITION_SECONDS;
}

/** Total seconds of the non-dropped exercises (incl. their warm-ups). */
export function estimateDaySeconds(list: readonly (ShortenExercise & { dropped?: boolean })[]): number {
  const marked = list.map((e) => ({ ...e, dropped: e.dropped === true }));
  const rests = effectiveRests(marked);
  let total = 0;
  for (const e of marked) {
    if (e.dropped) continue;
    total += exerciseSeconds(e, rests.get(e.key) ?? e.rest_seconds);
    total += Math.max(0, e.warmup_sets ?? 0) * WARMUP_SET_SECONDS;
  }
  return total;
}

export function estimateDayMinutes(list: readonly (ShortenExercise & { dropped?: boolean })[]): number {
  return roundUpTo5Minutes(estimateDaySeconds(list));
}

/**
 * Shorten to `N` minutes (deterministic):
 * 1. ≤ N → unchanged.
 * 2. Drop non-main exercises one at a time, highest position first.
 * 3. Mains from last to first: −1 set (min 2), one set per pass.
 * 4. Cap every remaining rest at 90 s.
 * 5. Return what remains (estimate may exceed N).
 */
export function shortenDay(exercises: readonly ShortenExercise[], minutes?: number | null): ShortenResult {
  const list: ShortenedExercise[] = exercises
    .map((e) => ({ ...e, dropped: false }))
    .sort((a, b) => a.position - b.position);
  const result = (shortened: number | null): ShortenResult => {
    const secs = estimateDaySeconds(list);
    return {
      exercises: list,
      estimated_seconds: secs,
      estimated_minutes: roundUpTo5Minutes(secs),
      shortened_to_minutes: shortened,
      dropped_keys: list.filter((e) => e.dropped).map((e) => e.key),
    };
  };
  const fits = () => roundUpTo5Minutes(estimateDaySeconds(list)) <= (minutes as number);

  if (minutes == null || fits()) return result(null);

  // 2. Drop non-mains, highest position first.
  const nonMains = list.filter((e) => !e.is_main).sort((a, b) => b.position - a.position);
  for (const e of nonMains) {
    e.dropped = true;
    if (fits()) return result(minutes);
  }

  // 3. Reduce main sets, last to first, one set per pass.
  const mains = list.filter((e) => e.is_main && !e.dropped).sort((a, b) => b.position - a.position);
  let reduced = true;
  while (reduced) {
    reduced = false;
    for (const e of mains) {
      if (e.target_sets > SHORTEN_MIN_MAIN_SETS) {
        e.target_sets -= 1;
        reduced = true;
        if (fits()) return result(minutes);
      }
    }
  }

  // 4. Cap rests.
  for (const e of list) if (!e.dropped) e.rest_seconds = Math.min(e.rest_seconds, SHORTEN_REST_CAP_SECONDS);
  return result(minutes);
}

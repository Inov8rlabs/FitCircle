/**
 * Personal-record detection (docs/WORKOUTS_SPEC.md §7.1). Pure.
 *
 * Per exercise per completed log, over working sets (warm-ups and drop sets
 * excluded), by tracking type:
 * - e1rm (weight_reps): max Epley over sets with 1 ≤ r ≤ 10, w > 0 (round2).
 *   Epley is capped at 10 reps: sets with r > 10 do not count.
 * - weight (weight_reps): max w over sets with r ≥ 1.
 * - reps_at_weight (weight_reps, reps_only with w = 0): a set (w, r)
 *   qualifies when r > the most reps ever done at any load ≥ w; the
 *   heaviest qualifying set wins (ties: more reps). One per exercise per log.
 * - volume (weight_reps): Σ r × w of the exercise in this log.
 * - duration (duration): max duration_seconds.
 * assisted / distance_duration: no PRs in v1. A record is beaten only when
 * strictly greater by ≥ 0.01. First-ever data → baseline rows
 * (`previous_value = null`), never celebrated.
 */
import { epley, workingSets } from './e1rm';
import type { PerformedSet, PrKind, TrackingType } from './types';
import { round2 } from './units';

export const PR_MIN_DELTA = 0.01;

/** Display priority (one badge per exercise on cards). */
export const PR_BADGE_PRIORITY: readonly PrKind[] = ['weight', 'e1rm', 'reps_at_weight', 'volume', 'duration'];

export interface RepPoint {
  weight_kg: number;
  reps: number;
}

/** Current bests before the log being evaluated (rows of this log excluded). */
export interface PrHistory {
  e1rm: number | null;
  weight: number | null;
  volume: number | null;
  duration: number | null;
  /** Prior (load, reps) points, used for reps_at_weight. Empty = no prior data. */
  rep_points: readonly RepPoint[];
}

export const EMPTY_PR_HISTORY: PrHistory = { e1rm: null, weight: null, volume: null, duration: null, rep_points: [] };

export interface PrRecord {
  kind: PrKind;
  value: number;
  weight_kg: number | null;
  reps: number | null;
  set_id: string | null;
  /** Set's completed_at, when known (caller falls back to log ended_at, §7.2). */
  completed_at: string | null;
  /** null = baseline (first record for this kind; not celebrated). */
  previous_value: number | null;
  is_baseline: boolean;
}

export function prKindsFor(tracking: TrackingType): PrKind[] {
  switch (tracking) {
    case 'weight_reps':
      return ['e1rm', 'weight', 'reps_at_weight', 'volume'];
    case 'reps_only':
      return ['reps_at_weight'];
    case 'duration':
      return ['duration'];
    default:
      return [];
  }
}

/** Most reps ever done at any load ≥ w (0 when none). */
export function maxRepsAtOrAbove(points: readonly RepPoint[], w: number): number {
  let best = 0;
  for (const p of points) {
    if (p.weight_kg >= w - 1e-9 && p.reps > best) best = p.reps;
  }
  return best;
}

export function isBeaten(value: number, previous: number | null): boolean {
  if (previous === null) return false;
  return round2(value - previous) >= PR_MIN_DELTA;
}

const w = (s: PerformedSet) => Number(s.weight_kg ?? 0);
const r = (s: PerformedSet) => Number(s.reps ?? 0);

/** Per-log candidate values (no comparison with history). */
export interface LogPrValues {
  e1rm: { value: number; set: PerformedSet } | null;
  weight: { value: number; set: PerformedSet } | null;
  volume: number | null;
  duration: { value: number; set: PerformedSet } | null;
  rep_points: RepPoint[];
}

export function logPrValues(tracking: TrackingType, sets: readonly PerformedSet[]): LogPrValues {
  const S = workingSets(sets);
  const out: LogPrValues = { e1rm: null, weight: null, volume: null, duration: null, rep_points: [] };
  const kinds = new Set(prKindsFor(tracking));
  if (kinds.has('e1rm')) {
    for (const s of S) {
      const e = epley(w(s), r(s));
      if (e !== null && (out.e1rm === null || e > out.e1rm.value)) out.e1rm = { value: e, set: s };
    }
    if (out.e1rm) out.e1rm.value = round2(out.e1rm.value);
  }
  if (kinds.has('weight')) {
    for (const s of S) {
      if (r(s) < 1 || !(w(s) > 0)) continue;
      if (out.weight === null || w(s) > out.weight.value || (w(s) === out.weight.value && r(s) > r(out.weight.set))) {
        out.weight = { value: round2(w(s)), set: s };
      }
    }
  }
  if (kinds.has('volume')) {
    const v = S.reduce((sum, s) => sum + Math.max(0, r(s)) * Math.max(0, w(s)), 0);
    out.volume = v > 0 ? round2(v) : null;
  }
  if (kinds.has('duration')) {
    for (const s of S) {
      const d = Number(s.duration_seconds ?? 0);
      if (d > 0 && (out.duration === null || d > out.duration.value)) out.duration = { value: d, set: s };
    }
  }
  if (kinds.has('reps_at_weight')) {
    const loadOf = tracking === 'reps_only' ? () => 0 : w;
    out.rep_points = S.filter((s) => r(s) >= 1).map((s) => ({ weight_kg: round2(Math.max(0, loadOf(s))), reps: r(s) }));
  }
  return out;
}

/**
 * Records for one exercise in one log versus the prior history. Returns
 * baseline rows (first data for a kind) and beaten records only.
 */
export function detectPrs(
  tracking: TrackingType,
  sets: readonly PerformedSet[],
  history: PrHistory | null | undefined,
): PrRecord[] {
  const h = history ?? EMPTY_PR_HISTORY;
  const v = logPrValues(tracking, sets);
  const out: PrRecord[] = [];

  const push = (kind: PrKind, value: number, set: PerformedSet | null, previous: number | null, weightKg: number | null, reps: number | null) => {
    if (previous !== null && !isBeaten(value, previous)) return;
    out.push({
      kind,
      value,
      weight_kg: weightKg,
      reps,
      set_id: set?.id ?? null,
      completed_at: set?.completed_at ?? null,
      previous_value: previous,
      is_baseline: previous === null,
    });
  };

  if (v.e1rm) push('e1rm', v.e1rm.value, v.e1rm.set, h.e1rm, round2(w(v.e1rm.set)), r(v.e1rm.set));
  if (v.weight) push('weight', v.weight.value, v.weight.set, h.weight, v.weight.value, r(v.weight.set));

  if (v.rep_points.length > 0) {
    const S = workingSets(sets).filter((s) => r(s) >= 1);
    const baseline = h.rep_points.length === 0;
    let chosen: { point: RepPoint; set: PerformedSet; prev: number } | null = null;
    v.rep_points.forEach((p, i) => {
      const prev = maxRepsAtOrAbove(h.rep_points, p.weight_kg);
      if (!(p.reps > prev)) return;
      if (
        chosen === null ||
        p.weight_kg > chosen.point.weight_kg ||
        (p.weight_kg === chosen.point.weight_kg && p.reps > chosen.point.reps)
      ) {
        chosen = { point: p, set: S[i], prev };
      }
    });
    if (chosen !== null) {
      const c = chosen as { point: RepPoint; set: PerformedSet; prev: number };
      out.push({
        kind: 'reps_at_weight',
        value: c.point.reps,
        weight_kg: c.point.weight_kg,
        reps: c.point.reps,
        set_id: c.set.id ?? null,
        completed_at: c.set.completed_at ?? null,
        previous_value: baseline ? null : c.prev,
        is_baseline: baseline,
      });
    }
  }

  if (v.volume !== null) push('volume', v.volume, null, h.volume, null, null);
  if (v.duration) push('duration', v.duration.value, v.duration.set, h.duration, null, null);
  return out;
}

/** Fold one log's values into the history (what "current bests" become after it). */
export function advanceHistory(history: PrHistory, tracking: TrackingType, sets: readonly PerformedSet[]): PrHistory {
  const v = logPrValues(tracking, sets);
  const max = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));
  return {
    e1rm: max(history.e1rm, v.e1rm?.value ?? null),
    weight: max(history.weight, v.weight?.value ?? null),
    volume: max(history.volume, v.volume),
    duration: max(history.duration, v.duration?.value ?? null),
    rep_points: [...history.rep_points, ...v.rep_points],
  };
}

/** Build history from prior logs' sets (chronological order not required). */
export function historyFromLogs(tracking: TrackingType, logs: ReadonlyArray<{ sets: readonly PerformedSet[] }>): PrHistory {
  return logs.reduce((h, l) => advanceHistory(h, tracking, l.sets), EMPTY_PR_HISTORY);
}

/**
 * PR chain for lazy baseline / backfill / recompute (§7.3): logs in
 * chronological order; returns each log's record events (baselines included).
 */
export function buildPrChain<L extends { log_id: string; sets: readonly PerformedSet[] }>(
  tracking: TrackingType,
  logs: readonly L[],
): Array<{ log_id: string; records: PrRecord[] }> {
  let history = EMPTY_PR_HISTORY;
  const out: Array<{ log_id: string; records: PrRecord[] }> = [];
  for (const log of logs) {
    out.push({ log_id: log.log_id, records: detectPrs(tracking, log.sets, history) });
    history = advanceHistory(history, tracking, log.sets);
  }
  return out;
}

/** The single badge to show for an exercise (non-baseline records only). */
export function badgeKind(records: ReadonlyArray<Pick<PrRecord, 'kind' | 'is_baseline'>>): PrKind | null {
  const kinds = new Set(records.filter((x) => !x.is_baseline).map((x) => x.kind));
  return PR_BADGE_PRIORITY.find((k) => kinds.has(k)) ?? null;
}

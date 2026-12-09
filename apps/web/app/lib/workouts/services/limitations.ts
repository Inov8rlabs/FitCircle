/**
 * Limitations the planner filters on (docs/WORKOUTS_SPEC.md §2.2). Pure, no I/O.
 *
 * The stored `training_profiles.limitations` can lose PAR-Q-derived entries (a later
 * limitations-only PUT replaces the list), so every reader uses the union with what the stored
 * PAR-Q implies — the answers stay authoritative until the user re-answers the screen.
 */
import type { Limitation, ParqStored, TrainingProfileRow } from '@/lib/workouts/types';

/**
 * PAR-Q → derived limitations. `pregnant` → pregnancy. `bp_medication`, `heart_condition`,
 * `chest_pain` and `dizziness` → hypertension_valsalva (no heavy breath-holding lifts; the spec
 * names bp_medication only — §17 deviation 2026-12-08).
 */
export function parqLimitations(parq: Pick<ParqStored, 'answers'> | null | undefined): Limitation[] {
  const a = parq?.answers;
  if (!a) return [];
  const out: Limitation[] = [];
  if (a.pregnant) out.push('pregnancy');
  if (a.bp_medication || a.heart_condition || a.chest_pain || a.dizziness) out.push('hypertension_valsalva');
  return out;
}

/** Stored limitations ∪ PAR-Q-derived ones (stable order: stored first). */
export function effectiveLimitations(profile: Pick<TrainingProfileRow, 'limitations' | 'parq'> | null | undefined): Limitation[] {
  return [...new Set<Limitation>([...(profile?.limitations ?? []), ...parqLimitations(profile?.parq ?? null)])];
}

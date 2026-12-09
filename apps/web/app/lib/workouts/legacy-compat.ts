/**
 * Legacy `/api/mobile/exercises/*` compatibility for the workouts release (docs/WORKOUTS_SPEC.md
 * §3.12.6).
 *
 * - Catalog responses gain the ExerciseRef taxonomy fields additively (snake_case).
 * - Clients WITHOUT `workouts@1` only know the four legacy tracking types and decode them
 *   strictly, so `assisted` is sent to them as `weight_reps` (the weight field still carries
 *   the assistance; old clients just show it as a weight). Applied wherever a legacy response
 *   carries an exercise's `tracking_type`: catalog list / create, the nested exercises of
 *   `GET /exercises/{id}`, and `GET /exercises/catalog/{id}/history`.
 * - Media / content are never added to legacy responses (payload size).
 */
import { hasClientFeature } from '@/lib/integrity/contract';
import { buildExerciseRef, type ExerciseRefSource } from '@/lib/workouts/exercise-ref';
import { WORKOUTS_CLIENT_FEATURE } from '@/lib/workouts/types';

/** Taxonomy columns the catalog selects when migration 142 is applied. */
export const CATALOG_TAXONOMY_COLUMNS =
  'slug, movement_pattern, primary_muscle_groups, secondary_muscle_groups, equipment_needed, level, mechanic, laterality, is_core, media';

/** The additive ExerciseRef fields of a catalog row (custom rows: null / empty taxonomy). */
export function catalogTaxonomyFields(row: ExerciseRefSource) {
  const ref = buildExerciseRef(row);
  return {
    slug: ref.slug,
    movement_pattern: ref.movement_pattern,
    primary_muscle_groups: ref.primary_muscle_groups,
    secondary_muscle_groups: ref.secondary_muscle_groups,
    equipment_needed: ref.equipment_needed,
    level: ref.level,
    mechanic: ref.mechanic,
    laterality: ref.laterality,
    is_core: ref.is_core,
    has_media: ref.has_media,
    thumbnail_url: ref.thumbnail_url,
  };
}

export function clientHasWorkouts(headers: { get(name: string): string | null }): boolean {
  return hasClientFeature(headers.get('x-client-features'), WORKOUTS_CLIENT_FEATURE);
}

/** `assisted` → `weight_reps` for clients without workouts@1; everything else unchanged. */
export function legacyTrackingType<T extends string | null | undefined>(trackingType: T, hasWorkouts: boolean): T {
  if (hasWorkouts || trackingType !== 'assisted') return trackingType;
  return 'weight_reps' as T;
}

/**
 * Deep-copy `value`, rewriting every `tracking_type: 'assisted'` for old clients. Used on
 * legacy response bodies (small objects; exercises nested in logs / history).
 */
export function downgradeTrackingTypes<T>(value: T, hasWorkouts: boolean): T {
  if (hasWorkouts) return value;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = k === 'tracking_type' && x === 'assisted' ? 'weight_reps' : walk(x);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

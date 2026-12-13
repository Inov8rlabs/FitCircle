/**
 * The ONE ExerciseRef builder (docs/WORKOUTS_SPEC.md §3.0) and media resolver (§1.4), shared
 * by the library/planning services (`services/library-service.ts`) and the session / PR /
 * recap services (`services/sessions-common.ts`), so every response renders an exercise the
 * same way.
 *
 * Media: stored with relative paths; absolute URLs are built from `EXERCISE_MEDIA_BASE_URL`
 * (https only). Unset env, absolute or `..` paths, or no licensed media → null (clients render
 * the muscle map). Never fabricate links.
 */
import {
  EXERCISE_MEDIA_BASE_URL_ENV,
  type ExerciseMediaDto,
  type ExerciseMediaStored,
  type ExerciseRef,
} from '@/lib/workouts/types';

const num = (v: unknown): number | null => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

function mediaBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env[EXERCISE_MEDIA_BASE_URL_ENV] ?? '').trim();
  if (!/^https:\/\//i.test(raw)) return null;
  return raw.replace(/\/+$/, '');
}

function joinMedia(base: string, path: unknown): string | null {
  if (typeof path !== 'string' || path.trim() === '') return null;
  if (/^[a-z]+:/i.test(path) || path.includes('..')) return null; // relative paths only
  return `${base}/${path.replace(/^\/+/, '')}`;
}

/** One stored relative media path → absolute URL, or null (fail closed). */
export function mediaUrl(path: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const base = mediaBaseUrl(env);
  return base ? joinMedia(base, path) : null;
}

/** Stored media → response DTO; null when no licensed media or the CDN env is unset. */
export function resolveMedia(stored: ExerciseMediaStored | null | undefined): ExerciseMediaDto | null {
  if (!stored || typeof stored !== 'object') return null;
  const base = mediaBaseUrl();
  if (!base) return null;
  const still = joinMedia(base, stored.still?.path);
  const animation = joinMedia(base, stored.animation?.path);
  if (!still && !animation) return null;
  return {
    provider: stored.provider ?? 'fitcircle',
    background: stored.background ?? null,
    still_url: still,
    still_width: num(stored.still?.w),
    still_height: num(stored.still?.h),
    animation_url: animation,
    animation_format: animation ? (stored.animation?.format ?? 'webp') : null,
    animation_width: animation ? num(stored.animation?.w) : null,
    animation_height: animation ? num(stored.animation?.h) : null,
    animation_duration_ms: animation ? num(stored.animation?.duration_ms) : null,
    overlay_front_url: joinMedia(base, stored.overlay?.front?.path),
    overlay_back_url: joinMedia(base, stored.overlay?.back?.path),
    attribution: stored.attribution ?? null,
  };
}

/** Any exercise row shape (full catalog row or the session services' narrower select). */
export interface ExerciseRefSource {
  id: string;
  name: string;
  slug?: string | null;
  tracking_type?: ExerciseRef['tracking_type'] | null;
  movement_pattern?: ExerciseRef['movement_pattern'];
  primary_muscle_groups?: ExerciseRef['primary_muscle_groups'] | null;
  secondary_muscle_groups?: ExerciseRef['secondary_muscle_groups'] | null;
  equipment_needed?: ExerciseRef['equipment_needed'] | null;
  level?: ExerciseRef['level'];
  mechanic?: ExerciseRef['mechanic'];
  laterality?: ExerciseRef['laterality'];
  is_core?: boolean | null;
  is_custom?: boolean | null;
  media?: ExerciseMediaStored | null;
}

/**
 * §3.0 ExerciseRef. Custom exercises carry null taxonomy (empty arrays for the list fields)
 * except `tracking_type`; `thumbnail_url` = resolved `media.still`, `animation_url` = resolved
 * `media.animation` (both null without media).
 */
export function buildExerciseRef(row: ExerciseRefSource): ExerciseRef {
  const media = resolveMedia(row.media ?? null);
  const custom = row.is_custom === true;
  return {
    id: row.id,
    slug: row.slug ?? null,
    name: row.name,
    tracking_type: row.tracking_type ?? 'weight_reps',
    movement_pattern: custom ? null : (row.movement_pattern ?? null),
    primary_muscle_groups: custom ? [] : (row.primary_muscle_groups ?? []),
    secondary_muscle_groups: custom ? [] : (row.secondary_muscle_groups ?? []),
    equipment_needed: custom ? [] : (row.equipment_needed ?? []),
    level: custom ? null : (row.level ?? null),
    mechanic: custom ? null : (row.mechanic ?? null),
    laterality: custom ? null : (row.laterality ?? null),
    is_core: row.is_core === true,
    is_custom: custom,
    has_media: media !== null,
    has_animation: !!media?.animation_url,
    thumbnail_url: media?.still_url ?? null,
    animation_url: media?.animation_url ?? null,
  };
}

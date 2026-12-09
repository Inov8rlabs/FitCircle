/**
 * Shared plumbing for the workouts session / PR / progress / recap routes (docs/WORKOUTS_SPEC.md §0, §3).
 *
 * - Envelope helpers (`ok` / `fail` / `failFrom`) with `Cache-Control: no-store` (§0 caching).
 * - `WorkoutHttpError`: services throw it; routes turn it into the §0 error envelope.
 * - Schema-pending detection: a missing 142 table/column → `503 FEATURE_DISABLED` with
 *   `details.code = SCHEMA_PENDING` (§1.3 checklist, §14).
 * - Kill switch `WORKOUTS_ENABLED` (§0).
 * - ExerciseRef mapping (§3.0) incl. media URL resolution (§1.4, fail closed).
 * - Time zone resolution (§0): header → body → training_profiles.timezone → profiles.timezone → New York.
 * - Fine → coarse muscle mapping for the legacy `body_areas` column (§1.2).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { type NextRequest, type NextResponse } from 'next/server';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { CLIENT_TIMEZONE_HEADER } from '@/lib/streaks/client-timezone';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { buildExerciseRef } from '@/lib/workouts/exercise-ref';
import { check, disabledResponse, failFrom } from '@/lib/workouts/http';
import {
  WORKOUTS_DEFAULT_TIMEZONE,
  type ExerciseMediaStored,
  type ExerciseRef,
  type MuscleGroup,
  type WeightUnit,
} from '@/lib/workouts/types';

// ============================================================================
// Errors + envelope — shared with every workouts track (`lib/workouts/http.ts`)
// ============================================================================

export {
  WorkoutHttpError,
  badRequest,
  check,
  disabledResponse,
  fail,
  failFrom,
  isSchemaMissingError,
  notFound,
  ok,
  paywallFor,
  premiumRequired,
  schemaPendingResponse,
  workoutsEnabled,
} from '@/lib/workouts/http';

export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return {};
  return JSON.parse(text);
}

// ============================================================================
// DB error helpers
// ============================================================================

type PgError = { code?: string | null; message?: string | null } | null | undefined;

export const isUniqueViolation = (e: PgError) => e?.code === '23505';

/** Split an id list for `.in()` filters. */
export function chunks<T>(items: readonly T[], size = 200): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 2-decimal rounding — the engine's (`engine/units.ts`), one implementation. */
export { round2 } from '@/lib/workouts/engine/units';

export const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// ============================================================================
// Exercises → ExerciseRef (§3.0)
// ============================================================================

/** Columns an ExerciseRef + the engine need (requires 142). */
export const EXERCISE_COLUMNS =
  'id, name, slug, tracking_type, movement_pattern, primary_muscle_groups, secondary_muscle_groups, equipment_needed, ' +
  'level, mechanic, laterality, is_core, is_custom, is_public, is_deleted, created_by, media, load_increment_kg, ' +
  'load_increment_lb, base_weight_kg, contraindications, variations, substitution_group, sort_rank';

export interface ExerciseRecord {
  id: string;
  name: string;
  slug: string | null;
  tracking_type: ExerciseRef['tracking_type'];
  movement_pattern: ExerciseRef['movement_pattern'];
  primary_muscle_groups: MuscleGroup[] | null;
  secondary_muscle_groups: MuscleGroup[] | null;
  equipment_needed: ExerciseRef['equipment_needed'] | null;
  level: ExerciseRef['level'];
  mechanic: ExerciseRef['mechanic'];
  laterality: ExerciseRef['laterality'];
  is_core: boolean | null;
  is_custom: boolean | null;
  is_public?: boolean | null;
  is_deleted?: boolean | null;
  created_by?: string | null;
  media?: ExerciseMediaStored | null;
  load_increment_kg?: number | null;
  load_increment_lb?: number | null;
  base_weight_kg?: number | null;
  contraindications?: string[] | null;
  variations?: { easier?: string[]; harder?: string[] } | null;
  substitution_group?: string | null;
  sort_rank?: number | null;
}

export { mediaUrl } from '@/lib/workouts/exercise-ref';

/** §3.0 ExerciseRef — the shared builder (`lib/workouts/exercise-ref.ts`). */
export function toExerciseRef(row: ExerciseRecord): ExerciseRef {
  return buildExerciseRef(row);
}

/** Placeholder ref for a row whose exercise could not be loaded (never crash a response). */
export function unknownExerciseRef(id: string): ExerciseRef {
  return toExerciseRef({
    id,
    name: 'Exercise',
    slug: null,
    tracking_type: 'weight_reps',
    movement_pattern: null,
    primary_muscle_groups: [],
    secondary_muscle_groups: [],
    equipment_needed: [],
    level: null,
    mechanic: null,
    laterality: null,
    is_core: false,
    is_custom: true,
  });
}

/**
 * Can `userId` use this exercise? Global or their own custom, never deleted. A global row has no
 * owner (`created_by IS NULL`): a user-owned row is never global, whatever its is_custom / is_public
 * flags say (those were user-writable through PostgREST before migration 142 tightened RLS).
 */
export function exerciseVisibleTo(row: Pick<ExerciseRecord, 'is_public' | 'created_by' | 'is_deleted' | 'is_custom'>, userId: string): boolean {
  if (row.is_deleted === true) return false;
  if (row.created_by != null) return row.created_by === userId;
  return row.is_public === true || row.is_custom === false;
}

export async function loadExercises(supabase: SupabaseClient, ids: readonly string[]): Promise<Map<string, ExerciseRecord>> {
  const out = new Map<string, ExerciseRecord>();
  const unique = [...new Set(ids.filter(Boolean))];
  for (const part of chunks(unique)) {
    const rows = check(await supabase.from('exercises').select(EXERCISE_COLUMNS).in('id', part), 'loadExercises') as unknown as ExerciseRecord[] | null;
    for (const r of rows ?? []) out.set(r.id, r);
  }
  return out;
}

// ============================================================================
// Muscles → legacy body_areas (§1.2)
// ============================================================================

const BODY_AREA: Record<MuscleGroup, string> = {
  chest: 'chest',
  front_delts: 'shoulders',
  side_delts: 'shoulders',
  rear_delts: 'shoulders',
  lats: 'back',
  upper_back: 'back',
  traps: 'back',
  lower_back: 'back',
  biceps: 'arms',
  triceps: 'arms',
  forearms: 'arms',
  abs: 'core',
  obliques: 'core',
  glutes: 'glutes',
  quads: 'legs',
  hamstrings: 'legs',
  adductors: 'legs',
  abductors: 'legs',
  calves: 'legs',
};

/** Legacy `exercise_logs.body_areas` from fine muscle groups; `['fullBody']` when nothing is known. */
export function bodyAreasFor(muscles: Iterable<MuscleGroup>): string[] {
  const out: string[] = [];
  for (const m of muscles) {
    const area = BODY_AREA[m];
    if (area && !out.includes(area)) out.push(area);
  }
  return out.length > 0 ? out : ['fullBody'];
}

// ============================================================================
// Time zone + user context
// ============================================================================

/** §0: header → body → training_profiles.timezone → profiles.timezone → America/New_York. */
export async function resolveWorkoutTimezone(
  supabase: SupabaseClient,
  userId: string,
  request: { headers: { get(name: string): string | null } } | null,
  bodyTimezone?: string | null
): Promise<string> {
  const header = request?.headers.get(CLIENT_TIMEZONE_HEADER) ?? null;
  if (isValidTimezone(header)) return header;
  if (isValidTimezone(bodyTimezone)) return bodyTimezone;
  const tp = await supabase.from('training_profiles').select('timezone').eq('user_id', userId).maybeSingle();
  const tpTz = (tp.data as { timezone?: string | null } | null)?.timezone;
  if (isValidTimezone(tpTz)) return tpTz;
  const pr = await supabase.from('profiles').select('timezone').eq('id', userId).maybeSingle();
  const prTz = (pr.data as { timezone?: string | null } | null)?.timezone;
  if (isValidTimezone(prTz)) return prTz;
  return WORKOUTS_DEFAULT_TIMEZONE;
}

/** A session's own zone (request body) wins, then the §0 chain. */
export async function resolveSessionTimezone(
  request: { headers: { get(name: string): string | null } },
  userId: string,
  bodyTimezone?: string | null
): Promise<string> {
  if (isValidTimezone(bodyTimezone)) return bodyTimezone;
  return resolveWorkoutTimezone(createAdminSupabase(), userId, request, null);
}

export async function loadWeightUnit(supabase: SupabaseClient, userId: string): Promise<WeightUnit> {
  const { data } = await supabase.from('profiles').select('weight_unit_preference').eq('id', userId).maybeSingle();
  return (data as { weight_unit_preference?: string } | null)?.weight_unit_preference === 'lb' ? 'lb' : 'kg';
}

/** Local wall-clock parts of `now` in `timeZone` (unknown zone → UTC). */
export function localParts(now: Date, timeZone: string): { date: string; minutes: number; isoWeekday: number; hour: number } {
  const fmt = (tz: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    }).formatToParts(now);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = fmt(timeZone);
  } catch {
    parts = fmt('UTC');
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, minutes: hour * 60 + minute, isoWeekday: weekday || 1, hour };
}

/** ISO instant of local noon on `date` in `timeZone` (PR `achieved_at` fallback, §7.2). */
export function localNoonIso(date: string, timeZone: string): string {
  const guess = new Date(`${date}T12:00:00Z`);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(guess);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 12) % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    const offsetMin = h * 60 + m - 12 * 60; // local − UTC at that instant
    const wrapped = ((offsetMin + 720) % 1440 + 1440) % 1440 - 720;
    return new Date(guess.getTime() - wrapped * 60_000).toISOString();
  } catch {
    return guess.toISOString();
  }
}

// ============================================================================
// Route wrapper
// ============================================================================

/**
 * Kill switch → auth → handler → envelope. `fn` returns the NextResponse (use `ok`) and may
 * throw WorkoutHttpError / ZodError / 'Unauthorized'.
 */
export async function workoutRoute(
  request: Request,
  label: string,
  fn: (ctx: { userId: string; startTime: number }) => Promise<NextResponse>
): Promise<NextResponse> {
  const startTime = Date.now();
  const disabled = disabledResponse();
  if (disabled) return disabled;
  try {
    const user = await requireMobileAuth(request as NextRequest);
    return await fn({ userId: user.id as string, startTime });
  } catch (error) {
    return failFrom(error, label);
  }
}

/** Path params / query strings (not bodies — bodies go through parseLenient in the route). */
export function parseInput<T>(schema: { parse(value: unknown): T }, value: unknown): T {
  return schema.parse(value);
}

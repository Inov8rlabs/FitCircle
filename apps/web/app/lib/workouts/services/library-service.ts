/**
 * Exercise library (docs/WORKOUTS_SPEC.md §3.3, §1.4): list / search / filter, detail with
 * "for you" stats, substitutes (§4.3 ranking from the pure engine).
 *
 * The global catalog (~1k rows after migration 143) is cached per instance (SWR, 5 min) and
 * filtered in memory: every filter, the trigram-ish search, availability and substitution
 * ranking need the whole set anyway. The caller's custom exercises are read per request.
 *
 * Media (§1.4): stored with relative paths; absolute URLs are built from
 * EXERCISE_MEDIA_BASE_URL. Unset env or no licensed media → `media: null` (clients render
 * the muscle map). Never fabricate links.
 */
import { swrCache } from '@/lib/home-feed/cache';
import { createAdminSupabase } from '@/lib/supabase-admin';
import {
  contraindicationOk,
  equipmentOk,
  rankSubstitutes,
  type EngineExercise,
} from '@/lib/workouts/engine';
import { buildExerciseRef, resolveMedia } from '@/lib/workouts/exercise-ref';
import type { LibraryQuery, SubstitutesQuery } from '@/lib/workouts/schemas';
import {
  type ExerciseDetail,
  type ExerciseForYou,
  type ExerciseMediaDto,
  type ExerciseMediaStored,
  type ExerciseRecordSummary,
  type ExerciseRef,
  type ExerciseRow,
  type LibraryDetailResponse,
  type LibraryItem,
  type LibraryListResponse,
  type PrKind,
  type SubstitutesResponse,
} from '@/lib/workouts/types';

import { check, notFound } from './plans-http';
import type { TrainingContext } from './profile-service';

// ============================================================================
// Row normalization
// ============================================================================

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const num = (v: unknown): number | null => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const strList = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  const out = v.filter((s): s is string => typeof s === 'string' && s.trim() !== '');
  return out.length ? out : null;
};

/** DB row (any column set, pre- or post-142) → ExerciseRow with safe defaults. */
export function normalizeExerciseRow(r: Record<string, any>): ExerciseRow {
  return {
    id: String(r.id),
    name: String(r.name ?? ''),
    slug: r.slug ?? null,
    aliases: arr<string>(r.aliases),
    primary_muscle: r.primary_muscle ?? null,
    secondary_muscles: arr<string>(r.secondary_muscles),
    equipment: r.equipment ?? null,
    movement: r.movement ?? null,
    tracking_type: (r.tracking_type ?? 'weight_reps') as ExerciseRow['tracking_type'],
    // A user-owned row is custom whatever its flag says (global = no owner; §1, migration 142 RLS).
    is_custom: r.is_custom === true || r.created_by != null,
    created_by: r.created_by ?? null,
    is_public: r.is_public !== false,
    is_deleted: r.is_deleted === true,
    created_at: r.created_at ?? '',
    updated_at: r.updated_at ?? '',
    movement_pattern: r.movement_pattern ?? null,
    primary_muscle_groups: arr(r.primary_muscle_groups),
    secondary_muscle_groups: arr(r.secondary_muscle_groups),
    equipment_needed: arr(r.equipment_needed),
    level: r.level ?? null,
    mechanic: r.mechanic ?? null,
    laterality: r.laterality ?? null,
    load_increment_kg: num(r.load_increment_kg),
    load_increment_lb: num(r.load_increment_lb),
    base_weight_kg: num(r.base_weight_kg),
    substitution_group: r.substitution_group ?? null,
    contraindications: arr(r.contraindications),
    default_rep_ranges: r.default_rep_ranges ?? null,
    is_core: r.is_core === true,
    sort_rank: num(r.sort_rank) ?? 1000,
    media: r.media ?? null,
    instructions: strList(r.instructions),
    setup: strList(r.setup),
    cues: strList(r.cues),
    mistakes: strList(r.mistakes),
    safety: strList(r.safety),
    breathing: strList(r.breathing),
    variations: r.variations ?? null,
    content_reviewed: r.content_reviewed === true,
    content_reviewed_at: r.content_reviewed_at ?? null,
    content_version: num(r.content_version) ?? 0,
    content_source: r.content_source ?? null,
  };
}

/** Custom exercises carry null taxonomy except tracking_type (§3.0). */
export function toEngineExercise(row: ExerciseRow): EngineExercise {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    tracking_type: row.tracking_type,
    movement_pattern: row.movement_pattern,
    primary_muscle_groups: row.primary_muscle_groups,
    secondary_muscle_groups: row.secondary_muscle_groups,
    equipment_needed: row.equipment_needed,
    level: row.level,
    mechanic: row.mechanic,
    laterality: row.laterality,
    load_increment_kg: row.load_increment_kg,
    load_increment_lb: row.load_increment_lb,
    base_weight_kg: row.base_weight_kg,
    substitution_group: row.substitution_group,
    contraindications: row.contraindications,
    is_core: row.is_core,
    sort_rank: row.sort_rank,
    is_custom: row.is_custom,
    is_deleted: row.is_deleted,
  };
}

// ============================================================================
// Media (§1.4)
// ============================================================================

export { resolveMedia } from '@/lib/workouts/exercise-ref';

export function toExerciseRef(row: ExerciseRow): ExerciseRef {
  return buildExerciseRef(row);
}

// ============================================================================
// Catalog loading
// ============================================================================

export interface GlobalCatalog {
  rows: ExerciseRow[];
  byId: Map<string, ExerciseRow>;
  bySlug: Map<string, ExerciseRow>;
  /** true when at least one row is curated core (§9.1); false pre-143. */
  hasCore: boolean;
}

const engineCatalogs = new WeakMap<GlobalCatalog, EngineExercise[]>();

/** Engine view of the catalog (memoized per catalog snapshot). */
export function engineCatalog(catalog: GlobalCatalog): EngineExercise[] {
  let out = engineCatalogs.get(catalog);
  if (!out) {
    out = catalog.rows.map(toEngineExercise);
    engineCatalogs.set(catalog, out);
  }
  return out;
}

export function buildCatalog(rows: ExerciseRow[]): GlobalCatalog {
  const byId = new Map<string, ExerciseRow>();
  const bySlug = new Map<string, ExerciseRow>();
  for (const r of rows) {
    byId.set(r.id, r);
    if (r.slug) bySlug.set(r.slug, r);
  }
  return { rows, byId, bySlug, hasCore: rows.some((r) => r.is_core) };
}

async function loadGlobalCatalog(): Promise<GlobalCatalog> {
  const supabase = createAdminSupabase();
  const rows: ExerciseRow[] = [];
  const PAGE = 1000;
  for (let from = 0; from < 20_000; from += PAGE) {
    const data = check(
      await supabase
        .from('exercises')
        .select('*')
        .eq('is_custom', false)
        .is('created_by', null)
        .eq('is_deleted', false)
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1)
    ) as Record<string, any>[] | null;
    const page = (data ?? []).map(normalizeExerciseRow);
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return buildCatalog(rows);
}

const globalCatalogCache = swrCache<GlobalCatalog>(loadGlobalCatalog, {
  ttlMs: 5 * 60_000,
  maxStaleMs: 60 * 60_000,
  label: 'workouts-library',
});

/** Test hook. */
export function resetLibraryCache(): void {
  globalCatalogCache.clear();
}

export class WorkoutLibraryService {
  static globalCatalog(): Promise<GlobalCatalog> {
    return globalCatalogCache.get();
  }

  static async customExercises(userId: string): Promise<ExerciseRow[]> {
    const supabase = createAdminSupabase();
    const data = check(
      await supabase
        .from('exercises')
        .select('*')
        .eq('created_by', userId)
        .eq('is_custom', true)
        .eq('is_deleted', false)
    ) as Record<string, any>[] | null;
    return (data ?? []).map(normalizeExerciseRow);
  }

  /**
   * Exercises by id for plan / session rendering: global cache first, then a direct read
   * (custom or since-deleted rows). Custom rows of OTHER users are dropped unless `allowForeign`.
   */
  static async byIds(ids: readonly string[], userId: string): Promise<Map<string, ExerciseRow>> {
    const out = new Map<string, ExerciseRow>();
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return out;
    const catalog = await this.globalCatalog();
    const missing: string[] = [];
    for (const id of unique) {
      const row = catalog.byId.get(id);
      if (row) out.set(id, row);
      else missing.push(id);
    }
    if (missing.length) {
      const supabase = createAdminSupabase();
      const data = check(await supabase.from('exercises').select('*').in('id', missing)) as Record<string, any>[] | null;
      for (const raw of data ?? []) {
        const row = normalizeExerciseRow(raw);
        // Global = is_custom false AND no owner; any owned row is visible to its owner only.
        if ((row.is_custom || row.created_by != null) && row.created_by !== userId) continue;
        out.set(row.id, row);
      }
    }
    return out;
  }

  /**
   * Visible to the caller (global, or their own custom) and not deleted — what a plan
   * may reference (§3.5 validation).
   */
  static async visibleByIds(ids: readonly string[], userId: string): Promise<Map<string, ExerciseRow>> {
    const all = await this.byIds(ids, userId);
    for (const [id, row] of all) if (row.is_deleted) all.delete(id);
    return all;
  }

  // ------------------------------------------------------------------ list

  static async list(userId: string, query: LibraryQuery, ctx: TrainingContext): Promise<LibraryListResponse> {
    const [catalog, customs] = await Promise.all([
      this.globalCatalog(),
      query.includeCustom ? this.customExercises(userId) : Promise.resolve([]),
    ]);
    return listLibrary(catalog, customs, query, ctx);
  }

  // ------------------------------------------------------------------ detail

  static async findVisible(userId: string, idOrSlug: string): Promise<ExerciseRow | null> {
    const catalog = await this.globalCatalog();
    if (UUID_RE.test(idOrSlug)) {
      const cached = catalog.byId.get(idOrSlug);
      if (cached) return cached;
      const supabase = createAdminSupabase();
      const raw = check(await supabase.from('exercises').select('*').eq('id', idOrSlug).maybeSingle());
      if (!raw) return null;
      const row = normalizeExerciseRow(raw);
      if (row.is_deleted) return null;
      if ((row.is_custom || row.created_by != null) && row.created_by !== userId) return null;
      return row;
    }
    return catalog.bySlug.get(idOrSlug.toLowerCase()) ?? null;
  }

  static async detail(userId: string, idOrSlug: string, ctx: TrainingContext): Promise<LibraryDetailResponse> {
    const row = await this.findVisible(userId, idOrSlug);
    if (!row) throw notFound('Exercise not found');
    const catalog = await this.globalCatalog();
    const forYou = await this.forYou(userId, row, ctx);
    return { exercise: toExerciseDetail(row, catalog), for_you: forYou };
  }

  static async forYou(userId: string, row: ExerciseRow, ctx: TrainingContext): Promise<ExerciseForYou> {
    const engine = toEngineExercise(row);
    const supabase = createAdminSupabase();
    const base: ExerciseForYou = {
      available: equipmentOk(engine, ctx),
      contraindicated: !contraindicationOk(engine, ctx),
      last_performed_on: null,
      best_e1rm_kg: null,
      session_count: 0,
      records: [],
    };

    // Completed structured logs of the user → sessions containing this exercise.
    const logs = (check(
      await supabase
        .from('exercise_logs')
        .select('id, exercise_date')
        .eq('user_id', userId)
        .eq('status', 'completed')
        .eq('is_deleted', false)
        .eq('has_exercise_log', true)
        .order('exercise_date', { ascending: false })
        .limit(300)
    ) ?? []) as { id: string; exercise_date: string }[];
    if (logs.length) {
      const dateByLog = new Map(logs.map((l) => [l.id, l.exercise_date]));
      const wex = (check(
        await supabase
          .from('workout_exercises')
          .select('exercise_log_id')
          .eq('exercise_id', row.id)
          .in('exercise_log_id', logs.map((l) => l.id))
      ) ?? []) as { exercise_log_id: string }[];
      const logIds = new Set(wex.map((w) => w.exercise_log_id));
      base.session_count = logIds.size;
      let last: string | null = null;
      for (const id of logIds) {
        const d = dateByLog.get(id);
        if (d && (!last || d > last)) last = d;
      }
      base.last_performed_on = last;
    }

    const records = (check(
      await supabase
        .from('personal_records')
        .select('kind, value, weight_kg, reps, achieved_at')
        .eq('user_id', userId)
        .eq('exercise_id', row.id)
        .order('achieved_at', { ascending: false })
        .limit(500)
    ) ?? []) as { kind: PrKind; value: number; weight_kg: number | null; reps: number | null; achieved_at: string }[];
    base.records = currentRecords(records);
    base.best_e1rm_kg = base.records.find((r) => r.kind === 'e1rm')?.value ?? null;
    return base;
  }

  // ------------------------------------------------------------------ substitutes

  static async substitutes(
    userId: string,
    idOrSlug: string,
    query: SubstitutesQuery,
    ctx: TrainingContext
  ): Promise<SubstitutesResponse> {
    const row = await this.findVisible(userId, idOrSlug);
    if (!row) throw notFound('Exercise not found');
    const catalog = await this.globalCatalog();
    return substitutesFor(row, catalog, query, ctx);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================================
// Pure parts (exported for tests)
// ============================================================================

/** Newest row per kind (current bests, baselines included). Input newest-first. */
export function currentRecords(
  rows: readonly { kind: PrKind; value: number; weight_kg: number | null; reps: number | null; achieved_at: string }[]
): ExerciseRecordSummary[] {
  const seen = new Set<PrKind>();
  const out: ExerciseRecordSummary[] = [];
  const sorted = [...rows].sort((a, b) => (a.achieved_at < b.achieved_at ? 1 : a.achieved_at > b.achieved_at ? -1 : 0));
  for (const r of sorted) {
    if (seen.has(r.kind)) continue;
    seen.add(r.kind);
    out.push({
      kind: r.kind,
      value: Number(r.value),
      weight_kg: r.weight_kg == null ? null : Number(r.weight_kg),
      reps: r.reps == null ? null : Number(r.reps),
      achieved_at: r.achieved_at,
    });
  }
  return out;
}

export function toExerciseDetail(row: ExerciseRow, catalog: GlobalCatalog): ExerciseDetail {
  const resolve = (slugs: unknown): ExerciseRef[] =>
    arr<string>(slugs)
      .map((s) => catalog.bySlug.get(s))
      .filter((r): r is ExerciseRow => !!r && r.id !== row.id)
      .map(toExerciseRef);
  const variations = row.variations
    ? { easier: resolve(row.variations.easier), harder: resolve(row.variations.harder) }
    : null;
  return {
    ...toExerciseRef(row),
    aliases: row.aliases,
    substitution_group: row.is_custom ? null : row.substitution_group,
    contraindications: row.is_custom ? [] : row.contraindications,
    default_rep_ranges: row.default_rep_ranges,
    load_increment_kg: row.load_increment_kg,
    load_increment_lb: row.load_increment_lb,
    base_weight_kg: row.base_weight_kg,
    instructions: row.instructions,
    setup: row.setup,
    cues: row.cues,
    mistakes: row.mistakes,
    safety: row.safety,
    breathing: row.breathing,
    variations: variations && (variations.easier.length || variations.harder.length) ? variations : null,
    content_reviewed: row.content_reviewed,
    media: resolveMedia(row.media),
  };
}

function toLibraryItem(row: ExerciseRow, ctx: Pick<TrainingContext, 'equipment' | 'limitations'>): LibraryItem {
  const e = toEngineExercise(row);
  return {
    ...toExerciseRef(row),
    available: equipmentOk(e, ctx),
    contraindicated: !contraindicationOk(e, ctx),
  };
}

// ---- search (pg_trgm-like similarity, computed in memory)

function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const word of s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    const padded = `  ${word} `;
    for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  }
  return out;
}

export function similarity(a: string, b: string): number {
  const ta = trigrams(a);
  const tb = trigrams(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

const SEARCH_MIN_SIMILARITY = 0.3;

/** Search score: trigram similarity on name / aliases, boosted for substring matches. 0 = no match. */
export function searchScore(row: Pick<ExerciseRow, 'name' | 'aliases'>, q: string): number {
  const needle = q.trim().toLowerCase();
  if (!needle) return 1;
  const names = [row.name, ...row.aliases].filter(Boolean);
  let best = 0;
  for (const n of names) {
    const lower = n.toLowerCase();
    let s = similarity(needle, n);
    if (lower === needle) s = Math.max(s, 2);
    else if (lower.startsWith(needle)) s = Math.max(s, 1.5);
    else if (lower.includes(needle)) s = Math.max(s, 1);
    // Names are primary; aliases count a little less.
    if (n !== row.name) s *= 0.9;
    best = Math.max(best, s);
  }
  return best >= SEARCH_MIN_SIMILARITY ? best : 0;
}

export function encodeCursor(offset: number): string {
  return Buffer.from(`offset:${offset}`, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const m = /^offset:(\d{1,6})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

export function listLibrary(
  catalog: GlobalCatalog,
  customs: readonly ExerciseRow[],
  query: LibraryQuery,
  ctx: Pick<TrainingContext, 'equipment' | 'limitations'>
): LibraryListResponse {
  const q = (query.q ?? '').trim();
  // core: default on when q is empty, off when q is set. Pre-143 (no curated core rows)
  // the default is ignored so the library is never empty.
  const coreRequested = query.core ?? q === '';
  const core = coreRequested && (query.core === true || catalog.hasCore);

  const pattern = query.pattern ? new Set(query.pattern) : null;
  const muscle = query.muscle ? new Set(query.muscle) : null;
  const equipment = query.equipment ? new Set<string>([...query.equipment, 'bodyweight']) : null;
  const level = query.level ? new Set<string>(query.level) : null;

  type Scored = { row: ExerciseRow; score: number; item: LibraryItem };
  const keep = (row: ExerciseRow): Scored | null => {
    if (row.is_deleted) return null;
    if (core && !row.is_custom && !row.is_core) return null;
    if (pattern && (!row.movement_pattern || !pattern.has(row.movement_pattern))) return null;
    if (muscle && !row.primary_muscle_groups.some((m) => muscle.has(m))) return null;
    if (equipment && !row.equipment_needed.every((e) => equipment.has(e))) return null;
    if (level && !level.has(row.level ?? 'beginner')) return null;
    if (query.trackingType && row.tracking_type !== query.trackingType) return null;
    const item = toLibraryItem(row, ctx);
    if (query.available === true && (!item.available || item.contraindicated)) return null;
    const score = q ? searchScore(row, q) : 1;
    if (score <= 0) return null;
    return { row, score, item };
  };

  const scoredCustoms = (query.includeCustom ? customs : []).map(keep).filter((x): x is Scored => !!x);
  const scoredGlobal = catalog.rows.map(keep).filter((x): x is Scored => !!x);
  const byName = (a: Scored, b: Scored) => a.row.name.localeCompare(b.row.name);

  let ordered: Scored[];
  if (q) {
    ordered = [...scoredCustoms, ...scoredGlobal].sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.row.is_core) - Number(a.row.is_core) ||
        a.row.sort_rank - b.row.sort_rank ||
        byName(a, b)
    );
  } else {
    ordered = [
      ...scoredCustoms.sort(byName),
      ...scoredGlobal.sort((a, b) => a.row.sort_rank - b.row.sort_rank || byName(a, b)),
    ];
  }

  const offset = decodeCursor(query.cursor);
  const page = ordered.slice(offset, offset + query.limit);
  const next = offset + query.limit < ordered.length ? encodeCursor(offset + query.limit) : null;
  return { items: page.map((s) => s.item), next_cursor: next };
}

export function substitutesFor(
  row: ExerciseRow,
  catalog: GlobalCatalog,
  query: SubstitutesQuery,
  ctx: Pick<TrainingContext, 'equipment' | 'limitations' | 'experience'>
): SubstitutesResponse {
  const ranked = rankSubstitutes({
    exercise: toEngineExercise(row),
    catalog: engineCatalog(catalog),
    user: { equipment: ctx.equipment, limitations: ctx.limitations, experience: ctx.experience },
    reason: query.reason ?? null,
    includeContraindicated: query.includeContraindicated,
    limit: query.limit,
  });
  return {
    items: ranked.map((r) => {
      const source = catalog.byId.get(r.exercise.id)!;
      return {
        ...toExerciseRef(source),
        available: r.available,
        contraindicated: r.contraindicated,
        rank_reason: r.rank_reason,
      };
    }),
  };
}

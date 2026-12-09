/**
 * Exercise library merge + validation + SQL rendering (docs/WORKOUTS_SPEC.md §9).
 *
 * Shared by the CLI (`build-seed.mjs`) and the vitest validation test
 * (apps/web/app/lib/workouts/__tests__/exercise-library-seed.test.ts), so both check the same rules.
 *
 * Inputs (supabase/seed/exercise-library/):
 *   base.json          importer output: every exercise (taxonomy + raw free-exercise-db source text)
 *   content-*.json     written content batches: `[{ slug, name?, content, content_reviewed, overrides?, override_notes? }]`
 *                      or `{ batch, items: [...] }`. `content` replaces the base content; `overrides` replaces the
 *                      named taxonomy fields (full new value).
 *   legacy-map.json    the 182 legacy rows (slug never changes, name never changes)
 *   core-350.json      visible-by-default slugs (is_core)
 *   _meta.json         content_version
 *
 * Merge rule for content: only rows with a written content batch carry content. Rows without one ship with every
 * content field NULL ("Content fields are null when not yet written; clients hide empty sections", §3.3): the raw
 * free-exercise-db text in base.json is source material for writers, never published as-is (§9.1).
 *
 * Pure functions + node:fs reads only. No network.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { TEMPLATE_SLUGS, SPEC_GROUPS } from './curation.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SEED_DIR = path.join(ROOT, 'supabase/seed/exercise-library');
export const SQL_PATH = path.join(ROOT, 'supabase/migrations/143_exercise_library_seed.sql');
export const SLUGS_TS_PATH = path.join(ROOT, 'apps/web/app/lib/workouts/__generated__/library-slugs.ts');

// ---------------------------------------------------------------------------------------------
// §1.1 enums (single source is the spec; mirrored in lib/workouts/types.ts and migration 142 CHECKs)
// ---------------------------------------------------------------------------------------------
export const ENUMS = {
  movement_pattern: ['squat', 'hinge', 'lunge', 'horizontal_push', 'vertical_push', 'horizontal_pull', 'vertical_pull', 'carry',
    'core_anti_extension', 'core_anti_rotation', 'core_flexion', 'isolation', 'conditioning', 'mobility'],
  muscle_group: ['chest', 'front_delts', 'side_delts', 'rear_delts', 'lats', 'upper_back', 'traps', 'biceps', 'triceps', 'forearms',
    'abs', 'obliques', 'lower_back', 'glutes', 'quads', 'hamstrings', 'adductors', 'abductors', 'calves'],
  equipment: ['barbell', 'dumbbell', 'kettlebell', 'cable', 'machine', 'smith', 'bench', 'pull_up_bar', 'band', 'bodyweight',
    'cardio_machine', 'other'],
  tracking_type: ['weight_reps', 'reps_only', 'duration', 'distance_duration', 'assisted'],
  level: ['beginner', 'intermediate', 'advanced'],
  mechanic: ['compound', 'isolation'],
  laterality: ['bilateral', 'unilateral'],
  contraindication: ['shoulder', 'lower_back', 'knee', 'wrist', 'hip', 'neck', 'pregnancy', 'hypertension_valsalva'],
  rep_range_key: ['strength', 'hypertrophy', 'endurance'],
  content_source: ['fitcircle', 'free-exercise-db'],
};

/** Taxonomy fields a content batch may override (never slug/name/legacy/is_core/media/content). */
export const OVERRIDABLE = ['aliases', 'tracking_type', 'movement_pattern', 'primary_muscle_groups', 'secondary_muscle_groups',
  'equipment_needed', 'level', 'mechanic', 'laterality', 'load_increment_kg', 'load_increment_lb', 'base_weight_kg',
  'substitution_group', 'contraindications', 'default_rep_ranges', 'sort_rank'];

const ITEM_KEYS = new Set(['slug', 'name', 'content', 'content_reviewed', 'overrides', 'override_notes']);
const CONTENT_KEYS = ['instructions', 'setup', 'cues', 'mistakes', 'safety', 'breathing', 'variations'];

/** §9.1 content counts: [min, max]. */
export const CONTENT_COUNTS = {
  instructions: [3, 6],
  setup: [0, 3],
  cues: [3, 3],
  mistakes: [2, 2],
  safety: [1, 2],
  breathing: [1, 1],
};
export const MAX_CONTENT_CHARS = 180;

/**
 * §4.2 lists three slugs in two groups; `substitution_group` is single-valued, so the library track assigned
 * them to one group (§17 deviation, library track). The "group contains its listed slugs" check skips these.
 */
export const GROUP_EXCEPTIONS = {
  knee_flexion: ['glute-bridge'],
  knee_extension: ['goblet-squat'],
  hip_extension_glute: ['cable-pull-through'],
};

/** Template-provided preferred substitutes (§4.1 notes; templates-data.ts `preferred`). */
export const TEMPLATE_PREFERRED = ['assisted-pull-up', 'dumbbell-floor-press'];

// ---------------------------------------------------------------------------------------------
// §1.2 coarse (legacy-column) mappings, for NEW rows only (legacy rows keep their 079 values)
// ---------------------------------------------------------------------------------------------
export const COARSE_MUSCLE = {
  chest: 'chest', front_delts: 'shoulders', side_delts: 'shoulders', rear_delts: 'shoulders',
  lats: 'back', upper_back: 'back', traps: 'back', lower_back: 'back',
  biceps: 'biceps', triceps: 'triceps', forearms: 'forearms', abs: 'core', obliques: 'core',
  glutes: 'glutes', quads: 'quads', hamstrings: 'hamstrings', adductors: 'quads', abductors: 'glutes', calves: 'calves',
};
const COARSE_EQUIPMENT = { pull_up_bar: 'bodyweight', smith: 'machine', cardio_machine: 'machine' };
// Legacy `movement` vocabulary (079): push, pull, squat, hinge, carry, core, isolation. 079 filed cardio under
// `carry`; mobility has no legacy equivalent (null).
const COARSE_MOVEMENT = {
  squat: 'squat', lunge: 'squat', hinge: 'hinge', horizontal_push: 'push', vertical_push: 'push',
  horizontal_pull: 'pull', vertical_pull: 'pull', carry: 'carry', core_anti_extension: 'core',
  core_anti_rotation: 'core', core_flexion: 'core', isolation: 'isolation', conditioning: 'carry', mobility: null,
};

export function coarseColumns(ex) {
  const primary = COARSE_MUSCLE[ex.primary_muscle_groups[0]] ?? null;
  const secondary = [];
  for (const m of [...ex.primary_muscle_groups.slice(1), ...ex.secondary_muscle_groups]) {
    const c = COARSE_MUSCLE[m];
    if (c && c !== primary && !secondary.includes(c)) secondary.push(c);
  }
  const eq = ex.equipment_needed.find((e) => e !== 'bench') ?? 'bodyweight';
  return {
    primary_muscle: primary,
    secondary_muscles: secondary,
    equipment: COARSE_EQUIPMENT[eq] ?? eq,
    movement: COARSE_MOVEMENT[ex.movement_pattern] ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** Legacy rows exactly as migration 079 seeded them (name → coarse columns). */
export function parseLegacy079(root = ROOT) {
  const sql = readFileSync(path.join(root, 'supabase/migrations/079_restore_exercise_logging.sql'), 'utf8');
  const rows = [];
  const re = /^\s*\('((?:[^']|'')+)',\s*'([^']*)',\s*'([^']*)',\s*'([^']*)',\s*'([^']*)',\s*'([^']*)'\)/gm;
  for (const m of sql.matchAll(re)) {
    const name = m[1].replace(/''/g, "'");
    const secondary = m[3].replace(/^\{|\}$/g, '').split(',').map((s) => s.replace(/"/g, '').trim()).filter(Boolean);
    rows.push({
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
      primary_muscle: m[2],
      secondary_muscles: secondary,
      equipment: m[4],
      movement: m[5],
      tracking_type: m[6],
    });
  }
  return rows;
}

export function loadSources(seedDir = SEED_DIR, root = ROOT) {
  const contentFiles = readdirSync(seedDir).filter((f) => /^content-.*\.json$/.test(f)).sort();
  return {
    meta: readJson(path.join(seedDir, '_meta.json')),
    base: readJson(path.join(seedDir, 'base.json')),
    legacyMap: readJson(path.join(seedDir, 'legacy-map.json')),
    core: readJson(path.join(seedDir, 'core-350.json')),
    legacy079: parseLegacy079(root),
    content: contentFiles.map((file) => {
      const raw = readJson(path.join(seedDir, file));
      return { file, items: Array.isArray(raw) ? raw : raw?.items };
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/**
 * Returns `{ exercises, errors }`. `exercises` is ExerciseSeed[] sorted by slug with `is_core`, `content` (null when
 * not written) and `legacy_columns` (079 values for legacy rows, null otherwise).
 */
export function mergeLibrary(src) {
  const errors = [];
  const bySlug = new Map();
  for (const row of Array.isArray(src.base) ? src.base : []) {
    if (bySlug.has(row.slug)) errors.push(`base.json: duplicate slug ${row.slug}`);
    bySlug.set(row.slug, row);
  }
  if (!Array.isArray(src.base)) errors.push('base.json: not an array');

  const contentBySlug = new Map();
  for (const { file, items } of src.content) {
    if (!Array.isArray(items)) { errors.push(`${file}: expected an array or { items: [] }`); continue; }
    for (const it of items) {
      const where = `${file}:${it?.slug}`;
      if (!it || typeof it.slug !== 'string') { errors.push(`${file}: item without slug`); continue; }
      for (const k of Object.keys(it)) if (!ITEM_KEYS.has(k)) errors.push(`${where}: unknown key ${k}`);
      if (contentBySlug.has(it.slug)) errors.push(`${where}: slug also in ${contentBySlug.get(it.slug).file}`);
      const base = bySlug.get(it.slug);
      if (!base) { errors.push(`${where}: slug not in base.json`); continue; }
      if (it.name !== undefined && it.name !== base.name) errors.push(`${where}: name "${it.name}" ≠ base "${base.name}" (names are not changed)`);
      if (!it.content || typeof it.content !== 'object') errors.push(`${where}: missing content`);
      if (typeof it.content_reviewed !== 'boolean') errors.push(`${where}: content_reviewed must be a boolean`);
      for (const k of Object.keys(it.overrides ?? {})) if (!OVERRIDABLE.includes(k)) errors.push(`${where}: override of ${k} not allowed`);
      contentBySlug.set(it.slug, { file, item: it });
    }
  }

  const coreSet = new Set(Array.isArray(src.core) ? src.core : []);
  const legacyBySlug = new Map((src.legacy079 ?? []).map((l) => [l.slug, l]));

  const exercises = [...bySlug.values()]
    .map((row) => {
      const ex = clone(row);
      delete ex.source_ref;
      const written = contentBySlug.get(row.slug);
      if (written) {
        for (const [k, v] of Object.entries(written.item.overrides ?? {})) if (OVERRIDABLE.includes(k)) ex[k] = clone(v);
        ex.content = clone(written.item.content);
        // Batches write "no variation" as null or []; normalise to [] (§9.1: "empty = none").
        const v = ex.content?.variations;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (const side of ['easier', 'harder']) if (v[side] === null || v[side] === undefined) v[side] = [];
        }
        ex.content_reviewed = written.item.content_reviewed === true;
        ex.content_file = written.file;
      } else {
        ex.content = null;
        ex.content_reviewed = false;
        ex.content_source = null;
        ex.content_file = null;
      }
      applySafetyFloors(ex);
      ex.is_core = coreSet.has(row.slug);
      ex.media = null; // no licensed vendor yet (§1.4); preview media is client-bundled for internal builds only
      const l = ex.legacy ? legacyBySlug.get(row.slug) : null;
      ex.legacy_columns = l
        ? { primary_muscle: l.primary_muscle, secondary_muscles: l.secondary_muscles, equipment: l.equipment, movement: l.movement }
        : null;
      return ex;
    })
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));

  return { exercises, errors, contentVersion: Number(src.meta?.content_version) || 1 };
}

// ---------------------------------------------------------------------------------------------
// Safety floors (§2.2 contraindications). Applied after overrides so no batch can lower them.
// ---------------------------------------------------------------------------------------------
/**
 * Barbell / Smith Olympic lifts and their variants (clean, snatch, jerk, from the hang / blocks …)
 * are loaded, ballistic, braced lifts: lower_back, wrist, pregnancy and hypertension_valsalva
 * always; shoulder too when the bar finishes overhead (snatch / jerk / press). The importer's name
 * heuristics left many variants with ["wrist"] only (2026-12-08 review).
 */
export function olympicFloor(ex) {
  if (ex.substitution_group !== 'olympic_lift') return [];
  if (!(ex.equipment_needed ?? []).some((q) => q === 'barbell' || q === 'smith')) return [];
  const floor = ['lower_back', 'wrist', 'pregnancy', 'hypertension_valsalva'];
  if (/snatch|jerk|press/.test(ex.slug)) floor.push('shoulder');
  return floor;
}

function applySafetyFloors(ex) {
  const floor = olympicFloor(ex);
  if (!floor.length || !Array.isArray(ex.contraindications)) return;
  const have = new Set([...ex.contraindications, ...floor]);
  ex.contraindications = ENUMS.contraindication.filter((c) => have.has(c));
}

/**
 * A breathing cue that tells the user to hold their breath (a Valsalva brace) needs the
 * hypertension_valsalva contraindication. Negated forms ("do not hold your breath") are fine.
 */
const NEGATED_HOLD = /\b(?:do not|don't|never|avoid|without)\s+hold(?:ing)?\s+(?:your|the)\s+breath\b/gi;
const HOLD_CUE = /\b(?:hold it\b|and hold\b|hold (?:your|the|a) breath\b|hold as you\b|holding your breath\b)/i;
export function breathHoldCue(content) {
  const text = (content?.breathing ?? []).join(' ').replace(NEGATED_HOLD, '');
  return HOLD_CUE.test(text);
}

// ---------------------------------------------------------------------------------------------
// Validation (§9.1 rules + §9.2 checks)
// ---------------------------------------------------------------------------------------------
const isStrArr = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string');
const EMOJI = /\p{Extended_Pictographic}/u;
const LOAD_UNITS = /\d\s*(?:kg|kgs|kilo(?:gram)?s?|lb|lbs|pounds?)\b/i;
const SLUG_RX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GROUP_RX = /^[a-z][a-z0-9_]{0,39}$/;

export function validateContent(slug, content, slugs) {
  const errs = [];
  for (const k of Object.keys(content)) if (!CONTENT_KEYS.includes(k)) errs.push(`${slug}: content.${k} unknown`);
  for (const [field, [min, max]] of Object.entries(CONTENT_COUNTS)) {
    const v = content[field];
    if (!isStrArr(v)) { errs.push(`${slug}: content.${field} must be a string array`); continue; }
    if (v.length < min || v.length > max) errs.push(`${slug}: content.${field} has ${v.length} items (want ${min === max ? min : `${min}–${max}`})`);
    v.forEach((s, i) => {
      if (!s.trim()) errs.push(`${slug}: content.${field}[${i}] empty`);
      if (s.length > MAX_CONTENT_CHARS) errs.push(`${slug}: content.${field}[${i}] is ${s.length} chars (> ${MAX_CONTENT_CHARS})`);
      if (EMOJI.test(s)) errs.push(`${slug}: content.${field}[${i}] contains an emoji`);
      if (LOAD_UNITS.test(s)) errs.push(`${slug}: content.${field}[${i}] has a number with a load unit`);
      if (/[<>]|\n/.test(s)) errs.push(`${slug}: content.${field}[${i}] is not plain single-line text`);
    });
  }
  const vars = content.variations;
  if (!vars || typeof vars !== 'object' || !isStrArr(vars.easier) || !isStrArr(vars.harder)
    || Object.keys(vars).some((k) => k !== 'easier' && k !== 'harder')) {
    errs.push(`${slug}: content.variations must be { easier: slug[], harder: slug[] }`);
  } else {
    for (const t of [...vars.easier, ...vars.harder]) {
      if (t === slug) errs.push(`${slug}: variation points at itself`);
      else if (!slugs.has(t)) errs.push(`${slug}: variation ${t} does not exist`);
    }
    const dup = vars.easier.filter((t) => vars.harder.includes(t));
    if (dup.length) errs.push(`${slug}: ${dup.join(', ')} is both easier and harder`);
  }
  return errs;
}

export function validateLibrary(lib, src) {
  const errors = [...lib.errors];
  const err = (m) => errors.push(m);
  const ex = lib.exercises;
  const slugs = new Set(ex.map((e) => e.slug));
  const bySlug = new Map(ex.map((e) => [e.slug, e]));
  const inEnum = (name, v) => ENUMS[name].includes(v);

  // legacy map ↔ 079 ↔ base
  const legacyMap = Array.isArray(src.legacyMap) ? src.legacyMap : [];
  if (legacyMap.length !== 182) err(`legacy-map.json has ${legacyMap.length} rows (want 182)`);
  if ((src.legacy079 ?? []).length !== 182) err(`migration 079 parsed to ${(src.legacy079 ?? []).length} rows (want 182)`);
  const legacy079 = new Map((src.legacy079 ?? []).map((l) => [l.slug, l]));
  const legacySlugs = new Set();
  for (const { legacy_name, slug } of legacyMap) {
    if (legacySlugs.has(slug)) err(`legacy-map.json: duplicate slug ${slug}`);
    legacySlugs.add(slug);
    const l = legacy079.get(slug);
    if (!l || l.name !== legacy_name) err(`legacy-map.json: ${slug} / "${legacy_name}" does not match migration 079`);
    const e = bySlug.get(slug);
    if (!e) { err(`legacy slug ${slug} missing from the library`); continue; }
    if (e.legacy !== true) err(`${slug}: legacy row must have legacy: true`);
    if (e.name !== legacy_name) err(`${slug}: name "${e.name}" must equal legacy name "${legacy_name}"`);
  }

  const core = Array.isArray(src.core) ? src.core : [];
  if (new Set(core).size !== core.length) err('core-350.json has duplicates');
  for (const s of core) if (!slugs.has(s)) err(`core-350.json: ${s} does not exist`);

  for (const e of ex) {
    const s = e.slug;
    if (!SLUG_RX.test(s) || s.length > 140) err(`${s}: bad slug`);
    if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > 120) err(`${s}: bad name`);
    if (e.legacy !== legacySlugs.has(s)) err(`${s}: legacy flag ${e.legacy} disagrees with legacy-map.json`);
    if (!isStrArr(e.aliases)) err(`${s}: aliases must be a string array`);
    if (!inEnum('tracking_type', e.tracking_type)) err(`${s}: tracking_type ${e.tracking_type}`);
    if (!inEnum('movement_pattern', e.movement_pattern)) err(`${s}: movement_pattern ${e.movement_pattern}`);
    for (const f of ['primary_muscle_groups', 'secondary_muscle_groups']) {
      if (!isStrArr(e[f])) { err(`${s}: ${f} must be a string array`); continue; }
      for (const m of e[f]) if (!inEnum('muscle_group', m)) err(`${s}: ${f} has ${m}`);
      if (new Set(e[f]).size !== e[f].length) err(`${s}: ${f} has duplicates`);
    }
    if (!e.primary_muscle_groups?.length) err(`${s}: primary_muscle_groups empty`);
    if (e.primary_muscle_groups?.some((m) => e.secondary_muscle_groups?.includes(m))) err(`${s}: a muscle is both primary and secondary`);
    if (!isStrArr(e.equipment_needed) || !e.equipment_needed.length) err(`${s}: equipment_needed empty`);
    else for (const q of e.equipment_needed) if (!inEnum('equipment', q)) err(`${s}: equipment ${q}`);
    if (e.level !== null && !inEnum('level', e.level)) err(`${s}: level ${e.level}`);
    if (e.mechanic !== null && !inEnum('mechanic', e.mechanic)) err(`${s}: mechanic ${e.mechanic}`);
    if (e.laterality !== null && !inEnum('laterality', e.laterality)) err(`${s}: laterality ${e.laterality}`);
    if (!isStrArr(e.contraindications)) err(`${s}: contraindications must be a string array`);
    else for (const c of e.contraindications) if (!inEnum('contraindication', c)) err(`${s}: contraindication ${c}`);
    for (const f of ['load_increment_kg', 'load_increment_lb', 'base_weight_kg']) {
      const v = e[f];
      if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && (f === 'base_weight_kg' ? v >= 0 : v > 0))) err(`${s}: ${f} ${v}`);
    }
    if (e.substitution_group !== null && !(typeof e.substitution_group === 'string' && GROUP_RX.test(e.substitution_group))) {
      err(`${s}: substitution_group ${e.substitution_group}`);
    }
    if (e.default_rep_ranges !== null) {
      const r = e.default_rep_ranges;
      if (typeof r !== 'object' || Array.isArray(r)) err(`${s}: default_rep_ranges must be an object`);
      else for (const [k, v] of Object.entries(r)) {
        if (!inEnum('rep_range_key', k)) err(`${s}: default_rep_ranges.${k}`);
        if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isInteger) || v[0] < 1 || v[1] < v[0]) err(`${s}: default_rep_ranges.${k} ${JSON.stringify(v)}`);
      }
    }
    if (!Number.isInteger(e.sort_rank)) err(`${s}: sort_rank must be an integer`);
    if (typeof e.content_reviewed !== 'boolean') err(`${s}: content_reviewed must be a boolean`);
    if (e.media !== null) err(`${s}: media must stay null until a vendor is licensed`);

    if (e.content) {
      if (!inEnum('content_source', e.content_source)) err(`${s}: content_source ${e.content_source}`);
      errors.push(...validateContent(s, e.content, slugs));
      if (breathHoldCue(e.content) && !e.contraindications?.includes('hypertension_valsalva')) {
        err(`${s}: breathing tells the user to hold their breath but hypertension_valsalva is not a contraindication`);
      }
    } else if (e.content_reviewed) err(`${s}: content_reviewed without content`);
    if (e.is_core && !e.content) err(`${s}: core exercise has no written content`);
    for (const c of olympicFloor(e)) if (!e.contraindications?.includes(c)) err(`${s}: Olympic lift must carry ${c}`);
  }

  // A variation link (and the engine's harder-variation step, §6.6) must land on an exercise with written content.
  for (const e of lib.exercises) {
    for (const t of [...(e.content?.variations?.easier ?? []), ...(e.content?.variations?.harder ?? [])]) {
      if (bySlug.has(t) && !bySlug.get(t).content) err(`${e.slug}: variation ${t} has no written content`);
    }
  }

  // §4.1 template slugs: exist + core; beginner templates use beginner exercises.
  for (const [key, { level, slugs: list }] of Object.entries(TEMPLATE_SLUGS)) {
    for (const t of list) {
      const e = bySlug.get(t);
      if (!e) { err(`template ${key}: ${t} does not exist`); continue; }
      if (!e.is_core) err(`template ${key}: ${t} is not core`);
      if (level === 'beginner' && (e.level ?? 'beginner') !== 'beginner') err(`template ${key} (beginner): ${t} is ${e.level}`);
    }
  }
  for (const t of TEMPLATE_PREFERRED) if (!bySlug.get(t)?.is_core) err(`template substitute ${t} missing or not core`);
  if (bySlug.get('assisted-pull-up')?.tracking_type !== 'assisted') err('assisted-pull-up must track `assisted` (§4.1)');

  // §4.2 groups contain their listed slugs (minus the documented single-group exceptions).
  for (const [group, list] of Object.entries(SPEC_GROUPS)) {
    for (const t of list) {
      if ((GROUP_EXCEPTIONS[group] ?? []).includes(t)) { if (!slugs.has(t)) err(`group ${group}: ${t} does not exist`); continue; }
      const e = bySlug.get(t);
      if (!e) err(`group ${group}: ${t} does not exist`);
      else if (e.substitution_group !== group) err(`group ${group}: ${t} is in ${e.substitution_group}`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------------------------
// SQL rendering (§9.2 shape)
// ---------------------------------------------------------------------------------------------
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const textOrNull = (v) => (v === null || v === undefined ? 'NULL' : q(v));
const numOrNull = (v) => (v === null || v === undefined ? 'NULL' : String(v));
const textArr = (a) => (a.length ? `ARRAY[${a.map(q).join(',')}]::text[]` : `'{}'::text[]`);
const jsonb = (v) => (v === null || v === undefined ? 'NULL' : `${q(JSON.stringify(v))}::jsonb`);

export const SQL_COLUMNS = ['name', 'slug', 'aliases', 'primary_muscle', 'secondary_muscles', 'equipment', 'movement', 'tracking_type',
  'is_custom', 'is_public', 'movement_pattern', 'primary_muscle_groups', 'secondary_muscle_groups', 'equipment_needed', 'level', 'mechanic',
  'laterality', 'load_increment_kg', 'load_increment_lb', 'base_weight_kg', 'substitution_group', 'contraindications', 'default_rep_ranges',
  'is_core', 'sort_rank', 'instructions', 'setup', 'cues', 'mistakes', 'safety', 'breathing', 'variations', 'content_reviewed', 'content_version',
  'content_source', 'media'];

function rowSql(e, contentVersion) {
  const coarse = e.legacy_columns ?? coarseColumns(e);
  const c = e.content;
  const taxonomy = [
    q(e.name), q(e.slug), textArr(e.aliases), textOrNull(coarse.primary_muscle), textArr(coarse.secondary_muscles),
    textOrNull(coarse.equipment), textOrNull(coarse.movement), q(e.tracking_type), 'false', 'true',
    q(e.movement_pattern), textArr(e.primary_muscle_groups), textArr(e.secondary_muscle_groups), textArr(e.equipment_needed),
    textOrNull(e.level), textOrNull(e.mechanic), textOrNull(e.laterality), numOrNull(e.load_increment_kg), numOrNull(e.load_increment_lb),
    numOrNull(e.base_weight_kg), textOrNull(e.substitution_group), textArr(e.contraindications), jsonb(e.default_rep_ranges),
    e.is_core ? 'true' : 'false', String(e.sort_rank),
  ];
  const content = c
    ? [jsonb(c.instructions), jsonb(c.setup), jsonb(c.cues), jsonb(c.mistakes), jsonb(c.safety), jsonb(c.breathing),
      jsonb({ easier: c.variations.easier, harder: c.variations.harder })].join(',\n   ')
    : 'NULL, NULL, NULL, NULL, NULL, NULL, NULL'; // content not written yet (§3.3: clients hide empty sections)
  const tail = [e.content_reviewed ? 'true' : 'false', String(c ? contentVersion : 0), textOrNull(c ? e.content_source : null), 'NULL'];
  return `  (${taxonomy.join(', ')},\n   ${content},\n   ${tail.join(', ')})`;
}

export function renderSql(lib) {
  const ex = lib.exercises;
  const withContent = ex.filter((e) => e.content).length;
  const legacy = ex.filter((e) => e.legacy).length;
  const head = `-- 143: exercise library seed (GENERATED by scripts/exercise-library/build-seed.mjs — do not edit)
-- ============================================================================
-- Source: supabase/seed/exercise-library/{base.json, content-*.json, legacy-map.json, core-350.json, _meta.json}.
-- Regenerate: node scripts/exercise-library/build-seed.mjs   ·   verify: node scripts/exercise-library/build-seed.mjs --check
--
-- ${ex.length} global exercises: ${legacy} legacy rows (migration 079; id, name and legacy coarse columns never change),
-- ${ex.length - legacy} new rows; ${ex.filter((e) => e.is_core).length} core; ${withContent} with written content (the rest NULL until written).
-- media is NULL everywhere (no licensed vendor yet, §1.4).
--
-- Idempotent upsert by slug on the partial unique index idx_exercises_global_slug (created by 142), so
-- 142_workouts.sql must be applied first. Existing rows keep their id (history, sets, PRs point at it).
-- A conflicting row is always made a true global row (no owner, public); one a user had squatted
-- (created_by set) also takes the library name and tracking type.
-- NOT APPLIED. The owner applies it ALONE (never \`db push --include-all\`):
--   npx -y supabase@latest db query --linked -f supabase/migrations/143_exercise_library_seed.sql
--   then insert the supabase_migrations.schema_migrations history row.
-- ============================================================================
`;
  return `${head}
INSERT INTO exercises (${SQL_COLUMNS.join(', ')})
VALUES
${ex.map((e) => rowSql(e, lib.contentVersion)).join(',\n')}
ON CONFLICT (slug) WHERE is_custom = false DO UPDATE SET
  aliases = EXCLUDED.aliases, movement_pattern = EXCLUDED.movement_pattern, primary_muscle_groups = EXCLUDED.primary_muscle_groups,
  secondary_muscle_groups = EXCLUDED.secondary_muscle_groups, equipment_needed = EXCLUDED.equipment_needed, level = EXCLUDED.level,
  mechanic = EXCLUDED.mechanic, laterality = EXCLUDED.laterality, load_increment_kg = EXCLUDED.load_increment_kg,
  load_increment_lb = EXCLUDED.load_increment_lb, base_weight_kg = EXCLUDED.base_weight_kg,
  substitution_group = EXCLUDED.substitution_group, contraindications = EXCLUDED.contraindications,
  default_rep_ranges = EXCLUDED.default_rep_ranges, is_core = EXCLUDED.is_core, sort_rank = EXCLUDED.sort_rank,
  instructions = EXCLUDED.instructions, setup = EXCLUDED.setup, cues = EXCLUDED.cues, mistakes = EXCLUDED.mistakes,
  safety = EXCLUDED.safety, breathing = EXCLUDED.breathing, variations = EXCLUDED.variations,
  content_reviewed = EXCLUDED.content_reviewed, content_version = EXCLUDED.content_version,
  content_source = EXCLUDED.content_source, media = EXCLUDED.media,
  tracking_type = CASE WHEN exercises.created_by IS NOT NULL THEN EXCLUDED.tracking_type
    WHEN exercises.tracking_type = 'weight_reps' AND EXCLUDED.tracking_type = 'assisted' THEN 'assisted' ELSE exercises.tracking_type END,
  name = CASE WHEN exercises.created_by IS NOT NULL THEN EXCLUDED.name ELSE exercises.name END,
  is_deleted = CASE WHEN exercises.created_by IS NOT NULL THEN false ELSE exercises.is_deleted END,
  created_by = NULL, is_custom = false, is_public = true;
`;
}

export function renderSlugsTs(lib) {
  const list = (arr) => arr.map((s) => `  '${s}',`).join('\n');
  return `// GENERATED by scripts/exercise-library/build-seed.mjs — do not edit.
// Global exercise slugs seeded by migration 143 (docs/WORKOUTS_SPEC.md §9.2), for template tests.

export const LIBRARY_SLUGS: ReadonlySet<string> = new Set([
${list(lib.exercises.map((e) => e.slug))}
]);

export const CORE_LIBRARY_SLUGS: ReadonlySet<string> = new Set([
${list(lib.exercises.filter((e) => e.is_core).map((e) => e.slug))}
]);
`;
}

/** One call for callers that want everything. */
export function buildLibrary(seedDir = SEED_DIR, root = ROOT) {
  const src = loadSources(seedDir, root);
  const lib = mergeLibrary(src);
  const errors = validateLibrary(lib, src);
  return { src, lib, errors };
}

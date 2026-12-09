/**
 * Exercise library seed validation (docs/WORKOUTS_SPEC.md §9). Runs the same merge + rules as
 * `node scripts/exercise-library/build-seed.mjs` over supabase/seed/exercise-library/*.json and
 * checks the seed against the code that consumes it (templates-data.ts, the enums in types.ts).
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  CONTENT_COUNTS,
  ENUMS,
  MAX_CONTENT_CHARS,
  SLUGS_TS_PATH,
  SQL_PATH,
  breathHoldCue,
  buildLibrary,
  olympicFloor,
  renderSlugsTs,
  renderSql,
} from '../../../../../../scripts/exercise-library/library.mjs';
import { CORE_LIBRARY_SLUGS, LIBRARY_SLUGS } from '../__generated__/library-slugs';
import { TEMPLATES, templateSlugs } from '../services/templates-data';
import {
  EQUIPMENT,
  LATERALITIES,
  LEVELS,
  LIMITATIONS,
  MECHANICS,
  MOVEMENT_PATTERNS,
  MUSCLE_GROUPS,
  REP_RANGE_KEYS,
  WORKOUT_TRACKING_TYPES,
} from '../types';

type Seed = {
  slug: string;
  name: string;
  legacy: boolean;
  is_core: boolean;
  level: string | null;
  tracking_type: string;
  movement_pattern: string;
  primary_muscle_groups: string[];
  secondary_muscle_groups: string[];
  equipment_needed: string[];
  mechanic: string | null;
  laterality: string | null;
  contraindications: string[];
  default_rep_ranges: Record<string, [number, number]> | null;
  media: unknown;
  content: null | Record<string, string[]> & { variations: { easier: string[]; harder: string[] } };
};

const { lib, errors } = buildLibrary();
const exercises = lib.exercises as unknown as Seed[];
const bySlug = new Map(exercises.map((e) => [e.slug, e]));

describe('exercise library seed (§9)', () => {
  it('merges and validates with no errors (build-seed.mjs rules)', () => {
    expect(errors).toEqual([]);
  });

  it('enum lists match lib/workouts/types.ts', () => {
    expect(ENUMS.movement_pattern).toEqual([...MOVEMENT_PATTERNS]);
    expect(ENUMS.muscle_group).toEqual([...MUSCLE_GROUPS]);
    expect(ENUMS.equipment).toEqual([...EQUIPMENT]);
    expect(ENUMS.tracking_type).toEqual([...WORKOUT_TRACKING_TYPES]);
    expect(ENUMS.level).toEqual([...LEVELS]);
    expect(ENUMS.mechanic).toEqual([...MECHANICS]);
    expect(ENUMS.laterality).toEqual([...LATERALITIES]);
    expect(ENUMS.contraindication).toEqual([...LIMITATIONS]);
    expect(ENUMS.rep_range_key).toEqual([...REP_RANGE_KEYS]);
  });

  it('every enum-valued field holds a valid value', () => {
    const bad: string[] = [];
    const has = (list: readonly string[], v: string) => list.includes(v);
    for (const e of exercises) {
      if (!has(MOVEMENT_PATTERNS, e.movement_pattern)) bad.push(`${e.slug}: pattern ${e.movement_pattern}`);
      if (!has(WORKOUT_TRACKING_TYPES, e.tracking_type)) bad.push(`${e.slug}: tracking ${e.tracking_type}`);
      if (e.level !== null && !has(LEVELS, e.level)) bad.push(`${e.slug}: level ${e.level}`);
      if (e.mechanic !== null && !has(MECHANICS, e.mechanic)) bad.push(`${e.slug}: mechanic ${e.mechanic}`);
      if (e.laterality !== null && !has(LATERALITIES, e.laterality)) bad.push(`${e.slug}: laterality ${e.laterality}`);
      for (const m of [...e.primary_muscle_groups, ...e.secondary_muscle_groups]) if (!has(MUSCLE_GROUPS, m)) bad.push(`${e.slug}: muscle ${m}`);
      for (const q of e.equipment_needed) if (!has(EQUIPMENT, q)) bad.push(`${e.slug}: equipment ${q}`);
      for (const c of e.contraindications) if (!has(LIMITATIONS, c)) bad.push(`${e.slug}: contraindication ${c}`);
      for (const k of Object.keys(e.default_rep_ranges ?? {})) if (!has(REP_RANGE_KEYS, k)) bad.push(`${e.slug}: rep range ${k}`);
      if (!e.primary_muscle_groups.length) bad.push(`${e.slug}: no primary muscle`);
      if (!e.equipment_needed.length) bad.push(`${e.slug}: no equipment`);
    }
    expect(bad).toEqual([]);
  });

  it('every template slug (incl. preferred substitutes) exists and is core', () => {
    const slugs = templateSlugs();
    expect(slugs.filter((s) => !bySlug.has(s))).toEqual([]);
    expect(slugs.filter((s) => !bySlug.get(s)?.is_core)).toEqual([]);
    expect(slugs.filter((s) => !LIBRARY_SLUGS.has(s) || !CORE_LIBRARY_SLUGS.has(s))).toEqual([]);
  });

  it('beginner templates only use beginner exercises', () => {
    const bad: string[] = [];
    for (const t of TEMPLATES.filter((x) => x.level === 'beginner')) {
      for (const d of t.days) {
        for (const x of d.exercises) {
          for (const s of [x.slug, ...(x.preferred ?? [])]) {
            const level = bySlug.get(s)?.level ?? 'beginner';
            if (level !== 'beginner') bad.push(`${t.key}: ${s} is ${level}`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('every variation slug resolves to another library exercise', () => {
    const bad: string[] = [];
    for (const e of exercises) {
      if (!e.content) continue;
      for (const s of [...e.content.variations.easier, ...e.content.variations.harder]) {
        if (s === e.slug || !bySlug.has(s)) bad.push(`${e.slug} → ${s}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('every variation target has written content (no link or harder-variation step lands on an empty page)', () => {
    const bad: string[] = [];
    for (const e of exercises) {
      if (!e.content) continue;
      for (const s of [...e.content.variations.easier, ...e.content.variations.harder]) {
        if (!bySlug.get(s)?.content) bad.push(`${e.slug} → ${s}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('every core exercise has instructions, cues, mistakes, safety and breathing within §9.1 limits', () => {
    const bad: string[] = [];
    const core = exercises.filter((e) => e.is_core);
    expect(core.length).toBeGreaterThanOrEqual(340);
    for (const e of core) {
      if (!e.content) { bad.push(`${e.slug}: no content`); continue; }
      for (const [field, [min, max]] of Object.entries(CONTENT_COUNTS) as [string, [number, number]][]) {
        const v = e.content[field];
        if (!Array.isArray(v) || v.length < min || v.length > max) bad.push(`${e.slug}: ${field} count ${v?.length}`);
        else for (const s of v) if (!s.trim() || s.length > MAX_CONTENT_CHARS) bad.push(`${e.slug}: ${field} "${s.slice(0, 40)}…"`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('legacy rows keep their slug and name; media stays null everywhere', () => {
    const legacy = exercises.filter((e) => e.legacy);
    expect(legacy).toHaveLength(182);
    expect(legacy.filter((e) => !e.content).map((e) => e.slug)).toEqual([]);
    expect(exercises.filter((e) => e.media !== null).map((e) => e.slug)).toEqual([]);
  });

  it('assisted-pull-up tracks assistance (§4.1)', () => {
    expect(bySlug.get('assisted-pull-up')?.tracking_type).toBe('assisted');
  });

  it('migration 143 and library-slugs.ts are up to date with the data files', () => {
    expect(readFileSync(SQL_PATH, 'utf8') === renderSql(lib)).toBe(true);
    expect(readFileSync(SLUGS_TS_PATH, 'utf8') === renderSlugsTs(lib)).toBe(true);
    expect(LIBRARY_SLUGS.size).toBe(exercises.length);
  });

  it('migration 143 is an idempotent upsert that never rewrites legacy names', () => {
    const sql = readFileSync(SQL_PATH, 'utf8');
    expect(sql).toContain('ON CONFLICT (slug) WHERE is_custom = false DO UPDATE SET');
    const update = sql.slice(sql.indexOf('DO UPDATE SET'));
    for (const col of ['name', 'primary_muscle', 'secondary_muscles', 'equipment', 'movement', 'slug', 'id']) {
      expect(update).not.toMatch(new RegExp(`\\b${col} = EXCLUDED`));
    }
    expect(sql).not.toMatch(/\bmedia\b[^\n]*'\{/); // media is never a JSON literal
  });

  it('migration 143 turns any conflicting row into a true global row (a squatted slug loses its owner)', () => {
    const update = readFileSync(SQL_PATH, 'utf8').split('DO UPDATE SET')[1];
    expect(update).toMatch(/created_by = NULL, is_custom = false, is_public = true;/);
    expect(update).toMatch(/name = CASE WHEN exercises\.created_by IS NOT NULL THEN EXCLUDED\.name ELSE exercises\.name END/);
  });
});

describe('exercise library safety rules (2026-12-08 review)', () => {
  it('a breathing cue that tells the user to hold their breath needs hypertension_valsalva', () => {
    expect(breathHoldCue({ breathing: ['Take a breath and hold it as you lower the bar, then breathe out as you press.'] })).toBe(true);
    expect(breathHoldCue({ breathing: ['Breathe in and hold as you lower the bar.'] })).toBe(true);
    expect(breathHoldCue({ breathing: ['Breathe slowly and steadily while you hold; do not hold your breath.'] })).toBe(false);
    expect(breathHoldCue({ breathing: ['Inhale as you lower; avoid holding your breath on hard reps.'] })).toBe(false);
    for (const e of exercises) {
      if (e.content && breathHoldCue(e.content)) expect(e.contraindications, e.slug).toContain('hypertension_valsalva');
    }
  });

  it('barbell Olympic lifts carry the full contraindication floor', () => {
    for (const e of exercises) for (const c of olympicFloor(e)) expect(e.contraindications, e.slug).toContain(c);
    for (const s of ['power-snatch', 'hang-snatch', 'muscle-snatch']) {
      expect(bySlug.get(s)?.contraindications).toEqual(expect.arrayContaining(['shoulder', 'lower_back', 'wrist', 'pregnancy', 'hypertension_valsalva']));
    }
    expect(bySlug.get('clean')?.contraindications).toEqual(expect.arrayContaining(['lower_back', 'wrist', 'pregnancy', 'hypertension_valsalva']));
  });

  it('loaded single-leg hinges carry lower_back like the other RDLs', () => {
    for (const s of ['single-leg-romanian-deadlift', 'kettlebell-single-leg-deadlift', 'dumbbell-romanian-deadlift', 'romanian-deadlift']) {
      expect(bySlug.get(s)?.contraindications, s).toContain('lower_back');
    }
  });

  it('supine bridges and hip-flexion core work are contraindicated in pregnancy', () => {
    for (const s of ['glute-bridge', 'single-leg-glute-bridge', 'band-glute-bridge', 'barbell-glute-bridge', 'hip-thrust', 'single-leg-hip-thrust', 'dead-bug', 'captain-s-chair-leg-raise', 'hanging-knee-raise', 'leg-raise', 'reverse-crunch']) {
      expect(bySlug.get(s)?.contraindications, s).toContain('pregnancy');
    }
    expect(bySlug.get('captain-s-chair-leg-raise')?.contraindications).toContain('lower_back');
  });

  it('single-arm push-up is at least as hard as its archer prerequisite', () => {
    expect(bySlug.get('single-arm-push-up')).toMatchObject({ level: 'advanced' });
    expect(bySlug.get('single-arm-push-up')?.contraindications).toEqual(expect.arrayContaining(['wrist', 'shoulder']));
  });
});

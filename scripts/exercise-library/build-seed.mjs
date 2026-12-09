#!/usr/bin/env node
/**
 * Exercise library seed generator (docs/WORKOUTS_SPEC.md §9.2).
 *
 *   node scripts/exercise-library/build-seed.mjs           validate, then write
 *                                                           supabase/migrations/143_exercise_library_seed.sql and
 *                                                           apps/web/app/lib/workouts/__generated__/library-slugs.ts
 *   node scripts/exercise-library/build-seed.mjs --check   validate and verify both files are up to date (CI)
 *
 * Merges base.json with every content-*.json batch (see library.mjs for the rules). Deterministic: same inputs →
 * byte-identical outputs. Exits non-zero with a list of errors on any validation failure.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ROOT, SQL_PATH, SLUGS_TS_PATH, buildLibrary, renderSql, renderSlugsTs } from './library.mjs';

const check = process.argv.includes('--check');
const { lib, errors } = buildLibrary();

if (errors.length) {
  console.error(`exercise library: ${errors.length} error(s)`);
  for (const e of errors.slice(0, 200)) console.error(`  - ${e}`);
  if (errors.length > 200) console.error(`  … and ${errors.length - 200} more`);
  process.exit(1);
}

const outputs = [
  [SQL_PATH, renderSql(lib)],
  [SLUGS_TS_PATH, renderSlugsTs(lib)],
];

const rel = (p) => path.relative(ROOT, p);
if (check) {
  const stale = outputs.filter(([p, body]) => !existsSync(p) || readFileSync(p, 'utf8') !== body).map(([p]) => rel(p));
  if (stale.length) {
    console.error(`exercise library: out of date (run node scripts/exercise-library/build-seed.mjs): ${stale.join(', ')}`);
    process.exit(1);
  }
} else {
  for (const [p, body] of outputs) {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
}

const n = lib.exercises.length;
const core = lib.exercises.filter((e) => e.is_core).length;
const written = lib.exercises.filter((e) => e.content).length;
const legacy = lib.exercises.filter((e) => e.legacy).length;
console.log(`exercise library ${check ? 'up to date' : 'written'}: ${n} exercises (${legacy} legacy, ${core} core, ${written} with content)`);
if (!check) for (const [p] of outputs) console.log(`  ${rel(p)}`);

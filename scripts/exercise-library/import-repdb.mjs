#!/usr/bin/env node
/**
 * RepDB Standard → FitCircle exercise library importer (DRY RUN; docs/WORKOUTS_SPEC.md §1.4, §9.1, §17).
 *
 *   node scripts/exercise-library/import-repdb.mjs --bundle <repdb-standard dir> [--manifest <file>] [--out <dir>]
 *        [--write-manifest]
 *
 *   --bundle          the purchased bundle (exercises.en.json + images/). Or env REPDB_BUNDLE_DIR. Must be outside git.
 *   --manifest        media manifest (default ../vendor-media/repdb-processed-v1/manifest.json): `items` = our slug →
 *                     { repdb, token, animated, still }. The 350 hand-made links in it are authoritative.
 *   --out             output dir (default ../vendor-media/repdb-import-out). Refused inside this repository.
 *   --write-manifest  add the newly linked slugs (matched + new rows) to the manifest, apply RELINK (fresh token) and
 *                     UNLINK (item removed), keeping every replaced token under `retired` (validated, written
 *                     atomically) so the media processing job picks the changes up. Without it nothing outside --out
 *                     is touched. Re-runs are idempotent in either manifest state.
 *
 * Writes (outside the repo): new-exercises.json (rows to INSERT), media-updates.json (slug → §1.4 media for every
 * linked row), apply.sql (idempotent; NOT executed), report.md. Never connects to a database, storage or Vercel.
 *
 * LICENCE: the repository is public. RepDB text and images are read at runtime only and written only to --out.
 * Media tokens are random per exercise (no bulk enumeration) and are never printed.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ROOT, SEED_DIR, loadSources, mergeLibrary } from './library.mjs';
import { MATCH, NEW_OVERRIDES, RELINK, SKIP_DUPLICATE, SKIP_OTHER, UNLINK } from './repdb-curation.mjs';
import {
  EQUIPMENT_MAP, INSERT_COLUMNS, MUSCLE_APPROXIMATIONS, MUSCLE_MAP, NON_CORE_SORT_RANK, buildMedia, deriveTaxonomy,
  finalizeLoad, insertRowSql, isToken, mapEquipment, mediaClearSql, mediaUpdateSql, nameKey, pickStill, shapeContent, slugify, styleName,
  validateImportedContent, validateRow, variationsFromRelations, webpAnimationInfo,
} from './repdb-mapping.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const BUNDLE = arg('--bundle', process.env.REPDB_BUNDLE_DIR);
const MANIFEST = path.resolve(arg('--manifest', path.resolve(ROOT, '../vendor-media/repdb-processed-v1/manifest.json')));
const OUT = path.resolve(arg('--out', path.resolve(ROOT, '../vendor-media/repdb-import-out')));
const WRITE_MANIFEST = argv.includes('--write-manifest');
const TODAY = new Date().toISOString().slice(0, 10);

const die = (msg) => { console.error(`import-repdb: ${msg}`); process.exit(1); };
const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

if (!BUNDLE) die('pass --bundle <dir> (or set REPDB_BUNDLE_DIR)');
const BUNDLE_DIR = path.resolve(BUNDLE);
if (inside(BUNDLE_DIR, ROOT)) die('the RepDB bundle must live outside the repository');
if (inside(OUT, ROOT)) die('--out must be outside the repository (licensed RepDB text and media paths)');
if (inside(MANIFEST, ROOT)) die('--manifest must be outside the repository (it holds the private media tokens)');

// ---------------------------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------------------------
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const bundle = readJson(path.join(BUNDLE_DIR, 'exercises.en.json'));
const RX = Array.isArray(bundle) ? bundle : bundle.exercises;
if (!Array.isArray(RX) || !RX.length) die('exercises.en.json: no exercises');
const RX_BY_ID = new Map(RX.map((e) => [e.id, e]));

const src = loadSources(SEED_DIR, ROOT);
const merged = mergeLibrary(src);
const BASE = src.base;
const BASE_BY_SLUG = new Map(BASE.map((r) => [r.slug, r]));
const WRITTEN = new Set(merged.exercises.filter((e) => e.content).map((e) => e.slug)); // existing rows with written content
const TAKEN = new Set([...BASE.map((r) => r.slug), ...src.legacyMap.map((l) => l.slug), ...src.legacy079.map((l) => l.slug)]);
const NAME_KEYS = new Map(); // nameKey → "slug (name|alias)"
for (const r of BASE) {
  NAME_KEYS.set(nameKey(r.name), `${r.slug} (name)`);
  for (const a of r.aliases ?? []) if (!NAME_KEYS.has(nameKey(a))) NAME_KEYS.set(nameKey(a), `${r.slug} (alias)`);
}

function loadManifest() {
  const m = readJson(MANIFEST); // throws on invalid JSON
  if (!m || typeof m !== 'object' || !m.items || typeof m.items !== 'object') die('manifest.json: missing items');
  for (const [slug, it] of Object.entries(m.items)) {
    if (!it || typeof it.repdb !== 'string' || !isToken(it.token)) die(`manifest.json: item ${slug} is malformed`);
  }
  if (m.retired !== undefined && !Array.isArray(m.retired)) die('manifest.json: retired must be a list');
  for (const r of m.retired ?? []) {
    if (!r || typeof r.slug !== 'string' || typeof r.repdb !== 'string' || !isToken(r.token)) die('manifest.json: a retired entry is malformed');
  }
  return m;
}
const manifest = loadManifest();

// ---------------------------------------------------------------------------------------------
// Classify every RepDB id
// ---------------------------------------------------------------------------------------------
const errors = [];
const warnings = [];
const err = (m) => errors.push(m);

const rawHand = Object.entries(manifest.items).filter(([, it]) => !it.import); // the authoritative hand links
const importItems = Object.entries(manifest.items).filter(([, it]) => it.import); // added by earlier runs of this script
const RETIRED = manifest.retired ?? [];
const retiredToken = (slug, repdb) => RETIRED.find((r) => r.slug === slug && r.repdb === repdb)?.token ?? null;

// Owner decisions on hand links. Accept the manifest before (item on `from`) or after (on `to` / removed) a run.
const relinkOld = new Map(); // slug → old token (null when already applied and not retired)
for (const [slug, r] of Object.entries(RELINK)) {
  const cur = manifest.items[slug];
  if (!BASE_BY_SLUG.has(slug)) err(`RELINK: ${slug} is not a library slug`);
  if (!RX_BY_ID.has(r.from) || !RX_BY_ID.has(r.to)) err(`RELINK: ${slug} names an unknown RepDB id`);
  if (UNLINK[slug]) err(`RELINK: ${slug} is also in UNLINK`);
  if (!cur || cur.import) err(`RELINK: ${slug} is not a hand link in the manifest`);
  else if (cur.repdb === r.from) relinkOld.set(slug, cur.token);
  else if (cur.repdb === r.to) relinkOld.set(slug, retiredToken(slug, r.from));
  else err(`RELINK: ${slug} is linked to ${cur.repdb} (expected ${r.from} or ${r.to})`);
}
const unlinkOld = new Map(); // slug → retired token (for the guarded media clear in apply.sql)
for (const [slug, u] of Object.entries(UNLINK)) {
  const cur = manifest.items[slug];
  if (!BASE_BY_SLUG.has(slug)) err(`UNLINK: ${slug} is not a library slug`);
  if (cur && cur.import) err(`UNLINK: ${slug} is an import item, not a hand link`);
  else if (cur && cur.repdb !== u.from) err(`UNLINK: ${slug} is linked to ${cur.repdb} (expected ${u.from})`);
  else if (cur) unlinkOld.set(slug, cur.token);
  else if (retiredToken(slug, u.from)) unlinkOld.set(slug, retiredToken(slug, u.from));
  else err(`UNLINK: ${slug} has neither a manifest item nor a retired token for ${u.from}`);
}
const handLinks = rawHand
  .filter(([slug]) => !UNLINK[slug])
  .map(([slug, it]) => (RELINK[slug] ? [slug, { ...it, repdb: RELINK[slug].to, relinked: true }] : [slug, it]));
const LINKED_IDS = new Map(); // repdb id → [slug] (after RELINK / UNLINK)
for (const [slug, it] of handLinks) {
  if (!BASE_BY_SLUG.has(slug)) err(`manifest: ${slug} is not a library slug`);
  if (!RX_BY_ID.has(it.repdb)) err(`manifest: ${slug} → unknown RepDB id ${it.repdb}`);
  LINKED_IDS.set(it.repdb, [...(LINKED_IDS.get(it.repdb) ?? []), slug]);
}
const HAND_SLUGS = new Set(handLinks.map(([s]) => s));

for (const [id, [slug]] of Object.entries(MATCH)) {
  if (!RX_BY_ID.has(id)) err(`MATCH: unknown RepDB id ${id}`);
  if (!BASE_BY_SLUG.has(slug)) err(`MATCH: ${id} → ${slug} is not a library slug`);
  if (HAND_SLUGS.has(slug)) err(`MATCH: ${slug} already has a RepDB link`);
  if (LINKED_IDS.has(id)) err(`MATCH: ${id} is already linked`);
}
const matchTargets = Object.values(MATCH).map(([s]) => s);
if (new Set(matchTargets).size !== matchTargets.length) err('MATCH: two RepDB ids point at the same slug');
for (const [id, [slug]] of Object.entries(SKIP_DUPLICATE)) {
  if (!RX_BY_ID.has(id)) err(`SKIP_DUPLICATE: unknown RepDB id ${id}`);
  if (!BASE_BY_SLUG.has(slug)) err(`SKIP_DUPLICATE: ${slug} is not a library slug`);
}
for (const id of [...Object.keys(NEW_OVERRIDES), ...Object.keys(SKIP_OTHER)]) if (!RX_BY_ID.has(id)) err(`unknown RepDB id ${id} in NEW_OVERRIDES / SKIP_OTHER`);

const status = new Map(); // id → existing | matched | skip_duplicate | skip_other | new
for (const e of RX) {
  const decided = [LINKED_IDS.has(e.id) && 'existing', MATCH[e.id] && 'matched', SKIP_DUPLICATE[e.id] && 'skip_duplicate',
    SKIP_OTHER[e.id] && 'skip_other'].filter(Boolean);
  if (decided.length > 1) err(`${e.id}: decided twice (${decided.join(', ')})`);
  status.set(e.id, decided[0] || 'new');
}

// ---------------------------------------------------------------------------------------------
// New rows
// ---------------------------------------------------------------------------------------------
const flagsByValue = new Map(); // "muscle:hip_flexors" → [ids]
const note = (key, id) => flagsByValue.set(key, [...(flagsByValue.get(key) ?? []), id]);
const newRows = [];
const NEW_BY_ID = new Map();
const newSlugs = new Set();
const OVERRIDE_KEYS = new Set(['slug', 'name', 'why', 'aliases', ...['tracking_type', 'movement_pattern', 'primary_muscle_groups',
  'secondary_muscle_groups', 'equipment_needed', 'level', 'mechanic', 'laterality', 'substitution_group', 'contraindications']]);

for (const rx of RX) {
  if (status.get(rx.id) !== 'new') continue;
  const o = NEW_OVERRIDES[rx.id] ?? {};
  for (const k of Object.keys(o)) if (!OVERRIDE_KEYS.has(k)) err(`NEW_OVERRIDES.${rx.id}: unknown key ${k}`);
  const { fields, flags, dropped_muscles: dropped } = deriveTaxonomy(rx);
  for (const f of flags) note(f, rx.id);
  for (const d of dropped) note(`dropped:${d}`, rx.id);
  const name = o.name ?? styleName(rx.name);
  const slug = o.slug ?? slugify(name);
  const row = {
    slug,
    name,
    aliases: [],
    legacy: false,
    ...fields,
    load_increment_kg: null,
    load_increment_lb: null,
    base_weight_kg: null,
    default_rep_ranges: null,
    is_core: false,
    sort_rank: NON_CORE_SORT_RANK,
    content: null,
    content_reviewed: false,
    content_source: 'repdb',
    source_ref: rx.id,
    media: null,
  };
  for (const [k, v] of Object.entries(o)) if (!['slug', 'name', 'why'].includes(k)) row[k] = structuredClone(v);
  finalizeLoad(row, rx);
  if (TAKEN.has(slug)) err(`slug collision: ${rx.id} → ${slug} already exists in the library (add an override)`);
  if (newSlugs.has(slug)) err(`slug collision: two new rows want ${slug}`);
  newSlugs.add(slug);
  const shaped = shapeContent(rx.instructions, rx.tips);
  row.content = shaped.content;
  row._gaps = shaped.gaps;
  row._notes = shaped.notes;
  row._flags = flags;
  row._why = o.why ?? null;
  newRows.push(row);
  NEW_BY_ID.set(rx.id, row);
}

// name-key clashes (possible duplicates the review should have caught) + aliases from RepDB synonyms
const newKeys = new Map();
for (const r of newRows) {
  const k = nameKey(r.name);
  if (NAME_KEYS.has(k)) warnings.push(`name clash: new "${r.name}" (${r.slug}) ≈ existing ${NAME_KEYS.get(k)}`);
  if (newKeys.has(k)) warnings.push(`name clash: new "${r.name}" ≈ new ${newKeys.get(k)}`);
  newKeys.set(k, r.slug);
}
let aliasCount = 0;
let aliasDropped = 0;
for (const r of newRows) {
  if (NEW_OVERRIDES[r.source_ref]?.aliases) continue;
  const rx = RX_BY_ID.get(r.source_ref);
  const own = nameKey(r.name);
  const seen = new Set([own]);
  for (const syn of Array.isArray(rx.synonyms) ? rx.synonyms : []) {
    const s = String(syn ?? '').replace(/\s+/g, ' ').trim();
    const k = nameKey(s);
    if (!s || s.length > 120 || /[<>]/.test(s) || seen.has(k)) continue;
    // an alias that names another exercise would make search ambiguous
    if (NAME_KEYS.has(k) || (newKeys.has(k) && newKeys.get(k) !== r.slug)) { aliasDropped += 1; continue; }
    seen.add(k);
    r.aliases.push(s[0].toUpperCase() + s.slice(1)); // library style: "Front plank"

    aliasCount += 1;
  }
}

// ---------------------------------------------------------------------------------------------
// Slug of a RepDB id (for variations) and media for every linked row
// ---------------------------------------------------------------------------------------------
const matchedSlugOf = new Map(Object.entries(MATCH).map(([id, [s]]) => [id, s]));
const slugOfRepdb = (id) => NEW_BY_ID.get(id)?.slug ?? matchedSlugOf.get(id) ?? (LINKED_IDS.get(id)?.[0] ?? null);
const hasContent = (slug) => newSlugs.has(slug) || WRITTEN.has(slug);
for (const r of newRows) {
  r.content.variations = variationsFromRelations(RX_BY_ID.get(r.source_ref).relations, slugOfRepdb, r.slug, hasContent);
}

const animInfo = new Map();
function animation(id) {
  if (animInfo.has(id)) return animInfo.get(id);
  const f = path.join(BUNDLE_DIR, 'images/animations', `${id}.webp`);
  const info = existsSync(f) ? webpAnimationInfo(readFileSync(f)) : null;
  animInfo.set(id, info);
  return info;
}
const stillExists = (id, still) => existsSync(path.join(BUNDLE_DIR, 'images/classic', `${id}-${still}.webp`));

// Tokens: hand links and earlier import runs keep theirs (by slug, else by RepDB id); new links get a random one.
const importTokenById = new Map(importItems.map(([, it]) => [it.repdb, it.token]));
const usedTokens = new Set([...Object.values(manifest.items).map((it) => it.token), ...RETIRED.map((r) => r.token)]);
function tokenFor(slug, id) {
  const cur = manifest.items[slug];
  if (cur && cur.repdb === id) return cur.token;
  const prior = importTokenById.get(id);
  if (prior) return prior;
  let t;
  do t = randomBytes(8).toString('hex'); while (usedTokens.has(t));
  usedTokens.add(t);
  return t;
}

const links = []; // { slug, name, id, kind, still, animated, durationMs, token }
const mediaIssues = [];
for (const [slug, it] of handLinks) {
  const rx = RX_BY_ID.get(it.repdb);
  if (!rx || it.relinked) continue; // relinks are built below with linkFor (fresh token, rule still)
  const expected = pickStill(rx.images?.classic);
  if (it.still && it.still !== expected) mediaIssues.push(`${slug}: manifest still "${it.still}" (rule would pick "${expected}")`);
  if (it.still && !stillExists(it.repdb, it.still)) mediaIssues.push(`${slug}: bundle has no classic ${it.still} still for ${it.repdb}`);
  const info = it.animated ? animation(it.repdb) : null;
  if (it.animated && !info) mediaIssues.push(`${slug}: manifest says animated but ${it.repdb} has no animated WebP`);
  if (!it.animated && rx.animation === true) mediaIssues.push(`${slug}: RepDB has an animation the manifest does not use`);
  links.push({ slug, name: BASE_BY_SLUG.get(slug)?.name, id: it.repdb, kind: 'existing', still: it.still || null,
    animated: Boolean(it.animated && info), durationMs: info?.durationMs ?? null, token: it.token });
}
const linkFor = (slug, name, id, kind) => {
  const rx = RX_BY_ID.get(id);
  const still = pickStill(rx.images?.classic);
  if (!still || !stillExists(id, still)) mediaIssues.push(`${slug}: no classic still for ${id}`);
  const info = rx.animation === true ? animation(id) : null;
  if (rx.animation === true && !info) mediaIssues.push(`${slug}: ${id} is flagged animated but its WebP has no frames`);
  return { slug, name, id, kind, still: still && stillExists(id, still) ? still : null, animated: Boolean(info),
    durationMs: info?.durationMs ?? null, token: tokenFor(slug, id) };
};
for (const [slug, r] of Object.entries(RELINK)) if (relinkOld.has(slug)) links.push(linkFor(slug, BASE_BY_SLUG.get(slug)?.name, r.to, 'relinked'));
for (const [id, [slug]] of Object.entries(MATCH)) links.push(linkFor(slug, BASE_BY_SLUG.get(slug)?.name, id, 'matched'));
for (const r of newRows) links.push(linkFor(r.slug, r.name, r.source_ref, 'new'));
for (const l of links) {
  if (!l.still && !l.animated) { err(`${l.slug}: no media at all`); continue; }
  const info = l.animated ? animation(l.id) : null;
  if (info?.zeroFrames) mediaIssues.push(`${l.slug}: ${info.zeroFrames} frame(s) with duration 0 in ${l.id}`);
  l.media = buildMedia({ token: l.token, still: l.still, animated: l.animated, durationMs: l.durationMs });
}
for (const r of newRows) r.media = links.find((l) => l.slug === r.slug)?.media ?? null;

// ---------------------------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------------------------
const slugsWithContent = new Set([...WRITTEN, ...newSlugs]);
for (const r of newRows) {
  errors.push(...validateRow(r));
  errors.push(...validateImportedContent(r.slug, r.content, slugsWithContent));
}
const linkedSlugs = links.map((l) => l.slug);
if (new Set(linkedSlugs).size !== linkedSlugs.length) err('two links share a slug');
const covered = new Set(links.map((l) => l.id));
const unaccounted = RX.filter((e) => !covered.has(e.id) && !['skip_duplicate', 'skip_other'].includes(status.get(e.id)));
for (const slug of unlinkOld.keys()) if (linkedSlugs.includes(slug)) err(`UNLINK: ${slug} is linked again (MATCH?)`);
for (const [slug, t] of relinkOld) {
  const l = links.find((x) => x.slug === slug);
  if (t && l?.token === t) err(`RELINK: ${slug} kept its old token`);
}
for (const e of unaccounted) err(`${e.id}: neither linked nor skipped`);

// Consistency check of the hand links (report only): equipment class and laterality vs the RepDB record.
const linkChecks = [];
const eqClass = (keys) => keys.filter((k) => !['bench', 'bodyweight', 'other'].includes(k)).sort().join('+') || 'bodyweight/other';
for (const [slug, it] of handLinks) {
  const ours = BASE_BY_SLUG.get(slug);
  const rx = RX_BY_ID.get(it.repdb);
  if (!ours || !rx) continue;
  const theirs = mapEquipment(rx.equipment ?? null, rx.additional_required_equipment ?? []).equipment;
  const a = eqClass(ours.equipment_needed);
  const b = eqClass(theirs);
  const issues = [];
  if (a !== b) issues.push(`equipment ${a} vs RepDB ${b}`);
  const lat = rx.is_unilateral ? 'unilateral' : 'bilateral';
  if (ours.laterality && ours.laterality !== lat) issues.push(`laterality ${ours.laterality} vs RepDB ${lat}`);
  if (issues.length) linkChecks.push({ text: `${slug} → ${it.repdb}: ${issues.join('; ')}`, equipment: a !== b });
}

// ---------------------------------------------------------------------------------------------
// Outputs (outside the repo)
// ---------------------------------------------------------------------------------------------
mkdirSync(OUT, { recursive: true });
const clean = (r) => {
  const { _gaps, _notes, _flags, _why, ...row } = r;
  return row;
};
const sortBySlug = (a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
newRows.sort(sortBySlug);
links.sort(sortBySlug);

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const write = (file, text) => { writeFileSync(path.join(OUT, file), text); };
write('new-exercises.json', `${JSON.stringify(newRows.map(clean), null, 2)}\n`);
write('media-updates.json', `${JSON.stringify({
  generated_by: 'scripts/exercise-library/import-repdb.mjs', generated_on: TODAY, source: manifest.source ?? null,
  count: links.length, items: Object.fromEntries(links.map((l) => [l.slug, l.media])),
}, null, 2)}\n`);

const counts = {
  repdb_total: RX.length,
  existing: [...status.values()].filter((s) => s === 'existing').length,
  existing_slugs: handLinks.length,
  relinked: links.filter((l) => l.kind === 'relinked').length,
  unlinked: unlinkOld.size,
  matched: Object.keys(MATCH).length,
  new: newRows.length,
  skip_duplicate: Object.keys(SKIP_DUPLICATE).length,
  skip_other: Object.keys(SKIP_OTHER).length,
  linked_slugs: links.length,
  animated: links.filter((l) => l.animated).length,
  still_only: links.filter((l) => !l.animated).length,
};

const sql = `-- RepDB Standard import (GENERATED by scripts/exercise-library/import-repdb.mjs on ${TODAY} — do not edit)
-- ============================================================================
-- DRY RUN OUTPUT. NOT APPLIED. Contains private media tokens: never commit or share this file.
-- ${counts.new} new global exercises (content_source = 'repdb', content_reviewed = false, is_core = false) and media for
-- ${counts.linked_slugs} linked rows (${counts.existing_slugs} existing links, ${counts.relinked} of them relinked with a fresh token,
-- + ${counts.matched} matched + ${counts.new} new), and clears media on ${counts.unlinked} unlinked rows (${[...unlinkOld.keys()].join(', ')})
-- only where it still points at their old RepDB folder.
--
-- Prerequisites: migrations 142 + 143 applied; every exercise-media/repdb/v1/<token>/ folder in media-updates.json
-- uploaded to the media bucket; EXERCISE_MEDIA_BASE_URL set (else responses keep media: null).
-- Idempotent: rows insert with ON CONFLICT DO NOTHING on idx_exercises_global_slug; the media UPDATE only touches the
-- global row with the expected slug AND name, so a prod row that already owns a slug with another name is left alone;
-- the media clear only matches rows whose still / animation path is inside the retired token's folder.
-- Re-running migration 143 would reset media to NULL (its upsert sets media = EXCLUDED.media): re-apply this file after.
--
-- Pre-check (run first; should return 0 rows — any row is a prod slug this import would skip):
--   SELECT slug, name FROM exercises WHERE is_custom = false AND slug IN (
${chunk(newRows.map((r) => `'${r.slug}'`), 8).map((c) => `--     ${c.join(', ')}`).join(',\n')}
--   );
-- ============================================================================
BEGIN;

INSERT INTO exercises (${INSERT_COLUMNS.join(', ')})
VALUES
${newRows.map((r) => insertRowSql(r, 1)).join(',\n')}
ON CONFLICT (slug) WHERE is_custom = false DO NOTHING;

${mediaUpdateSql(links.map((l) => ({ slug: l.slug, name: l.name, media: l.media })))}
-- Unlinked (owner decision 2026-12-11): no media, the client falls back to the muscle map.
${mediaClearSql([...unlinkOld].map(([slug, token]) => ({ slug, token })))}
COMMIT;

-- Verify:
--   SELECT count(*) FROM exercises WHERE is_custom = false AND content_source = 'repdb';            -- ${counts.new}
--   SELECT count(*) FROM exercises WHERE is_custom = false AND media->>'provider' = 'repdb';        -- ${counts.linked_slugs}
--   SELECT slug FROM exercises WHERE is_custom = false AND media->>'provider' = 'repdb'
--     AND slug IN (${[...unlinkOld.keys()].map((x) => `'${x}'`).join(', ')});                    -- 0 rows
`;
write('apply.sql', sql);

// report.md — no tokens, no RepDB text beyond exercise names / ids
const lines = [];
const L = (s = '') => lines.push(s);
const table = (rows) => rows.forEach((r) => L(`| ${r.join(' | ')} |`));
L(`# RepDB Standard import — dry run (${TODAY})`);
L();
L('Generated by `scripts/exercise-library/import-repdb.mjs`. Nothing was written to a database, storage or Vercel.');
L(`Manifest: ${WRITE_MANIFEST ? (errors.length ? 'NOT updated (errors)' : 'updated with the new links') : 'NOT updated (run with --write-manifest)'}.`);
L();
L('## Counts');
L();
L('| item | count |');
L('|---|---|');
table([
  ['RepDB exercises (exercises.en.json)', counts.repdb_total],
  ['linked by hand (manifest), after owner decisions', `${counts.existing} ids → ${counts.existing_slugs} slugs`],
  ['of which relinked to a better RepDB id (fresh token)', counts.relinked],
  ['hand links removed (UNLINK; no media)', counts.unlinked],
  ['matched to an existing unlinked row', counts.matched],
  ['new rows to insert', counts.new],
  ['skipped: covered by an existing row', counts.skip_duplicate],
  ['skipped: not fileable', counts.skip_other],
  ['linked slugs with media (media-updates.json)', `${counts.linked_slugs} (${counts.animated} animated, ${counts.still_only} still only)`],
  ['aliases from RepDB synonyms on new rows', `${aliasCount} (${aliasDropped} dropped: they name another exercise)`],
].map(([a, b]) => [a, String(b)]));
L();
if (errors.length) { L('## ERRORS'); L(); errors.forEach((e) => L(`- ${e}`)); L(); }
L('## Matched to existing rows');
L();
L('| RepDB id | our slug | why |');
L('|---|---|---|');
for (const [id, [slug, why]] of Object.entries(MATCH)) L(`| ${id} | ${slug} | ${why} |`);
L();
L('## Skipped');
L();
L('| RepDB id | covered by | why |');
L('|---|---|---|');
for (const [id, [slug, why]] of Object.entries(SKIP_DUPLICATE)) L(`| ${id} | ${slug} | duplicate: ${why} |`);
for (const [id, why] of Object.entries(SKIP_OTHER)) L(`| ${id} | — | not imported: ${why} |`);
L();
L('## Owner decisions on hand links (2026-12-11)');
L();
L('| our slug | change | old RepDB id → now | why | old id becomes |');
L('|---|---|---|---|---|');
const fate = (id) => (NEW_BY_ID.get(id) ? `new row ${NEW_BY_ID.get(id).slug}` : MATCH[id] ? `match → ${MATCH[id][0]}` : status.get(id));
for (const [slug, r] of Object.entries(RELINK)) L(`| ${slug} | relinked, fresh token | ${r.from} → ${r.to} | ${r.reason} | ${fate(r.from)} |`);
for (const [slug, u] of Object.entries(UNLINK)) L(`| ${slug} | unlinked, no media | ${u.from} → — | ${u.reason} | ${fate(u.from)} |`);
L();
L('Replaced tokens are kept under `retired` in manifest.json (not rendered by the media job; never upload their folders).');
L('apply.sql clears the unlinked rows\' media only where it still points at the retired folder.');
L();
L('## New rows');
L();
L('| slug | name | RepDB id | pattern | tracking | equipment | primary | group | content gaps |');
L('|---|---|---|---|---|---|---|---|---|');
for (const r of newRows) {
  const gaps = r._gaps.filter((g) => !['mistakes', 'safety'].includes(g));
  L(`| ${r.slug}${r._why ? ' *' : ''} | ${r.name} | ${r.source_ref} | ${r.movement_pattern} | ${r.tracking_type} | ${r.equipment_needed.join('+')} | ${r.primary_muscle_groups.join('+')} | ${r.substitution_group ?? '—'} | ${gaps.join(', ') || '—'} |`);
}
L();
L('`*` = hand override (NEW_OVERRIDES): ' + newRows.filter((r) => r._why).map((r) => `${r.slug} (${r._why})`).join('; ') + '.');
L();
L('## Mapping gaps (RepDB values with no exact §1.1 key)');
L();
const approx = Object.entries(MUSCLE_APPROXIMATIONS).map(([k, v]) => `${k} → ${v} (approximation)`);
const unmapped = Object.entries(MUSCLE_MAP).filter(([, v]) => v === null).map(([k]) => k);
L(`- Muscles with no key (dropped): ${unmapped.join(', ')}. Approximations: ${approx.join('; ')}.`);
const flagKeys = [...flagsByValue.keys()].sort();
for (const k of flagKeys) {
  const ids = flagsByValue.get(k);
  L(`- \`${k}\` — ${ids.length} new row(s): ${ids.slice(0, 12).join(', ')}${ids.length > 12 ? ', …' : ''}`);
}
const allEq = new Set();
for (const e of RX) for (const v of [e.equipment ?? 'none', ...(e.additional_required_equipment ?? [])]) allEq.add(v);
const eqUnknown = [...allEq].filter((v) => !EQUIPMENT_MAP[v]);
L(`- Equipment values: ${allEq.size} distinct, ${eqUnknown.length ? `UNMAPPED: ${eqUnknown.join(', ')}` : 'all mapped'} (rings, straps, balls, sleds, plates, ropes, dip stations, boxes → \`other\`; machines → \`machine\`; EZ/trap bar and landmine → \`barbell\`).`);
L('- Not imported (no column): goals, tags, met, force_type / body_part (used for derivation only), variation_group, equipment_alternatives, description, muscle overlay images.');
L('- Loaded holds (zercher / rack / overhead holds) track `duration` (no weight + time tracking type in §1.1).');
L();
L('## Content gaps (new rows)');
L();
const gapCount = (g) => newRows.filter((r) => r._gaps.includes(g)).length;
L(`- mistakes: empty on all ${newRows.length} (RepDB has no mistakes field; not invented).`);
L(`- safety: empty on all ${newRows.length} (RepDB has no safety field; safety advice is never invented).`);
L(`- cues (need exactly 3): empty on ${gapCount('cues')} — ${newRows.filter((r) => r._gaps.includes('cues')).map((r) => r.slug).join(', ') || 'none'}.`);
L(`- breathing (exactly 1): empty on ${gapCount('breathing')} — ${newRows.filter((r) => r._gaps.includes('breathing')).map((r) => r.slug).join(', ') || 'none'}.`);
L(`- instructions (3–6): empty on ${gapCount('instructions')} — ${newRows.filter((r) => r._gaps.includes('instructions')).map((r) => `${r.slug} (${r._notes.join('; ')})`).join(', ') || 'none'}.`);
const shaped = newRows.filter((r) => r._notes.length && !r._gaps.includes('instructions'));
L(`- adapted (split/merged, never truncated): ${shaped.length} row(s): ${shaped.map((r) => `${r.slug} (${[...new Set(r._notes)].join('; ')})`).join(', ') || 'none'}.`);
L(`- variations: ${newRows.filter((r) => r.content.variations.easier.length || r.content.variations.harder.length).length} new rows link easier/harder variations (only to rows with written content).`);
L('- All new rows: content_source = repdb, content_reviewed = false, setup = [].');
L();
L('## Slug collisions');
L();
const collisions = errors.filter((e) => e.startsWith('slug collision'));
L(collisions.length ? collisions.map((c) => `- ${c}`).join('\n') : `- None against base.json (959), legacy-map.json (182) and migration 079 names, nor among the new rows.`);
L('- NOT verifiable offline: the 10 production rows not in base.json (prod has 969 global exercises). apply.sql skips any slug that');
L('  already exists (ON CONFLICT DO NOTHING) and its media UPDATE requires the expected name, so a clash is harmless but must be checked');
L('  with the pre-check query in apply.sql before applying.');
L();
L('## Possible duplicates by name (warnings)');
L();
L(warnings.length ? warnings.map((w) => `- ${w}`).join('\n') : '- none');
L();
L('## Existing links: consistency check (report only, nothing changed)');
L();
L('Equipment differs (the animation may show other equipment than our row; worth a look):');
L();
const eqChecks = linkChecks.filter((c) => c.equipment);
L(eqChecks.length ? eqChecks.map((c) => `- ${c.text}`).join('\n') : '- none');
L();
L('Laterality only (often a convention difference: alternating sides vs one side at a time):');
L();
const latChecks = linkChecks.filter((c) => !c.equipment);
L(latChecks.length ? latChecks.map((c) => `- ${c.text}`).join('\n') : '- none');
L();
L('## Media notes');
L();
L(`- Paths: \`exercise-media/repdb/v1/<token>/still.webp|loop.webp\` (random 16-hex token per exercise; tokens only in media-updates.json / apply.sql / manifest.json, never in git or this report).`);
L(`- Still = classic peak, else main, else start; 600×600; animation = animated WebP, duration_ms summed from the bundle file's frames.`);
L(mediaIssues.length ? mediaIssues.map((m) => `- ${m}`).join('\n') : '- no media issues');
L();
write('report.md', `${lines.join('\n')}\n`);

// ---------------------------------------------------------------------------------------------
// Manifest (atomic: re-read + validate, write temp, rename)
// ---------------------------------------------------------------------------------------------
let manifestNote = 'not updated';
if (WRITE_MANIFEST && !errors.length) {
  const fresh = loadManifest();
  const want = new Map(links.filter((l) => l.kind === 'matched' || l.kind === 'new').map((l) => [l.slug, l]));
  let added = 0;
  let removed = 0;
  let relinked = 0;
  let unlinked = 0;
  fresh.retired = fresh.retired ?? [];
  const retire = (slug, it, reason) => {
    if (!fresh.retired.some((r) => r.slug === slug && r.repdb === it.repdb && r.token === it.token)) {
      fresh.retired.push({ slug, repdb: it.repdb, token: it.token, reason, retired_on: TODAY });
    }
  };
  for (const slug of [...Object.keys(RELINK), ...Object.keys(UNLINK)]) {
    if (JSON.stringify(fresh.items[slug]) !== JSON.stringify(manifest.items[slug])) errors.push(`manifest: ${slug} changed meanwhile`);
  }
  for (const [slug, u] of Object.entries(UNLINK)) {
    const cur = fresh.items[slug];
    if (cur && !cur.import && cur.repdb === u.from) { retire(slug, cur, 'unlink'); delete fresh.items[slug]; unlinked += 1; }
  }
  for (const [slug, r] of Object.entries(RELINK)) {
    const cur = fresh.items[slug];
    const l = links.find((x) => x.slug === slug && x.kind === 'relinked');
    if (!cur || !l || (cur.repdb !== r.from && cur.repdb !== r.to)) { errors.push(`manifest: cannot relink ${slug}`); continue; }
    if (cur.repdb === r.from) { retire(slug, cur, `relink to ${r.to}`); relinked += 1; }
    fresh.items[slug] = { repdb: r.to, token: l.token, animated: l.animated, still: l.still, relinked_from: r.from };
  }
  for (const [slug, it] of Object.entries(fresh.items)) {
    if (it.import && !want.has(slug)) { retire(slug, it, 'dropped import item'); delete fresh.items[slug]; removed += 1; }
  }
  for (const [slug, l] of want) {
    const cur = fresh.items[slug];
    if (cur && !cur.import) { errors.push(`manifest: ${slug} became a hand link meanwhile`); continue; }
    const item = { repdb: l.id, token: l.token, animated: l.animated, still: l.still, import: l.kind };
    if (!cur || JSON.stringify(cur) !== JSON.stringify(item)) added += cur ? 0 : 1;
    fresh.items[slug] = item;
  }
  if (!errors.length) {
    const tmp = `${MANIFEST}.tmp-${process.pid}`;
    const text = `${JSON.stringify(fresh, null, 2)}\n`;
    JSON.parse(text);
    writeFileSync(tmp, text);
    renameSync(tmp, MANIFEST);
    manifestNote = `updated (+${added} new items, -${removed} stale import items, ${relinked} relinked, ${unlinked} unlinked, `
      + `${Object.keys(fresh.items).length} items, ${fresh.retired.length} retired)`;
  }
}

console.log(`import-repdb: ${counts.repdb_total} RepDB · existing ${counts.existing} ids/${counts.existing_slugs} slugs · matched ${counts.matched}`
  + ` · relinked ${counts.relinked} · unlinked ${counts.unlinked} · new ${counts.new} · skipped ${counts.skip_duplicate + counts.skip_other}`
  + ` · media ${counts.linked_slugs} (${counts.animated} animated, ${counts.still_only} still only)`);
console.log(`import-repdb: outputs in ${OUT}; manifest ${manifestNote}; ${warnings.length} warning(s); ${linkChecks.length} link check(s)`);
if (errors.length) {
  console.error(`import-repdb: ${errors.length} error(s):`);
  for (const e of errors.slice(0, 60)) console.error(`  - ${e}`);
  process.exit(1);
}

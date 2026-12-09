#!/usr/bin/env node
/**
 * Exercise library import (docs/WORKOUTS_SPEC.md §9, migration 143 inputs).
 *
 * Merges the 182 legacy global exercises (migration 079) with free-exercise-db (yuhonas, Unlicense)
 * and the hand-curated rows in ./curation.mjs, normalised to the §1.1 taxonomy, and writes:
 *
 *   supabase/seed/exercise-library/base.json            every exercise (ExerciseSeed-like, + is_core)
 *   supabase/seed/exercise-library/legacy-map.json      the 182 legacy rows → slug (never changed)
 *   supabase/seed/exercise-library/core-350.json        curated visible-by-default slugs
 *   supabase/seed/exercise-library/repdb-coverage.json  our slug → RepDB slug (conservative)
 *   supabase/seed/exercise-library/_meta.json           provenance
 *
 * free-exercise-db contributes TEXT ONLY (instructions copied as source text for writers to
 * rewrite; content_reviewed=false). Its photos are never referenced. RepDB data is used only to
 * match slugs; no RepDB text is written into base.json.
 *
 * Usage:
 *   node scripts/exercise-library/import-fedb.mjs --fedb <exercises.json> [--fedb-commit <sha>]
 *     [--repdb-list <exercise-list.json>] [--repdb-preview <preview.en.json>] [--batches]
 *
 * Deterministic: same inputs → byte-identical outputs. Exits non-zero on any consistency error.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROWS, PATTERN, MUSCLE, EQUIP, TRACK, LEVEL, MECH, LAT, CONTRA,
  FEDB_DUPLICATES, TEMPLATE_SLUGS, SPEC_GROUPS, TOP_ORDER, REPDB_MANUAL,
} from './curation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'supabase/seed/exercise-library');
const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const FEDB_PATH = arg('--fedb', '/private/tmp/claude-501/fedb/exercises.json');
const FEDB_COMMIT = arg('--fedb-commit', 'unknown');
const REPDB_LIST = arg('--repdb-list', path.resolve(ROOT, '../vendor-media/repdb-preview/x/exercise-list.json'));
const REPDB_PREVIEW = arg('--repdb-preview', path.resolve(ROOT, '../vendor-media/repdb-preview/x/preview.en.json'));

const errors = [];
const fail = (m) => errors.push(m);

// ---------------------------------------------------------------------------------------------
// Enums (§1.1)
// ---------------------------------------------------------------------------------------------
const E_PATTERN = new Set(Object.values(PATTERN));
const E_MUSCLE = Object.values(MUSCLE);
const E_EQUIP = Object.values(EQUIP); // canonical order
const E_TRACK = new Set(Object.values(TRACK));
const E_CONTRA = Object.values(CONTRA);

// DB slug rule from migration 079: lower, non-alnum runs → '-', trim '-'.
const dbSlug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
// New-row slug: same, but apostrophes dropped first ("Child's" → "childs").
const newSlug = (name) => dbSlug(name.replace(/['’]/g, ''));

// ---------------------------------------------------------------------------------------------
// Legacy rows (migration 079)
// ---------------------------------------------------------------------------------------------
const sql = readFileSync(path.join(ROOT, 'supabase/migrations/079_restore_exercise_logging.sql'), 'utf8');
const LEGACY = [];
for (const m of sql.matchAll(/^\s*\('((?:[^']|'')+)',\s*'([^']*)',\s*'([^']*)',\s*'([^']*)',\s*'([^']*)',\s*'([^']*)'\)/gm)) {
  const name = m[1].replace(/''/g, "'");
  LEGACY.push({ name, slug: dbSlug(name), primary: m[2], secondary: m[3], equipment: m[4], movement: m[5], tracking_type: m[6] });
}
if (LEGACY.length !== 182) fail(`expected 182 legacy rows in 079, parsed ${LEGACY.length}`);
const LEGACY_BY_SLUG = new Map(LEGACY.map((l) => [l.slug, l]));
if (LEGACY_BY_SLUG.size !== LEGACY.length) fail('legacy slugs not unique');

// ---------------------------------------------------------------------------------------------
// free-exercise-db (untrusted data: only string fields are read)
// ---------------------------------------------------------------------------------------------
const FEDB = JSON.parse(readFileSync(FEDB_PATH, 'utf8'));
if (!Array.isArray(FEDB) || FEDB.length < 800) fail(`fedb looks wrong (${FEDB?.length})`);
const FEDB_BY_NAME = new Map(FEDB.map((e) => [e.name, e]));
const str = (v) => (typeof v === 'string' ? v : null);
const fedbInstructions = (fe) => (Array.isArray(fe?.instructions) ? fe.instructions : [])
  .map((s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''))
  .filter(Boolean);

// ---------------------------------------------------------------------------------------------
// Heuristic taxonomy for free-exercise-db entries
// ---------------------------------------------------------------------------------------------
const FEDB_EQUIP = {
  'body only': 'bodyweight', machine: 'machine', other: 'other', 'foam roll': 'other', kettlebells: 'kettlebell',
  dumbbell: 'dumbbell', cable: 'cable', barbell: 'barbell', bands: 'band', 'medicine ball': 'other',
  'exercise ball': 'other', 'e-z curl bar': 'barbell',
};
const FEDB_MUSCLE = {
  abdominals: 'abs', hamstrings: 'hamstrings', adductors: 'adductors', quadriceps: 'quads', biceps: 'biceps',
  chest: 'chest', 'middle back': 'upper_back', calves: 'calves', glutes: 'glutes', 'lower back': 'lower_back',
  lats: 'lats', triceps: 'triceps', traps: 'traps', forearms: 'forearms', abductors: 'abductors', neck: null,
  shoulders: 'SHOULDER',
};
const RX = {
  mobility: /-smr\b|stretch|circles\b|\bpose\b|\bstraddle\b|\btoe touches\b|looking at ceiling|elbows back|upward stretch|hug a ball|knee across|ankle on the knee|one knee to chest|hug knees|windmills$|\bhip circles\b|iron crosses \(stretch\)|groiners|quadriceps\b|hamstring$|lying glute|seated glute|lying hamstring|overhead lat|seated biceps|seated front deltoid|side wrist pull|tricep side|kneeling forearm|\bthe straddle\b|dancer's|runner's|spinal stretch|chair upper body|chair lower back|chair leg extended/,
  olyPull: /snatch|clean(?! and press)|high pull\b/,
  olyPress: /jerk|push press/,
  carry: /carry|farmer|yoke|\bwalk\b(?!ing lunge)|drag|sled (push|row|reverse|overhead)|rickshaw carry|backward drag|bear crawl sled/,
  antiExt: /plank|rollout|roller|dead bug|hollow|bird dog|body-up|fallout|spider crawl|pull-in|bottoms up|butt-ups/,
  antiRot: /pallof|side bridge|side plank|suitcase|wood ?chop|cable lift|judo|windmill|landmine 180|russian|twist|figure 8|side bend|pirate|torso rotation|plate twist|around the world/,
  squat: /squat|leg press|hack|thruster|lying machine squat/,
  lunge: /lunge|split squat|step ?-?ups?\b|step-up|split squats/,
  hinge: /deadlift|good ?morning|romanian|\brdl\b|swing|pull through|hip thrust|bridge|hip raise|hip lift|hip extension|hyperextension|back extension|glute ham|superman|butt lift|rack pull|stiff|atlas|keg|tire flip|reverse hyper/,
  vpull: /pulldown|pull-?ups?\b|pullups|chin-?ups?\b|\bchins\b|(grip|arm) chin\b|gironda|muscle up|pullover|rope climb/,
  hpull: /\brows?\b|rowing|bent over two|incline row|mid row|high row|iso row/,
  vpush: /shoulder press|military|overhead press|press behind|arnold|handstand|bradford|landmine linear|see-saw|seesaw|kettlebell press|para press|seated press|cuban|log lift|circus bell|alternating kettlebell press|shoulder press|neck press/,
  hpush: /bench press|push-?ups?\b|pushups|chest press|floor press|\bdips?\b|board press|pin press|chain press|guillotine|close-grip.*press|jm press|svend|body tricep press|anti-gravity|crucifix|decline smith|smith press/,
  unilateral: /one-arm|one arm|single-arm|single arm|one-leg|one leg|single-leg|single leg|one-legged|unilateral|lunge|split squat|split squats|step ?ups?|step-up|pistol|bulgarian|kickback|concentration|lying one|kneeling single|renegade|side bend|suitcase/,
  obliques: /oblique|twist|side bend|side jackknife|wood ?chop|windmill|pallof|rotation|russian|side bridge|judo|cable lift|figure 8|heel touch|pirate|around the world/,
  sideDelts: /lateral|side lateral|deltoid raise|upright|scaption|incline shoulder raise|shoulder raise/,
  rearDelts: /rear|reverse fl|face pull|back fl|external rotation|internal rotation|iron cross|cuban/,
  cardioMachine: /treadmill|stationary|elliptical|stairmaster|step mill|recumbent|fan bike/,
  pullUpBar: /pull-?ups?\b|pullups|chin-?ups?\b|\bchins\b|(grip|arm) chin\b|gironda|hanging|muscle up|toes to bar|scapular pull/,
  bench: /\bbench\b|incline|decline|preacher|lying|seated|prone/,
  hold: /plank|\bhold\b|\bhang\b|isometric|wall sit|vacuum|side bridge|l-sit|flexed-arm/,
};

function mapMuscles(list, lname) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    let m = FEDB_MUSCLE[str(raw)];
    if (m === undefined || m === null) continue;
    if (m === 'SHOULDER') m = RX.rearDelts.test(lname) ? 'rear_delts' : RX.sideDelts.test(lname) ? 'side_delts' : 'front_delts';
    if (m === 'abs' && RX.obliques.test(lname)) m = 'obliques';
    if (!out.includes(m)) out.push(m);
  }
  return out;
}

function trackingFor(fe, pattern, equipment) {
  const n = (str(fe.name) ?? '').toLowerCase();
  const cat = str(fe.category) ?? 'strength';
  if (pattern === 'mobility') return 'duration';
  if (equipment.includes('cardio_machine') || /running|walking|jogging|bicycling|skating|trail/.test(n)) return 'distance_duration';
  if (cat === 'cardio') return 'duration';
  if (RX.hold.test(n) && !/clean|snatch/.test(n)) return 'duration';
  if (/assisted/.test(n) && equipment.includes('machine')) return 'assisted';
  if (/weighted/.test(n) || pattern === 'carry') return 'weight_reps';
  if (equipment.every((e) => ['bodyweight', 'bench', 'pull_up_bar', 'band', 'other'].includes(e))) return 'reps_only';
  return 'weight_reps';
}

function deriveFromFedb(fe) {
  const name = str(fe.name) ?? '';
  const n = name.toLowerCase();
  const cat = str(fe.category) ?? 'strength';

  // equipment
  let eq = new Set([FEDB_EQUIP[str(fe.equipment)] ?? 'bodyweight']);
  if (/smith/.test(n)) { eq.delete('machine'); eq.delete('barbell'); eq.add('smith'); }
  if (RX.cardioMachine.test(n)) eq = new Set(['cardio_machine']);
  if (cat !== 'stretching' && RX.pullUpBar.test(n) && !/pulldown|band assisted|cable|machine/.test(n)) {
    eq.delete('bodyweight'); eq.delete('other'); eq.add('pull_up_bar');
  }
  if (cat !== 'stretching' && RX.bench.test(n) && !/machine|cable|leverage|ball|lying (face|machine|leg curl)|leg curls|calf|lying t-bar|on parallel bars|floor/.test(n)
    && (eq.has('dumbbell') || eq.has('barbell') || eq.has('bodyweight'))) eq.add('bench');
  if (eq.size > 1) eq.delete('bodyweight');
  const equipment = E_EQUIP.filter((e) => eq.has(e));

  // muscles
  let primary = mapMuscles(fe.primaryMuscles, n);
  let secondary = mapMuscles(fe.secondaryMuscles, n).filter((m) => !primary.includes(m));
  if (!primary.length) { primary = secondary.length ? [secondary[0]] : ['traps']; secondary = secondary.filter((m) => !primary.includes(m)); }

  // pattern
  const mech0 = str(fe.mechanic);
  let pattern;
  if (cat === 'stretching' || RX.mobility.test(n)) pattern = 'mobility';
  else if (cat === 'cardio' || cat === 'plyometrics') pattern = 'conditioning';
  else if (RX.olyPress.test(n)) pattern = 'vertical_push';
  else if (RX.olyPull.test(n)) pattern = 'hinge';
  else if (RX.antiRot.test(n) && (primary.includes('obliques') || primary.includes('abs'))) pattern = 'core_anti_rotation';
  else if (RX.antiExt.test(n) && (primary.includes('abs') || primary.includes('obliques'))) pattern = 'core_anti_extension';
  else if (primary.includes('abs') || primary.includes('obliques')) pattern = 'core_flexion';
  else if (RX.carry.test(n)) pattern = 'carry';
  else if (RX.lunge.test(n)) pattern = 'lunge';
  else if (RX.squat.test(n)) pattern = 'squat';
  else if (/kickback/.test(n) && primary.includes('glutes')) pattern = 'isolation';
  else if (RX.hinge.test(n)) pattern = 'hinge';
  else if (RX.vpull.test(n)) pattern = 'vertical_pull';
  else if (RX.hpull.test(n) && !/upright/.test(n)) pattern = 'horizontal_pull';
  else if (RX.vpush.test(n)) pattern = 'vertical_push';
  else if (RX.hpush.test(n)) pattern = 'horizontal_push';
  else if (mech0 === 'isolation') pattern = 'isolation';
  else {
    const f = str(fe.force);
    if (f === 'push' && primary.includes('chest')) pattern = 'horizontal_push';
    else if (f === 'push' && primary.includes('front_delts')) pattern = 'vertical_push';
    else if (f === 'pull' && primary.includes('lats')) pattern = 'vertical_pull';
    else if (f === 'pull' && primary.includes('upper_back')) pattern = 'horizontal_pull';
    else if (primary.includes('quads')) pattern = 'squat';
    else if (primary.includes('hamstrings') || primary.includes('glutes') || primary.includes('lower_back')) pattern = 'hinge';
    else pattern = 'isolation';
  }

  const tracking = trackingFor(fe, pattern, equipment);

  const level = { beginner: 'beginner', intermediate: 'intermediate', expert: 'advanced' }[str(fe.level)] ?? 'beginner';
  const mechanic = pattern === 'mobility' ? null : (mech0 === 'compound' || mech0 === 'isolation') ? mech0
    : pattern === 'isolation' ? 'isolation' : 'compound';
  const laterality = RX.unilateral.test(n) && !/side lateral raise/.test(n) ? 'unilateral' : 'bilateral';

  // contraindications
  const c = new Set();
  if (['squat', 'lunge'].includes(pattern) || /jump|hop|bound|leap|leg extension|sissy|pistol|skip|sprint/.test(n)) c.add('knee');
  if (/deadlift|good ?morning|rack pull|bent over (barbell|two-arm long)|back squat|full squat|barbell squat|atlas|keg|tire|stiff|jefferson/.test(n)) c.add('lower_back');
  if (pattern === 'vertical_push' || /upright|behind (the )?(neck|head)|\bdips?\b|handstand|pullover/.test(n)) c.add('shoulder');
  if (/behind (the )?neck|neck|handstand|plow|headstand/.test(n)) c.add('neck');
  if (/push-?up|pushups|front squat|clean|snatch|handstand|plank/.test(n)) c.add('wrist');
  if (/crunch|sit-?up|leg raise|leg lift|v-up|jackknife|flutter|scissor|toe touch|tuck|russian|heel touch|janda/.test(n)
    || cat === 'plyometrics' || /jump|hop|bound/.test(n)) c.add('pregnancy');
  if (/deadlift|full squat|barbell squat|box squat|leg press|handstand|atlas|keg|log lift|tire flip|yoke|car deadlift|snatch|clean and jerk/.test(n)
    && equipment.some((e) => ['barbell', 'machine', 'other', 'bodyweight'].includes(e)) && !/dumbbell|kettlebell|single|one/.test(n)) c.add('hypertension_valsalva');
  if (/sumo|cossack|frog|pigeon|plie/.test(n)) c.add('hip');
  const contraindications = E_CONTRA.filter((x) => c.has(x));

  // substitution group
  let group = null;
  if (pattern === 'mobility') group = null;
  else if (/wrist curl|wrist roller|finger curl|pronation|supination|plate pinch|hand squeeze/.test(n)) group = 'wrist_curl';
  else if (/leg curl|hamstring curl|glute ham|glute-ham/.test(n)) group = 'knee_flexion';
  else if (/leg extension/.test(n)) group = 'knee_extension';
  else if (/calf|calves/.test(n) && pattern !== 'mobility') group = 'calf_raise';
  else if (/curl/.test(n) && primary.some((m) => ['biceps', 'forearms'].includes(m))) group = 'biceps_curl';
  else if (/tricep|skull|kickback/.test(n) && primary.includes('triceps')) group = 'triceps_extension';
  else if (/shrug/.test(n)) group = 'shrug';
  else if (/external rotation|internal rotation/.test(n)) group = 'rotator_cuff';
  else if (/upright/.test(n)) group = 'upright_row';
  else if (/lateral|deltoid raise/.test(n) && primary.includes('side_delts')) group = 'lateral_raise';
  else if (primary.includes('rear_delts') && pattern !== 'mobility') group = 'rear_delt';
  else if (/fly|flye|crossover|butterfly|pec deck/.test(n)) group = 'chest_fly';
  else if (/front .*raise|raise.*front|front raise/.test(n)) group = 'front_raise';
  else if (/adduct/.test(n)) group = 'hip_adduction';
  else if (/abduct|monster walk|side leg raise/.test(n)) group = 'hip_abduction';
  else switch (pattern) {
    case 'squat': group = laterality === 'unilateral' ? 'single_leg_squat' : 'squat_bilateral'; break;
    case 'lunge': group = 'lunge_unilateral'; break;
    case 'hinge':
      if (RX.olyPull.test(n)) group = 'olympic_lift';
      else if (/hip thrust|bridge|hip raise|hip lift|butt lift/.test(n)) group = 'hip_extension_glute';
      else if (/hyperextension|back extension|superman|reverse hyper/.test(n)) group = 'back_extension';
      else group = laterality === 'unilateral' ? 'hinge_unilateral' : 'hinge_bilateral';
      break;
    case 'horizontal_push':
      group = /\bdips?\b/.test(n) ? 'dip' : /incline/.test(n) ? 'incline_press_chest'
        : primary[0] === 'triceps' ? 'triceps_press' : 'horizontal_press_chest';
      break;
    case 'vertical_push': group = RX.olyPress.test(n) ? 'olympic_lift' : 'vertical_press'; break;
    case 'horizontal_pull': group = 'horizontal_pull'; break;
    case 'vertical_pull': group = 'vertical_pull'; break;
    case 'carry': group = 'loaded_carry'; break;
    case 'core_anti_extension': group = 'core_anti_extension'; break;
    case 'core_anti_rotation': group = 'core_anti_rotation'; break;
    case 'core_flexion': group = 'core_flexion'; break;
    case 'conditioning':
      group = equipment.includes('cardio_machine') || tracking === 'distance_duration' ? 'cardio'
        : cat === 'plyometrics' ? 'plyometric' : 'conditioning_bodyweight';
      break;
    default: group = null;
  }

  return { pattern, primary, secondary, equipment, tracking, level, mechanic, laterality, contraindications, group };
}

// Clean fedb names for display ("Barbell Bench Press - Medium Grip" → "Barbell Bench Press").
const PLURALS = {
  Curls: 'Curl', Raises: 'Raise', Rows: 'Row', Squats: 'Squat', Lunges: 'Lunge', Dips: 'Dip', Extensions: 'Extension',
  Presses: 'Press', Shrugs: 'Shrug', Crunches: 'Crunch', Pulldowns: 'Pulldown', Flyes: 'Fly', Flye: 'Fly',
  Swings: 'Swing', Pushups: 'Push-Up', Pullups: 'Pull-Up', Deadlifts: 'Deadlift', Laterals: 'Lateral Raise',
  Rollouts: 'Rollout', Thrusts: 'Thrust', Pulls: 'Pull', Throws: 'Throw', Jumps: 'Jump', 'Step Ups': 'Step-Up',
  'Sit-Ups': 'Sit-Up', 'Pull-Ups': 'Pull-Up', 'Push-Ups': 'Push-Up', Chins: 'Chin-Up', Presses_: 'Press',
};
function cleanName(raw) {
  let s = raw.replace(/\s+-\s+Medium Grip$/i, '').replace(/\s+/g, ' ').trim();
  for (const [k, v] of Object.entries(PLURALS)) s = s.replace(new RegExp(`\\b${k.replace('_', '')}\\b`, 'g'), v);
  return s;
}

// ---------------------------------------------------------------------------------------------
// Name keys (dedupe + RepDB matching)
// ---------------------------------------------------------------------------------------------
const TOKEN_SYN = {
  db: ['dumbbell'], dumbbells: ['dumbbell'], kb: ['kettlebell'], kettlebells: ['kettlebell'], bb: ['barbell'],
  ohp: ['overhead', 'press'], rdl: ['romanian', 'deadlift'], pushup: ['push', 'up'], pushups: ['push', 'up'],
  pullup: ['pull', 'up'], pullups: ['pull', 'up'], chinup: ['chin', 'up'], chinups: ['chin', 'up'], situp: ['sit', 'up'],
  situps: ['sit', 'up'], bicep: ['biceps'], tricep: ['triceps'], flye: ['fly'], flyes: ['fly'], flys: ['fly'],
  flies: ['fly'], calves: ['calf'], ups: ['up'], one: ['single'], arm: ['arm'], legged: ['leg'],
};
const KEEP_S = new Set(['biceps', 'triceps', 'abs', 'press', 'cross', 'lats', 'pilates', 'plus', 'chess']);
const STOP = new Set(['the', 'a', 'an', 'of', 'on', 'and']);
function nameKey(name) {
  const toks = [];
  for (let t of name.toLowerCase().replace(/['’]/g, '').replace(/&/g, ' and ').split(/[^a-z0-9]+/)) {
    if (!t || STOP.has(t)) continue;
    for (let u of TOKEN_SYN[t] ?? [t]) {
      if (u.length > 3 && u.endsWith('s') && !u.endsWith('ss') && !KEEP_S.has(u)) u = u.endsWith('ches') ? u.slice(0, -2) : u.slice(0, -1);
      if (!STOP.has(u)) toks.push(u);
    }
  }
  return [...new Set(toks)].sort().join(' ');
}

// ---------------------------------------------------------------------------------------------
// Parse curated rows
// ---------------------------------------------------------------------------------------------
const decode = (v, dict, what, slug) => {
  if (v === '' || v === undefined) return undefined; // derive
  if (v === '-') return [];
  return v.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    if (!(x in dict)) fail(`${slug}: unknown ${what} code "${x}"`);
    return dict[x];
  });
};
const one = (v, dict, what, slug) => {
  if (v === '' || v === undefined) return undefined;
  if (v === '-') return null;
  if (!(v in dict)) fail(`${slug}: unknown ${what} code "${v}"`);
  return dict[v];
};

const rows = [];
for (const line of ROWS.split('\n')) {
  const t = line.trim();
  if (!t || t.startsWith('#')) continue;
  const c = t.split('|').map((x) => x.trim());
  if (c.length !== 15) { fail(`curation row has ${c.length} columns: ${t}`); continue; }
  const [slug, name, fedb, track, pat, prim, sec, eq, lvl, mech, lat, group, contra, aliases, flags] = c;
  rows.push({
    slug, name: name || undefined, fedb: fedb || undefined,
    tracking_type: one(track, TRACK, 'track', slug),
    movement_pattern: one(pat, PATTERN, 'pattern', slug),
    primary_muscle_groups: decode(prim, MUSCLE, 'muscle', slug),
    secondary_muscle_groups: decode(sec, MUSCLE, 'muscle', slug),
    equipment_needed: decode(eq, EQUIP, 'equipment', slug),
    level: one(lvl, LEVEL, 'level', slug),
    mechanic: mech === '' ? undefined : mech === '-' ? null : one(mech, MECH, 'mechanic', slug),
    laterality: one(lat, LAT, 'laterality', slug),
    substitution_group: group === '' ? undefined : group === '-' ? null : group,
    contraindications: decode(contra, CONTRA, 'contraindication', slug),
    aliases: aliases === '' || aliases === '-' ? [] : aliases.split(';').map((a) => a.trim()).filter(Boolean),
    core: !/\bnc\b/.test(flags),
  });
}

// ---------------------------------------------------------------------------------------------
// Build exercises
// ---------------------------------------------------------------------------------------------
const bySlug = new Map();
const claimedFedb = new Set();
const keyOwner = new Map(); // nameKey → slug
const claimKey = (k, slug) => { if (k && !keyOwner.has(k)) keyOwner.set(k, slug); };

function finalize(ex) {
  // load increments (§6.2 equipment defaults) and base weight
  const loaded = ex.tracking_type === 'weight_reps' || ex.tracking_type === 'assisted';
  const first = ['barbell', 'smith', 'dumbbell', 'kettlebell', 'cable', 'machine'].find((e) => ex.equipment_needed.includes(e));
  // no loadable equipment but weight is tracked (weighted pull-up/dip, sled, plates): plate increments
  const inc = { barbell: [2.5, 5], smith: [2.5, 5], dumbbell: [2, 5], kettlebell: [4, 5], cable: [2.5, 5], machine: [2.5, 5] }[first]
    ?? (ex.tracking_type === 'weight_reps' ? [2.5, 5] : undefined);
  ex.load_increment_kg = loaded && inc ? inc[0] : null;
  ex.load_increment_lb = loaded && inc ? inc[1] : null;
  ex.base_weight_kg = null;
  if (ex.tracking_type === 'weight_reps' && first === 'barbell' && !/landmine|t-bar/.test(ex.slug)) {
    ex.base_weight_kg = /(^|-)ez-/.test(ex.slug) || ['ez-bar-curl', 'skull-crusher', 'preacher-curl', 'close-grip-ez-bar-curl', 'drag-curl'].includes(ex.slug) ? 10
      : ex.slug === 'trap-bar-deadlift' ? 25 : 20;
  }
  // default rep ranges
  const t = ex.tracking_type;
  if (t === 'duration' || t === 'distance_duration' || ex.movement_pattern === 'mobility') ex.default_rep_ranges = null;
  else if (ex.substitution_group === 'olympic_lift' || ex.substitution_group === 'kettlebell_ballistic' && ex.level === 'advanced') ex.default_rep_ranges = { strength: [1, 3], hypertrophy: [3, 5], endurance: [5, 8] };
  else if (ex.movement_pattern === 'conditioning') ex.default_rep_ranges = { strength: [5, 8], hypertrophy: [8, 15], endurance: [15, 30] };
  else if (t === 'reps_only') ex.default_rep_ranges = ex.mechanic === 'isolation'
    ? { strength: [8, 12], hypertrophy: [12, 20], endurance: [20, 30] } : { strength: [3, 6], hypertrophy: [6, 15], endurance: [15, 30] };
  else ex.default_rep_ranges = ex.mechanic === 'isolation'
    ? { strength: [6, 10], hypertrophy: [10, 15], endurance: [15, 25] } : { strength: [3, 6], hypertrophy: [6, 12], endurance: [12, 20] };
  return ex;
}

function makeExercise(r, fe, legacy) {
  const d = fe ? deriveFromFedb(fe) : null;
  const pick = (k, dk) => (r[k] !== undefined ? r[k] : d ? d[dk] : undefined);
  const ex = {
    slug: r.slug,
    name: legacy ? legacy.name : r.name ?? cleanName(fe.name),
    aliases: [],
    legacy: !!legacy,
    tracking_type: legacy ? legacy.tracking_type : pick('tracking_type', 'tracking'),
    movement_pattern: pick('movement_pattern', 'pattern'),
    primary_muscle_groups: pick('primary_muscle_groups', 'primary'),
    secondary_muscle_groups: pick('secondary_muscle_groups', 'secondary'),
    equipment_needed: pick('equipment_needed', 'equipment'),
    level: pick('level', 'level'),
    mechanic: pick('mechanic', 'mechanic'),
    laterality: pick('laterality', 'laterality'),
    load_increment_kg: null, load_increment_lb: null, base_weight_kg: null,
    substitution_group: pick('substitution_group', 'group'),
    contraindications: pick('contraindications', 'contraindications'),
    default_rep_ranges: null,
    is_core: r.core,
    sort_rank: 1000,
    content: {
      instructions: fe ? fedbInstructions(fe) : [],
      setup: [], cues: [], mistakes: [], safety: [], breathing: [],
      variations: { easier: [], harder: [] },
    },
    content_reviewed: false,
    content_source: fe ? 'free-exercise-db' : 'fitcircle',
    source_ref: fe ? str(fe.id) : null,
    media: null,
  };
  // tracking follows the curated equipment/pattern when those were overridden
  if (!legacy && fe && r.tracking_type === undefined) ex.tracking_type = trackingFor(fe, ex.movement_pattern, ex.equipment_needed);
  for (const a of r.aliases ?? []) if (!ex.aliases.includes(a)) ex.aliases.push(a);
  if (legacy && r.tracking_type && r.tracking_type !== legacy.tracking_type) {
    // only weight_reps → assisted may change for existing rows (generator CASE); flag anything else
    fail(`${r.slug}: legacy tracking_type ${legacy.tracking_type} cannot become ${r.tracking_type}`);
  }
  return finalize(ex);
}

for (const r of rows) {
  if (bySlug.has(r.slug)) { fail(`duplicate curated slug ${r.slug}`); continue; }
  const legacy = LEGACY_BY_SLUG.get(r.slug);
  let fe = null;
  if (r.fedb) { fe = FEDB_BY_NAME.get(r.fedb); if (!fe) fail(`${r.slug}: fedb "${r.fedb}" not found`); else claimedFedb.add(r.fedb); }
  if (!legacy && !r.name && !fe) fail(`${r.slug}: new row needs a name or fedb source`);
  if ((legacy || !fe) && r.movement_pattern === undefined) fail(`${r.slug}: legacy/new rows must fill taxonomy columns`);
  const ex = makeExercise(r, fe, legacy);
  if (!legacy && LEGACY.some((l) => l.name === ex.name)) fail(`${r.slug}: name collides with a legacy row`);
  bySlug.set(ex.slug, ex);
}
for (const l of LEGACY) if (!bySlug.has(l.slug)) fail(`legacy slug ${l.slug} (${l.name}) has no curation row`);
for (const ex of bySlug.values()) { claimKey(nameKey(ex.name), ex.slug); for (const a of ex.aliases) claimKey(nameKey(a), ex.slug); }

// fedb names that are duplicates of ours → alias
const addAlias = (ex, a) => {
  const k = nameKey(a);
  if (ex.aliases.length < 6 && k !== nameKey(ex.name) && !ex.aliases.some((x) => nameKey(x) === k)) ex.aliases.push(a);
};
for (const [fname, slug] of Object.entries(FEDB_DUPLICATES)) {
  const fe = FEDB_BY_NAME.get(fname); const ex = bySlug.get(slug);
  if (!fe || !ex) { fail(`FEDB_DUPLICATES ${fname} → ${slug} unresolved`); continue; }
  if (claimedFedb.has(fname)) continue;
  claimedFedb.add(fname);
  addAlias(ex, cleanName(fname));
  if (!ex.content.instructions.length) { ex.content.instructions = fedbInstructions(fe); ex.content_source = 'free-exercise-db'; ex.source_ref = str(fe.id); }
}
// fedb names claimed by curated rows become search aliases when they read differently
for (const r of rows) if (r.fedb && FEDB_BY_NAME.has(r.fedb)) addAlias(bySlug.get(r.slug), cleanName(r.fedb));

// remaining fedb entries → automatic, non-core rows (dedupe by name key)
const autoDupes = [];
for (const fe of [...FEDB].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
  const fname = str(fe.name); if (!fname || claimedFedb.has(fname)) continue;
  const nm = cleanName(fname);
  const key = nameKey(nm);
  if (keyOwner.has(key)) { // same exercise as one we have
    const ex = bySlug.get(keyOwner.get(key));
    addAlias(ex, nm);
    if (!ex.content.instructions.length) { ex.content.instructions = fedbInstructions(fe); ex.content_source = 'free-exercise-db'; ex.source_ref = str(fe.id); }
    autoDupes.push(`${fname} → ${ex.slug}`);
    continue;
  }
  let slug = newSlug(nm);
  if (bySlug.has(slug) || LEGACY_BY_SLUG.has(slug)) slug = `${slug}-${newSlug(String(fe.equipment ?? 'alt'))}`;
  if (bySlug.has(slug)) { fail(`auto slug collision ${slug} (${fname})`); continue; }
  const ex = makeExercise({ slug, name: nm, aliases: [], core: false }, fe, null);
  bySlug.set(slug, ex); claimKey(key, slug);
}

// ---------------------------------------------------------------------------------------------
// sort_rank: TOP_ORDER first, then other core rows by pattern then name; non-core 1000+
// ---------------------------------------------------------------------------------------------
const PATTERN_ORDER = ['squat', 'hinge', 'lunge', 'horizontal_push', 'vertical_push', 'horizontal_pull', 'vertical_pull',
  'isolation', 'core_anti_extension', 'core_anti_rotation', 'core_flexion', 'carry', 'conditioning', 'mobility'];
const all = [...bySlug.values()];
let rank = 10;
for (const s of TOP_ORDER) { const ex = bySlug.get(s); if (!ex) fail(`TOP_ORDER slug ${s} missing`); else { ex.sort_rank = rank; rank += 10; } }
const restCore = all.filter((e) => e.is_core && !TOP_ORDER.includes(e.slug))
  .sort((a, b) => PATTERN_ORDER.indexOf(a.movement_pattern) - PATTERN_ORDER.indexOf(b.movement_pattern) || a.name.localeCompare(b.name));
for (const ex of restCore) { ex.sort_rank = rank; rank += 10; }
for (const ex of all.filter((e) => !e.is_core)) ex.sort_rank = 5000;

// ---------------------------------------------------------------------------------------------
// Validation (§1.1, §4.1, §4.2, §9.1)
// ---------------------------------------------------------------------------------------------
const slugs = new Set(all.map((e) => e.slug));
for (const ex of all) {
  const p = ex.slug;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p) || p.length > 140) fail(`${p}: bad slug`);
  if (!ex.name || ex.name.length > 120) fail(`${p}: bad name`);
  if (!E_PATTERN.has(ex.movement_pattern)) fail(`${p}: bad pattern ${ex.movement_pattern}`);
  if (!E_TRACK.has(ex.tracking_type)) fail(`${p}: bad tracking ${ex.tracking_type}`);
  if (!ex.primary_muscle_groups?.length) fail(`${p}: primary_muscle_groups empty`);
  for (const m of [...ex.primary_muscle_groups, ...ex.secondary_muscle_groups]) if (!E_MUSCLE.includes(m)) fail(`${p}: bad muscle ${m}`);
  if (ex.primary_muscle_groups.some((m) => ex.secondary_muscle_groups.includes(m))) fail(`${p}: muscle both primary and secondary`);
  if (!ex.equipment_needed?.length) fail(`${p}: equipment_needed empty`);
  for (const e of ex.equipment_needed) if (!E_EQUIP.includes(e)) fail(`${p}: bad equipment ${e}`);
  for (const c of ex.contraindications) if (!E_CONTRA.includes(c)) fail(`${p}: bad contraindication ${c}`);
  if (!['beginner', 'intermediate', 'advanced'].includes(ex.level)) fail(`${p}: bad level`);
  if (ex.mechanic !== null && !['compound', 'isolation'].includes(ex.mechanic)) fail(`${p}: bad mechanic`);
  if (!['bilateral', 'unilateral'].includes(ex.laterality)) fail(`${p}: bad laterality`);
  if (ex.substitution_group !== null && !/^[a-z][a-z0-9_]{0,39}$/.test(ex.substitution_group)) fail(`${p}: bad group`);
  if (ex.legacy !== LEGACY_BY_SLUG.has(p)) fail(`${p}: legacy flag mismatch`);
  if (ex.legacy && ex.name !== LEGACY_BY_SLUG.get(p).name) fail(`${p}: legacy name changed`);
}
for (const [key, t] of Object.entries(TEMPLATE_SLUGS)) for (const s of t.slugs) {
  const ex = bySlug.get(s);
  if (!ex) { fail(`template ${key}: slug ${s} missing`); continue; }
  if (!ex.is_core) fail(`template ${key}: ${s} not core`);
  if (t.level === 'beginner' && ex.level !== 'beginner') fail(`template ${key} (beginner): ${s} is ${ex.level}`);
}
const groupNotes = [];
for (const [g, members] of Object.entries(SPEC_GROUPS)) for (const s of members) {
  const ex = bySlug.get(s);
  if (!ex) fail(`group ${g}: ${s} missing`);
  else if (ex.substitution_group !== g) groupNotes.push(`${s} listed in §4.2 ${g} but assigned ${ex.substitution_group} (single-valued column; listed in two groups)`);
}
const ALLOWED_DOUBLE = new Set(['glute-bridge', 'goblet-squat', 'cable-pull-through']);
for (const n of groupNotes) if (!ALLOWED_DOUBLE.has(n.split(' ')[0])) fail(n);

// ---------------------------------------------------------------------------------------------
// RepDB coverage
// ---------------------------------------------------------------------------------------------
const repList = JSON.parse(readFileSync(REPDB_LIST, 'utf8'));
const repPreview = JSON.parse(readFileSync(REPDB_PREVIEW, 'utf8'));
const REP = (Array.isArray(repList?.exercises) ? repList.exercises : []).map((e) => ({ slug: str(e.slug), name: str(e.name_en), category: str(e.category) })).filter((e) => e.slug && e.name);
const REP_SLUGS = new Set(REP.map((e) => e.slug));
const repByKey = new Map();
const addRepKey = (k, slug) => { if (!k) return; if (!repByKey.has(k)) repByKey.set(k, new Set()); repByKey.get(k).add(slug); };
for (const e of REP) { addRepKey(nameKey(e.name), e.slug); addRepKey(nameKey(e.slug.replace(/-/g, ' ')), e.slug); }

const coverage = [];
for (const ex of [...all].sort((a, b) => a.slug.localeCompare(b.slug))) {
  let repdb = null; let match = null;
  if (Object.prototype.hasOwnProperty.call(REPDB_MANUAL, ex.slug)) {
    repdb = REPDB_MANUAL[ex.slug]; match = repdb ? 'manual' : null;
    if (repdb && !REP_SLUGS.has(repdb)) fail(`REPDB_MANUAL ${ex.slug} → ${repdb}: not in RepDB list`);
  } else {
    const byName = repByKey.get(nameKey(ex.name));
    if (byName?.size === 1) { repdb = [...byName][0]; match = 'name'; }
    else if (REP_SLUGS.has(ex.slug) && nameKey(REP.find((r) => r.slug === ex.slug).name) === nameKey(ex.name)) { repdb = ex.slug; match = 'name'; }
  }
  coverage.push({ slug: ex.slug, name: ex.name, is_core: ex.is_core, repdb_slug: repdb, match });
}
// each of the 30 preview exercises must map to one of ours
const previewMap = {};
for (const p of Array.isArray(repPreview?.exercises) ? repPreview.exercises : []) {
  const id = str(p.id);
  const ours = coverage.filter((c) => c.repdb_slug === id).map((c) => c.slug);
  if (!ours.length) fail(`RepDB preview ${id} maps to none of our exercises`);
  previewMap[id] = ours;
}
if (Object.keys(previewMap).length !== 30) fail(`expected 30 RepDB preview exercises, got ${Object.keys(previewMap).length}`);

// ---------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------
if (errors.length) {
  console.error(`import-fedb: ${errors.length} error(s)\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });
const write = (f, data) => writeFileSync(path.join(OUT_DIR, f), `${JSON.stringify(data, null, 2)}\n`);
const sorted = [...all].sort((a, b) => a.slug.localeCompare(b.slug));
write('base.json', sorted);
write('legacy-map.json', LEGACY.map((l) => ({ legacy_name: l.name, slug: l.slug })).sort((a, b) => a.slug.localeCompare(b.slug)));
const core = sorted.filter((e) => e.is_core).sort((a, b) => a.sort_rank - b.sort_rank).map((e) => e.slug);
write('core-350.json', core);
const covCore = coverage.filter((c) => c.is_core);
write('repdb-coverage.json', {
  source: 'RepDB coverage manifest (exercise-list.json, slugs only) + RepDB preview (30 exercises). No RepDB text or media is stored here.',
  generated_by: 'scripts/exercise-library/import-fedb.mjs',
  matching: 'manual map (curation.mjs REPDB_MANUAL) first, else exact normalised-name match to exactly one RepDB exercise. Conservative: unclear equivalents stay null.',
  summary: {
    exercises: coverage.length, matched: coverage.filter((c) => c.repdb_slug).length,
    core: covCore.length, core_matched: covCore.filter((c) => c.repdb_slug).length,
    repdb_total: REP.length, repdb_used: new Set(coverage.map((c) => c.repdb_slug).filter(Boolean)).size,
  },
  preview: previewMap,
  items: coverage.map(({ name, ...rest }) => rest),
});
write('_meta.json', {
  schema_version: 1,
  content_version: 1,
  generated_from: [`free-exercise-db@${FEDB_COMMIT}`, 'fitcircle'],
  notes: 'base.json is the merged import (taxonomy + fedb source instructions, content_reviewed=false). '
    + 'Writers rewrite content per §9.1 into the per-pattern ExerciseSeed files. free-exercise-db photos are never used. '
    + 'repdb-coverage.json maps slugs only; media stays null until a vendor is licensed.',
});

const n = (f) => all.filter(f).length;
console.log(`exercises ${all.length} (legacy ${n((e) => e.legacy)}, core ${core.length}, fedb-sourced ${n((e) => e.content_source === 'free-exercise-db')})`);
console.log(`repdb: matched ${coverage.filter((c) => c.repdb_slug).length}/${coverage.length}, core ${covCore.filter((c) => c.repdb_slug).length}/${covCore.length}`);
console.log(`notes:\n  ${groupNotes.join('\n  ')}`);
if (args.includes('--verbose')) console.log(`auto dupes:\n  ${autoDupes.join('\n  ')}`);
if (args.includes('--batches')) {
  // content-writer batches: core rows grouped by movement pattern (similar exercises together), ~30 each
  const ordered = sorted.filter((e) => e.is_core)
    .sort((a, b) => PATTERN_ORDER.indexOf(a.movement_pattern) - PATTERN_ORDER.indexOf(b.movement_pattern)
      || (a.substitution_group ?? '').localeCompare(b.substitution_group ?? '') || a.sort_rank - b.sort_rank)
    .map((e) => e.slug);
  const count = Math.ceil(ordered.length / 30); const batches = [];
  for (let i = 0; i < count; i++) batches.push(ordered.slice(Math.round((i * ordered.length) / count), Math.round(((i + 1) * ordered.length) / count)));
  console.log(JSON.stringify(batches.map((slugs, i) => ({ id: `core-${String(i + 1).padStart(2, '0')}`, slugs }))));
}

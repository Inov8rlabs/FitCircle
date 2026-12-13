/**
 * RepDB Standard → FitCircle exercise library: pure mapping and shaping helpers (docs/WORKOUTS_SPEC.md §1.1, §1.4,
 * §9.1, §17 "2026-12-11 · library track · RepDB import").
 *
 * Used by `import-repdb.mjs` (the CLI) and the vitest unit test
 * (apps/web/app/lib/workouts/__tests__/repdb-import.test.ts).
 *
 * LICENCE: this repository is public. No RepDB text (names aside from ids, descriptions, instructions, tips,
 * synonyms), image or dataset file may be committed. This module only holds our own taxonomy tables and code; the
 * bundle is read at runtime by the CLI from a path given on the command line, and every output is written outside
 * the repository.
 *
 * Pure functions only (no fs, no network).
 */
import {
  ENUMS, CONTENT_COUNTS, MAX_CONTENT_CHARS, coarseColumns, olympicFloor, breathHoldCue,
} from './library.mjs';

// ---------------------------------------------------------------------------------------------
// Taxonomy tables (RepDB value → ours). `null` = no §1.1 key: the value is dropped and reported.
// ---------------------------------------------------------------------------------------------
export const MUSCLE_MAP = {
  pectoralis_major: 'chest',
  anterior_deltoid: 'front_delts',
  lateral_deltoid: 'side_delts',
  posterior_deltoid: 'rear_delts',
  latissimus_dorsi: 'lats',
  rhomboids: 'upper_back',
  trapezius: 'traps',
  biceps_brachii: 'biceps',
  brachialis: 'biceps',
  brachioradialis: 'forearms',
  forearms: 'forearms',
  forearm_flexors: 'forearms',
  forearm_extensors: 'forearms',
  triceps_brachii: 'triceps',
  rectus_abdominis: 'abs',
  transverse_abdominis: 'abs',
  obliques: 'obliques',
  erector_spinae: 'lower_back',
  quadratus_lumborum: 'lower_back',
  gluteus_maximus: 'glutes',
  gluteus_medius: 'glutes',
  quadriceps: 'quads',
  hamstrings: 'hamstrings',
  adductors: 'adductors',
  abductors: 'abductors',
  gastrocnemius: 'calves',
  soleus: 'calves',
  // Approximation: §1.1 has no rotator-cuff key; the library files external-rotation work under rear_delts.
  infraspinatus_teres_minor: 'rear_delts',
  // No §1.1 key.
  hip_flexors: null,
  serratus_anterior: null,
  tibialis_anterior: null,
  supraspinatus: null,
};
/** RepDB muscles mapped to a neighbouring key rather than an exact one (listed in the report). */
export const MUSCLE_APPROXIMATIONS = { infraspinatus_teres_minor: 'rear_delts' };

const MACHINE = 'machine';
/** RepDB `equipment` / `additional_required_equipment` value → our §1.1 equipment keys. */
export const EQUIPMENT_MAP = {
  none: ['bodyweight'],
  barbell: ['barbell'],
  ez_bar: ['barbell'],
  trap_bar: ['barbell'],
  landmine: ['barbell'],
  dumbbell: ['dumbbell'],
  kettlebell: ['kettlebell'],
  cable: ['cable'],
  lat_pulldown_machine: ['cable'], // the cable pulldown station: the library files pulldowns under cable
  smith_machine: ['smith'],
  flat_bench: ['bench'],
  incline_bench: ['bench'],
  decline_bench: ['bench'],
  pull_up_bar: ['pull_up_bar'],
  resistance_band: ['band'],
  loop_band: ['band'],
  treadmill: ['cardio_machine'],
  elliptical: ['cardio_machine'],
  stationary_bike: ['cardio_machine'],
  air_bike: ['cardio_machine'],
  rower: ['cardio_machine'],
  ski_erg: ['cardio_machine'],
  stair_climber: ['cardio_machine'],
  // Selectorised / plate-loaded machines.
  ab_crunch_machine: [MACHINE],
  assisted_pullup_machine: [MACHINE],
  back_extension_machine: [MACHINE],
  belt_squat: [MACHINE],
  bicep_curl_machine: [MACHINE],
  chest_fly_machine: [MACHINE],
  chest_press_machine: [MACHINE],
  dip_machine: [MACHINE],
  donkey_calf_raise_machine: [MACHINE],
  glute_ham_developer: [MACHINE],
  glute_kickback_machine: [MACHINE],
  hack_squat: [MACHINE],
  hip_abduction_machine: [MACHINE],
  hip_adduction_machine: [MACHINE],
  hip_thrust_machine: [MACHINE],
  leg_curl: [MACHINE],
  leg_extension: [MACHINE],
  leg_press: [MACHINE],
  pec_deck: [MACHINE],
  plate_loaded_dip_machine: [MACHINE],
  plate_loaded_lateral_raise_machine: [MACHINE],
  preacher_curl_machine: [MACHINE],
  reverse_fly_machine: [MACHINE],
  reverse_hyper: [MACHINE],
  seated_calf_raise_machine: [MACHINE],
  seated_row_machine: [MACHINE],
  shoulder_press_machine: [MACHINE],
  shrug_machine: [MACHINE],
  standing_calf_raise_machine: [MACHINE],
  standing_leg_curl_machine: [MACHINE],
  tricep_extension_machine: [MACHINE],
  // Everything else is `other` in §1.1 (the library files rings, straps, balls, sleds, plates and ropes there).
  ab_wheel: ['other'],
  battle_rope: ['other'],
  bicycle: ['other'],
  bosu_ball: ['other'],
  climbing_rope: ['other'],
  dip_station: ['other'],
  jump_rope: ['other'],
  medicine_ball: ['other'],
  plates: ['other'],
  plyo_box: ['other'],
  rings: ['other'],
  sandbag: ['other'],
  sled: ['other'],
  slam_ball: ['other'],
  stability_ball: ['other'],
  suspension_trainer: ['other'],
  wall_ball: ['other'],
  wrist_roller: ['other'],
};

export const LEVEL_MAP = { beginner: 'beginner', intermediate: 'intermediate', advanced: 'advanced' };
export const MECHANIC_MAP = { compound: 'compound', isolation: 'isolation' };
export const CATEGORY_MAP = {
  stretching: 'mobility',
  cardio: 'conditioning',
  plyometrics: 'conditioning',
  olympic: 'olympic', // hinge, or vertical_push for jerks / presses
  strength: null, // derived from the name and the structured fields
};

/** Substitution groups the library already uses (base.json); new rows never invent one. */
export const KNOWN_GROUPS = new Set([
  'core_flexion', 'core_anti_extension', 'core_anti_rotation', 'plyometric', 'vertical_press', 'lateral_raise', 'biceps_curl',
  'horizontal_press_chest', 'olympic_lift', 'horizontal_pull', 'cardio', 'dip', 'vertical_pull', 'hinge_bilateral',
  'back_extension', 'rear_delt', 'rotator_cuff', 'hip_extension_glute', 'hip_adduction', 'hip_abduction', 'knee_flexion',
  'triceps_extension', 'squat_bilateral', 'calf_raise', 'lunge_unilateral', 'shrug', 'wrist_curl', 'conditioning_equipment',
  'conditioning_bodyweight', 'loaded_carry', 'triceps_press', 'chest_fly', 'front_raise', 'upright_row', 'lateral_lunge',
  'grip_hold', 'incline_press_chest', 'core_lateral_flexion', 'thruster', 'kettlebell_ballistic', 'single_leg_squat',
  'hinge_unilateral', 'knee_extension', 'muscle_up', 'core_rotation', 'sled', 'lat_isolation', 'turkish_get_up',
  'isometric_legs',
]);

/** Non-core rows share one browse tier (base.json: every non-core row is 5000; core rows run 10…3470). */
export const NON_CORE_SORT_RANK = 5000;

const uniq = (arr) => [...new Set(arr)];
const ordered = (values, order) => order.filter((v) => values.includes(v));

// ---------------------------------------------------------------------------------------------
// Field mappers
// ---------------------------------------------------------------------------------------------
/** RepDB muscle list → our keys (deduped, order kept) + the values that had no key. */
export function mapMuscles(list) {
  const out = [];
  const dropped = [];
  const unknown = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!(raw in MUSCLE_MAP)) { unknown.push(raw); continue; }
    const m = MUSCLE_MAP[raw];
    if (m === null) { dropped.push(raw); continue; }
    if (!out.includes(m)) out.push(m);
  }
  return { muscles: out, dropped, unknown };
}

/** RepDB `equipment` (string or null) + `additional_required_equipment` → our keys in §1.1 order. */
export function mapEquipment(equipment, additional = []) {
  const raw = [equipment ?? 'none', ...(Array.isArray(additional) ? additional : [])];
  const keys = [];
  const unknown = [];
  for (const r of raw) {
    const m = EQUIPMENT_MAP[r];
    if (!m) { unknown.push(r); keys.push('other'); continue; }
    keys.push(...m);
  }
  let set = uniq(keys);
  if (set.length > 1) set = set.filter((k) => k !== 'bodyweight');
  return { equipment: ordered(set, ENUMS.equipment), unknown };
}

// Name patterns (lower-case RepDB name, punctuation → spaces). Mirrors import-fedb.mjs where the vocabularies overlap.
const RX = {
  yoga: /\bpose\b|\bwarrior\b|savasana|downward dog|upward dog|three legged dog|happy baby|garland|puppy|thread the needle|extended side angle|triangle|half moon|\bsphinx\b|crescent lunge|\blow lunge\b|lizard|\bpyramid\b|head to knee|\bplow\b|legs up the wall|standing split|supported shoulderstand|forward fold|pilates (roll down|saw|spine)|open book|90 90|happy|child/,
  olyPress: /jerk|push press/,
  olyPull: /snatch|clean(?! and press)|high pull\b/,
  carry: /carry|farmer|\bwalk\b|sumo walk|drag/,
  antiExt: /plank|rollout|dead bug|hollow|bird dog|fallout|bear plank|body saw|ab wheel|v sit|boat|six inch|l sit|tuck hold|dragon flag/,
  antiRot: /pallof|side plank|suitcase|wood ?chop|cable lift|windmill|russian|twist|side bend|windshield/,
  lunge: /lunge|split squat|bulgarian|step ?up|split\b/,
  squat: /squat|leg press|hack|thruster|wall sit/,
  hinge: /deadlift|good ?morning|romanian|\brdl\b|swing|pull through|hip thrust|bridge|frog pump|hip raise|hyperextension|back extension|glute ham|superman|rack pull|jefferson|reverse hyper|kickstand/,
  vpull: /pulldown|pull ?ups?\b|chin ?ups?\b|muscle up|pullover|rope climb|lever\b|human flag|dead hang/,
  hpull: /\brows?\b|rowing|face pull|bench pull/,
  vpush: /shoulder press|military|overhead press|\bohp\b|press behind|behind the neck press|arnold|handstand|z press|bradford|landmine press|seesaw|bottoms up press|lunge press|curl and press|clean and press|push press/,
  hpush: /bench press|push ?ups?\b|chest press|floor press|\bdips?\b|spoto|pin press|board press|planche/,
  sideDelts: /lateral raise|side raise|upright/,
};
const ONE_ARM = /\b(one|single) arm\b/;
const norm = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * RepDB record → our taxonomy (§1.1). Returns `{ fields, flags }`; `flags` lists values that could not be mapped
 * or were approximated. Load fields, rep ranges and sort rank come from `finalizeLoad`.
 */
export function deriveTaxonomy(rx) {
  const flags = [];
  const n = norm(rx.name);
  const category = rx.category;
  if (!(category in CATEGORY_MAP)) flags.push(`category:${category}`);

  const eq = mapEquipment(rx.equipment ?? null, rx.additional_required_equipment ?? []);
  for (const u of eq.unknown) flags.push(`equipment:${u}`);
  const equipment = eq.equipment;

  const pm = mapMuscles(rx.primary_muscles);
  const sm = mapMuscles(rx.secondary_muscles);
  for (const u of [...pm.unknown, ...sm.unknown]) flags.push(`muscle:${u}`);
  let primary = pm.muscles;
  let secondary = sm.muscles.filter((m) => !primary.includes(m));
  if (!primary.length && secondary.length) {
    flags.push(`primary_fallback:${pm.dropped.join('+') || 'none'}→${secondary[0]}`);
    primary = [secondary[0]];
    secondary = secondary.slice(1);
  }
  if (!primary.length) flags.push('primary_empty');

  // movement pattern
  let pattern;
  const force = rx.force_type;
  if (category === 'stretching' || RX.yoga.test(n)) pattern = /\bboat\b/.test(n) ? 'core_anti_extension' : 'mobility';
  else if (category === 'cardio' || category === 'plyometrics') pattern = 'conditioning';
  else if (category === 'olympic') pattern = RX.olyPress.test(n) || /\bpress\b/.test(n) ? 'vertical_push' : 'hinge';
  else if (RX.antiRot.test(n) && (primary.includes('obliques') || primary.includes('abs'))) pattern = 'core_anti_rotation';
  else if (RX.antiExt.test(n) && (primary.includes('abs') || primary.includes('obliques'))) pattern = 'core_anti_extension';
  else if ((primary[0] === 'abs' || primary[0] === 'obliques')) pattern = 'core_flexion';
  else if (/svend|calf raise|calf press|tibialis raise/.test(n)) pattern = 'isolation';
  else if (RX.carry.test(n)) pattern = 'carry';
  else if (RX.lunge.test(n)) pattern = 'lunge';
  else if (RX.squat.test(n)) pattern = 'squat';
  else if (/kickback/.test(n) && primary.includes('glutes')) pattern = 'isolation';
  else if (RX.hinge.test(n)) pattern = 'hinge';
  else if (RX.vpull.test(n)) pattern = 'vertical_pull';
  else if (RX.hpull.test(n) && !/upright/.test(n)) pattern = 'horizontal_pull';
  else if (RX.vpush.test(n)) pattern = 'vertical_push';
  else if (RX.hpush.test(n)) pattern = 'horizontal_push';
  else if (rx.mechanic === 'isolation') pattern = 'isolation';
  else if (force === 'push' && primary.includes('chest')) pattern = 'horizontal_push';
  else if (force === 'push' && primary.includes('front_delts')) pattern = 'vertical_push';
  else if (force === 'pull' && primary.includes('lats')) pattern = 'vertical_pull';
  else if (force === 'pull' && primary.includes('upper_back')) pattern = 'horizontal_pull';
  else if (primary.includes('quads')) pattern = 'squat';
  else if (primary.some((m) => ['hamstrings', 'glutes', 'lower_back'].includes(m))) pattern = 'hinge';
  else pattern = 'isolation';

  // tracking type
  let tracking;
  // RepDB marks every isometric hold (planks, stretches, lever / L-sit / balance holds) with force_type `static`.
  const isHold = force === 'static' && pattern !== 'carry';
  if (pattern === 'mobility') tracking = 'duration';
  else if (equipment.includes('cardio_machine')) tracking = 'distance_duration';
  else if (category === 'cardio') tracking = 'duration';
  else if (isHold) tracking = 'duration';
  else if (pattern === 'carry' || /weighted/.test(n)) tracking = 'weight_reps';
  else if (equipment.every((e) => ['bodyweight', 'bench', 'pull_up_bar', 'band', 'other'].includes(e))) tracking = 'reps_only';
  else tracking = 'weight_reps';

  const level = LEVEL_MAP[rx.difficulty] ?? null;
  if (!level) flags.push(`difficulty:${rx.difficulty}`);
  let mechanic = MECHANIC_MAP[rx.mechanic] ?? null;
  if (rx.mechanic && !mechanic) flags.push(`mechanic:${rx.mechanic}`);
  if (pattern === 'mobility') mechanic = null;
  const laterality = rx.is_unilateral ? 'unilateral' : 'bilateral';

  return {
    fields: {
      tracking_type: tracking,
      movement_pattern: pattern,
      primary_muscle_groups: primary,
      secondary_muscle_groups: secondary,
      equipment_needed: equipment,
      level,
      mechanic,
      laterality,
      contraindications: obviousContraindications(n, pattern, category, tracking),
      substitution_group: substitutionGroup(n, { pattern, primary, tracking, laterality, category, equipment }),
    },
    flags,
    dropped_muscles: uniq([...pm.dropped, ...sm.dropped]),
  };
}

/**
 * Contraindications: only the movement classes where the library already files one (import-fedb.mjs conventions),
 * restricted to the obvious cases; never derived from RepDB safety tags. The Olympic-lift floor of library.mjs is
 * added in `finalizeLoad`. Keeping these classes aligned matters: §4.3 substitution filters on them.
 */
export function obviousContraindications(n, pattern, category, tracking = null) {
  const c = new Set();
  const loadedOrDynamic = tracking !== 'duration';
  if ((pattern === 'squat' || pattern === 'lunge') && loadedOrDynamic) c.add('knee');
  if (/pistol|shrimp|jump|hop|bound|skater/.test(n) && pattern !== 'mobility') c.add('knee');
  if (/deadlift|good morning|romanian|\brdl\b|jefferson|rack pull/.test(n) && loadedOrDynamic) c.add('lower_back');
  if ((pattern === 'vertical_push' && loadedOrDynamic) || /behind the neck|upright|\bdips?\b|handstand|pullover/.test(n)) c.add('shoulder');
  if (/behind the neck|shoulderstand|\bplow\b|headstand/.test(n)) c.add('neck');
  if (/handstand|planche|crow pose/.test(n)) c.add('wrist');
  if (category === 'olympic' && pattern === 'vertical_push') c.add('shoulder');
  return ENUMS.contraindication.filter((x) => c.has(x));
}

/** Same rules as import-fedb.mjs, plus duration holds (only groups whose members are holds). */
export function substitutionGroup(n, { pattern, primary, tracking, laterality, category, equipment }) {
  let g = null;
  if (pattern === 'mobility') return null;
  if (category === 'olympic') return 'olympic_lift';
  if (tracking === 'duration' && !['conditioning', 'core_anti_extension', 'core_anti_rotation'].includes(pattern)) {
    if (pattern === 'squat' || pattern === 'lunge') return 'isometric_legs';
    if (/\bhang\b/.test(n)) return 'grip_hold';
    return null;
  }
  if (/wrist curl|wrist roller|finger curl|hand squeeze/.test(n)) g = 'wrist_curl';
  else if (/leg curl|hamstring curl|glute ham/.test(n)) g = 'knee_flexion';
  else if (/leg extension|terminal knee extension/.test(n)) g = 'knee_extension';
  else if (/calf|calves/.test(n)) g = 'calf_raise';
  else if (/curl/.test(n) && !/press|jefferson/.test(n) && primary.some((m) => ['biceps', 'forearms'].includes(m))) g = 'biceps_curl';
  else if (/tricep|skull|kickback/.test(n) && primary.includes('triceps')) g = 'triceps_extension';
  else if (/kickback/.test(n) && primary.includes('glutes')) g = 'hip_extension_glute';
  else if (/svend/.test(n)) g = 'chest_fly';
  else if (/shrug/.test(n)) g = 'shrug';
  else if (/external rotation|internal rotation/.test(n)) g = 'rotator_cuff';
  else if (/upright/.test(n)) g = 'upright_row';
  else if (RX.sideDelts.test(n) && primary.includes('side_delts')) g = 'lateral_raise';
  else if (primary[0] === 'rear_delts') g = 'rear_delt';
  else if (/\bfly\b|flye|crossover|butterfly|pec deck/.test(n)) g = 'chest_fly';
  else if (/front raise/.test(n)) g = 'front_raise';
  else if (/adduct/.test(n)) g = 'hip_adduction';
  else if (/abduct|clamshell|fire hydrant|sumo walk|side leg raise/.test(n)) g = 'hip_abduction';
  else if (/russian twist/.test(n)) g = 'core_rotation';
  else if (/side bend/.test(n)) g = 'core_lateral_flexion';
  else if (/\bswing\b/.test(n) && (equipment.includes('kettlebell') || equipment.includes('dumbbell'))) g = 'kettlebell_ballistic';
  else switch (pattern) {
    // a one-arm load on a two-foot stance is still a bilateral squat / hinge for substitution
    case 'squat': g = laterality === 'unilateral' && !ONE_ARM.test(n) ? 'single_leg_squat' : 'squat_bilateral'; break;
    case 'lunge': g = 'lunge_unilateral'; break;
    case 'hinge':
      if (RX.olyPull.test(n)) g = 'olympic_lift';
      else if (/hip thrust|bridge|frog pump|hip raise|hip puls/.test(n)) g = 'hip_extension_glute';
      else if (/hyperextension|back extension|superman|reverse hyper/.test(n)) g = 'back_extension';
      else g = laterality === 'unilateral' && (!ONE_ARM.test(n) || /single leg|one leg|kickstand/.test(n)) ? 'hinge_unilateral' : 'hinge_bilateral';
      break;
    case 'horizontal_push':
      g = /\bdips?\b/.test(n) ? 'dip' : /incline/.test(n) ? 'incline_press_chest'
        : primary[0] === 'triceps' ? 'triceps_press' : 'horizontal_press_chest';
      break;
    case 'vertical_push': g = /jerk/.test(n) ? 'olympic_lift' : 'vertical_press'; break; // push presses: vertical_press, as in the library
    case 'horizontal_pull': g = 'horizontal_pull'; break;
    case 'vertical_pull': g = /muscle up/.test(n) ? 'muscle_up' : 'vertical_pull'; break;
    case 'carry': g = 'loaded_carry'; break;
    case 'core_anti_extension': g = 'core_anti_extension'; break;
    case 'core_anti_rotation': g = 'core_anti_rotation'; break;
    case 'core_flexion': g = 'core_flexion'; break;
    case 'conditioning':
      g = equipment.includes('cardio_machine') || tracking === 'distance_duration' ? 'cardio'
        : category === 'plyometrics' ? 'plyometric'
          : equipment.some((e) => e !== 'bodyweight') ? 'conditioning_equipment' : 'conditioning_bodyweight';
      break;
    default: g = null;
  }
  return g;
}

/**
 * Load increments (§6.2 equipment defaults), base bar weight and default rep ranges, with the same conventions as
 * import-fedb.mjs `finalize`, plus the Olympic contraindication floor. `rx` is the RepDB record (for the bar type).
 */
export function finalizeLoad(ex, rx = {}) {
  const loaded = ex.tracking_type === 'weight_reps' || ex.tracking_type === 'assisted';
  const first = ['barbell', 'smith', 'dumbbell', 'kettlebell', 'cable', 'machine'].find((e) => ex.equipment_needed.includes(e));
  const inc = { barbell: [2.5, 5], smith: [2.5, 5], dumbbell: [2, 5], kettlebell: [4, 5], cable: [2.5, 5], machine: [2.5, 5] }[first]
    ?? (ex.tracking_type === 'weight_reps' ? [2.5, 5] : undefined);
  ex.load_increment_kg = loaded && inc ? inc[0] : null;
  ex.load_increment_lb = loaded && inc ? inc[1] : null;
  ex.base_weight_kg = null;
  const bar = rx.equipment;
  const landmine = bar === 'landmine' || (rx.additional_required_equipment ?? []).includes('landmine');
  if (ex.tracking_type === 'weight_reps' && first === 'barbell' && !landmine) {
    ex.base_weight_kg = bar === 'ez_bar' ? 10 : bar === 'trap_bar' ? 25 : bar === 'barbell' ? 20 : null;
  }
  const t = ex.tracking_type;
  if (t === 'duration' || t === 'distance_duration' || ex.movement_pattern === 'mobility') ex.default_rep_ranges = null;
  else if (ex.substitution_group === 'olympic_lift' || (ex.substitution_group === 'kettlebell_ballistic' && ex.level === 'advanced')) {
    ex.default_rep_ranges = { strength: [1, 3], hypertrophy: [3, 5], endurance: [5, 8] };
  } else if (ex.movement_pattern === 'conditioning') ex.default_rep_ranges = { strength: [5, 8], hypertrophy: [8, 15], endurance: [15, 30] };
  else if (t === 'reps_only') {
    ex.default_rep_ranges = ex.mechanic === 'isolation'
      ? { strength: [8, 12], hypertrophy: [12, 20], endurance: [20, 30] } : { strength: [3, 6], hypertrophy: [6, 15], endurance: [15, 30] };
  } else {
    ex.default_rep_ranges = ex.mechanic === 'isolation'
      ? { strength: [6, 10], hypertrophy: [10, 15], endurance: [15, 25] } : { strength: [3, 6], hypertrophy: [6, 12], endurance: [12, 20] };
  }
  for (const c of olympicFloor(ex)) if (!ex.contraindications.includes(c)) ex.contraindications.push(c);
  ex.contraindications = ordered(ex.contraindications, ENUMS.contraindication);
  return ex;
}

// ---------------------------------------------------------------------------------------------
// Names and slugs (our style: Title Case, "Pull-Up", "Push-Up", "EZ-Bar", "Triceps", singular)
// ---------------------------------------------------------------------------------------------
const NAME_FIXES = [
  [/\bPull[- ]?Ups?\b/gi, 'Pull-Up'],
  [/\bPush[- ]?Ups?\b/gi, 'Push-Up'],
  [/\bChin[- ]?Ups?\b/gi, 'Chin-Up'],
  [/\bStep[- ]Ups?\b/gi, 'Step-Up'],
  [/\bMuscle[- ]Ups?\b/gi, 'Muscle-Up'],
  [/\bEZ[- ]?Bar\b/gi, 'EZ-Bar'],
  [/\bTricep\b/gi, 'Triceps'],
  [/\bBicep\b/gi, 'Biceps'],
  [/\bDB\b/g, 'Dumbbell'],
  [/\bKB\b/g, 'Kettlebell'],
  [/\bDips\b/g, 'Dip'],
  [/\bRaises\b/g, 'Raise'],
  [/\bChest Supported\b/g, 'Chest-Supported'],
  [/\bStraight Bar\b/g, 'Straight-Bar'],
  [/\bReverse Grip\b/g, 'Reverse-Grip'],
  [/\bBent Over\b/g, 'Bent-Over'],
  [/\bSingle Leg\b/g, 'Single-Leg'],
  [/\bOne Arm\b/g, 'One-Arm'],
  [/\bSide Lying\b/g, 'Side-Lying'],
  [/\bZ Press\b/g, 'Z-Press'],
  [/\bL Sit\b/g, 'L-Sit'],
];
const SMALL = new Set(['a', 'an', 'and', 'the', 'of', 'on', 'to', 'with', 'in', 'at', 'for', 'or']);

/** RepDB display name → our naming style. */
export function styleName(raw) {
  let s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  for (const [re, to] of NAME_FIXES) s = s.replace(re, to);
  s = s.split(' ').map((w, i) => {
    if (i > 0 && SMALL.has(w.toLowerCase())) return w.toLowerCase();
    if (/^[a-z]/.test(w)) return w[0].toUpperCase() + w.slice(1);
    return w;
  }).join(' ');
  return s;
}

/** Our slug rule (base.json): lower-case, apostrophes dropped, every other non-alphanumeric run → '-'. */
export function slugify(name) {
  return String(name ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Loose name key for duplicate detection (lower-case, plural/hyphen-insensitive). */
export function nameKey(name) {
  return norm(name)
    .replace(/\bdb\b/g, 'dumbbell').replace(/\bkb\b/g, 'kettlebell').replace(/\btriceps?\b/g, 'tricep').replace(/\bbiceps?\b/g, 'bicep')
    .replace(/\bpull ups?\b|\bpullups?\b/g, 'pullup').replace(/\bpush ups?\b|\bpushups?\b/g, 'pushup').replace(/\bchin ups?\b/g, 'chinup')
    .replace(/\b(\w{3,}?)s\b/g, (m, w) => (['pres', 'cros', 'bicep', 'tricep', 'ab', 'la'].includes(w) ? m : w))
    .split(' ').filter((w) => !['the', 'a', 'an', 'of', 'on', 'with'].includes(w)).join(' ');
}

// ---------------------------------------------------------------------------------------------
// Content shaping (§9.1): instructions 3–6, cues exactly 3, breathing exactly 1, each ≤ 180 chars, plain text,
// no emoji, no numbers with load units. Arrays that cannot be filled honestly stay empty and are reported.
// mistakes and safety are never derived (RepDB has no such fields; we do not invent safety advice).
// ---------------------------------------------------------------------------------------------
const EMOJI = /\p{Extended_Pictographic}/u;
const LOAD_UNITS = /\d\s*(?:kg|kgs|kilo(?:gram)?s?|lb|lbs|pounds?)\b/i;
const BREATH = /\b(inhale|exhale|breathe|breathing|breath)\b/i;
const DANGLING = /^(this|that|it|these|those|which|doing so|so)\b/i;
const BREATH_LEAD = /^(breathe|breathing|inhale|exhale|keep breathing|take a (deep )?breath)\b/i;
const BREATH_TIMED = /\b(exhale|inhale|breathe out|breathe in)\s+(as|while|when|through|on|during|at|before|after)\b/i;

export function cleanText(s) {
  return String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').replace(/[<>]/g, '').trim();
}

export function splitSentences(s) {
  return cleanText(s).split(/(?<=[.!?])\s+(?=["'(]?[A-Z0-9])/).map((x) => x.trim()).filter(Boolean);
}

/** Is a string publishable under §9.1 (length, emoji, load units, plain text)? */
export function contentOk(s) {
  return typeof s === 'string' && s.trim().length > 0 && s.length <= MAX_CONTENT_CHARS && !EMOJI.test(s)
    && !LOAD_UNITS.test(s) && !/[<>]|\n/.test(s);
}

/**
 * One source string → items that each fit 180 chars, split at sentence boundaries, then at clause boundaries
 * ("; ", ", then ", ", and ", " — "). Returns null when a piece still cannot fit (never truncates mid-thought).
 */
export function fitItem(s) {
  const text = cleanText(s);
  if (!text) return [];
  if (text.length <= MAX_CONTENT_CHARS) return [text];
  const pieces = [];
  for (const sentence of splitSentences(text)) {
    if (sentence.length <= MAX_CONTENT_CHARS) { pieces.push(sentence); continue; }
    const clauses = splitClause(sentence);
    if (!clauses) return null;
    pieces.push(...clauses);
  }
  // re-pack adjacent pieces while they fit (keeps the step count close to the source)
  const out = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && `${last} ${p}`.length <= MAX_CONTENT_CHARS) out[out.length - 1] = `${last} ${p}`;
    else out.push(p);
  }
  return out;
}

function splitClause(sentence) {
  for (const sep of ['; ', ', then ', ', and ', ' — ', ', while ', ', so ', ', ']) {
    const idx = bestSplit(sentence, sep);
    if (idx < 0) continue;
    const a = sentence.slice(0, idx).trim();
    let b = sentence.slice(idx + sep.length).trim();
    const joiner = sep.trim().replace(/^[,;—]\s*/, '');
    if (joiner && joiner !== ',' && joiner !== ';' && joiner !== '—') b = `${joiner} ${b}`;
    b = b[0].toUpperCase() + b.slice(1);
    const left = /[.!?]$/.test(a) ? a : `${a}.`;
    if (left.length <= MAX_CONTENT_CHARS && b.length <= MAX_CONTENT_CHARS) return [left, b];
  }
  return null;
}

function bestSplit(s, sep) {
  let best = -1;
  let bestScore = Infinity;
  let i = s.indexOf(sep);
  while (i >= 0) {
    const score = Math.abs(i - s.length / 2);
    if (score < bestScore) { best = i; bestScore = score; }
    i = s.indexOf(sep, i + 1);
  }
  return best;
}

const isFiller = (s) => /^repeat\b.*\b(reps?|repetitions|times|side)\b/i.test(s) || /^repeat\.?$/i.test(s);

/**
 * RepDB English instructions + tips → our content block. Returns `{ content, gaps, notes }`.
 * `gaps` names every §9.1 array left empty (or short) because the source could not fill it honestly.
 */
export function shapeContent(instructions, tips) {
  const gaps = [];
  const notes = [];

  // instructions
  let steps = [];
  let failed = false;
  for (const raw of Array.isArray(instructions) ? instructions : []) {
    const items = fitItem(raw);
    if (items === null) { failed = true; notes.push('instruction step too long to split'); break; }
    steps.push(...items);
  }
  const unsafe = steps.filter((s) => !contentOk(s));
  if (unsafe.length) { failed = true; notes.push('instruction step fails §9.1 text rules (emoji / load unit / markup)'); }
  if (!failed && steps.length > 6) {
    const withoutFiller = steps.filter((s, i) => !(i === steps.length - 1 && isFiller(s)));
    if (withoutFiller.length < steps.length) notes.push('dropped a trailing "repeat" step');
    steps = withoutFiller;
  }
  while (!failed && steps.length > 6) {
    // merge the shortest adjacent pair that still fits
    let best = -1;
    let bestLen = Infinity;
    for (let i = 0; i + 1 < steps.length; i += 1) {
      const len = steps[i].length + 1 + steps[i + 1].length;
      if (len <= MAX_CONTENT_CHARS && len < bestLen) { best = i; bestLen = len; }
    }
    if (best < 0) { failed = true; notes.push(`${steps.length} steps and no adjacent pair fits 180 chars`); break; }
    steps.splice(best, 2, `${steps[best]} ${steps[best + 1]}`);
    notes.push('merged two short steps');
  }
  if (!failed && steps.length < 3) { failed = true; notes.push(`only ${steps.length} instruction steps`); }
  if (failed) { steps = []; gaps.push('instructions'); }

  // breathing: an explicit breathing tip, else an explicit breathing sentence from the steps
  const tipItems = [];
  for (const raw of Array.isArray(tips) ? tips : []) {
    const items = fitItem(raw);
    if (items && items.length === 1 && contentOk(items[0])) tipItems.push({ text: items[0], whole: true, src: raw });
    else if (items) for (const it of items) if (contentOk(it)) tipItems.push({ text: it, whole: false, src: raw });
  }
  // A breathing line must be about breathing, and must not read as "hold your breath" to the library's
  // breath-hold check (that would demand a hypertension_valsalva contraindication we do not infer).
  const isBreathing = (s) => contentOk(s) && !DANGLING.test(s) && BREATH.test(s)
    && (BREATH_LEAD.test(s) || BREATH_TIMED.test(s)) && !breathHoldCue({ breathing: [s] });
  let breathing = [];
  const breathTip = tipItems.find((t) => isBreathing(t.text));
  if (breathTip) breathing = [breathTip.text];
  else {
    const fromSteps = (Array.isArray(instructions) ? instructions : []).flatMap(splitSentences).find(isBreathing);
    if (fromSteps) breathing = [fromSteps];
  }
  if (!breathing.length) gaps.push('breathing');

  // cues: whole tips first (minus the breathing one), then sentences of multi-sentence tips
  const pool = tipItems.filter((t) => t !== breathTip);
  let cues = pool.filter((t) => t.whole).map((t) => t.text);
  if (cues.length < 3) {
    const sentences = [];
    for (const t of pool) {
      const parts = t.whole ? splitSentences(t.text) : [t.text];
      for (const p of parts) if (contentOk(p) && !DANGLING.test(p) && p.split(' ').length >= 4) sentences.push(p);
    }
    if (sentences.length >= 3) { cues = sentences; notes.push('cues split from multi-sentence tips'); }
  }
  cues = uniq(cues).slice(0, 3);
  if (cues.length < 3) { cues = []; gaps.push('cues'); }

  gaps.push('mistakes', 'safety');
  const content = {
    instructions: steps,
    setup: [],
    cues,
    mistakes: [],
    safety: [],
    breathing,
    variations: { easier: [], harder: [] },
  };
  return { content, gaps, notes };
}

/**
 * §9.1 rules for an imported row: arrays are either within the spec's counts or empty (an empty array is a
 * reported content gap, never a violation); strings follow the text rules.
 */
export function validateImportedContent(slug, content, slugsWithContent) {
  const errs = [];
  for (const [field, [min, max]] of Object.entries(CONTENT_COUNTS)) {
    const v = content[field];
    if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) { errs.push(`${slug}: content.${field} must be a string array`); continue; }
    if (v.length && (v.length < min || v.length > max)) errs.push(`${slug}: content.${field} has ${v.length} items (want ${min}–${max} or empty)`);
    v.forEach((s, i) => { if (!contentOk(s)) errs.push(`${slug}: content.${field}[${i}] breaks the §9.1 text rules`); });
  }
  const vars = content.variations;
  for (const side of ['easier', 'harder']) {
    for (const t of vars?.[side] ?? []) {
      if (t === slug) errs.push(`${slug}: variation points at itself`);
      else if (!slugsWithContent.has(t)) errs.push(`${slug}: variation ${t} has no written content`);
    }
  }
  if (breathHoldCue(content)) errs.push(`${slug}: breathing tells the user to hold their breath (needs hypertension_valsalva review)`);
  return errs;
}

/** DB CHECKs of migrations 079/142 + the library enums, for a full row. */
export function validateRow(e) {
  const errs = [];
  const s = e.slug;
  const inEnum = (k, v) => ENUMS[k].includes(v);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) || s.length > 140) errs.push(`${s}: bad slug`);
  if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > 120) errs.push(`${s}: bad name`);
  if (!inEnum('tracking_type', e.tracking_type)) errs.push(`${s}: tracking_type ${e.tracking_type}`);
  if (!inEnum('movement_pattern', e.movement_pattern)) errs.push(`${s}: movement_pattern ${e.movement_pattern}`);
  for (const f of ['primary_muscle_groups', 'secondary_muscle_groups']) {
    for (const m of e[f]) if (!inEnum('muscle_group', m)) errs.push(`${s}: ${f} has ${m}`);
    if (new Set(e[f]).size !== e[f].length) errs.push(`${s}: ${f} has duplicates`);
  }
  if (!e.primary_muscle_groups.length) errs.push(`${s}: primary_muscle_groups empty`);
  if (e.primary_muscle_groups.some((m) => e.secondary_muscle_groups.includes(m))) errs.push(`${s}: a muscle is both primary and secondary`);
  if (!e.equipment_needed.length) errs.push(`${s}: equipment_needed empty`);
  for (const q of e.equipment_needed) if (!inEnum('equipment', q)) errs.push(`${s}: equipment ${q}`);
  if (e.level !== null && !inEnum('level', e.level)) errs.push(`${s}: level ${e.level}`);
  if (e.mechanic !== null && !inEnum('mechanic', e.mechanic)) errs.push(`${s}: mechanic ${e.mechanic}`);
  if (!inEnum('laterality', e.laterality)) errs.push(`${s}: laterality ${e.laterality}`);
  for (const c of e.contraindications) if (!inEnum('contraindication', c)) errs.push(`${s}: contraindication ${c}`);
  for (const f of ['load_increment_kg', 'load_increment_lb']) if (e[f] !== null && !(e[f] > 0)) errs.push(`${s}: ${f} ${e[f]}`);
  if (e.base_weight_kg !== null && !(e.base_weight_kg >= 0)) errs.push(`${s}: base_weight_kg ${e.base_weight_kg}`);
  if (e.substitution_group !== null && !KNOWN_GROUPS.has(e.substitution_group)) errs.push(`${s}: substitution_group ${e.substitution_group} is not a library group`);
  if (e.default_rep_ranges !== null) {
    for (const [k, v] of Object.entries(e.default_rep_ranges)) {
      if (!inEnum('rep_range_key', k) || !Array.isArray(v) || v.length !== 2 || v[0] < 1 || v[1] < v[0]) errs.push(`${s}: default_rep_ranges.${k}`);
    }
  }
  for (const c of olympicFloor(e)) if (!e.contraindications.includes(c)) errs.push(`${s}: Olympic lift must carry ${c}`);
  if (!Number.isInteger(e.sort_rank)) errs.push(`${s}: sort_rank`);
  if (e.is_core !== false) errs.push(`${s}: imported rows are never core`);
  if (e.content_source !== 'repdb' || e.content_reviewed !== false) errs.push(`${s}: content_source/content_reviewed`);
  return errs;
}

// ---------------------------------------------------------------------------------------------
// Variations from RepDB relations (target-relative: `progression_of` = the target is harder)
// ---------------------------------------------------------------------------------------------
export function variationsFromRelations(relations, slugOfRepdb, selfSlug, hasContent) {
  const easier = [];
  const harder = [];
  for (const r of Array.isArray(relations) ? relations : []) {
    const t = slugOfRepdb(r?.to);
    if (!t || t === selfSlug || !hasContent(t)) continue;
    if (r.type === 'progression_of' && !harder.includes(t)) harder.push(t);
    else if (r.type === 'regression_of' && !easier.includes(t)) easier.push(t);
  }
  return { easier: easier.filter((t) => !harder.includes(t)), harder };
}

// ---------------------------------------------------------------------------------------------
// Media (§1.4) — token paths, never the slug or the RepDB id (no bulk-public enumeration)
// ---------------------------------------------------------------------------------------------
export const MEDIA_PREFIX = 'exercise-media/repdb/v1';
export const MEDIA_SIZE = 600;

/** classic image keys → still pick: peak, else main, else start. */
export function pickStill(classic) {
  const keys = Array.isArray(classic) ? classic : [];
  return ['peak', 'main', 'start'].find((k) => keys.includes(k)) ?? null;
}

export function isToken(t) {
  return typeof t === 'string' && /^[0-9a-f]{16}$/.test(t);
}

export function buildMedia({ token, still, animated, durationMs }) {
  if (!isToken(token)) throw new Error('bad media token');
  const base = `${MEDIA_PREFIX}/${token}`;
  const media = { provider: 'repdb', version: 1, license: 'repdb_standard', background: 'transparent' };
  if (still) media.still = { path: `${base}/still.webp`, w: MEDIA_SIZE, h: MEDIA_SIZE };
  if (animated) {
    media.animation = { path: `${base}/loop.webp`, format: 'webp', w: MEDIA_SIZE, h: MEDIA_SIZE };
    if (Number.isFinite(durationMs) && durationMs > 0) media.animation.duration_ms = durationMs;
  }
  media.attribution = null;
  return media;
}

/**
 * Animated WebP → total loop duration in ms (sum of ANMF frame durations) and frame count.
 * Returns null for a still / non-animated file.
 */
export function webpAnimationInfo(buf) {
  if (!buf || buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  let off = 12;
  let frames = 0;
  let total = 0;
  let zero = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'ANMF' && off + 8 + 16 <= buf.length) {
      const d = buf.readUIntLE(off + 8 + 12, 3);
      frames += 1;
      total += d;
      if (d === 0) zero += 1;
    }
    off += 8 + size + (size % 2);
  }
  return frames ? { frames, durationMs: total, zeroFrames: zero } : null;
}

// ---------------------------------------------------------------------------------------------
// SQL (apply.sql) — never executed by the importer
// ---------------------------------------------------------------------------------------------
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const textOrNull = (v) => (v === null || v === undefined ? 'NULL' : q(v));
const numOrNull = (v) => (v === null || v === undefined ? 'NULL' : String(v));
const textArr = (a) => (a.length ? `ARRAY[${a.map(q).join(',')}]::text[]` : `'{}'::text[]`);
const jsonb = (v) => (v === null || v === undefined ? 'NULL' : `${q(JSON.stringify(v))}::jsonb`);

export const INSERT_COLUMNS = ['name', 'slug', 'aliases', 'primary_muscle', 'secondary_muscles', 'equipment', 'movement', 'tracking_type',
  'is_custom', 'is_public', 'movement_pattern', 'primary_muscle_groups', 'secondary_muscle_groups', 'equipment_needed', 'level', 'mechanic',
  'laterality', 'load_increment_kg', 'load_increment_lb', 'base_weight_kg', 'substitution_group', 'contraindications', 'default_rep_ranges',
  'is_core', 'sort_rank', 'instructions', 'setup', 'cues', 'mistakes', 'safety', 'breathing', 'variations', 'content_reviewed', 'content_version',
  'content_source', 'media'];

export function insertRowSql(e, contentVersion = 1) {
  const coarse = coarseColumns(e);
  const c = e.content;
  const vals = [
    q(e.name), q(e.slug), textArr(e.aliases), textOrNull(coarse.primary_muscle), textArr(coarse.secondary_muscles),
    textOrNull(coarse.equipment), textOrNull(coarse.movement), q(e.tracking_type), 'false', 'true',
    q(e.movement_pattern), textArr(e.primary_muscle_groups), textArr(e.secondary_muscle_groups), textArr(e.equipment_needed),
    textOrNull(e.level), textOrNull(e.mechanic), textOrNull(e.laterality), numOrNull(e.load_increment_kg), numOrNull(e.load_increment_lb),
    numOrNull(e.base_weight_kg), textOrNull(e.substitution_group), textArr(e.contraindications), jsonb(e.default_rep_ranges),
    'false', String(e.sort_rank),
    jsonb(c.instructions), jsonb(c.setup), jsonb(c.cues), jsonb(c.mistakes), jsonb(c.safety), jsonb(c.breathing),
    jsonb({ easier: c.variations.easier, harder: c.variations.harder }),
    'false', String(contentVersion), q('repdb'), jsonb(e.media),
  ];
  return `  (${vals.join(', ')})`;
}

/** `[{slug, name, media}]` → guarded media-only UPDATE (row must be the global row with the expected name). */
export function mediaUpdateSql(rows) {
  if (!rows.length) return '-- (no media updates)\n';
  const values = rows.map((r) => `  (${q(r.slug)}, ${q(r.name)}, ${jsonb(r.media)})`).join(',\n');
  return `UPDATE exercises AS e
SET media = v.media, updated_at = NOW()
FROM (VALUES
${values}
) AS v(slug, name, media)
WHERE e.slug = v.slug AND e.name = v.name AND e.is_custom = false
  AND e.media IS DISTINCT FROM v.media;
`;
}

/**
 * Clears media of unlinked rows, but only where it still points at the retired token's folder (so a re-run, or a row
 * whose media was replaced by something else meanwhile, is left alone). updated_at is bumped by the table's trigger.
 * rows: [{ slug, token }] — token = the retired media token.
 */
export function mediaClearSql(rows) {
  if (!rows.length) return '-- (no media to clear)\n';
  for (const r of rows) if (!isToken(r.token)) throw new Error(`mediaClearSql: ${r.slug} has no valid retired token`);
  const values = rows.map((r) => `  (${q(r.slug)}, ${q(`${MEDIA_PREFIX}/${r.token}/`)})`).join(',\n');
  return `UPDATE exercises AS e
SET media = NULL
FROM (VALUES
${values}
) AS v(slug, old_prefix)
WHERE e.slug = v.slug AND e.is_custom = false
  AND ((e.media #>> '{still,path}') LIKE (v.old_prefix || '%')
    OR (e.media #>> '{animation,path}') LIKE (v.old_prefix || '%'));
`;
}

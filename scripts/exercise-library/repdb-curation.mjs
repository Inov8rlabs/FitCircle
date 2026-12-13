/**
 * RepDB Standard import — hand-reviewed decisions (2026-12-11, library track). Our slugs, RepDB ids and our own
 * notes only: no RepDB text (descriptions, instructions, tips, synonyms) belongs in this public repository.
 *
 * The 350 links that already exist live in vendor-media/repdb-processed-v1/manifest.json (authoritative, outside
 * git). This file decides the remaining RepDB ids:
 *   MATCH           RepDB id → an existing library row that had no RepDB link (same movement, equipment and
 *                   laterality; a wrong animation is worse than none, so near-misses are NOT matched)
 *   SKIP_DUPLICATE  RepDB id already covered by an existing row (an alias, or the row is linked to another RepDB id):
 *                   no new row, no media
 *   SKIP_OTHER      RepDB id that is not an exercise we can file (reason given)
 *   RELINK          our slug → { from, to }: owner-approved (2026-12-11) move of a hand link to a better-fitting RepDB id.
 *                   The importer gives the slug a fresh media token and retires the old one in the manifest; the
 *                   `from` id is then decided like any other id (here: NEW_OVERRIDES or MATCH)
 *   UNLINK          our slug → { from }: owner-approved (2026-12-11) removal of a hand link whose animation shows other
 *                   equipment than our row. The slug keeps no media (clients fall back to the muscle map); apply.sql
 *                   clears media only where it still points at the retired token's folder
 *   NEW_OVERRIDES   new rows: our slug / name and any taxonomy field the derivation in repdb-mapping.mjs gets wrong
 * Every other RepDB id becomes a new row.
 */

/** RepDB id → [our slug, why it is the same exercise]. */
export const MATCH = {
  'double-kettlebell-clean': ['two-arm-kettlebell-clean', 'two kettlebells cleaned to the rack together'],
  'double-kettlebell-swing-snatch': ['double-kettlebell-snatch', 'two-kettlebell snatch from a swing'],
  'kettlebell-swing-clean': ['kettlebell-clean', 'one-arm kettlebell clean from a backswing (the still shows one bell racked)'],
  'isometric-neck-side': ['isometric-neck-exercise-sides', 'hand-resisted lateral neck isometric'],
  'lying-quad-stretch': ['on-your-side-quad-stretch', 'side-lying quad stretch, heel pulled to the glute'],
  'overhead-triceps-stretch': ['triceps-stretch', 'overhead elbow-bent triceps stretch'],
  'stability-ball-push-up': ['push-up-with-feet-on-an-exercise-ball', 'push-up with the feet on a stability ball'],
  'banded-standing-row': ['band-row', 'standing band row with handles (our row is standing)'],
  'cable-standing-hip-adduction': ['cable-hip-adduction', 'standing cable adduction with an ankle strap'],
  'close-grip-barbell-curl': ['close-grip-standing-barbell-curl', 'standing straight-bar curl with a narrow grip'],
  'overhead-tricep-extension': ['overhead-dumbbell-triceps-extension', 'one dumbbell held in both hands overhead'],
  'barbell-overhead-extension': ['standing-overhead-barbell-triceps-extension', 'standing overhead barbell triceps extension'],
  'behind-the-neck-press': ['standing-barbell-press-behind-neck', 'standing barbell press behind the neck (the still is standing)'],
  'single-arm-dumbbell-overhead-tricep-extension': ['dumbbell-one-arm-triceps-extension', 'one-arm overhead dumbbell extension'],
  'preacher-hammer-curl': ['preacher-hammer-dumbbell-curl', 'neutral-grip dumbbell curl on the preacher pad'],
  'close-grip-ez-bar-bench-press': ['close-grip-ez-bar-press', 'close-grip EZ-bar press on a flat bench'],
  'plate-loaded-lateral-raise': ['machine-lateral-raise', 'seated lateral raise machine (plate-loaded variant of the same machine)'],
  'behind-the-neck-lat-pulldown': ['wide-grip-pulldown-behind-the-neck', 'wide-grip cable pulldown behind the neck'],
  'plate-loaded-shrug': ['leverage-shrug', 'lever (plate-loaded) shrug machine'],
  'lateral-leg-swing': ['side-leg-raise', 'standing side-to-side leg swing'],
  'knee-to-chest-stretch': ['one-knee-to-chest', 'supine single knee hug'],
  'seated-straddle-stretch': ['the-straddle', 'seated wide-leg straddle forward reach'],
  'standing-forward-fold': ['standing-toe-touches', 'standing forward fold reaching for the toes'],
  'leg-swing-front-to-back': ['front-leg-raise', 'standing front-to-back leg swing'],
  'cross-body-shoulder-stretch': ['shoulder-stretch', 'arm pulled across the chest'],
  'banded-hamstring-stretch': ['hamstring-stretch', 'supine straight-leg hamstring stretch with a band'],
  'kneeling-wrist-stretch': ['kneeling-forearm-stretch', 'kneeling, palms on the floor, fingers toward the knees'],
  'banded-it-band-stretch': ['it-band-and-glute-stretch', 'supine leg pulled across the body with a band'],
  'step-up-to-balance': ['step-up-with-knee-raise', 'bodyweight step-up finishing with a knee drive / balance'],
  'low-to-high-cable-woodchopper': ['standing-cable-lift', 'cable lift low to high across the body (wood-chop is high to low)'],
  'decline-bench-press': ['decline-dumbbell-press', 'RepDB id is the dumbbell decline press (dumbbell + decline bench)'],
  'trx-chest-press': ['suspended-push-up', 'facing away from the anchor, leaning press on suspension handles'],
  'trx-lunge': ['suspended-split-squat', 'rear foot in the suspension strap, front-leg split squat'],
  'behind-the-neck-pull-ups': ['wide-grip-rear-pull-up', 'wide-grip pull-up with the bar behind the head'],
  'sumo-squat': ['wide-stance-barbell-squat', 'barbell back squat with a wide, toes-out stance'],
  'dumbbell-wrist-curl': ['seated-one-arm-dumbbell-palms-up-wrist-curl', 'seated one-arm palms-up dumbbell wrist curl, forearm on the thigh (freed by the dumbbell-wrist-curl relink)'],
};

/** RepDB id → [our row that already covers it, why]. */
export const SKIP_DUPLICATE = {
  'bent-arm-barbell-pullover': ['barbell-pullover', 'our row is the bent-arm barbell pullover (alias) and is linked to barbell-pullover'],
  'ring-row': ['suspension-row', 'our row lists "Ring row" as an alias and is linked to trx-row'],
  'captains-chair-knee-raise': ['captain-s-chair-leg-raise', 'our row lists "Captain\'s chair knee raise" as an alias'],
  'clap-push-ups': ['plyo-push-up', 'our row lists "Clap push-up" as an alias'],
  'close-grip-push-ups': ['diamond-push-up', 'our row lists "Close-grip push-up" as an alias'],
  'machine-calf-raise': ['standing-calf-raise', 'our standing machine calf raise lists "Machine calf raise"; RepDB has the same exercise twice'],
  'dumbbell-reverse-fly': ['dumbbell-rear-delt-fly', 'our row lists "Reverse fly"; RepDB has the same bent-over fly twice'],
  'ez-bar-lying-tricep-extension': ['skull-crusher', 'our skull-crusher is the EZ-bar version (linked to the straight-bar RepDB id); optional relink'],
  'incline-treadmill-walk': ['treadmill-walk', 'owner decision 2026-12-11: not linked (an incline walk is not our treadmill walk) and no new row (treadmill-walk lists "Incline walk" as an alias)'],
};

/**
 * Owner-approved relinks (2026-12-11): our slug → { from, to, reason }. `from` is the hand link in the manifest before
 * the change, `to` the RepDB id that matches our row's written content. Idempotent: the importer accepts the manifest in
 * either state.
 */
export const RELINK = {
  'landmine-press': { from: 'landmine-press', to: 'one-arm-landmine-press', reason: 'our landmine-press is written one-arm; the old link is the two-hand press' },
  'smith-machine-shoulder-press': { from: 'smith-machine-shoulder-press', to: 'seated-smith-machine-shoulder-press', reason: 'our row is seated on a bench; the old link is the standing press' },
  'dumbbell-overhead-carry': { from: 'db-overhead-carry', to: 'double-db-overhead-carry', reason: 'our row carries a dumbbell in each hand; the old link is the one-arm carry' },
  'smith-machine-split-squat': { from: 'smith-machine-split-squat', to: 'smith-machine-bulgarian-split', reason: 'our row elevates the rear foot on a bench; the old link keeps it on the floor' },
  'dumbbell-wrist-curl': { from: 'dumbbell-wrist-curl', to: 'wrist-curl', reason: 'our row curls both dumbbells at once; the old link is the one-arm curl' },
};

/**
 * Owner-approved unlinks (2026-12-11): our slug → { from, reason }. The RepDB animation shows other equipment than our
 * row; the slug gets no media. The `from` id becomes its own new row (NEW_OVERRIDES).
 */
export const UNLINK = {
  'box-squat': { from: 'box-squat', reason: 'our row is the barbell box squat; the RepDB id is bodyweight' },
  'heel-elevated-squat': { from: 'heel-elevated-squat', reason: 'our row is bodyweight; the RepDB id is a barbell squat' },
  'donkey-calf-raise': { from: 'donkey-calf-raise', reason: 'our row is the machine calf raise; the RepDB id is bodyweight' },
};

/** RepDB id → why it is not imported at all. */
export const SKIP_OTHER = {
  savasana: 'relaxation pose with no target muscle; §9.2 requires a primary muscle group',
};

/**
 * New rows: RepDB id → overrides. `slug` / `name` replace the styled RepDB name; any other key replaces the derived
 * taxonomy value (full value). `why` is a short note for the report.
 */
export const NEW_OVERRIDES = {
  'lying-tricep-extension': {
    slug: 'single-dumbbell-lying-triceps-extension', name: 'Single-Dumbbell Lying Triceps Extension',
    why: '"Lying triceps extension" is an alias of skull-crusher; this is the one-dumbbell, two-hand version',
  },
  'kettlebell-tibialis-raise': {
    primary_muscle_groups: ['calves'], substitution_group: null,
    why: 'tibialis anterior has no §1.1 key; calves is the nearest lower-leg key (not a calf raise, so no group)',
  },
  'heel-to-toe-walk': { movement_pattern: 'isolation', tracking_type: 'duration', substitution_group: null, why: 'balance drill, not a loaded carry' },
  'banded-sumo-walk': { movement_pattern: 'isolation', tracking_type: 'reps_only', substitution_group: 'hip_abduction', why: 'band abduction walk, not a loaded carry' },
  'clamshells-hold': { movement_pattern: 'isolation', why: 'hip abduction hold, not a hinge' },
  'copenhagen-plank-raises': { movement_pattern: 'core_anti_rotation', substitution_group: 'core_anti_rotation', why: 'filed like copenhagen-plank' },
  'bent-knee-copenhagen-raises': { movement_pattern: 'core_anti_rotation', substitution_group: 'core_anti_rotation', why: 'filed like copenhagen-plank' },
  'barbell-zercher-hold': { movement_pattern: 'core_anti_extension', why: 'static loaded brace, not a crunch' },
  'thoracic-bridge': { movement_pattern: 'mobility', mechanic: null, substitution_group: null, why: 'mobility hold' },
  'supported-single-leg-stand': { movement_pattern: 'isolation', substitution_group: null, why: 'balance drill, not a hinge' },
  'pilates-kneeling-side-kick': { movement_pattern: 'isolation', substitution_group: null, why: 'hip / core drill, not a hinge' },
  'pilates-leg-pull-back': { movement_pattern: 'core_anti_extension', substitution_group: 'core_anti_extension', why: 'reverse plank with leg lifts' },
  'pilates-leg-pull-front': { movement_pattern: 'core_anti_extension', substitution_group: 'core_anti_extension', why: 'front plank with leg lifts' },
  'medicine-ball-side-throw': { movement_pattern: 'conditioning', substitution_group: 'conditioning_equipment', why: 'power throw, filed like medicine-ball-slam' },
  'hyperextension-hold-bench': { equipment_needed: ['other'], why: 'needs a hyperextension bench (RepDB lists no equipment)' },
  // RepDB ids freed by RELINK / UNLINK: their own exercise, under a name that does not clash with our row
  'landmine-press': {
    slug: 'two-hand-landmine-press', name: 'Two-Hand Landmine Press', laterality: 'bilateral', contraindications: [],
    why: 'freed by the landmine-press relink (our row is one-arm); both hands on the bar, so bilateral (RepDB flags it unilateral); no shoulder flag, like our landmine-press',
  },
  'smith-machine-shoulder-press': { slug: 'standing-smith-machine-shoulder-press', name: 'Standing Smith Machine Shoulder Press', why: 'freed by the smith-machine-shoulder-press relink (our row is seated)' },
  'db-overhead-carry': {
    slug: 'single-arm-dumbbell-overhead-carry', name: 'Single-Arm Dumbbell Overhead Carry', contraindications: ['shoulder'],
    why: 'freed by the dumbbell-overhead-carry relink (our row is two dumbbells); shoulder flag like our dumbbell-overhead-carry',
  },
  'smith-machine-split-squat': { slug: 'smith-machine-static-split-squat', name: 'Smith Machine Static Split Squat', why: 'freed by the smith-machine-split-squat relink (our row is rear-foot-elevated); "static" as in our split-squat alias "Static lunge"' },
  'box-squat': { slug: 'bodyweight-box-squat', name: 'Bodyweight Box Squat', why: 'freed by the box-squat unlink (our row is barbell)' },
  'heel-elevated-squat': { slug: 'barbell-heel-elevated-squat', name: 'Barbell Heel-Elevated Squat', why: 'freed by the heel-elevated-squat unlink (our row is bodyweight)' },
  'donkey-calf-raise': { slug: 'bodyweight-donkey-calf-raise', name: 'Bodyweight Donkey Calf Raise', why: 'freed by the donkey-calf-raise unlink (our row is the machine)' },
};

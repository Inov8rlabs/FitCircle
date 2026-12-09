/**
 * Hand-curated exercise-library data used by import-fedb.mjs (docs/WORKOUTS_SPEC.md §9).
 *
 * ROWS: one line per curated exercise, 15 pipe-separated columns:
 *
 *   slug | name | fedb | track | pattern | primary | secondary | equipment | level | mechanic |
 *   laterality | substitution_group | contraindications | aliases | flags
 *
 * - Legacy rows (the 182 rows seeded by migration 079): `name` and `track` are left blank; both come
 *   from the migration (names and tracking types of existing rows never change).
 * - `fedb` = exact free-exercise-db `name` whose public-domain instructions are copied as source text
 *   (several of our rows may share one source). Blank = no source text (writers draft from scratch).
 * - Rows whose `pattern` column is blank are "fedb picks": every blank taxonomy column is derived
 *   from the fedb entry by the importer's heuristics. Legacy / new rows must fill every column.
 * - `-` = explicit none (empty array / null). Aliases are `;`-separated, our own wording.
 * - flags: `nc` = not core (searchable, hidden from default browse). Curated rows are core by default.
 *
 * Codes ------------------------------------------------------------------------------------------
 */
export const PATTERN = {
  squat: 'squat', hinge: 'hinge', lunge: 'lunge', hpush: 'horizontal_push', vpush: 'vertical_push',
  hpull: 'horizontal_pull', vpull: 'vertical_pull', carry: 'carry', antiext: 'core_anti_extension',
  antirot: 'core_anti_rotation', flex: 'core_flexion', iso: 'isolation', cond: 'conditioning', mob: 'mobility',
};
export const MUSCLE = {
  ch: 'chest', fd: 'front_delts', sd: 'side_delts', rd: 'rear_delts', lat: 'lats', ub: 'upper_back', tr: 'traps',
  bi: 'biceps', tri: 'triceps', fa: 'forearms', ab: 'abs', ob: 'obliques', lb: 'lower_back', gl: 'glutes',
  q: 'quads', hs: 'hamstrings', add: 'adductors', abd: 'abductors', ca: 'calves',
};
export const EQUIP = {
  bb: 'barbell', db: 'dumbbell', kb: 'kettlebell', cab: 'cable', mac: 'machine', smith: 'smith', bench: 'bench',
  bar: 'pull_up_bar', band: 'band', bw: 'bodyweight', cm: 'cardio_machine', oth: 'other',
};
export const TRACK = { wr: 'weight_reps', ro: 'reps_only', du: 'duration', dd: 'distance_duration', as: 'assisted' };
export const LEVEL = { b: 'beginner', i: 'intermediate', a: 'advanced' };
export const MECH = { c: 'compound', i: 'isolation' };
export const LAT = { b: 'bilateral', u: 'unilateral' };
export const CONTRA = {
  sh: 'shoulder', lb: 'lower_back', kn: 'knee', wr: 'wrist', hip: 'hip', neck: 'neck', preg: 'pregnancy',
  val: 'hypertension_valsalva',
};

export const ROWS = `
# ---------------------------------------------------------------- legacy (migration 079) ---------
barbell-bench-press||Barbell Bench Press - Medium Grip||hpush|ch|fd,tri|bb,bench|b|c|b|horizontal_press_chest|sh|Bench press;Flat bench press|
incline-barbell-bench-press||Barbell Incline Bench Press - Medium Grip||hpush|ch|fd,tri|bb,bench|b|c|b|incline_press_chest|sh|Incline bench press|
decline-barbell-bench-press||Decline Barbell Bench Press||hpush|ch|tri,fd|bb,bench|i|c|b|horizontal_press_chest|sh|Decline bench press|
dumbbell-bench-press||Dumbbell Bench Press||hpush|ch|fd,tri|db,bench|b|c|b|horizontal_press_chest|sh|DB bench press;Flat dumbbell press|
incline-dumbbell-press||Incline Dumbbell Press||hpush|ch|fd,tri|db,bench|b|c|b|incline_press_chest|sh|Incline DB press;Incline dumbbell bench press|
decline-dumbbell-press||Decline Dumbbell Bench Press||hpush|ch|tri,fd|db,bench|i|c|b|horizontal_press_chest|sh|Decline DB press|
dumbbell-fly||Dumbbell Flyes||iso|ch|fd|db,bench|b|i|b|chest_fly|sh|Dumbbell flye;Flat dumbbell fly|
incline-dumbbell-fly||Incline Dumbbell Flyes||iso|ch|fd|db,bench|b|i|b|chest_fly|sh|Incline flye|
cable-fly||Cable Crossover||iso|ch|fd|cab|b|i|b|chest_fly|sh|Cable crossover;Standing cable fly|
low-cable-fly||Low Cable Crossover||iso|ch|fd|cab|b|i|b|chest_fly|sh|Low-to-high cable fly|
high-cable-fly||||iso|ch|fd|cab|b|i|b|chest_fly|sh|High-to-low cable fly|
machine-chest-press||Machine Bench Press||hpush|ch|fd,tri|mac|b|c|b|horizontal_press_chest|-|Chest press machine;Seated chest press|
incline-machine-chest-press||Leverage Incline Chest Press||hpush|ch|fd,tri|mac|b|c|b|incline_press_chest|-|Incline chest press machine|
pec-deck-machine||Butterfly||iso|ch|fd|mac|b|i|b|chest_fly|sh|Pec deck;Butterfly machine|
smith-machine-bench-press||Smith Machine Bench Press||hpush|ch|fd,tri|smith,bench|b|c|b|horizontal_press_chest|sh|Smith bench press|
push-up||Pushups||hpush|ch|fd,tri,ab|bw|b|c|b|horizontal_press_chest|wr|Pushup;Press-up|
incline-push-up||Incline Push-Up||hpush|ch|fd,tri|bw|b|c|b|incline_press_chest|wr|Hands-elevated push-up;Incline press-up|
decline-push-up||Decline Push-Up||hpush|ch|fd,tri|bw|i|c|b|incline_press_chest|wr,sh|Feet-elevated push-up|
chest-dip||Dips - Chest Version||hpush|ch|tri,fd|oth|i|c|b|dip|sh|Dip;Parallel bar dip|
deadlift||Barbell Deadlift||hinge|gl,hs,lb|q,ub,tr,fa|bb|b|c|b|hinge_bilateral|lb,val|Barbell deadlift|
conventional-deadlift||||hinge|gl,hs,lb|q,ub,tr,fa|bb|b|c|b|hinge_bilateral|lb,val|-|nc
sumo-deadlift||Sumo Deadlift||hinge|gl,q,add|hs,lb,tr,fa|bb|i|c|b|hinge_bilateral|lb,hip,val|-|
romanian-deadlift||Romanian Deadlift||hinge|hs,gl|lb,fa|bb|b|c|b|hinge_bilateral|lb|RDL;Barbell RDL|
barbell-row||Bent Over Barbell Row||hpull|lat,ub|rd,bi,lb|bb|b|c|b|horizontal_pull|lb|Bent-over row;BB row|
bent-over-barbell-row||||hpull|lat,ub|rd,bi,lb|bb|b|c|b|horizontal_pull|lb|-|nc
pendlay-row||||hpull|ub,lat|rd,bi,lb|bb|i|c|b|horizontal_pull|lb|-|
t-bar-row||T-Bar Row with Handle||hpull|ub,lat|rd,bi,lb|bb|i|c|b|horizontal_pull|lb|Landmine row|
dumbbell-row||Bent Over Two-Dumbbell Row||hpull|lat,ub|rd,bi,lb|db|b|c|b|horizontal_pull|-|Double dumbbell row;Dumbbell bent row|
single-arm-dumbbell-row||One-Arm Dumbbell Row||hpull|lat,ub|rd,bi|db|b|c|u|horizontal_pull|-|One-arm dumbbell row;DB row|
chest-supported-dumbbell-row||Dumbbell Incline Row||hpull|ub,lat|rd,bi|db,bench|b|c|b|horizontal_pull|-|Incline dumbbell row;Chest-supported row|
seated-cable-row||Seated Cable Rows||hpull|lat,ub|rd,bi|cab|b|c|b|horizontal_pull|-|Cable row;Low row|
wide-grip-seated-cable-row||||hpull|ub,rd|lat,bi|cab|b|c|b|horizontal_pull|-|-|
lat-pulldown||Wide-Grip Lat Pulldown||vpull|lat|bi,ub,rd|cab|b|c|b|vertical_pull|-|Pulldown;Lat pull-down|
wide-grip-lat-pulldown||Wide-Grip Lat Pulldown||vpull|lat|ub,bi,rd|cab|b|c|b|vertical_pull|-|-|
close-grip-lat-pulldown||Close-Grip Front Lat Pulldown||vpull|lat|bi,ub|cab|b|c|b|vertical_pull|-|-|
straight-arm-pulldown||Straight-Arm Pulldown||iso|lat|tri,ub|cab|b|i|b|lat_isolation|-|Straight-arm lat pulldown|
pull-up||Pullups||vpull|lat|bi,ub,rd|bar|i|c|b|vertical_pull|sh|Pullup;Overhand pull-up|
chin-up||Chin-Up||vpull|lat,bi|ub|bar|i|c|b|vertical_pull|-|Chinup;Underhand pull-up|
neutral-grip-pull-up||V-Bar Pullup||vpull|lat|bi,ub|bar|i|c|b|vertical_pull|-|Hammer-grip pull-up|
machine-row||Leverage Iso Row||hpull|ub,lat|rd,bi|mac|b|c|b|horizontal_pull|-|Seated machine row;Chest-supported machine row|
machine-lat-pulldown||||vpull|lat|bi,ub|mac|b|c|b|vertical_pull|-|-|
inverted-row||Inverted Row||hpull|ub,lat|rd,bi|oth|b|c|b|horizontal_pull|-|Bodyweight row;Australian pull-up|
face-pull||Face Pull||iso|rd|ub,tr|cab|b|i|b|rear_delt|-|Cable face pull;Rope face pull|
back-extension||Hyperextensions (Back Extensions)||hinge|lb,gl|hs|oth|b|c|b|back_extension|-|Hyperextension;45-degree back extension|
rack-pull||Rack Pulls||hinge|gl,lb|hs,tr,ub,fa|bb|i|c|b|hinge_bilateral|lb,val|Block pull|
barbell-shrug||Barbell Shrug||iso|tr|fa|bb|b|i|b|shrug|-|-|
dumbbell-shrug||Dumbbell Shrug||iso|tr|fa|db|b|i|b|shrug|-|-|
barbell-back-squat||Barbell Full Squat||squat|q,gl|hs,add,lb,ab|bb|b|c|b|squat_bilateral|kn,lb,val|Back squat;Squat|
barbell-front-squat||Front Barbell Squat||squat|q,gl|ab,ub,add|bb|i|c|b|squat_bilateral|kn,wr,val|Front squat|
high-bar-back-squat||||squat|q,gl|hs,add,lb|bb|b|c|b|squat_bilateral|kn,lb,val|-|nc
low-bar-back-squat||||squat|gl,q|hs,lb,add|bb|i|c|b|squat_bilateral|kn,lb,val|-|nc
goblet-squat||Goblet Squat||squat|q,gl|add,ab|db|b|c|b|squat_bilateral|kn|Dumbbell goblet squat|
hack-squat||Hack Squat||squat|q|gl|mac|b|c|b|squat_bilateral|kn|Machine hack squat|
leg-press||Leg Press||squat|q,gl|hs,add|mac|b|c|b|squat_bilateral|kn|Machine leg press;45-degree leg press|
bulgarian-split-squat||Split Squat with Dumbbells||lunge|q,gl|hs,add|db,bench|b|c|u|lunge_unilateral|kn|Rear-foot-elevated split squat;BSS|
walking-lunge||Bodyweight Walking Lunge||lunge|q,gl|hs,add|db|b|c|u|lunge_unilateral|kn|Dumbbell walking lunge|
dumbbell-lunge||Dumbbell Lunges||lunge|q,gl|hs,add|db|b|c|u|lunge_unilateral|kn|Forward lunge|
barbell-lunge||Barbell Lunge||lunge|q,gl|hs,add|bb|i|c|u|lunge_unilateral|kn|-|
reverse-lunge||Dumbbell Rear Lunge||lunge|q,gl|hs,add|db|b|c|u|lunge_unilateral|kn|Dumbbell reverse lunge;Rear lunge|
step-up||Dumbbell Step Ups||lunge|q,gl|hs|db,bench|b|c|u|lunge_unilateral|kn|Box step-up;Dumbbell step-up|
leg-extension||Leg Extensions||iso|q|-|mac|b|i|b|knee_extension|kn|Quad extension|
leg-curl||Lying Leg Curls||iso|hs|ca|mac|b|i|b|knee_flexion|-|Hamstring curl;Machine leg curl|
seated-leg-curl||Seated Leg Curl||iso|hs|ca|mac|b|i|b|knee_flexion|-|-|
lying-leg-curl||Lying Leg Curls||iso|hs|ca|mac|b|i|b|knee_flexion|-|Prone leg curl|
stiff-leg-deadlift||Stiff-Legged Barbell Deadlift||hinge|hs|gl,lb|bb|i|c|b|hinge_bilateral|lb|Stiff-legged deadlift|
good-morning||Good Morning||hinge|hs,lb|gl|bb|i|c|b|hinge_bilateral|lb|-|
hip-thrust||Barbell Hip Thrust||hinge|gl|hs,q|bb,bench|b|c|b|hip_extension_glute|-|Glute thrust|
barbell-hip-thrust||Barbell Hip Thrust||hinge|gl|hs,q|bb,bench|b|c|b|hip_extension_glute|-|-|nc
glute-bridge||Butt Lift (Bridge)||hinge|gl|hs|bw|b|c|b|hip_extension_glute|-|Hip bridge;Floor bridge|
cable-pull-through||Pull Through||hinge|gl,hs|lb|cab|b|c|b|hinge_bilateral|-|Pull-through|
standing-calf-raise||Standing Calf Raises||iso|ca|-|mac|b|i|b|calf_raise|-|Machine calf raise|
seated-calf-raise||Seated Calf Raise||iso|ca|-|mac|b|i|b|calf_raise|-|-|
dumbbell-calf-raise||Standing Dumbbell Calf Raise||iso|ca|-|db|b|i|b|calf_raise|-|-|
smith-machine-calf-raise||Smith Machine Calf Raise||iso|ca|-|smith|b|i|b|calf_raise|-|-|
pistol-squat||||squat|q,gl|add,ab|bw|a|c|u|single_leg_squat|kn|Single-leg squat|
bodyweight-squat||Bodyweight Squat||squat|q,gl|add,hs|bw|b|c|b|squat_bilateral|kn|Air squat|
sissy-squat||Weighted Sissy Squat||iso|q|-|bw|a|i|b|knee_extension|kn|-|
hip-adduction-machine||Thigh Adductor||iso|add|-|mac|b|i|b|hip_adduction|-|Adductor machine;Inner thigh machine|
hip-abduction-machine||Thigh Abductor||iso|abd|gl|mac|b|i|b|hip_abduction|-|Abductor machine;Outer thigh machine|
nordic-hamstring-curl||Natural Glute Ham Raise||iso|hs|gl|bw|a|i|b|knee_flexion|kn|Nordic curl|
overhead-press||Standing Military Press||vpush|fd|sd,tri,ab|bb|b|c|b|vertical_press|sh|OHP;Military press;Strict press|
standing-barbell-overhead-press||||vpush|fd|sd,tri,ab|bb|b|c|b|vertical_press|sh|-|nc
seated-barbell-overhead-press||Seated Barbell Military Press||vpush|fd|sd,tri|bb,bench|b|c|b|vertical_press|sh|Seated military press|
dumbbell-shoulder-press||Dumbbell Shoulder Press||vpush|fd|sd,tri|db|b|c|b|vertical_press|sh|DB shoulder press;Dumbbell overhead press|
seated-dumbbell-shoulder-press||Seated Dumbbell Press||vpush|fd|sd,tri|db,bench|b|c|b|vertical_press|sh|-|
arnold-press||Arnold Dumbbell Press||vpush|fd|sd,tri|db|i|c|b|vertical_press|sh|-|
machine-shoulder-press||Machine Shoulder (Military) Press||vpush|fd|sd,tri|mac|b|c|b|vertical_press|sh|Shoulder press machine|
push-press||Push Press||vpush|fd|sd,tri,q,gl|bb|i|c|b|vertical_press|sh,lb|-|
dumbbell-lateral-raise||Side Lateral Raise||iso|sd|tr|db|b|i|b|lateral_raise|-|Lateral raise;Side raise|
cable-lateral-raise||Standing Low-Pulley Deltoid Raise||iso|sd|tr|cab|b|i|u|lateral_raise|-|-|
machine-lateral-raise||||iso|sd|tr|mac|b|i|b|lateral_raise|-|-|
dumbbell-front-raise||Front Dumbbell Raise||iso|fd|sd|db|b|i|b|front_raise|-|Front raise|
cable-front-raise||Front Cable Raise||iso|fd|sd|cab|b|i|b|front_raise|-|-|
dumbbell-rear-delt-fly||Reverse Flyes||iso|rd|ub,tr|db|b|i|b|rear_delt|-|Reverse fly;Bent-over rear delt raise|
reverse-pec-deck||Reverse Machine Flyes||iso|rd|ub|mac|b|i|b|rear_delt|-|Rear delt machine;Machine reverse fly|
upright-row||Upright Barbell Row||iso|sd,tr|fd,bi|bb|i|c|b|upright_row|sh|-|
cable-upright-row||Upright Cable Row||iso|sd,tr|fd,bi|cab|i|c|b|upright_row|sh|-|
landmine-press||||vpush|fd,ch|tri|bb|b|c|u|vertical_press|-|-|
pike-push-up||||vpush|fd|tri,sd|bw|i|c|b|vertical_press|sh,wr|-|
handstand-push-up||Handstand Push-Ups||vpush|fd|tri,sd,tr|bw|a|c|b|vertical_press|sh,wr,neck,val,preg|-|
barbell-curl||Barbell Curl||iso|bi|fa|bb|b|i|b|biceps_curl|-|-|
ez-bar-curl||EZ-Bar Curl||iso|bi|fa|bb|b|i|b|biceps_curl|-|-|
dumbbell-curl||Dumbbell Bicep Curl||iso|bi|fa|db|b|i|b|biceps_curl|-|Bicep curl;Biceps curl|
alternating-dumbbell-curl||Dumbbell Alternate Bicep Curl||iso|bi|fa|db|b|i|b|biceps_curl|-|-|
hammer-curl||Hammer Curls||iso|bi,fa|-|db|b|i|b|biceps_curl|-|Neutral-grip curl|
incline-dumbbell-curl||Incline Dumbbell Curl||iso|bi|fa|db,bench|b|i|b|biceps_curl|-|-|
concentration-curl||Concentration Curls||iso|bi|-|db,bench|b|i|u|biceps_curl|-|-|
preacher-curl||Preacher Curl||iso|bi|-|bb,bench|b|i|b|biceps_curl|-|-|
machine-preacher-curl||Machine Preacher Curls||iso|bi|-|mac|b|i|b|biceps_curl|-|-|
cable-curl||Standing Biceps Cable Curl||iso|bi|fa|cab|b|i|b|biceps_curl|-|-|
cable-rope-hammer-curl||Cable Hammer Curls - Rope Attachment||iso|bi,fa|-|cab|b|i|b|biceps_curl|-|Rope hammer curl|
spider-curl||Spider Curl||iso|bi|-|db,bench|i|i|b|biceps_curl|-|-|
chin-up-biceps-focus||||vpull|bi,lat|ub|bar|i|c|b|vertical_pull|-|-|nc
close-grip-bench-press||Close-Grip Barbell Bench Press||hpush|tri,ch|fd|bb,bench|b|c|b|triceps_press|sh,wr|CGBP|
triceps-pushdown||Triceps Pushdown||iso|tri|-|cab|b|i|b|triceps_extension|-|Tricep pushdown;Cable pushdown|
rope-triceps-pushdown||Triceps Pushdown - Rope Attachment||iso|tri|-|cab|b|i|b|triceps_extension|-|Rope pushdown|
overhead-cable-triceps-extension||Cable Rope Overhead Triceps Extension||iso|tri|-|cab|b|i|b|triceps_extension|-|Overhead rope extension|
overhead-dumbbell-triceps-extension||Standing Dumbbell Triceps Extension||iso|tri|-|db|b|i|b|triceps_extension|-|Dumbbell overhead extension|
skull-crusher||EZ-Bar Skullcrusher||iso|tri|-|bb,bench|i|i|b|triceps_extension|-|Lying triceps extension;Skullcrusher|
dumbbell-skull-crusher||Lying Dumbbell Tricep Extension||iso|tri|-|db,bench|b|i|b|triceps_extension|-|-|
triceps-kickback||Tricep Dumbbell Kickback||iso|tri|-|db|b|i|u|triceps_extension|-|Dumbbell kickback|
bench-dip||Bench Dips||hpush|tri|ch,fd|bench|b|c|b|triceps_extension|sh,wr|Chair dip|
triceps-dip||Dips - Triceps Version||hpush|tri|ch,fd|oth|i|c|b|dip|sh|-|
diamond-push-up||Push-Ups - Close Triceps Position||hpush|tri|ch,fd|bw|i|c|b|triceps_press|wr|Close-grip push-up|
jm-press||JM Press||hpush|tri|ch|bb,bench|a|c|b|triceps_press|sh|-|nc
barbell-wrist-curl||Seated Palm-Up Barbell Wrist Curl||iso|fa|-|bb|b|i|b|wrist_curl|wr|-|
dumbbell-wrist-curl||Seated Dumbbell Palms-Up Wrist Curl||iso|fa|-|db|b|i|b|wrist_curl|wr|-|
reverse-wrist-curl||Seated Palms-Down Barbell Wrist Curl||iso|fa|-|bb|b|i|b|wrist_curl|wr|-|
reverse-barbell-curl||Reverse Barbell Curl||iso|fa,bi|-|bb|b|i|b|biceps_curl|-|Reverse curl|
farmer-s-carry||Farmer's Walk||carry|fa,tr|ab,ob,ub,gl|db|b|c|b|loaded_carry|-|Farmer's walk;Farmers carry|
dead-hang||||iso|fa|lat|bar|b|i|b|grip_hold|sh|Bar hang|
plank||Plank||antiext|ab|ob,fd,gl|bw|b|i|b|core_anti_extension|-|Front plank;Forearm plank|
side-plank||Side Bridge||antirot|ob|ab,abd|bw|b|i|u|core_anti_rotation|-|Side bridge|
hanging-leg-raise||Hanging Leg Raise||flex|ab|ob,fa|bar|i|c|b|core_flexion|-|-|
hanging-knee-raise||||flex|ab|ob|bar|b|i|b|core_flexion|-|Hanging knee tuck|
captain-s-chair-leg-raise||Knee/Hip Raise On Parallel Bars||flex|ab|ob|mac|b|i|b|core_flexion|-|Captain's chair knee raise;Vertical knee raise|
crunch||Crunches||flex|ab|-|bw|b|i|b|core_flexion|preg|Ab crunch|
cable-crunch||Cable Crunch||flex|ab|ob|cab|b|i|b|core_flexion|-|Kneeling cable crunch|
bicycle-crunch||Air Bike||flex|ab,ob|-|bw|b|i|b|core_flexion|preg|Bicycle kick crunch|
sit-up||Sit-Up||flex|ab|-|bw|b|i|b|core_flexion|preg,lb|Situp|
russian-twist||Russian Twist||antirot|ob|ab|bw|b|i|b|core_rotation|lb,preg|-|
ab-wheel-rollout||Ab Roller||antiext|ab|lat,fd,ob|oth|i|c|b|core_anti_extension|lb,sh|Ab wheel;Ab roller|
mountain-climber||Mountain Climbers||cond|ab|q,fd|bw|b|c|b|conditioning_bodyweight|wr|Climbers|
dead-bug||Dead Bug||antiext|ab|ob|bw|b|i|b|core_anti_extension|-|-|
hollow-body-hold||||antiext|ab|-|bw|i|i|b|core_anti_extension|lb,preg|Hollow hold|
leg-raise||||flex|ab|-|bw|b|i|b|core_flexion|lb,preg|Lying leg raise|
decline-sit-up||||flex|ab|-|bench|i|i|b|core_flexion|lb,preg|-|
machine-ab-crunch||Ab Crunch Machine||flex|ab|-|mac|b|i|b|core_flexion|-|Ab crunch machine|
pallof-press||Pallof Press||antirot|ob,ab|-|cab|b|i|b|core_anti_rotation|-|Cable Pallof press|
wood-chop||Standing Cable Wood Chop||antirot|ob|ab,fd|cab|b|c|b|core_anti_rotation|lb|Cable woodchop|
power-clean||Power Clean||hinge|gl,hs,tr|q,ub,fd,ca|bb|a|c|b|olympic_lift|lb,wr,val|-|
hang-clean||Hang Clean||hinge|gl,hs,tr|q,ub,fd|bb|a|c|b|olympic_lift|lb,wr|-|
clean-and-jerk||Clean and Jerk||hinge|gl,q,fd|hs,tr,tri,ub|bb|a|c|b|olympic_lift|lb,wr,sh,val|-|
snatch||Snatch||hinge|gl,hs,q|tr,fd,ub|bb|a|c|b|olympic_lift|lb,wr,sh,val|-|
clean-and-press||Clean and Press||hinge|gl,fd|hs,q,tr,tri|bb|i|c|b|olympic_lift|lb,sh|-|
thruster||||squat|q,fd|gl,tri,sd|bb|i|c|b|thruster|kn,sh|-|
dumbbell-thruster||||squat|q,fd|gl,tri,sd|db|b|c|b|thruster|kn,sh|-|
kettlebell-swing||||hinge|gl,hs|lb,ab,fd|kb|b|c|b|hinge_bilateral|lb|Russian kettlebell swing;Two-hand swing|
kettlebell-goblet-squat||Goblet Squat||squat|q,gl|add,ab|kb|b|c|b|squat_bilateral|kn|-|
kettlebell-clean||One-Arm Kettlebell Clean||hinge|gl,hs|fd,fa,tr|kb|i|c|u|kettlebell_ballistic|lb,wr|-|
kettlebell-snatch||One-Arm Kettlebell Snatch||hinge|gl,hs,fd|tr,sd,fa|kb|a|c|u|kettlebell_ballistic|lb,sh|-|
turkish-get-up||Kettlebell Turkish Get-Up (Squat style)||antirot|ab,fd|ob,gl,tri|kb|i|c|u|turkish_get_up|sh,wr|TGU|
burpee||Burpees||cond|q,ch|gl,tri,fd,ab|bw|b|c|b|conditioning_bodyweight|kn,wr,preg|-|
box-jump||Front Box Jump||cond|q,gl|ca,hs|oth|i|c|b|plyometric|kn,preg|-|
wall-ball||||cond|q,gl|fd,tri|oth|b|c|b|conditioning_bodyweight|kn|Wall ball shot|
battle-ropes||Battling Ropes||cond|fd|ab,fa,ub|oth|b|c|b|conditioning_equipment|-|Battle rope waves|
sled-push||Sled Push||cond|q,gl|ca,fd|oth|b|c|b|sled|kn|-|
sled-pull||Backward Drag||cond|q,gl|ub,hs|oth|b|c|b|sled|kn|-|
medicine-ball-slam||Overhead Slam||cond|ab,lat|fd,tri|oth|b|c|b|conditioning_equipment|lb|Ball slam|
muscle-up||Muscle Up||vpull|lat,ch|tri,bi|bar|a|c|b|muscle_up|sh,wr|-|
band-pull-apart||Band Pull Apart||iso|rd|ub,tr|band|b|i|b|rear_delt|-|-|
band-bicep-curl||||iso|bi|fa|band|b|i|b|biceps_curl|-|Resistance band curl|
band-lateral-raise||Lateral Raise - With Bands||iso|sd|tr|band|b|i|b|lateral_raise|-|-|
band-face-pull||||iso|rd|ub,tr|band|b|i|b|rear_delt|-|-|
band-squat||Squats - With Bands||squat|q,gl|add|band|b|c|b|squat_bilateral|kn|-|
treadmill-run||Running, Treadmill||cond|q,ca|gl,hs|cm|b|c|b|cardio|kn|Treadmill;Treadmill jog|
rowing-machine||Rowing, Stationary||cond|lat,q|ub,gl,hs,bi|cm|b|c|b|cardio|lb|Row machine;Rowing ergometer|
stationary-bike||Bicycling, Stationary||cond|q|hs,gl,ca|cm|b|c|b|cardio|-|Exercise bike;Spin bike|
elliptical||Elliptical Trainer||cond|q,gl|hs,ca|cm|b|c|b|cardio|-|Cross trainer|
stair-climber||Stairmaster||cond|q,gl|ca,hs|cm|b|c|b|cardio|kn|Stair stepper|
assault-bike||Fan Bike||cond|q|fd,hs,gl|cm|b|c|b|cardio|-|Air bike;Fan bike|
jump-rope||Rope Jumping||cond|ca|q,fd|oth|b|c|b|conditioning_equipment|kn|Skipping rope|
# ---------------------------------------------------------------- new, required by spec §4.1 ------
dumbbell-romanian-deadlift|Dumbbell Romanian Deadlift|Stiff-Legged Dumbbell Deadlift|wr|hinge|hs,gl|lb,fa|db|b|c|b|hinge_bilateral|lb|DB RDL;Dumbbell RDL|
dumbbell-floor-press|Dumbbell Floor Press|Dumbbell Floor Press|wr|hpush|ch,tri|fd|db|b|c|b|horizontal_press_chest|sh|-|
knee-push-up|Knee Push-Up||ro|hpush|ch|tri,fd|bw|b|c|b|horizontal_press_chest|wr|Kneeling push-up;Modified push-up|
bodyweight-reverse-lunge|Bodyweight Reverse Lunge||ro|lunge|q,gl|hs,add|bw|b|c|u|lunge_unilateral|kn|Bodyweight rear lunge|
bird-dog|Bird Dog||ro|antiext|ab,lb|gl|bw|b|i|b|core_anti_extension|-|Quadruped arm and leg raise|
wall-sit|Wall Sit||du|squat|q|gl|bw|b|c|b|isometric_legs|kn|Wall squat hold|
assisted-pull-up|Assisted Pull-Up||as|vpull|lat|bi,ub|mac|b|c|b|vertical_pull|-|Assisted pull-up machine;Machine-assisted pull-up|
band-row|Band Row||ro|hpull|ub,lat|bi,rd|band|b|c|b|horizontal_pull|-|Resistance band row|
band-lat-pulldown|Band Lat Pulldown||ro|vpull|lat|bi,ub|band|b|c|b|vertical_pull|-|Resistance band pulldown|
dumbbell-pullover|Dumbbell Pullover|Straight-Arm Dumbbell Pullover|wr|vpull|lat,ch|tri|db,bench|b|i|b|vertical_pull|sh|-|
# ---------------------------------------------------------------- new (no fedb equivalent) -------
barbell-reverse-lunge|Barbell Reverse Lunge||wr|lunge|q,gl|hs,add,lb|bb|i|c|u|lunge_unilateral|kn|-|
stability-dome-crunch|Stability Dome Crunch||ro|flex|ab|ob|oth|i|i|b|core_flexion|preg|Half-ball crunch|nc
band-lateral-walk|Band Lateral Walk||ro|iso|abd|gl|band|b|i|b|hip_abduction|-|Mini-band side step|
cat-cow|Cat-Cow||ro|mob|lb|ab|bw|b|-|b|-|-|Cat-camel|
ez-bar-spider-curl|EZ-Bar Spider Curl||wr|iso|bi|-|bb,bench|i|i|b|biceps_curl|-|-|
ez-bar-upright-row|EZ-Bar Upright Row||wr|iso|sd,tr|fd,bi|bb|i|c|b|upright_row|sh|-|
kneeling-cable-row|Kneeling Cable Row||wr|hpull|lat|bi,rd,ub|cab|b|c|b|horizontal_pull|-|-|
machine-chest-fly|Machine Chest Fly||wr|iso|ch|fd|mac|b|i|b|chest_fly|sh|Seated machine fly|nc
running|Running||dd|cond|q,ca|gl,hs|bw|b|c|b|cardio|kn|Outdoor run|
side-lying-lateral-raise|Side-Lying Lateral Raise||wr|iso|sd|tr|db|b|i|u|lateral_raise|-|-|
single-arm-triceps-pushdown|Single-Arm Triceps Pushdown||wr|iso|tri|-|cab|i|i|u|triceps_extension|-|One-arm pushdown|
single-leg-box-squat|Single-Leg Box Squat||ro|squat|q,gl|add,hs|bench|i|c|u|single_leg_squat|kn|-|
smith-machine-front-squat|Smith Machine Front Squat||wr|squat|q,gl|ab,ub|smith|b|c|b|squat_bilateral|kn,wr|-|
assisted-dip|Assisted Dip||as|hpush|tri,ch|fd|mac|b|c|b|dip|sh|Assisted dip machine|
weighted-dip|Weighted Dip||wr|hpush|ch,tri|fd|oth|a|c|b|dip|sh|-|
wide-grip-pull-up|Wide-Grip Pull-Up||ro|vpull|lat|ub,bi,rd|bar|i|c|b|vertical_pull|sh|-|
single-leg-romanian-deadlift|Single-Leg Romanian Deadlift||wr|hinge|hs,gl|lb,abd|db|i|c|u|hinge_unilateral|-|Single-leg RDL|
dumbbell-deadlift|Dumbbell Deadlift||wr|hinge|gl,hs|q,lb,fa|db|b|c|b|hinge_bilateral|lb|-|
kettlebell-deadlift|Kettlebell Deadlift||wr|hinge|gl,hs|q,lb,fa|kb|b|c|b|hinge_bilateral|lb|-|
dumbbell-front-squat|Dumbbell Front Squat||wr|squat|q,gl|ab,add|db|b|c|b|squat_bilateral|kn|-|
dumbbell-split-squat|Dumbbell Split Squat||wr|lunge|q,gl|hs,add|db|b|c|u|lunge_unilateral|kn|-|
side-lunge|Side Lunge||ro|lunge|q,add,gl|hs|bw|b|c|u|lateral_lunge|kn,hip|Lateral lunge|
cossack-squat|Cossack Squat||ro|lunge|q,add,gl|hs|bw|i|c|u|lateral_lunge|kn,hip|-|
bodyweight-calf-raise|Bodyweight Calf Raise||ro|iso|ca|-|bw|b|i|b|calf_raise|-|-|
single-leg-calf-raise|Single-Leg Calf Raise||ro|iso|ca|-|bw|b|i|u|calf_raise|-|-|
single-leg-hip-thrust|Single-Leg Hip Thrust||ro|hinge|gl|hs|bench|i|c|u|hip_extension_glute|-|-|
dumbbell-hip-thrust|Dumbbell Hip Thrust||wr|hinge|gl|hs,q|db,bench|b|c|b|hip_extension_glute|-|-|
band-glute-bridge|Banded Glute Bridge||ro|hinge|gl|hs,abd|band|b|c|b|hip_extension_glute|-|Mini-band glute bridge|
clamshell|Clamshell||ro|iso|abd,gl|-|bw|b|i|u|hip_abduction|-|Clam|
fire-hydrant|Fire Hydrant||ro|iso|abd,gl|-|bw|b|i|u|hip_abduction|-|-|
side-lying-hip-abduction|Side-Lying Hip Abduction||ro|iso|abd|gl|bw|b|i|u|hip_abduction|-|Side-lying leg raise|
copenhagen-plank|Copenhagen Plank||du|antirot|add,ob|ab|bench|i|i|u|core_anti_rotation|-|Copenhagen adductor plank|
single-leg-press|Single-Leg Leg Press||wr|squat|q,gl|hs|mac|b|c|u|single_leg_squat|kn|-|
reverse-nordic-curl|Reverse Nordic Curl||ro|iso|q|-|bw|a|i|b|knee_extension|kn|-|nc
dumbbell-push-press|Dumbbell Push Press||wr|vpush|fd|sd,tri,q,gl|db|i|c|b|vertical_press|sh|-|
single-arm-kettlebell-press|Single-Arm Kettlebell Press||wr|vpush|fd|sd,tri,ob|kb|i|c|u|vertical_press|sh|One-arm kettlebell press|
band-triceps-pushdown|Band Triceps Pushdown||ro|iso|tri|-|band|b|i|b|triceps_extension|-|-|
v-up|V-Up||ro|flex|ab|-|bw|i|i|b|core_flexion|lb,preg|-|
toes-to-bar|Toes-to-Bar||ro|flex|ab|lat,fa|bar|a|c|b|core_flexion|sh|-|
bear-crawl|Bear Crawl||du|cond|fd,q|ab|bw|b|c|b|conditioning_bodyweight|wr|-|
high-plank|High Plank||du|antiext|ab|fd,ch|bw|b|i|b|core_anti_extension|wr|Straight-arm plank|
suitcase-carry|Suitcase Carry||wr|carry|ob,fa|tr,ab|db|b|c|u|loaded_carry|-|Single-arm farmer's carry|
band-romanian-deadlift|Band Romanian Deadlift||ro|hinge|hs,gl|lb|band|b|c|b|hinge_bilateral|-|Banded RDL|
band-chest-press|Band Chest Press||ro|hpush|ch|fd,tri|band|b|c|b|horizontal_press_chest|-|-|
band-pallof-press|Band Pallof Press||ro|antirot|ob,ab|-|band|b|i|b|core_anti_rotation|-|-|
high-knees|High Knees||du|cond|q|ca,ab|bw|b|c|b|conditioning_bodyweight|kn,preg|-|
walking|Walking||dd|cond|q,gl|ca,hs|bw|b|c|b|cardio|-|Walk;Outdoor walk|
ski-erg|Ski Ergometer||dd|cond|lat,tri|ab,ub|cm|b|c|b|cardio|-|Ski erg|
pigeon-stretch|Pigeon Stretch||du|mob|gl|hs|bw|b|-|u|-|kn,hip|Pigeon pose|
downward-dog|Downward Dog||du|mob|hs,ca|fd,ub|bw|b|-|b|-|wr,val|Downward-facing dog|
cobra-stretch|Cobra Stretch||du|mob|ab|lb|bw|b|-|b|-|lb,preg|Cobra pose|
standing-quad-stretch|Standing Quad Stretch||du|mob|q|-|bw|b|-|u|-|kn|-|
90-90-hip-stretch|90/90 Hip Stretch||du|mob|gl|add|bw|b|-|b|-|hip|90-90 hold|
doorway-chest-stretch|Doorway Chest Stretch||du|mob|ch|fd|bw|b|-|b|-|sh|-|
archer-push-up|Archer Push-Up||ro|hpush|ch|tri,fd|bw|a|c|u|horizontal_press_chest|wr,sh|-|
negative-pull-up|Negative Pull-Up||ro|vpull|lat|bi,ub|bar|b|c|b|vertical_pull|sh|Eccentric pull-up|
flexed-arm-hang|Flexed-Arm Hang||du|vpull|lat,bi|fa,ub|bar|b|i|b|vertical_pull|-|Chin-up hold|
renegade-row|Renegade Row|Alternating Renegade Row|wr|hpull|lat,ub|ab,ob,rd,bi|db|i|c|u|horizontal_pull|wr|-|
hip-thrust-machine|Hip Thrust Machine||wr|hinge|gl|hs|mac|b|c|b|hip_extension_glute|-|Glute drive machine|
heel-elevated-squat|Heel-Elevated Squat||ro|squat|q|gl,add|bw|b|c|b|squat_bilateral|kn|Cyclist squat|
cable-triceps-kickback|Cable Triceps Kickback||wr|iso|tri|-|cab|b|i|u|triceps_extension|-|-|
dumbbell-overhead-carry|Dumbbell Overhead Carry||wr|carry|fd,tr|ab,ob,tri|db|i|c|b|loaded_carry|sh|-|nc
# ---------------------------------------------------------------- fedb picks (taxonomy given) ----
wide-grip-bench-press|Wide-Grip Bench Press|Wide-Grip Barbell Bench Press||hpush|ch|fd,tri|bb,bench|i|c|b|horizontal_press_chest|sh|-|
barbell-floor-press|Barbell Floor Press|Floor Press||hpush|ch,tri|fd|bb|i|c|b|horizontal_press_chest|sh|-|
single-arm-dumbbell-bench-press|Single-Arm Dumbbell Bench Press|One Arm Dumbbell Bench Press||hpush|ch|fd,tri,ob|db,bench|i|c|u|horizontal_press_chest|sh|-|
close-grip-dumbbell-bench-press|Close-Grip Dumbbell Bench Press|Close-Grip Dumbbell Press||hpush|tri,ch|fd|db,bench|b|c|b|triceps_press|sh|Dumbbell squeeze press|
cable-chest-press|Cable Chest Press|Cable Chest Press||hpush|ch|fd,tri|cab|b|c|b|horizontal_press_chest|-|-|
decline-dumbbell-fly|Decline Dumbbell Fly|Decline Dumbbell Flyes||iso|ch|fd|db,bench|i|i|b|chest_fly|sh|-|
svend-press|Svend Press|Svend Press||iso|ch|fd|oth|b|i|b|chest_fly|-|Plate squeeze press|nc
smith-machine-incline-bench-press|Smith Machine Incline Bench Press|Smith Machine Incline Bench Press||hpush|ch|fd,tri|smith,bench|b|c|b|incline_press_chest|sh|-|
smith-machine-decline-bench-press|Smith Machine Decline Bench Press|Smith Machine Decline Press||hpush|ch|tri,fd|smith,bench|i|c|b|horizontal_press_chest|sh|-|nc
wide-grip-push-up|Wide Push-Up|Push-Up Wide|ro|hpush|ch|fd,tri|bw|b|c|b|horizontal_press_chest|wr,sh|Wide-grip push-up|
plyo-push-up|Plyo Push-Up|Plyo Push-up|ro|hpush|ch|tri,fd|bw|i|c|b|horizontal_press_chest|wr,sh|Clap push-up|
incline-cable-fly|Incline Cable Fly|Incline Cable Flye||iso|ch|fd|cab,bench|b|i|b|chest_fly|sh|-|
ring-dip|Ring Dip|Ring Dips|ro|hpush|ch,tri|fd|oth|a|c|b|dip|sh|-|nc
seated-dip-machine|Seated Dip Machine|Dip Machine||hpush|tri|ch,fd|mac|b|c|b|dip|sh|-|
trap-bar-deadlift|Trap Bar Deadlift|Trap Bar Deadlift||hinge|gl,q,hs|lb,tr,fa|bb|b|c|b|hinge_bilateral|lb,val|Hex bar deadlift|
deficit-deadlift|Deficit Deadlift|Deficit Deadlift||hinge|gl,hs,lb|q,tr,fa|bb|a|c|b|hinge_bilateral|lb,val|-|
reverse-grip-barbell-row|Reverse-Grip Barbell Row|Reverse Grip Bent-Over Rows||hpull|lat,ub|bi,rd,lb|bb|i|c|b|horizontal_pull|lb|Underhand barbell row|
barbell-rear-delt-row|Barbell Rear Delt Row|Barbell Rear Delt Row||hpull|rd,ub|tr,bi|bb|i|c|b|rear_delt|lb|-|nc
smith-machine-row|Smith Machine Bent-Over Row|Smith Machine Bent Over Row||hpull|lat,ub|rd,bi,lb|smith|b|c|b|horizontal_pull|lb|-|
single-arm-cable-row|Single-Arm Seated Cable Row|Seated One-arm Cable Pulley Rows||hpull|lat,ub|rd,bi,ob|cab|b|c|u|horizontal_pull|-|One-arm cable row|
single-arm-lat-pulldown|Single-Arm Lat Pulldown|One Arm Lat Pulldown||vpull|lat|bi,ub|cab|b|c|u|vertical_pull|-|-|
reverse-grip-lat-pulldown|Reverse-Grip Lat Pulldown|Underhand Cable Pulldowns||vpull|lat,bi|ub,rd|cab|b|c|b|vertical_pull|-|Underhand pulldown;Supinated pulldown|
v-bar-lat-pulldown|V-Bar Lat Pulldown|V-Bar Pulldown||vpull|lat|bi,ub|cab|b|c|b|vertical_pull|-|Neutral-grip pulldown|
weighted-pull-up|Weighted Pull-Up|Weighted Pull Ups|wr|vpull|lat|bi,ub,rd|bar|a|c|b|vertical_pull|sh|-|
band-assisted-pull-up|Band-Assisted Pull-Up|Band Assisted Pull-Up|ro|vpull|lat|bi,ub|bar,band|b|c|b|vertical_pull|-|-|
scapular-pull-up|Scapular Pull-Up|Scapular Pull-Up|ro|vpull|lat,tr|ub|bar|b|i|b|-|-|Scap pull-up|
suspension-row|Suspension Row|Suspended Row|ro|hpull|ub,lat|bi,rd|oth|b|c|b|horizontal_pull|-|Ring row;Strap row|
barbell-pullover|Barbell Pullover|Bent-Arm Barbell Pullover||vpull|lat,ch|tri|bb,bench|i|i|b|vertical_pull|sh|-|
superman|Superman|Superman|ro|hinge|lb|gl,hs|bw|b|i|b|back_extension|-|-|
glute-ham-raise|Glute-Ham Raise|Glute Ham Raise|ro|iso|hs|gl,ca|mac|i|c|b|knee_flexion|kn|GHR|
kettlebell-single-leg-deadlift|Kettlebell Single-Leg Deadlift|Kettlebell One-Legged Deadlift||hinge|hs,gl|lb,abd|kb|i|c|u|hinge_unilateral|-|-|
smith-machine-romanian-deadlift|Smith Machine Romanian Deadlift|Smith Machine Stiff-Legged Deadlift||hinge|hs,gl|lb|smith|b|c|b|hinge_bilateral|lb|-|
box-squat|Box Squat|Box Squat||squat|q,gl|hs,add,lb|bb|i|c|b|squat_bilateral|kn,lb,val|-|
zercher-squat|Zercher Squat|Zercher Squats||squat|q,gl|ab,ub,add|bb|a|c|b|squat_bilateral|kn,lb,val|-|nc
overhead-squat|Overhead Squat|Overhead Squat||squat|q,gl|fd,ab,ub|bb|a|c|b|squat_bilateral|kn,sh,wr|-|
smith-machine-squat|Smith Machine Squat|Smith Machine Squat||squat|q,gl|hs,add|smith|b|c|b|squat_bilateral|kn|-|
dumbbell-squat|Dumbbell Squat|Dumbbell Squat||squat|q,gl|hs,add|db|b|c|b|squat_bilateral|kn|-|
dumbbell-sumo-squat|Dumbbell Sumo Squat|Plie Dumbbell Squat||squat|q,gl,add|hs|db|b|c|b|squat_bilateral|kn,hip|Plie squat|
jump-squat|Jump Squat|Freehand Jump Squat|ro|cond|q,gl|ca,hs|bw|b|c|b|plyometric|kn,preg|Squat jump|
split-squat|Split Squat|Split Squats|ro|lunge|q,gl|hs,add|bw|b|c|u|lunge_unilateral|kn|Static lunge|
smith-machine-split-squat|Smith Machine Split Squat|Smith Single-Leg Split Squat||lunge|q,gl|hs,add|smith,bench|i|c|u|lunge_unilateral|kn|-|
barbell-step-up|Barbell Step-Up|Barbell Step Ups||lunge|q,gl|hs|bb,bench|i|c|u|lunge_unilateral|kn|-|
standing-leg-curl|Standing Leg Curl|Standing Leg Curl||iso|hs|ca|mac|b|i|u|knee_flexion|-|-|
stability-ball-leg-curl|Stability Ball Leg Curl|Ball Leg Curl|ro|iso|hs|gl,ca|oth|i|i|b|knee_flexion|-|Swiss ball hamstring curl|
band-leg-curl|Band Leg Curl|Seated Band Hamstring Curl|ro|iso|hs|ca|band|b|i|b|knee_flexion|-|-|
leg-press-calf-raise|Leg Press Calf Raise|Calf Press On The Leg Press Machine||iso|ca|-|mac|b|i|b|calf_raise|-|Calf press|
donkey-calf-raise|Donkey Calf Raise|Donkey Calf Raises||iso|ca|-|mac|i|i|b|calf_raise|-|-|nc
barbell-calf-raise|Barbell Calf Raise|Standing Barbell Calf Raise||iso|ca|-|bb|b|i|b|calf_raise|-|-|
barbell-glute-bridge|Barbell Glute Bridge|Barbell Glute Bridge||hinge|gl|hs|bb|b|c|b|hip_extension_glute|-|-|
single-leg-glute-bridge|Single-Leg Glute Bridge|Single Leg Glute Bridge|ro|hinge|gl|hs|bw|b|c|u|hip_extension_glute|-|-|
glute-kickback|Glute Kickback|Glute Kickback|ro|iso|gl|hs|bw|b|i|u|hip_extension_glute|-|Donkey kick|
cable-glute-kickback|Cable Glute Kickback|One-Legged Cable Kickback||iso|gl|hs|cab|b|i|u|hip_extension_glute|-|-|
cable-hip-adduction|Cable Hip Adduction|Cable Hip Adduction||iso|add|-|cab|b|i|u|hip_adduction|-|-|
monster-walk|Monster Walk|Monster Walk|ro|iso|abd|gl|band|b|i|b|hip_abduction|-|-|
single-arm-dumbbell-shoulder-press|Single-Arm Dumbbell Shoulder Press|Dumbbell One-Arm Shoulder Press||vpush|fd|sd,tri,ob|db|b|c|u|vertical_press|sh|-|
smith-machine-shoulder-press|Smith Machine Shoulder Press|Smith Machine Overhead Shoulder Press||vpush|fd|sd,tri|smith,bench|b|c|b|vertical_press|sh|-|
band-overhead-press|Band Overhead Press|Shoulder Press - With Bands|ro|vpush|fd|sd,tri|band|b|c|b|vertical_press|sh|-|
double-kettlebell-overhead-press|Double Kettlebell Overhead Press|Two-Arm Kettlebell Military Press||vpush|fd|sd,tri|kb|i|c|b|vertical_press|sh|-|
seated-dumbbell-lateral-raise|Seated Dumbbell Lateral Raise|Seated Side Lateral Raise||iso|sd|tr|db,bench|b|i|b|lateral_raise|-|-|
dumbbell-upright-row|Dumbbell Upright Row|Standing Dumbbell Upright Row||iso|sd,tr|fd,bi|db|b|c|b|upright_row|sh|-|
cable-rear-delt-fly|Cable Rear Delt Fly|Cable Rear Delt Fly||iso|rd|ub,tr|cab|b|i|b|rear_delt|-|Cable reverse fly|
cable-external-rotation|Cable External Rotation|External Rotation with Cable||iso|rd|-|cab|b|i|u|rotator_cuff|-|-|
band-external-rotation|Band External Rotation|External Rotation with Band|ro|iso|rd|-|band|b|i|u|rotator_cuff|-|-|
kettlebell-halo|Kettlebell Halo|Kettlebell Halo||iso|fd|sd,tr,ab|kb|b|i|b|-|sh|-|
drag-curl|Drag Curl|Drag Curl||iso|bi|fa|bb|i|i|b|biceps_curl|-|-|
zottman-curl|Zottman Curl|Zottman Curl||iso|bi,fa|-|db|i|i|b|biceps_curl|-|-|
cross-body-hammer-curl|Cross-Body Hammer Curl|Cross Body Hammer Curl||iso|bi,fa|-|db|b|i|b|biceps_curl|-|-|
incline-hammer-curl|Incline Hammer Curl|Incline Hammer Curls||iso|bi,fa|-|db,bench|b|i|b|biceps_curl|-|-|
dumbbell-preacher-curl|Dumbbell Preacher Curl|Two-Arm Dumbbell Preacher Curl||iso|bi|-|db,bench|b|i|b|biceps_curl|-|-|
seated-dumbbell-curl|Seated Dumbbell Curl|Seated Dumbbell Curl||iso|bi|fa|db,bench|b|i|b|biceps_curl|-|-|
dumbbell-reverse-curl|Dumbbell Reverse Curl|Standing Dumbbell Reverse Curl||iso|fa,bi|-|db|b|i|b|biceps_curl|-|-|
machine-biceps-curl|Machine Biceps Curl|Machine Bicep Curl||iso|bi|-|mac|b|i|b|biceps_curl|-|-|
cable-preacher-curl|Cable Preacher Curl|Cable Preacher Curl||iso|bi|-|cab,bench|b|i|b|biceps_curl|-|-|
single-arm-cable-curl|Single-Arm Cable Curl|Standing One-Arm Cable Curl||iso|bi|fa|cab|b|i|u|biceps_curl|-|-|
close-grip-ez-bar-curl|Close-Grip EZ-Bar Curl|Close-Grip EZ Bar Curl||iso|bi|fa|bb|b|i|b|biceps_curl|-|-|
machine-triceps-extension|Machine Triceps Extension|Machine Triceps Extension||iso|tri|-|mac|b|i|b|triceps_extension|-|-|
v-bar-triceps-pushdown|V-Bar Triceps Pushdown|Triceps Pushdown - V-Bar Attachment||iso|tri|-|cab|b|i|b|triceps_extension|-|-|
reverse-grip-triceps-pushdown|Reverse-Grip Triceps Pushdown|Reverse Grip Triceps Pushdown||iso|tri|-|cab|b|i|b|triceps_extension|-|Underhand pushdown|
seated-dumbbell-triceps-extension|Seated Dumbbell Triceps Extension|Seated Triceps Press||iso|tri|-|db,bench|b|i|b|triceps_extension|-|-|
band-overhead-triceps-extension|Band Overhead Triceps Extension|Speed Band Overhead Triceps|ro|iso|tri|-|band|b|i|b|triceps_extension|-|-|
wrist-roller|Wrist Roller|Wrist Roller||iso|fa|-|oth|b|i|b|wrist_curl|wr|-|
reverse-crunch|Reverse Crunch|Reverse Crunch|ro|flex|ab|ob|bw|b|i|b|core_flexion|preg|-|
flutter-kicks|Flutter Kicks|Flutter Kicks|ro|flex|ab|-|bw|b|i|b|core_flexion|lb,preg|-|
scissor-kick|Scissor Kick|Scissor Kick|ro|flex|ab|-|bw|b|i|b|core_flexion|lb,preg|-|
oblique-crunch|Oblique Crunch|Oblique Crunches - On The Floor|ro|flex|ob|ab|bw|b|i|u|core_flexion|preg|-|
cross-body-crunch|Cross-Body Crunch|Cross-Body Crunch|ro|flex|ob|ab|bw|b|i|b|core_flexion|preg|-|
decline-crunch|Decline Crunch|Decline Crunch|ro|flex|ab|-|bench|i|i|b|core_flexion|preg|-|
jackknife-sit-up|Jackknife Sit-Up|Jackknife Sit-Up|ro|flex|ab|-|bw|i|i|b|core_flexion|lb,preg|-|
dumbbell-side-bend|Dumbbell Side Bend|Dumbbell Side Bend||antirot|ob|ab|db|b|i|u|core_lateral_flexion|lb|-|
heel-touch|Heel Touch|Alternate Heel Touchers|ro|flex|ob|ab|bw|b|i|b|core_flexion|preg|Heel taps|
bench-leg-pull-in|Bench Leg Pull-In|Flat Bench Leg Pull-In|ro|flex|ab|-|bench|b|i|b|core_flexion|lb,preg|-|
barbell-ab-rollout|Barbell Ab Rollout|Barbell Ab Rollout - On Knees|ro|antiext|ab|lat,fd|bb|i|c|b|core_anti_extension|lb,sh|-|nc
stability-ball-knee-tuck|Stability Ball Knee Tuck|Exercise Ball Pull-In|ro|antiext|ab|fd|oth|i|i|b|core_anti_extension|wr|-|
single-arm-kettlebell-row|Single-Arm Kettlebell Row|One-Arm Kettlebell Row||hpull|lat,ub|rd,bi|kb|b|c|u|horizontal_pull|-|-|
double-kettlebell-row|Double Kettlebell Row|Two-Arm Kettlebell Row||hpull|lat,ub|rd,bi,lb|kb|i|c|b|horizontal_pull|lb|-|
single-arm-kettlebell-swing|Single-Arm Kettlebell Swing|One-Arm Kettlebell Swings||hinge|gl,hs|lb,ob,fd|kb|i|c|u|hinge_bilateral|lb|-|
kettlebell-sumo-high-pull|Kettlebell Sumo High Pull|Kettlebell Sumo High Pull||hinge|tr,gl|sd,hs,q|kb|i|c|b|kettlebell_ballistic|sh|-|nc
kettlebell-windmill|Kettlebell Windmill|Kettlebell Windmill||antirot|ob|fd,hs,gl|kb|i|c|u|-|lb,sh|-|
kettlebell-thruster|Kettlebell Thruster|Kettlebell Thruster||squat|q,fd|gl,tri|kb|i|c|b|thruster|kn,sh|-|
band-good-morning|Band Good Morning|Band Good Morning|ro|hinge|hs,lb|gl|band|b|c|b|hinge_bilateral|lb|-|
band-pull-through|Band Pull-Through|Band Good Morning (Pull Through)|ro|hinge|gl,hs|lb|band|b|c|b|hinge_bilateral|-|-|
jumping-jacks|Jumping Jacks|Jumping Jacks|du|cond|q,ca|gl,sd|bw|b|c|b|conditioning_bodyweight|kn,preg|-|
treadmill-walk|Treadmill Walk|Walking, Treadmill|dd|cond|q,gl|ca,hs|cm|b|c|b|cardio|-|Incline walk|
cycling|Cycling|Bicycling|dd|cond|q|hs,gl,ca|oth|b|c|b|cardio|-|Outdoor cycling;Bike ride|
recumbent-bike|Recumbent Bike|Recumbent Bike|dd|cond|q|hs,gl|cm|b|c|b|cardio|-|-|
jump-lunge|Jump Lunge|Split Jump|ro|cond|q,gl|hs,ca|bw|i|c|b|plyometric|kn,preg|Split jump|
shadow-boxing|Shadow Boxing|Shadow Boxing|du|cond|fd|ab,ob|bw|b|c|b|conditioning_bodyweight|-|-|nc
inchworm|Inchworm|Inchworm|ro|mob|hs|fd,ab|bw|b|-|b|-|wr|-|
childs-pose|Child's Pose|Child's Pose|du|mob|lb|lat,gl|bw|b|-|b|-|kn|-|
worlds-greatest-stretch|World's Greatest Stretch|World's Greatest Stretch|ro|mob|gl|hs,add,q|bw|b|-|u|-|-|-|
kneeling-hip-flexor-stretch|Kneeling Hip Flexor Stretch|Kneeling Hip Flexor|du|mob|q|gl|bw|b|-|u|-|kn|-|
hamstring-stretch|Hamstring Stretch|Hamstring Stretch|du|mob|hs|ca|bw|b|-|b|-|-|-|
standing-calf-stretch|Standing Calf Stretch|Calf Stretch Hands Against Wall|du|mob|ca|-|bw|b|-|u|-|-|-|
cat-stretch|Cat Stretch|Cat Stretch|du|mob|lb|ab|bw|b|-|b|-|-|-|nc
arm-circles|Arm Circles|Arm Circles|du|mob|fd|sd,rd|bw|b|-|b|-|-|-|
`;

/**
 * free-exercise-db entries that are the same exercise as one of ours: never imported as their own
 * row; their name is kept as a search alias of ours (and their text used if ours has none).
 */
export const FEDB_DUPLICATES = {
  'Push-Ups With Feet Elevated': 'decline-push-up',
  'Parallel Bar Dip': 'chest-dip',
  'Alternate Hammer Curl': 'hammer-curl',
  'Alternate Incline Dumbbell Curl': 'incline-dumbbell-curl',
  'Jogging, Treadmill': 'treadmill-run',
  'Barbell Squat': 'barbell-back-squat',
  'Front Squat (Clean Grip)': 'barbell-front-squat',
  'Incline Push-Up Medium': 'incline-push-up',
  'Kettlebell Turkish Get-Up (Lunge style)': 'turkish-get-up',
  'Standing Dumbbell Press': 'dumbbell-shoulder-press',
  'Rope Crunch': 'cable-crunch',
  'Hyperextensions With No Hyperextension Bench': 'back-extension',
  'Pushups (Close and Wide Hand Positions)': 'push-up',
  'Barbell Shoulder Press': 'overhead-press',
  'Bodyweight Squat': 'bodyweight-squat',
  'Rowing, Stationary': 'rowing-machine',
};

/** Spec §4.1 template slugs (all must exist, be core; beginner templates need beginner level). */
export const TEMPLATE_SLUGS = {
  full_body_3x: { level: 'beginner', slugs: ['barbell-back-squat', 'barbell-bench-press', 'seated-cable-row', 'dumbbell-lateral-raise', 'plank', 'romanian-deadlift', 'overhead-press', 'lat-pulldown', 'walking-lunge', 'cable-crunch', 'leg-press', 'incline-dumbbell-press', 'dumbbell-row', 'leg-curl', 'triceps-pushdown', 'dumbbell-curl'] },
  upper_lower_4x: { level: 'intermediate', slugs: ['barbell-bench-press', 'barbell-row', 'overhead-press', 'lat-pulldown', 'ez-bar-curl', 'triceps-pushdown', 'barbell-back-squat', 'romanian-deadlift', 'leg-press', 'leg-curl', 'standing-calf-raise', 'hanging-knee-raise', 'incline-dumbbell-press', 'pull-up', 'dumbbell-shoulder-press', 'seated-cable-row', 'dumbbell-lateral-raise', 'face-pull', 'deadlift', 'bulgarian-split-squat', 'hip-thrust', 'leg-extension', 'seated-calf-raise', 'pallof-press'] },
  ppl_3x: { level: 'intermediate', slugs: ['barbell-bench-press', 'dumbbell-shoulder-press', 'cable-fly', 'dumbbell-lateral-raise', 'rope-triceps-pushdown', 'barbell-row', 'lat-pulldown', 'face-pull', 'dumbbell-curl', 'hammer-curl', 'barbell-back-squat', 'romanian-deadlift', 'leg-press', 'leg-curl', 'standing-calf-raise'] },
  ppl_6x: { level: 'advanced', slugs: ['incline-dumbbell-press', 'machine-shoulder-press', 'pec-deck-machine', 'cable-lateral-raise', 'overhead-cable-triceps-extension', 'pull-up', 'seated-cable-row', 'dumbbell-rear-delt-fly', 'incline-dumbbell-curl', 'cable-curl', 'leg-press', 'bulgarian-split-squat', 'hip-thrust', 'lying-leg-curl', 'seated-calf-raise'] },
  home_dumbbell_3x: { level: 'beginner', slugs: ['goblet-squat', 'dumbbell-bench-press', 'dumbbell-floor-press', 'single-arm-dumbbell-row', 'dumbbell-lateral-raise', 'dead-bug', 'dumbbell-romanian-deadlift', 'dumbbell-shoulder-press', 'dumbbell-row', 'reverse-lunge', 'dumbbell-curl', 'bulgarian-split-squat', 'push-up', 'glute-bridge', 'overhead-dumbbell-triceps-extension', 'plank'] },
  bodyweight_beginner_3x: { level: 'beginner', slugs: ['bodyweight-squat', 'incline-push-up', 'glute-bridge', 'dead-bug', 'plank', 'bodyweight-reverse-lunge', 'knee-push-up', 'bird-dog', 'wall-sit', 'side-plank'] },
  strength_5x5: { level: 'beginner', slugs: ['barbell-back-squat', 'barbell-bench-press', 'barbell-row', 'overhead-press', 'deadlift'] },
  express_30: { level: 'beginner', slugs: ['goblet-squat', 'dumbbell-bench-press', 'dumbbell-row', 'dumbbell-lateral-raise', 'plank', 'dumbbell-romanian-deadlift', 'dumbbell-shoulder-press', 'lat-pulldown', 'walking-lunge', 'dead-bug'] },
};

/** Spec §4.2 substitution groups (minimum membership). */
export const SPEC_GROUPS = {
  squat_bilateral: ['barbell-back-squat', 'barbell-front-squat', 'goblet-squat', 'kettlebell-goblet-squat', 'leg-press', 'hack-squat', 'bodyweight-squat', 'band-squat'],
  hinge_bilateral: ['romanian-deadlift', 'dumbbell-romanian-deadlift', 'stiff-leg-deadlift', 'deadlift', 'good-morning', 'cable-pull-through', 'kettlebell-swing'],
  lunge_unilateral: ['walking-lunge', 'reverse-lunge', 'bodyweight-reverse-lunge', 'bulgarian-split-squat', 'step-up', 'dumbbell-lunge', 'barbell-lunge'],
  horizontal_press_chest: ['barbell-bench-press', 'dumbbell-bench-press', 'dumbbell-floor-press', 'machine-chest-press', 'smith-machine-bench-press', 'push-up', 'knee-push-up'],
  incline_press_chest: ['incline-barbell-bench-press', 'incline-dumbbell-press', 'incline-machine-chest-press', 'incline-push-up', 'decline-push-up'],
  vertical_press: ['overhead-press', 'dumbbell-shoulder-press', 'seated-dumbbell-shoulder-press', 'machine-shoulder-press', 'arnold-press', 'landmine-press', 'pike-push-up'],
  horizontal_pull: ['barbell-row', 'dumbbell-row', 'single-arm-dumbbell-row', 'chest-supported-dumbbell-row', 'seated-cable-row', 'machine-row', 't-bar-row', 'inverted-row', 'band-row'],
  vertical_pull: ['pull-up', 'chin-up', 'neutral-grip-pull-up', 'assisted-pull-up', 'lat-pulldown', 'machine-lat-pulldown', 'band-lat-pulldown', 'dumbbell-pullover'],
  chest_fly: ['cable-fly', 'dumbbell-fly', 'pec-deck-machine', 'low-cable-fly', 'high-cable-fly'],
  lateral_raise: ['dumbbell-lateral-raise', 'cable-lateral-raise', 'machine-lateral-raise', 'band-lateral-raise'],
  rear_delt: ['face-pull', 'dumbbell-rear-delt-fly', 'reverse-pec-deck', 'band-face-pull', 'band-pull-apart'],
  biceps_curl: ['dumbbell-curl', 'barbell-curl', 'ez-bar-curl', 'hammer-curl', 'cable-curl', 'incline-dumbbell-curl', 'band-bicep-curl'],
  triceps_extension: ['triceps-pushdown', 'rope-triceps-pushdown', 'overhead-cable-triceps-extension', 'overhead-dumbbell-triceps-extension', 'skull-crusher', 'triceps-kickback', 'bench-dip'],
  knee_flexion: ['leg-curl', 'seated-leg-curl', 'lying-leg-curl', 'nordic-hamstring-curl', 'glute-bridge'],
  knee_extension: ['leg-extension', 'sissy-squat', 'goblet-squat'],
  hip_extension_glute: ['hip-thrust', 'barbell-hip-thrust', 'glute-bridge', 'cable-pull-through'],
  calf_raise: ['standing-calf-raise', 'seated-calf-raise', 'dumbbell-calf-raise', 'smith-machine-calf-raise'],
  core_anti_extension: ['plank', 'dead-bug', 'ab-wheel-rollout', 'hollow-body-hold', 'bird-dog'],
  core_flexion: ['cable-crunch', 'crunch', 'hanging-knee-raise', 'hanging-leg-raise', 'machine-ab-crunch', 'leg-raise'],
  core_anti_rotation: ['pallof-press', 'side-plank', 'wood-chop'],
  isometric_legs: ['wall-sit'],
};

/** Browse order for the most-used staples (sort_rank 10, 20, …). Other core rows follow. */
export const TOP_ORDER = [
  'barbell-back-squat', 'barbell-bench-press', 'deadlift', 'overhead-press', 'barbell-row', 'romanian-deadlift',
  'pull-up', 'lat-pulldown', 'seated-cable-row', 'dumbbell-bench-press', 'incline-dumbbell-press',
  'dumbbell-shoulder-press', 'dumbbell-row', 'single-arm-dumbbell-row', 'goblet-squat', 'leg-press',
  'bulgarian-split-squat', 'walking-lunge', 'hip-thrust', 'glute-bridge', 'leg-curl', 'leg-extension',
  'standing-calf-raise', 'dumbbell-lateral-raise', 'face-pull', 'dumbbell-curl', 'hammer-curl',
  'triceps-pushdown', 'push-up', 'chin-up', 'plank', 'dead-bug', 'cable-crunch', 'hanging-knee-raise',
  'dumbbell-romanian-deadlift', 'chest-dip', 'cable-fly', 'pec-deck-machine', 'machine-chest-press',
  'reverse-lunge', 'step-up', 'kettlebell-swing', 'farmer-s-carry', 'treadmill-run', 'rowing-machine',
  'stationary-bike', 'walking', 'running',
];

/**
 * RepDB coverage: our slug → RepDB slug where exact name matching cannot see the equivalence
 * (different naming / abbreviations). `null` blocks an automatic match judged wrong.
 */
export const REPDB_MANUAL = {
  'barbell-back-squat': 'squat',
  'overhead-press': 'ohp',
  'barbell-front-squat': 'front-squat',
  'dumbbell-curl': 'bicep-curl',
  'dumbbell-row': 'bent-over-db-row',
  'bent-over-barbell-row': 'barbell-row',
  'pec-deck-machine': 'pec-deck',
  'treadmill-run': 'treadmill-running',
  'assault-bike': 'air-bike',
  'mountain-climber': 'mountain-climbers',
  'burpee': 'burpees',
  'sit-up': 'sit-ups',
  'crunch': 'crunches',
  'farmer-s-carry': 'dumbbell-farmers-walk',
  'captain-s-chair-leg-raise': 'captains-chair-leg-raise',
  'dumbbell-rear-delt-fly': 'rear-delt-fly',
  'triceps-pushdown': 'tricep-pushdown',
  'overhead-cable-triceps-extension': 'cable-overhead-tricep-extension',
  'dumbbell-skull-crusher': 'db-skull-crusher',
  'triceps-kickback': 'tricep-kickback',
  'bench-dip': 'bench-dips',
  'diamond-push-up': 'diamond-push-ups',
  'incline-push-up': 'incline-push-ups',
  'knee-push-up': 'knee-push-ups',
  'chin-up': 'chin-ups',
  'neutral-grip-pull-up': 'neutral-grip-pull-ups',
  'assisted-pull-up': 'assisted-pull-ups',
  'muscle-up': 'muscle-ups',
  'machine-chest-press': 'chest-press-machine',
  'chest-supported-dumbbell-row': 'chest-supported-db-row',
  'dumbbell-bench-press': 'db-bench-press',
  'dumbbell-fly': 'db-fly',
  'decline-barbell-bench-press': 'decline-bench-press-barbell',
  'incline-barbell-bench-press': 'incline-bench-press',
  'barbell-shrug': 'shrug',
  'dumbbell-shrug': 'db-shrug',
  'dumbbell-lunge': 'db-lunge',
  'step-up': 'step-ups',
  'hip-adduction-machine': 'hip-adduction',
  'hip-abduction-machine': 'hip-abduction',
  'seated-dumbbell-shoulder-press': 'seated-db-press',
  'reverse-pec-deck': 'machine-reverse-fly',
  'pike-push-up': 'pike-push-ups',
  'handstand-push-up': 'handstand-push-ups',
  'incline-dumbbell-curl': 'incline-db-curl',
  'incline-dumbbell-press': 'incline-db-press',
  'cable-rope-hammer-curl': 'cable-hammer-curl',
  'reverse-barbell-curl': 'reverse-curl',
  'leg-raise': 'lying-leg-raise',
  'machine-ab-crunch': 'machine-seated-crunch',
  'pallof-press': 'cable-pallof-press',
  'kettlebell-swing': 'kettlebell-swing',
  'turkish-get-up': 'kettlebell-turkish-get-ups',
  'elliptical': 'elliptical-trainer',
  'band-squat': 'banded-squat',
  'machine-row': 'chest-supported-machine-row',
  'lying-leg-curl': 'leg-curl',
  'barbell-hip-thrust': 'hip-thrust',
  'decline-dumbbell-fly': 'decline-db-fly',
  'single-arm-kettlebell-row': 'one-arm-kettlebell-row',
  'reverse-grip-lat-pulldown': 'reverse-grip-lat-pulldown',
  'stability-dome-crunch': 'balance-dome-crunch',
  'band-lateral-walk': 'banded-lateral-walk',
  'barbell-floor-press': 'floor-press',
  'close-grip-dumbbell-bench-press': 'close-grip-db-bench-press',
  'wide-grip-push-up': 'wide-grip-push-ups',
  'trap-bar-deadlift': 'hex-bar-deadlift',
  'reverse-grip-barbell-row': 'reverse-grip-bent-over-row',
  'smith-machine-row': 'smith-machine-bent-over-row',
  'single-arm-cable-row': 'one-arm-seated-cable-row',
  'single-arm-lat-pulldown': 'one-arm-lat-pulldown',
  'band-assisted-pull-up': 'band-assisted-pull-ups',
  'scapular-pull-up': 'scapular-pull-ups',
  'suspension-row': 'trx-row',
  'smith-machine-romanian-deadlift': 'smith-machine-rdl',
  'dumbbell-sumo-squat': 'db-sumo-squat',
  'smith-machine-split-squat': 'smith-machine-split-squat',
  'barbell-step-up': null,
  'stability-ball-leg-curl': 'ball-leg-curl',
  'cable-glute-kickback': 'cable-kickback',
  'single-arm-dumbbell-shoulder-press': 'one-arm-dumbbell-shoulder-press',
  'band-overhead-press': 'banded-overhead-press',
  'double-kettlebell-overhead-press': 'double-kettlebell-overhead-press',
  'cable-rear-delt-fly': 'cable-reverse-fly',
  'band-external-rotation': 'band-shoulder-external-rotation',
  'dumbbell-preacher-curl': 'db-preacher-curl',
  'machine-biceps-curl': 'machine-bicep-curl',
  'v-bar-triceps-pushdown': 'v-bar-tricep-pushdown',
  'seated-dumbbell-triceps-extension': 'seated-dumbbell-tricep-extension',
  'reverse-crunch': 'reverse-crunches',
  'scissor-kick': 'scissor-kicks',
  'heel-touch': 'heel-touches',
  'barbell-ab-rollout': 'barbell-ab-rollout',
  'stability-ball-knee-tuck': 'stability-ball-knee-tuck',
  'single-arm-kettlebell-swing': 'one-arm-kettlebell-swing',
  'kettlebell-windmill': 'kettlebell-windmills',
  'band-good-morning': 'banded-good-morning',
  'band-pull-through': 'band-pull-through',
  'band-romanian-deadlift': 'banded-romanian-deadlift',
  'band-pallof-press': 'banded-pallof-press',
  'band-glute-bridge': 'banded-glute-bridge',
  'clamshell': 'clamshells',
  'jump-lunge': 'plyo-lunge',
  'cycling': 'cycling',
  'ski-erg': 'ski-erg',
  'childs-pose': 'childs-pose',
  'worlds-greatest-stretch': 'worlds-greatest-stretch',
  'kneeling-hip-flexor-stretch': 'kneeling-hip-flexor-stretch',
  'standing-calf-stretch': 'standing-calf-stretch',
  'downward-dog': 'downward-dog',
  'pigeon-stretch': 'pigeon-stretch',
  'cobra-stretch': 'cobra-stretch',
  '90-90-hip-stretch': '90-90-hold',
  'doorway-chest-stretch': 'doorway-chest-stretch',
  'single-arm-kettlebell-press': 'one-arm-kettlebell-shoulder-press',
  'archer-push-up': 'archer-push-ups',
  'negative-pull-up': 'negative-pull-ups',
  'hip-thrust-machine': 'plate-loaded-glute-drive',
  'cable-triceps-kickback': 'cable-tricep-kickback',
  'dumbbell-overhead-carry': 'db-overhead-carry',
  'single-leg-press': 'single-leg-press',
  'side-lying-hip-abduction': 'side-lying-hip-abduction',
  'high-plank': 'high-plank',
  'wide-grip-pull-up': 'wide-grip-pull-ups',
  'treadmill-walk': null,
  'walking': 'walking',
  'running': 'running',
  'cat-cow': 'cat-cow',
  'cat-stretch': 'cat-stretch',
  'kneeling-cable-row': 'kneeling-cable-row',
  'machine-chest-fly': 'machine-chest-fly',
  'single-arm-triceps-pushdown': 'single-arm-tricep-pushdown',
  'single-leg-box-squat': 'single-leg-box-squat',
  'smith-machine-front-squat': 'smith-machine-front-squat',
  'side-lying-lateral-raise': 'side-lying-lateral-raise',
  'ez-bar-spider-curl': 'ez-bar-spider-curl',
  'ez-bar-upright-row': 'ez-bar-upright-row',
  'barbell-reverse-lunge': 'barbell-reverse-lunge',
  'cross-body-hammer-curl': 'cross-body-hammer-curl',
  'assisted-dip': 'assisted-dips',
  'weighted-dip': 'weighted-dips',
  'seated-dip-machine': 'seated-dip-machine',
  'chest-dip': 'dips',
};

/**
 * The 8 plan templates (docs/WORKOUTS_SPEC.md §4.1) — data, versioned. Exercises are
 * referenced by slug (every slug exists in the 143 seed; see the templates test). All loads
 * come from the engine (§6), never from here: a template sets structure only
 * (sets, rep range / hold time, RIR, rest, rule, main, superset).
 */
import type {
  ExerciseLevel,
  ProgressionRule,
  ScheduleMode,
  TemplateEquipmentFit,
  TemplateKey,
  TrainingGoal,
} from '@/lib/workouts/types';

export interface TemplateExerciseDef {
  slug: string;
  sets: number;
  rep_min: number | null;
  rep_max: number | null;
  /** Duration targets store the lower bound (§4 notation). */
  target_seconds: number | null;
  target_rir: number;
  rest_seconds: number;
  /** Omitted → §6.1 default by tracking type (+ strength_5x5 → linear). */
  rule?: ProgressionRule;
  main: boolean;
  superset_group: number | null;
  /** Template-provided substitute order (§4.3 step 3a). */
  preferred?: string[];
}

export interface TemplateDayDef {
  name: string;
  exercises: TemplateExerciseDef[];
}

export interface TemplateDef {
  key: TemplateKey;
  version: number;
  name: string;
  tagline: string;
  days_per_week: number;
  schedule_mode: ScheduleMode;
  /** Default weekdays when the template is fixed (or the user picks fixed). */
  default_weekdays: number[] | null;
  level: ExerciseLevel;
  goal_fit: TrainingGoal[];
  equipment_fit: TemplateEquipmentFit;
  block_weeks: number;
  deload_every_weeks: number | null;
  days: TemplateDayDef[];
}

type Opts = { rule?: ProgressionRule; main?: boolean; ss?: number; preferred?: string[] };

/** `slug sets × repMin–repMax RIR r rest s`. */
function ex(slug: string, sets: number, repMin: number, repMax: number, rir: number, rest: number, o: Opts = {}): TemplateExerciseDef {
  return {
    slug,
    sets,
    rep_min: repMin,
    rep_max: repMax,
    target_seconds: null,
    target_rir: rir,
    rest_seconds: rest,
    ...(o.rule ? { rule: o.rule } : {}),
    main: o.main === true,
    superset_group: o.ss ?? null,
    ...(o.preferred ? { preferred: o.preferred } : {}),
  };
}

/** `slug sets × lo–hi s rest s [duration]` — stored as target_seconds = lo. */
function hold(slug: string, sets: number, lo: number, rest: number, o: Opts = {}): TemplateExerciseDef {
  return {
    slug,
    sets,
    rep_min: null,
    rep_max: null,
    target_seconds: lo,
    target_rir: 2,
    rest_seconds: rest,
    rule: 'duration',
    main: o.main === true,
    superset_group: o.ss ?? null,
  };
}

const MAIN = { main: true } as const;

const PPL_PUSH: TemplateExerciseDef[] = [
  ex('barbell-bench-press', 4, 6, 8, 2, 180, MAIN),
  ex('dumbbell-shoulder-press', 3, 8, 12, 2, 120, MAIN),
  ex('cable-fly', 3, 10, 15, 1, 75),
  ex('dumbbell-lateral-raise', 3, 12, 15, 1, 60),
  ex('rope-triceps-pushdown', 3, 10, 15, 1, 60),
];
const PPL_PULL: TemplateExerciseDef[] = [
  ex('barbell-row', 4, 6, 10, 2, 150, MAIN),
  ex('lat-pulldown', 3, 8, 12, 2, 120, MAIN),
  ex('face-pull', 3, 12, 15, 1, 60),
  ex('dumbbell-curl', 3, 10, 12, 1, 60),
  ex('hammer-curl', 2, 10, 15, 1, 60),
];
const PPL_LEGS: TemplateExerciseDef[] = [
  ex('barbell-back-squat', 4, 6, 8, 2, 180, MAIN),
  ex('romanian-deadlift', 3, 8, 10, 2, 150, MAIN),
  ex('leg-press', 3, 10, 12, 2, 120),
  ex('leg-curl', 3, 10, 15, 1, 75),
  ex('standing-calf-raise', 3, 10, 15, 1, 60),
];

export const TEMPLATES: readonly TemplateDef[] = [
  {
    key: 'full_body_3x',
    version: 1,
    name: 'Full Body 3x',
    tagline: 'Three full-body days that rotate A, B, C.',
    days_per_week: 3,
    schedule_mode: 'rotation',
    default_weekdays: null,
    level: 'beginner',
    goal_fit: ['general_fitness', 'build_muscle'],
    equipment_fit: 'gym',
    block_weeks: 6,
    deload_every_weeks: 6,
    days: [
      {
        name: 'Full Body A',
        exercises: [
          ex('barbell-back-squat', 3, 6, 8, 2, 150, MAIN),
          ex('barbell-bench-press', 3, 6, 8, 2, 150, MAIN),
          ex('seated-cable-row', 3, 8, 12, 2, 90),
          ex('dumbbell-lateral-raise', 2, 12, 15, 1, 60),
          hold('plank', 2, 30, 60),
        ],
      },
      {
        name: 'Full Body B',
        exercises: [
          ex('romanian-deadlift', 3, 8, 10, 2, 150, MAIN),
          ex('overhead-press', 3, 6, 8, 2, 150, MAIN),
          ex('lat-pulldown', 3, 8, 12, 2, 90),
          ex('walking-lunge', 2, 10, 12, 2, 90),
          ex('cable-crunch', 2, 10, 15, 1, 60),
        ],
      },
      {
        name: 'Full Body C',
        exercises: [
          ex('leg-press', 3, 10, 12, 2, 120, MAIN),
          ex('incline-dumbbell-press', 3, 8, 12, 2, 120, MAIN),
          ex('dumbbell-row', 3, 8, 12, 2, 90),
          ex('leg-curl', 2, 10, 15, 1, 60),
          ex('triceps-pushdown', 2, 10, 15, 1, 60, { ss: 1 }),
          ex('dumbbell-curl', 2, 10, 15, 1, 60, { ss: 1 }),
        ],
      },
    ],
  },
  {
    key: 'upper_lower_4x',
    version: 1,
    name: 'Upper/Lower 4x',
    tagline: 'Two upper and two lower days a week.',
    days_per_week: 4,
    schedule_mode: 'fixed',
    default_weekdays: [1, 2, 4, 5],
    level: 'intermediate',
    goal_fit: ['build_muscle', 'get_stronger'],
    equipment_fit: 'gym',
    block_weeks: 6,
    deload_every_weeks: 6,
    days: [
      {
        name: 'Upper A',
        exercises: [
          ex('barbell-bench-press', 4, 5, 8, 2, 180, MAIN),
          ex('barbell-row', 4, 6, 10, 2, 150, MAIN),
          ex('overhead-press', 3, 6, 10, 2, 120),
          ex('lat-pulldown', 3, 8, 12, 2, 90),
          ex('ez-bar-curl', 2, 10, 15, 1, 60, { ss: 1 }),
          ex('triceps-pushdown', 2, 10, 15, 1, 60, { ss: 1 }),
        ],
      },
      {
        name: 'Lower A',
        exercises: [
          ex('barbell-back-squat', 4, 5, 8, 2, 180, MAIN),
          ex('romanian-deadlift', 3, 6, 10, 2, 150, MAIN),
          ex('leg-press', 3, 10, 12, 2, 120),
          ex('leg-curl', 3, 10, 15, 1, 75),
          ex('standing-calf-raise', 3, 10, 15, 1, 60),
          ex('hanging-knee-raise', 2, 10, 15, 1, 60, { rule: 'reps' }),
        ],
      },
      {
        name: 'Upper B',
        exercises: [
          ex('incline-dumbbell-press', 3, 8, 12, 2, 120, MAIN),
          ex('pull-up', 3, 6, 10, 2, 120, { main: true, rule: 'reps', preferred: ['assisted-pull-up'] }),
          ex('dumbbell-shoulder-press', 3, 8, 12, 2, 90),
          ex('seated-cable-row', 3, 10, 12, 2, 90),
          ex('dumbbell-lateral-raise', 3, 12, 15, 1, 60),
          ex('face-pull', 2, 12, 15, 1, 60),
        ],
      },
      {
        name: 'Lower B',
        exercises: [
          ex('deadlift', 3, 4, 6, 2, 180, MAIN),
          ex('bulgarian-split-squat', 3, 8, 10, 2, 120, MAIN),
          ex('hip-thrust', 3, 8, 12, 2, 120),
          ex('leg-extension', 2, 12, 15, 1, 60),
          ex('seated-calf-raise', 3, 12, 15, 1, 60),
          ex('pallof-press', 2, 10, 12, 2, 60),
        ],
      },
    ],
  },
  {
    key: 'ppl_3x',
    version: 1,
    name: 'Push Pull Legs 3x',
    tagline: 'Push, pull and leg days on rotation.',
    days_per_week: 3,
    schedule_mode: 'rotation',
    default_weekdays: null,
    level: 'intermediate',
    goal_fit: ['build_muscle'],
    equipment_fit: 'gym',
    block_weeks: 6,
    deload_every_weeks: 6,
    days: [
      { name: 'Push', exercises: PPL_PUSH },
      { name: 'Pull', exercises: PPL_PULL },
      { name: 'Legs', exercises: PPL_LEGS },
    ],
  },
  {
    key: 'ppl_6x',
    version: 1,
    name: 'Push Pull Legs 6x',
    tagline: 'Each muscle twice a week across six days.',
    days_per_week: 6,
    schedule_mode: 'rotation',
    default_weekdays: null,
    level: 'advanced',
    goal_fit: ['build_muscle'],
    equipment_fit: 'gym',
    block_weeks: 5,
    deload_every_weeks: 5,
    days: [
      { name: 'Push A', exercises: PPL_PUSH },
      { name: 'Pull A', exercises: PPL_PULL },
      { name: 'Legs A', exercises: PPL_LEGS },
      {
        name: 'Push B',
        exercises: [
          ex('incline-dumbbell-press', 4, 8, 12, 2, 120, MAIN),
          ex('machine-shoulder-press', 3, 10, 12, 2, 90),
          ex('pec-deck-machine', 3, 12, 15, 1, 60),
          ex('cable-lateral-raise', 3, 12, 15, 1, 60),
          ex('overhead-cable-triceps-extension', 3, 10, 15, 1, 60),
        ],
      },
      {
        name: 'Pull B',
        exercises: [
          ex('pull-up', 4, 6, 10, 2, 120, { main: true, rule: 'reps', preferred: ['assisted-pull-up'] }),
          ex('seated-cable-row', 3, 10, 12, 2, 90, MAIN),
          ex('dumbbell-rear-delt-fly', 3, 12, 15, 1, 60),
          ex('incline-dumbbell-curl', 3, 10, 12, 1, 60),
          ex('cable-curl', 2, 12, 15, 1, 60),
        ],
      },
      {
        name: 'Legs B',
        exercises: [
          ex('leg-press', 4, 10, 12, 2, 120, MAIN),
          ex('bulgarian-split-squat', 3, 8, 10, 2, 120),
          ex('hip-thrust', 3, 8, 12, 2, 90),
          ex('lying-leg-curl', 3, 10, 15, 1, 60),
          ex('seated-calf-raise', 4, 12, 15, 1, 60),
        ],
      },
    ],
  },
  {
    key: 'home_dumbbell_3x',
    version: 1,
    name: 'Home Dumbbell 3x',
    tagline: 'Three full-body days with just dumbbells.',
    days_per_week: 3,
    schedule_mode: 'rotation',
    default_weekdays: null,
    level: 'beginner',
    goal_fit: ['general_fitness', 'build_muscle'],
    equipment_fit: 'home',
    block_weeks: 6,
    deload_every_weeks: 6,
    days: [
      {
        name: 'Day A',
        exercises: [
          ex('goblet-squat', 3, 8, 12, 2, 90, MAIN),
          ex('dumbbell-bench-press', 3, 8, 12, 2, 90, { main: true, preferred: ['dumbbell-floor-press'] }),
          ex('single-arm-dumbbell-row', 3, 8, 12, 2, 75),
          ex('dumbbell-lateral-raise', 2, 12, 15, 1, 60),
          ex('dead-bug', 2, 8, 10, 2, 45, { rule: 'reps' }),
        ],
      },
      {
        name: 'Day B',
        exercises: [
          ex('dumbbell-romanian-deadlift', 3, 8, 12, 2, 90, MAIN),
          ex('dumbbell-shoulder-press', 3, 8, 12, 2, 90, MAIN),
          ex('dumbbell-row', 3, 10, 12, 2, 75),
          ex('reverse-lunge', 3, 8, 10, 2, 75),
          ex('dumbbell-curl', 2, 10, 15, 1, 60),
        ],
      },
      {
        name: 'Day C',
        exercises: [
          ex('bulgarian-split-squat', 3, 8, 10, 2, 90, MAIN),
          ex('push-up', 3, 8, 15, 2, 75, { main: true, rule: 'reps' }),
          ex('dumbbell-row', 3, 10, 12, 2, 75),
          ex('glute-bridge', 3, 12, 15, 2, 60, { rule: 'reps' }),
          ex('overhead-dumbbell-triceps-extension', 2, 10, 15, 1, 60),
          hold('plank', 2, 30, 45),
        ],
      },
    ],
  },
  {
    key: 'bodyweight_beginner_3x',
    version: 1,
    name: 'Bodyweight Beginner 3x',
    tagline: 'No equipment. Two simple days on rotation.',
    days_per_week: 3,
    schedule_mode: 'rotation',
    default_weekdays: null,
    level: 'beginner',
    goal_fit: ['build_habit', 'general_fitness'],
    equipment_fit: 'none',
    block_weeks: 6,
    deload_every_weeks: null,
    days: [
      {
        name: 'Day A',
        exercises: [
          ex('bodyweight-squat', 3, 10, 15, 2, 60, { main: true, rule: 'reps' }),
          ex('incline-push-up', 3, 8, 12, 2, 60, { main: true, rule: 'reps' }),
          ex('glute-bridge', 3, 12, 15, 2, 45, { rule: 'reps' }),
          ex('dead-bug', 2, 8, 10, 2, 45, { rule: 'reps' }),
          hold('plank', 2, 20, 45),
        ],
      },
      {
        name: 'Day B',
        exercises: [
          ex('bodyweight-reverse-lunge', 3, 8, 12, 2, 60, { main: true, rule: 'reps' }),
          ex('knee-push-up', 3, 6, 12, 2, 60, { main: true, rule: 'reps' }),
          ex('bird-dog', 2, 8, 10, 2, 45, { rule: 'reps' }),
          hold('wall-sit', 2, 20, 45),
          hold('side-plank', 2, 15, 45),
        ],
      },
    ],
  },
  {
    key: 'strength_5x5',
    version: 1,
    name: 'Strength 5x5',
    tagline: 'Classic barbell lifts, adding weight each session.',
    days_per_week: 3,
    schedule_mode: 'rotation',
    default_weekdays: null,
    level: 'beginner',
    goal_fit: ['get_stronger'],
    equipment_fit: 'gym',
    block_weeks: 8,
    deload_every_weeks: 8,
    days: [
      {
        name: 'Workout A',
        exercises: [
          ex('barbell-back-squat', 5, 5, 5, 1, 180, { main: true, rule: 'linear' }),
          ex('barbell-bench-press', 5, 5, 5, 1, 180, { main: true, rule: 'linear' }),
          ex('barbell-row', 5, 5, 5, 1, 180, { main: true, rule: 'linear' }),
        ],
      },
      {
        name: 'Workout B',
        exercises: [
          ex('barbell-back-squat', 5, 5, 5, 1, 180, { main: true, rule: 'linear' }),
          ex('overhead-press', 5, 5, 5, 1, 180, { main: true, rule: 'linear' }),
          ex('deadlift', 1, 5, 5, 1, 180, { main: true, rule: 'linear' }),
        ],
      },
    ],
  },
  {
    key: 'express_30',
    version: 1,
    name: '30-min Express',
    tagline: 'Supersets that fit in half an hour.',
    days_per_week: 3,
    schedule_mode: 'rotation',
    default_weekdays: null,
    level: 'beginner',
    goal_fit: ['general_fitness', 'build_habit'],
    equipment_fit: 'gym',
    block_weeks: 6,
    deload_every_weeks: 6,
    days: [
      {
        name: 'Express A',
        exercises: [
          ex('goblet-squat', 3, 8, 12, 2, 60, { main: true, ss: 1 }),
          ex('dumbbell-bench-press', 3, 8, 12, 2, 60, { main: true, ss: 1 }),
          ex('dumbbell-row', 3, 10, 12, 2, 60, { ss: 2 }),
          ex('dumbbell-lateral-raise', 2, 12, 15, 1, 60, { ss: 2 }),
          hold('plank', 1, 30, 30),
        ],
      },
      {
        name: 'Express B',
        exercises: [
          ex('dumbbell-romanian-deadlift', 3, 8, 12, 2, 60, { main: true, ss: 1 }),
          ex('dumbbell-shoulder-press', 3, 8, 12, 2, 60, { main: true, ss: 1 }),
          ex('lat-pulldown', 3, 10, 12, 2, 60, { ss: 2 }),
          ex('walking-lunge', 2, 10, 12, 2, 60, { ss: 2 }),
          ex('dead-bug', 1, 8, 10, 2, 30, { rule: 'reps' }),
        ],
      },
    ],
  },
];

export const TEMPLATES_BY_KEY: ReadonlyMap<string, TemplateDef> = new Map(TEMPLATES.map((t) => [t.key, t]));

/** Fixed-mode weekdays when the template has none (§4.1). */
export const FIXED_WEEKDAYS_BY_DAYS: Readonly<Record<number, number[]>> = {
  1: [1],
  2: [1, 4],
  3: [1, 3, 5],
  4: [1, 2, 4, 5],
  5: [1, 2, 3, 5, 6],
  6: [1, 2, 3, 4, 5, 6],
  7: [1, 2, 3, 4, 5, 6, 7],
};

/** Every slug the templates reference (incl. preferred substitutes). */
export function templateSlugs(): string[] {
  const out = new Set<string>();
  for (const t of TEMPLATES) {
    for (const d of t.days) {
      for (const e of d.exercises) {
        out.add(e.slug);
        for (const p of e.preferred ?? []) out.add(p);
      }
    }
  }
  return [...out].sort();
}

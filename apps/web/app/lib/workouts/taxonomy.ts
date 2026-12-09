/**
 * Taxonomy labels (docs/WORKOUTS_SPEC.md §3.2) — pure data. `GET /api/mobile/workouts/taxonomy`
 * serves it so clients don't hardcode copy (they may still bundle a fallback). Keys are the
 * §1.1 enums from `types.ts`; every enum value has exactly one label (enforced by the
 * `Record<…>` types and the taxonomy test).
 */
import {
  EQUIPMENT,
  LIMITATIONS,
  MOVEMENT_PATTERNS,
  MUSCLE_GROUPS,
  TRAINING_GOALS,
  VOLUME_BANDS,
  type Equipment,
  type Limitation,
  type MovementPattern,
  type MuscleGroup,
  type MuscleRegion,
  type TaxonomyResponse,
  type TrainingGoal,
} from '@/lib/workouts/types';

export const TAXONOMY_VERSION = 1;

export const MUSCLE_LABELS: Record<MuscleGroup, string> = {
  chest: 'Chest',
  front_delts: 'Front delts',
  side_delts: 'Side delts',
  rear_delts: 'Rear delts',
  lats: 'Lats',
  upper_back: 'Upper back',
  traps: 'Traps',
  biceps: 'Biceps',
  triceps: 'Triceps',
  forearms: 'Forearms',
  abs: 'Abs',
  obliques: 'Obliques',
  lower_back: 'Lower back',
  glutes: 'Glutes',
  quads: 'Quads',
  hamstrings: 'Hamstrings',
  adductors: 'Adductors',
  abductors: 'Abductors',
  calves: 'Calves',
};

/** Muscle-map side (§3.2 / §11.6). */
export const MUSCLE_REGION: Record<MuscleGroup, MuscleRegion> = {
  chest: 'front',
  front_delts: 'front',
  side_delts: 'front',
  biceps: 'front',
  forearms: 'front',
  abs: 'front',
  obliques: 'front',
  quads: 'front',
  adductors: 'front',
  rear_delts: 'back',
  lats: 'back',
  upper_back: 'back',
  traps: 'back',
  triceps: 'back',
  lower_back: 'back',
  glutes: 'back',
  hamstrings: 'back',
  abductors: 'back',
  calves: 'back',
};

export const EQUIPMENT_LABELS: Record<Equipment, string> = {
  barbell: 'Barbell',
  dumbbell: 'Dumbbells',
  kettlebell: 'Kettlebell',
  cable: 'Cable',
  machine: 'Machine',
  smith: 'Smith machine',
  bench: 'Bench',
  pull_up_bar: 'Pull-up bar',
  band: 'Resistance band',
  bodyweight: 'Bodyweight',
  cardio_machine: 'Cardio machine',
  other: 'Other',
};

export const MOVEMENT_PATTERN_LABELS: Record<MovementPattern, string> = {
  squat: 'Squat',
  hinge: 'Hinge',
  lunge: 'Lunge',
  horizontal_push: 'Horizontal push',
  vertical_push: 'Vertical push',
  horizontal_pull: 'Horizontal pull',
  vertical_pull: 'Vertical pull',
  carry: 'Carry',
  core_anti_extension: 'Core: anti-extension',
  core_anti_rotation: 'Core: anti-rotation',
  core_flexion: 'Core: flexion',
  isolation: 'Isolation',
  conditioning: 'Conditioning',
  mobility: 'Mobility',
};

export const LIMITATION_LABELS: Record<Limitation, string> = {
  shoulder: 'Shoulder',
  lower_back: 'Lower back',
  knee: 'Knee',
  wrist: 'Wrist',
  hip: 'Hip',
  neck: 'Neck',
  pregnancy: 'Pregnancy',
  hypertension_valsalva: 'High blood pressure',
};

export const GOAL_LABELS: Record<TrainingGoal, string> = {
  build_muscle: 'Build muscle',
  get_stronger: 'Get stronger',
  general_fitness: 'General fitness',
  build_habit: 'Build a habit',
};

/** The §3.2 response body (enum order = §1.1 order). */
export function taxonomyResponse(): TaxonomyResponse {
  return {
    version: TAXONOMY_VERSION,
    muscle_groups: MUSCLE_GROUPS.map((key) => ({ key, label: MUSCLE_LABELS[key], region: MUSCLE_REGION[key] })),
    equipment: EQUIPMENT.map((key) => ({ key, label: EQUIPMENT_LABELS[key] })),
    movement_patterns: MOVEMENT_PATTERNS.map((key) => ({ key, label: MOVEMENT_PATTERN_LABELS[key] })),
    limitations: LIMITATIONS.map((key) => ({ key, label: LIMITATION_LABELS[key] })),
    goals: TRAINING_GOALS.map((key) => ({ key, label: GOAL_LABELS[key] })),
    volume_bands: {
      beginner: [...VOLUME_BANDS.beginner] as [number, number],
      intermediate: [...VOLUME_BANDS.intermediate] as [number, number],
      advanced: [...VOLUME_BANDS.advanced] as [number, number],
    },
  };
}

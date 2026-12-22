/**
 * Workouts — shared domain types (docs/WORKOUTS_SPEC.md). Owned by the backend; services,
 * routes, crons and tests import enums, DB row types and API DTOs from here.
 *
 * Wire casing (§0): request bodies camelCase (see ./schemas.ts), response bodies snake_case
 * (the DTOs below). Storage units are kg / seconds / meters; `profiles.weight_unit_preference`
 * is display only. Enum values are lowercase snake_case.
 *
 * Numbers in any prescription (sets, reps, loads, RIR, rest) come from the deterministic engine
 * (§6) or from the plan row the user/template set — never from LLM free text.
 */

import type { Equipment, MuscleGroup } from './engine/types';
import type { PlanWriteInput } from './schemas';

// ============================================================================
// Constants
// ============================================================================

/** Capability token clients send in `X-Client-Features` (§0). Use with `hasClientFeature`. */
export const WORKOUTS_CLIENT_FEATURE = 'workouts@1';

/** Home feed card type (§3.12.8), only when the client declares it in `cards`. */
export const WORKOUT_TODAY_CARD = 'workout_today@1';

/**
 * Pro feature keys (§10.1): the first four seeded `premium` by migration 142; `workouts_training`
 * (start a session, save / activate / edit a plan; 1.2.0 Pro gate, §10) seeded by migration 144.
 * A missing row is open (EntitlementService fails open), so the gate goes live with 144.
 */
export const WORKOUT_FEATURE_KEYS = [
  'workouts_ai_plans',
  'workouts_unlimited_plans',
  'workouts_progression',
  'workouts_analytics',
  'workouts_training',
] as const;
export type WorkoutFeatureKey = (typeof WORKOUT_FEATURE_KEYS)[number];

/** Start a session / save a plan (§10.1, 1.2.0 Pro gate). */
export const WORKOUTS_TRAINING_FEATURE = 'workouts_training' satisfies WorkoutFeatureKey;

/** Home feed teaser card type (§10.5, HOME_FEED_SPEC §3), for clients that declare `workouts_teaser@1`. */
export const WORKOUTS_TEASER_CARD = 'workouts_teaser@1';

/** Env kill switch of the `workouts_trial_ended` push (default OFF until the 1.2.0 release). */
export const WORKOUTS_TRIAL_ENDED_PUSH_ENV = 'WORKOUTS_TRIAL_ENDED_PUSH_ENABLED';

/** Free saved-plan limit default (remote config `workouts_free_plan_limit`, §10.1). */
export const WORKOUTS_FREE_PLAN_LIMIT_DEFAULT = 3;
export const WORKOUTS_FREE_PLAN_LIMIT_CONFIG_KEY = 'workouts_free_plan_limit';

/** Kill switches (§0). Default on; the literal string `false` turns them off. */
export const WORKOUTS_ENABLED_ENV = 'WORKOUTS_ENABLED';
export const WORKOUTS_AI_ENABLED_ENV = 'WORKOUTS_AI_ENABLED';
export const HOME_FEED_WORKOUT_CARD_ENV = 'HOME_FEED_WORKOUT_CARD';
/** Base URL for exercise media (§1.4), no trailing slash. Unset → `media: null` everywhere. */
export const EXERCISE_MEDIA_BASE_URL_ENV = 'EXERCISE_MEDIA_BASE_URL';

/** Timezone fallback (§0). */
export const WORKOUTS_DEFAULT_TIMEZONE = 'America/New_York';

/** Live sessions with no activity for this long are auto-closed (§3.14, §11.3). */
export const SESSION_AUTO_CLOSE_HOURS = 4;
/** Batch size of the sessions cron (§3.14). */
export const SESSION_AUTO_CLOSE_BATCH = 500;

/** Session sync limits (§3.7; same as the legacy nested write). */
export const SESSION_MAX_EXERCISES = 50;
export const SESSION_MAX_SETS_PER_EXERCISE = 50;

/** Plan limits (§3.5 manual builder). Fitzy plans are stricter (§8.4). */
export const PLAN_MAX_DAYS = 7;
export const PLAN_MAX_EXERCISES_PER_DAY = 12;

/** Fitzy limits (§3.13). */
export const FITZY_REQUEST_MAX_CHARS = 500;
export const FITZY_MAX_REVISIONS = 5;
export const FITZY_EXPLAIN_DAILY_LIMIT = 30;

/** Weekly proposals (§6.11). */
export const WEEKLY_PROPOSALS_MAX_PENDING = 3;
export const DECLINED_PROPOSAL_COOLDOWN_DAYS = 21;

/** kg per lb (§6.2). */
export const LB_IN_KG = 0.45359237;

// ============================================================================
// Enums (§1.1) — single source; mirrored on iOS and Android
// ============================================================================

export const MOVEMENT_PATTERNS = [
  'squat',
  'hinge',
  'lunge',
  'horizontal_push',
  'vertical_push',
  'horizontal_pull',
  'vertical_pull',
  'carry',
  'core_anti_extension',
  'core_anti_rotation',
  'core_flexion',
  'isolation',
  'conditioning',
  'mobility',
] as const;
export type MovementPattern = (typeof MOVEMENT_PATTERNS)[number];

// MUSCLE_GROUPS / EQUIPMENT: one list, owned by the pure engine (which may only import siblings).
export { EQUIPMENT, MUSCLE_GROUPS } from './engine/types';
export type { Equipment, MuscleGroup };

/** Legacy four + `assisted` (weight field = counter-weight/assistance; lower is harder). */
export const WORKOUT_TRACKING_TYPES = [
  'weight_reps',
  'reps_only',
  'duration',
  'distance_duration',
  'assisted',
] as const;
export type WorkoutTrackingType = (typeof WORKOUT_TRACKING_TYPES)[number];

/** Existing set types (migration 079). */
export const WORKOUT_SET_TYPES = ['normal', 'warmup', 'drop', 'failure', 'amrap'] as const;
export type WorkoutSetType = (typeof WORKOUT_SET_TYPES)[number];
/** Set types that count as working / hard sets (§6.1). */
export const WORKING_SET_TYPES: readonly WorkoutSetType[] = ['normal', 'amrap', 'failure'];

export const LEVELS = ['beginner', 'intermediate', 'advanced'] as const;
export type ExerciseLevel = (typeof LEVELS)[number];
/** rank 0/1/2 (§1.1); null level = beginner (§4.3). */
export const LEVEL_RANK: Record<ExerciseLevel, number> = { beginner: 0, intermediate: 1, advanced: 2 };

export const MECHANICS = ['compound', 'isolation'] as const;
export type Mechanic = (typeof MECHANICS)[number];

export const LATERALITIES = ['bilateral', 'unilateral'] as const;
export type Laterality = (typeof LATERALITIES)[number];

/** `contraindication` on exercises == `limitation` on training profiles. */
export const LIMITATIONS = [
  'shoulder',
  'lower_back',
  'knee',
  'wrist',
  'hip',
  'neck',
  'pregnancy',
  'hypertension_valsalva',
] as const;
export type Limitation = (typeof LIMITATIONS)[number];
export type Contraindication = Limitation;

export const TRAINING_GOALS = ['build_muscle', 'get_stronger', 'general_fitness', 'build_habit'] as const;
export type TrainingGoal = (typeof TRAINING_GOALS)[number];

export const EXPERIENCES = LEVELS;
export type Experience = ExerciseLevel;

export const SCHEDULE_MODES = ['rotation', 'fixed'] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];

export const SESSION_MINUTES = [20, 30, 45, 60, 75, 90] as const;
export type SessionMinutes = (typeof SESSION_MINUTES)[number];

export const EQUIPMENT_PROFILE_KEYS = ['gym', 'home', 'travel'] as const;
export type EquipmentProfileKey = (typeof EQUIPMENT_PROFILE_KEYS)[number];

export const PLAN_SOURCES = ['template', 'fitzy', 'manual', 'history'] as const;
export type PlanSource = (typeof PLAN_SOURCES)[number];

export const PLAN_STATUSES = ['active', 'inactive', 'archived'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PROGRESSION_RULES = ['double', 'linear', 'reps', 'duration', 'assisted', 'none'] as const;
export type ProgressionRule = (typeof PROGRESSION_RULES)[number];

/** `exercise_logs.status`. Readers of finished workouts filter `completed` (§3.12.1). */
export const SESSION_STATUSES = ['in_progress', 'completed', 'abandoned'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const SESSION_MODES = ['plan', 'freestyle', 'repeat'] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

/** Per session-exercise effort; maps to RIR 3 / 1.5 / 0 (§6.1). */
export const EFFORTS = ['easy', 'solid', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export const EFFORT_RIR: Record<Effort, number> = { easy: 3, solid: 1.5, max: 0 };

/** `workout_exercises.ended_reason`. */
export const ENDED_REASONS = ['pain', 'skipped'] as const;
export type EndedReason = (typeof ENDED_REASONS)[number];

export const PR_KINDS = ['e1rm', 'weight', 'reps_at_weight', 'volume', 'duration'] as const;
export type PrKind = (typeof PR_KINDS)[number];
/** Badge priority on cards, highest first (§7.1). */
export const PR_DISPLAY_PRIORITY: readonly PrKind[] = ['weight', 'e1rm', 'reps_at_weight', 'volume', 'duration'];

export const PROPOSAL_KINDS = [
  'new_plan',
  'deload_week',
  'swap_exercise',
  'add_sets',
  'add_exercise',
  'remove_exercise',
  'reduce_days',
  'new_block',
  'harder_variation',
  'plan_edit',
] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_SOURCES = ['engine', 'weekly_recap', 'fitzy_plan', 'fitzy_chat'] as const;
export type ProposalSource = (typeof PROPOSAL_SOURCES)[number];

export const PROPOSAL_STATUSES = ['pending', 'accepted', 'declined', 'expired', 'superseded', 'failed'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const REP_RANGE_KEYS = ['strength', 'hypertrophy', 'endurance'] as const;
export type RepRangeKey = (typeof REP_RANGE_KEYS)[number];

/** Muscle map side (§3.2, §11.6). */
export const MUSCLE_REGIONS = ['front', 'back', 'both'] as const;
export type MuscleRegion = (typeof MUSCLE_REGIONS)[number];

/** Hard-set band status (§6.9). */
export const VOLUME_STATUSES = ['under', 'in_band', 'over'] as const;
export type VolumeStatus = (typeof VOLUME_STATUSES)[number];
/** Weekly hard sets per muscle by experience (§6.9). */
export const VOLUME_BANDS: Record<Experience, readonly [number, number]> = {
  beginner: [8, 12],
  intermediate: [10, 16],
  advanced: [12, 20],
};

/** Recovery state (§6.10). */
export const RECOVERY_STATES = ['fresh', 'recovering', 'fatigued'] as const;
export type RecoveryState = (typeof RECOVERY_STATES)[number];

/** Substitution request reasons (§3.3) and adaptation reasons (§4.3). */
export const SUBSTITUTE_REASONS = ['equipment', 'busy', 'pain', 'preference'] as const;
export type SubstituteReason = (typeof SUBSTITUTE_REASONS)[number];
export const SUBSTITUTION_REASONS = ['equipment', 'limitation', 'level'] as const;
export type SubstitutionReason = (typeof SUBSTITUTION_REASONS)[number];
export const SUBSTITUTE_RANK_REASONS = ['same_group', 'same_pattern'] as const;
export type SubstituteRankReason = (typeof SUBSTITUTE_RANK_REASONS)[number];

/** Today kinds (§3.6). */
export const TODAY_KINDS = ['needs_profile', 'no_plan', 'workout', 'rest', 'done', 'in_progress', 'skipped'] as const;
export type TodayKind = (typeof TODAY_KINDS)[number];

/** Prescribed load modes (§3.0 Load). */
export const LOAD_MODES = ['engine', 'last_time', 'calibrate', 'none'] as const;
export type LoadMode = (typeof LOAD_MODES)[number];

export const WEIGHT_UNITS = ['kg', 'lb'] as const;
export type WeightUnit = (typeof WEIGHT_UNITS)[number];

/** Media providers (§1.4). */
export const MEDIA_PROVIDERS = ['repdb', 'movekit', 'gymvisual', 'fitcircle'] as const;
export type MediaProvider = (typeof MEDIA_PROVIDERS)[number];

/** Progress chart ranges (§3.9). */
export const PROGRESS_RANGES = ['12w', '6m', '1y', 'all'] as const;
export type ProgressRange = (typeof PROGRESS_RANGES)[number];

/** Health link platforms (§3.7). */
export const HEALTH_LINK_PLATFORMS = ['healthkit', 'health_connect'] as const;
export type HealthLinkPlatform = (typeof HEALTH_LINK_PLATFORMS)[number];

/** Proposal decline reasons (§3.11). */
export const PROPOSAL_DECLINE_REASONS = ['not_now', 'dont_like', 'other'] as const;
export type ProposalDeclineReason = (typeof PROPOSAL_DECLINE_REASONS)[number];

/** Post-session / recap note sources (§3.7, §8.7). */
export const NOTE_SOURCES = ['fitzy', 'template', 'safety'] as const;
export type NoteSource = (typeof NOTE_SOURCES)[number];
export type RecapNoteSource = Exclude<NoteSource, 'safety'>;

/** Explain response sources (§3.13). */
export const EXPLAIN_SOURCES = ['catalog', 'fitzy', 'engine'] as const;
export type ExplainSource = (typeof EXPLAIN_SOURCES)[number];

/** Recap highlights (§3.10). */
export const RECAP_HIGHLIGHT_KINDS = ['ready_to_increase', 'pr', 'deload_done'] as const;
export type RecapHighlightKind = (typeof RECAP_HIGHLIGHT_KINDS)[number];

/** Template keys (§4.1), in the fixed display order. */
export const TEMPLATE_KEYS = [
  'full_body_3x',
  'upper_lower_4x',
  'ppl_3x',
  'ppl_6x',
  'home_dumbbell_3x',
  'bodyweight_beginner_3x',
  'strength_5x5',
  'express_30',
] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

/** Equipment fit of a template (§3.4). */
export const TEMPLATE_EQUIPMENT_FITS = ['gym', 'home', 'none'] as const;
export type TemplateEquipmentFit = (typeof TEMPLATE_EQUIPMENT_FITS)[number];

/** Push types (§3.12.10, §11.7, §10.6). */
export const WORKOUT_PUSH_TYPES = ['workout_reminder', 'workout_recap', 'workouts_trial_ended'] as const;
export type WorkoutPushType = (typeof WORKOUT_PUSH_TYPES)[number];

/** Fitzy chat Action.type values, emitted only to `workouts@1` clients (§3.12.9). */
export const WORKOUT_FITZY_ACTIONS = ['open_workouts', 'start_workout', 'review_proposals', 'build_plan'] as const;
export type WorkoutFitzyAction = (typeof WORKOUT_FITZY_ACTIONS)[number];

/** New AiFeature values for recordAiUsage (§1.3 checklist). */
export const WORKOUT_AI_FEATURES = [
  'workout_plan',
  'workout_plan_edit',
  'workout_note',
  'workout_explain',
  'workout_recap_note',
] as const;
export type WorkoutAiFeature = (typeof WORKOUT_AI_FEATURES)[number];

// ============================================================================
// Progression reason codes (§6.13)
// ============================================================================

export const PROGRESSION_REASONS = [
  'calibrate',
  'seed_history',
  'increase',
  'linear_increase',
  'increase_double',
  'cap_applied',
  'hold',
  'hold_no_progress',
  'hold_max_effort',
  'reduce_max_effort',
  'stall_deload',
  'linear_hold',
  'linear_to_double',
  'reps_increase',
  'reps_range_up',
  'reps_top_variation',
  'reps_top_hold',
  'duration_increase',
  'duration_hold',
  'assist_decrease',
  'assist_increase',
  'pain_hold',
  'gap_resume_10',
  'gap_resume_20',
  'recalibrate_gap',
  'planned_deload',
] as const;
export type ProgressionReason = (typeof PROGRESSION_REASONS)[number];

/**
 * Server copy for each reason (§6.13). `{reps}` in `calibrate` is filled by the caller.
 * Clients may localize by code.
 */
export const PROGRESSION_REASON_TEXT: Record<ProgressionReason, string> = {
  calibrate: 'Find a weight you can lift {reps} times with about 2 reps left.',
  seed_history: 'Based on your recent sessions.',
  increase: 'You hit your targets last time, so the weight goes up.',
  linear_increase: 'You hit your targets last time, so the weight goes up.',
  increase_double: 'That felt easy, so the weight goes up a bit more.',
  cap_applied: 'Going up, but by no more than a safe step.',
  hold: "Same weight: aim to beat last time's reps.",
  hold_no_progress: "Same weight: aim to beat last time's reps.",
  hold_max_effort: 'Same weight until it feels a little easier.',
  reduce_max_effort: 'A little lighter so you can hit your reps.',
  stall_deload: "A lighter reset after a few tough sessions. You'll build back up.",
  linear_hold: 'Same weight: try for all your reps today.',
  linear_to_double: 'Switching to a rep range so you keep progressing.',
  reps_increase: 'Aim for one more rep per set.',
  reps_range_up: 'Raising the rep target.',
  reps_top_variation: "You've mastered this. Ready for a harder version?",
  reps_top_hold: "You've mastered this. Ready for a harder version?",
  duration_increase: 'Hold a few seconds longer.',
  duration_hold: 'Same hold time as last time.',
  assist_decrease: 'Less assistance today.',
  assist_increase: 'A bit more assistance so you can hit your reps.',
  pain_hold: 'You flagged discomfort last time. Go lighter or swap if it returns.',
  gap_resume_10: 'Welcome back. Starting a little lighter after the break.',
  gap_resume_20: 'Welcome back. Starting a little lighter after the break.',
  recalibrate_gap: "It's been a while. Find a comfortable weight again.",
  planned_deload: 'Deload week: lighter and fewer sets to recover.',
};

// ============================================================================
// Error codes (§3) and paywall (§10.3)
// ============================================================================

export const WORKOUT_ERROR_CODES = [
  'UNAUTHORIZED',
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'FEATURE_DISABLED',
  'INTERNAL_SERVER_ERROR',
  'PREMIUM_REQUIRED',
  'VERSION_CONFLICT',
  'ACTIVE_SESSION_EXISTS',
  'SESSION_CLOSED',
  'SESSION_NOT_FOUND',
  'ID_CONFLICT',
  'ALREADY_LINKED',
  'PROPOSAL_NOT_PENDING',
  'PLAN_CHANGED',
  'PLAN_INVALID',
  'RATE_LIMITED',
  'AI_CONSENT_REQUIRED',
  'AI_UNAVAILABLE',
] as const;
export type WorkoutErrorCode = (typeof WORKOUT_ERROR_CODES)[number];

/** `details.code` on 503 FEATURE_DISABLED when migration 142 is not applied (§1.3, §14). */
export const SCHEMA_PENDING_DETAIL = 'SCHEMA_PENDING';

export const WORKOUT_PAYWALL_TRIGGERS = [
  'workout_plan_ai',
  'workout_plan_limit',
  'workout_progression',
  'workout_analytics',
  'workout_recovery',
  // 1.2.0 Pro gate (§10): feature `workouts_training`.
  'workout_start',
  'workout_plan_save',
] as const;
export type WorkoutPaywallTrigger = (typeof WORKOUT_PAYWALL_TRIGGERS)[number];

/** The `workouts_training` triggers: trial-aware copy (cta from `trial_eligible` + remote config `trial_days`). */
export const WORKOUT_TRAINING_TRIGGERS = ['workout_start', 'workout_plan_save'] as const satisfies readonly WorkoutPaywallTrigger[];
export type WorkoutTrainingTrigger = (typeof WORKOUT_TRAINING_TRIGGERS)[number];

/** Paywall triggers of the Home feed teaser card (client paywall `source`, never a 403). */
export const WORKOUTS_TEASER_TRIGGERS = ['workouts_teaser', 'workouts_trial_ended'] as const;
export type WorkoutsTeaserTrigger = (typeof WORKOUTS_TEASER_TRIGGERS)[number];

export interface WorkoutPaywall {
  trigger: WorkoutPaywallTrigger;
  headline: string;
  /** Exactly 3. */
  bullets: string[];
  cta: string;
  /** Additive, `workout_start` / `workout_plan_save` only: what the cta promises. */
  trial_eligible?: boolean;
  /** Additive, `workout_start` / `workout_plan_save` only: remote config `trial_days`. */
  trial_days?: number;
}

export const WORKOUT_PAYWALL_HEADLINES: Record<WorkoutPaywallTrigger, string> = {
  workout_plan_ai: 'Get a plan built for you',
  workout_plan_limit: 'Save as many plans as you like',
  workout_progression: 'Let FitCircle set your next weights',
  workout_analytics: "See every muscle's weekly work",
  workout_recovery: "Know what's ready to train",
  workout_start: 'Start training with Pro',
  workout_plan_save: 'Save your plan with Pro',
};
/** Bullets of the pre-1.2.0 triggers (unchanged for old clients). */
export const WORKOUT_PAYWALL_BULLETS: readonly string[] = [
  'Fitzy builds plans around your equipment and schedule',
  'Automatic weight targets and deload weeks',
  'Weekly coaching and muscle volume insights',
];
/** Bullets of `workout_start` / `workout_plan_save` (WORKOUTS_PRO_GATE_CONTRACT §2). */
export const WORKOUT_TRAINING_PAYWALL_BULLETS: readonly string[] = [
  'Guided sessions with form demos and rest timer',
  'Plans that fit your equipment and days',
  'Next weights set for you after every session',
];
export const WORKOUT_PAYWALL_CTA = 'Unlock Fitzy Pro';
/** `workout_start` / `workout_plan_save` cta when not trial-eligible. */
export const WORKOUT_TRAINING_CTA_SUBSCRIBE = 'Subscribe';
/** "Start 7-day free trial" — the days come from remote config `trial_days`, never hard-coded. */
export const workoutTrainingTrialCta = (trialDays: number): string => `Start ${trialDays}-day free trial`;

// ============================================================================
// Access (1.2.0 Pro gate, §10.4): the `workouts_access` entitlements block
// ============================================================================

export const WORKOUTS_ACCESS_STATES = ['pro', 'trial', 'pass', 'free', 'trial_ended', 'pass_ended', 'lapsed'] as const;
export type WorkoutsAccessState = (typeof WORKOUTS_ACCESS_STATES)[number];
/** States that see the Home feed teaser / the locked Workouts surfaces. */
export const WORKOUTS_LOCKED_STATES: readonly WorkoutsAccessState[] = ['free', 'trial_ended', 'pass_ended', 'lapsed'];
/** States whose Pro access ended (one-time sheet, plan_saved teaser, trial-ended push). */
export const WORKOUTS_ENDED_STATES: readonly WorkoutsAccessState[] = ['trial_ended', 'pass_ended', 'lapsed'];

/**
 * `GET /api/mobile/entitlements` → `workouts_access` (snake_case like the rest of Workouts; the
 * names are fixed by WORKOUTS_PRO_GATE_CONTRACT §2 — add fields, never rename).
 */
export interface WorkoutsAccess {
  state: WorkoutsAccessState;
  trial_eligible: boolean;
  trial_days: number;
  /** Only when state = trial. */
  trial_days_left?: number;
  /** Only when state = pass. */
  pass_ends_at?: string;
  /** trial_ended | pass_ended | lapsed (null only when the end time is unknown). */
  ended_at?: string | null;
  has_plan: boolean;
  plan_name: string | null;
  next_day_name: string | null;
  /** Server-tracked one-time "trial ended" sheet; true when there is nothing to announce. */
  ended_sheet_seen: boolean;
  /** Additive: `workouts_training` is closed for this user (= !features.workouts_training.allowed). */
  locked: boolean;
}

/** Home feed `workouts_teaser@1` props (§10.5). */
export interface WorkoutsTeaserCardProps {
  variant: 'intro' | 'plan_saved';
  eyebrow: string;
  title: string;
  body: string;
  cta_label: string;
  cta_action: 'paywall';
  paywall_trigger: WorkoutsTeaserTrigger;
  secondary_label: 'Explore' | 'Free Pro day' | null;
  secondary_action: 'open_workouts' | 'rewarded_pass' | null;
  /** A licensed demo picked by the server; null → the client draws the muscle map. */
  media: WorkoutsTeaserMedia | null;
  trial_eligible: boolean;
  trial_days: number;
  /** Additive. */
  access_state: WorkoutsAccessState;
  plan_name: string | null;
  next_day_name: string | null;
  week_number: number | null;
}

export interface WorkoutsTeaserMedia {
  animation_url: string | null;
  still_url: string | null;
  width: number | null;
  height: number | null;
  /** Additive: accessibility label / analytics. */
  exercise_name: string;
  exercise_slug: string;
}
/** Rewarded paywall placement (§10.2); in `KNOWN_PLACEMENTS` (lib/rewards/types.ts) and the tracking plan. */
export const WORKOUT_PLAN_PLACEMENT = 'workout_plan';

export interface WorkoutApiError {
  code: WorkoutErrorCode | (string & {});
  message: string;
  details: Record<string, unknown>;
  timestamp: string;
  paywall?: WorkoutPaywall;
}

/** Envelope (§0). */
export type WorkoutApiResponse<T> =
  | { success: true; data: T; error: null; meta: { requestTime: number; [k: string]: unknown } }
  | { success: false; data: T | null; error: WorkoutApiError; meta: null };

// ============================================================================
// Stored JSON shapes
// ============================================================================

/** `exercises.default_rep_ranges`: [min, max] per key. */
export type DefaultRepRanges = Partial<Record<RepRangeKey, [number, number]>>;

/** `exercises.variations` (stored as slugs; resolved at read time). */
export interface StoredVariations {
  easier?: string[];
  harder?: string[];
}

/** `exercises.media` (§1.4) — relative paths, CDN-agnostic. Any key may be absent. */
export interface ExerciseMediaStored {
  provider?: MediaProvider;
  version?: number;
  license?: string;
  background?: string; // 'transparent'
  still?: { path: string; w?: number; h?: number };
  animation?: { path: string; format?: string; w?: number; h?: number; duration_ms?: number };
  overlay?: { front?: { path: string }; back?: { path: string } };
  attribution?: string | null;
}

/** `training_profiles.equipment_profiles` entry (§2.1). */
export interface EquipmentProfile {
  key: EquipmentProfileKey;
  equipment: Equipment[];
}

/** PAR-Q answers (§2.2), stored snake_case. */
export interface ParqAnswers {
  heart_condition: boolean;
  chest_pain: boolean;
  dizziness: boolean;
  doctor_limited: boolean;
  bone_joint: boolean;
  bp_medication: boolean;
  pregnant: boolean;
}
export const PARQ_QUESTION_KEYS: readonly (keyof ParqAnswers)[] = [
  'heart_condition',
  'chest_pain',
  'dizziness',
  'doctor_limited',
  'bone_joint',
  'bp_medication',
  'pregnant',
];

/** `training_profiles.parq` (§2.2). Health data: owner-only, never in analytics. */
export interface ParqStored {
  answers: ParqAnswers;
  needs_clearance: boolean;
  answered_at: string;
}

/** `workout_plans.today_override` (swap day). */
export interface TodayOverride {
  date: string; // YYYY-MM-DD local
  plan_day_id: string;
}

/** `plan_exercises.set_type_defaults`. */
export interface SetTypeDefaults {
  last_set?: 'amrap';
}

/** `exercise_progress.last_decision` (§6.4). `before` = full state before evaluation (for re-finish). */
export interface ProgressDecision {
  reason: ProgressionReason;
  from_kg: number | null;
  to_kg: number | null;
  log_id: string;
  before: Omit<ExerciseProgressRow, 'last_decision' | 'updated_at'> | null;
}

/** `fitzy_training_proposals.validation` (§8.5). */
export interface ProposalValidation {
  attempts: number;
  errors: ValidationError[];
  fallback_template: TemplateKey | null;
}

// ============================================================================
// DB rows (migration 142). NUMERIC columns come back from PostgREST as numbers.
// ============================================================================

/** Columns 142 adds to `exercises` (legacy columns: see lib/types/exercise.ts). */
export interface ExerciseRow {
  id: string;
  name: string;
  slug: string | null;
  aliases: string[];
  primary_muscle: string | null; // legacy coarse
  secondary_muscles: string[]; // legacy coarse
  equipment: string | null; // legacy coarse
  movement: string | null; // legacy coarse
  tracking_type: WorkoutTrackingType;
  is_custom: boolean;
  created_by: string | null;
  is_public: boolean;
  is_deleted: boolean;
  created_at: string;
  updated_at: string;
  // 142
  movement_pattern: MovementPattern | null;
  primary_muscle_groups: MuscleGroup[];
  secondary_muscle_groups: MuscleGroup[];
  equipment_needed: Equipment[];
  level: ExerciseLevel | null;
  mechanic: Mechanic | null;
  laterality: Laterality | null;
  load_increment_kg: number | null;
  load_increment_lb: number | null;
  base_weight_kg: number | null;
  substitution_group: string | null;
  contraindications: Contraindication[];
  default_rep_ranges: DefaultRepRanges | null;
  is_core: boolean;
  sort_rank: number;
  media: ExerciseMediaStored | null;
  instructions: string[] | null;
  setup: string[] | null;
  cues: string[] | null;
  mistakes: string[] | null;
  safety: string[] | null;
  breathing: string[] | null;
  variations: StoredVariations | null;
  content_reviewed: boolean;
  content_reviewed_at: string | null;
  content_version: number;
  content_source: string | null;
}

export interface TrainingProfileRow {
  user_id: string;
  goal: TrainingGoal | null;
  experience: Experience | null;
  days_per_week: number | null;
  schedule_mode: ScheduleMode;
  weekdays: number[]; // ISO 1=Mon … 7=Sun
  session_minutes: SessionMinutes | null;
  preferred_time: string | null; // 'HH:MM:SS' from Postgres TIME
  reminders_enabled: boolean;
  timezone: string | null;
  equipment_profiles: EquipmentProfile[];
  active_equipment_profile: EquipmentProfileKey;
  limitations: Limitation[];
  parq: ParqStored | null;
  clearance_acknowledged_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkoutPlanRow {
  id: string;
  user_id: string;
  name: string;
  source: PlanSource;
  template_key: string | null;
  template_version: number | null;
  goal: TrainingGoal | null;
  status: PlanStatus;
  schedule_mode: ScheduleMode;
  rotation_index: number;
  block_weeks: number;
  deload_every_weeks: number | null;
  started_on: string | null;
  today_override: TodayOverride | null;
  skipped_on: string | null;
  deload_week_of: string | null;
  origin_proposal_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface PlanDayRow {
  id: string;
  plan_id: string;
  position: number;
  name: string;
  weekday: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlanExerciseRow {
  id: string;
  plan_day_id: string;
  exercise_id: string;
  position: number;
  superset_group: number | null;
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
  target_rir: number;
  rest_seconds: number;
  progression_rule: ProgressionRule;
  is_main: boolean;
  set_type_defaults: SetTypeDefaults | null;
  notes: string | null;
  substituted_from_exercise_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Columns 142 adds to `exercise_logs`. */
export interface ExerciseLogSessionColumns {
  plan_id: string | null;
  plan_day_id: string | null;
  status: SessionStatus;
  session_mode: SessionMode | null;
  perceived_effort: number | null; // 1–5
  summary: StoredSessionSummary | null;
  client_session_id: string | null;
  ended_at: string | null;
  last_activity_at: string | null;
}

/** The `exercise_logs` columns the session service reads/writes (legacy + 142). */
export interface SessionLogRow extends ExerciseLogSessionColumns {
  id: string;
  user_id: string;
  exercise_type: string;
  category: string;
  duration_minutes: number;
  calories_burned: number | null;
  exercise_date: string;
  started_at: string | null;
  source: string;
  effort_level: number | null;
  body_areas: string[] | null;
  notes: string | null;
  healthkit_workout_id: string | null;
  source_platform: string | null;
  is_deleted: boolean;
  counts_as_checkin: boolean;
  exercise_count: number | null;
  total_sets: number | null;
  total_volume_kg: number | null;
  has_exercise_log: boolean;
  created_at: string;
  updated_at: string;
}

export interface WorkoutExerciseRow {
  id: string;
  exercise_log_id: string;
  exercise_id: string;
  position: number;
  superset_group: number | null;
  notes: string | null;
  rest_seconds: number | null;
  created_at: string;
  // 142
  plan_exercise_id: string | null;
  effort: Effort | null;
  swapped_from_exercise_id: string | null;
  ended_reason: EndedReason | null;
  updated_at: string;
}

export interface ExerciseSetRow {
  id: string;
  workout_exercise_id: string;
  set_number: number;
  set_type: WorkoutSetType;
  reps: number | null;
  weight_kg: number | null;
  duration_seconds: number | null;
  distance_meters: number | null;
  rpe: number | null;
  is_completed: boolean;
  created_at: string;
  // 142
  target_reps: number | null;
  target_weight_kg: number | null;
  target_rir: number | null;
  target_seconds: number | null;
  completed_at: string | null;
  pain_flag: boolean;
  updated_at: string;
}

export interface PersonalRecordRow {
  id: string;
  user_id: string;
  exercise_id: string;
  kind: PrKind;
  /** kg (e1rm, weight, volume) | reps (reps_at_weight) | seconds (duration). */
  value: number;
  weight_kg: number | null;
  reps: number | null;
  /** null = baseline (first record; not celebrated). */
  previous_value: number | null;
  set_id: string | null;
  exercise_log_id: string;
  achieved_at: string;
  is_backfill: boolean;
  created_at: string;
}

export interface ExerciseProgressRow {
  user_id: string;
  exercise_id: string;
  /** '8-12' | '5-5' | 'dur' | 'reps:8-15' (§6.1). */
  rep_scheme: string;
  mode: ProgressionRule;
  calibrated: boolean;
  working_weight_kg: number | null;
  e1rm_kg: number | null;
  rep_min: number | null;
  rep_max: number | null;
  next_target_reps: number | null;
  next_target_seconds: number | null;
  best_total_reps_at_weight: number | null;
  stall_count: number;
  linear_miss_count: number;
  top_of_range_streak: number;
  increment_kg_override: number | null;
  last_evaluated_log_id: string | null;
  last_performed_at: string | null;
  last_deload_at: string | null;
  last_decision: ProgressDecision | null;
  updated_at: string;
}

export interface FitzyTrainingProposalRow {
  id: string;
  user_id: string;
  plan_id: string | null;
  kind: ProposalKind;
  source: ProposalSource;
  title: string;
  rationale: string | null;
  /** §8.6: `{ ops, base_plan_version }`, or `{ plan: PlanWrite }` for new_plan. */
  diff: ProposalDiff;
  status: ProposalStatus;
  week_of: string | null;
  supersedes_id: string | null;
  model: string | null;
  validation: ProposalValidation | null;
  expires_at: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkoutWeeklyRecapRow {
  user_id: string;
  week_of: string;
  /** §3.10 response body without proposals. */
  payload: Omit<WeeklyRecap, 'proposals'>;
  fitzy_note: string | null;
  note_source: RecapNoteSource | null;
  created_at: string;
  updated_at: string;
}

// ============================================================================
// API DTOs — shared shapes (§3.0), snake_case
// ============================================================================

/** Compact exercise used everywhere. Custom exercises have null taxonomy (except tracking_type). */
export interface ExerciseRef {
  id: string;
  slug: string | null;
  name: string;
  tracking_type: WorkoutTrackingType;
  movement_pattern: MovementPattern | null;
  primary_muscle_groups: MuscleGroup[];
  secondary_muscle_groups: MuscleGroup[];
  equipment_needed: Equipment[];
  level: ExerciseLevel | null;
  mechanic: Mechanic | null;
  laterality: Laterality | null;
  is_core: boolean;
  is_custom: boolean;
  has_media: boolean;
  /** Additive (1.2.0): the media has a looping demo (`media.animation_url`); still-only holds/stretches are false. */
  has_animation: boolean;
  /** Resolved `media.still` URL or null. */
  thumbnail_url: string | null;
  /** Additive (1.2.0): resolved looping demo URL (`media.animation`), or null (no media / still-only). */
  animation_url: string | null;
}

/** Library list item (§3.3). */
export interface LibraryItem extends ExerciseRef {
  available: boolean;
  contraindicated: boolean;
}

export interface LibraryListResponse {
  items: LibraryItem[];
  next_cursor: string | null;
}

/** Resolved media (§3.3). Null when no licensed media or EXERCISE_MEDIA_BASE_URL is unset. */
export interface ExerciseMediaDto {
  provider: MediaProvider | (string & {});
  background: string | null;
  still_url: string | null;
  still_width: number | null;
  still_height: number | null;
  animation_url: string | null;
  animation_format: string | null;
  animation_width: number | null;
  animation_height: number | null;
  animation_duration_ms: number | null;
  overlay_front_url: string | null;
  overlay_back_url: string | null;
  attribution: string | null;
}

export interface ExerciseRecordSummary {
  kind: PrKind;
  value: number;
  weight_kg: number | null;
  reps: number | null;
  achieved_at: string;
}

export interface ExerciseDetail extends ExerciseRef {
  aliases: string[];
  substitution_group: string | null;
  contraindications: Contraindication[];
  default_rep_ranges: DefaultRepRanges | null;
  load_increment_kg: number | null;
  load_increment_lb: number | null;
  base_weight_kg: number | null;
  instructions: string[] | null;
  setup: string[] | null;
  cues: string[] | null;
  mistakes: string[] | null;
  safety: string[] | null;
  breathing: string[] | null;
  variations: { easier: ExerciseRef[]; harder: ExerciseRef[] } | null;
  content_reviewed: boolean;
  media: ExerciseMediaDto | null;
}

export interface ExerciseForYou {
  available: boolean;
  contraindicated: boolean;
  last_performed_on: string | null;
  best_e1rm_kg: number | null;
  session_count: number;
  records: ExerciseRecordSummary[];
}

export interface LibraryDetailResponse {
  exercise: ExerciseDetail;
  for_you: ExerciseForYou;
}

export interface SubstituteItem extends LibraryItem {
  rank_reason: SubstituteRankReason;
}

export interface SubstitutesResponse {
  items: SubstituteItem[];
}

/** A prescribed load (engine output, §3.0 / §6). */
export interface Load {
  mode: LoadMode;
  weight_kg: number | null;
  display_unit: WeightUnit;
  /** In `display_unit`, already rounded (§6.2). Clients never re-round. */
  display_weight: number | null;
  reason: ProgressionReason | null;
  reason_text: string | null;
  /** Free user with an engine target withheld (Pro crown; never a fake number). */
  locked: boolean;
}

export interface PrescribedSet {
  set_number: number;
  set_type: WorkoutSetType;
  target_reps: number | null;
  target_weight_kg: number | null;
  display_weight: number | null;
  target_rir: number | null;
  target_seconds: number | null;
}

export interface LastTimeSet {
  set_type: WorkoutSetType;
  reps: number | null;
  weight_kg: number | null;
  duration_seconds: number | null;
}

export interface LastTime {
  exercise_log_id: string;
  date: string;
  sets: LastTimeSet[];
}

export type Caution =
  | { kind: 'pain_recent'; text: string }
  | { kind: 'recovering'; text: string };

/** One exercise of a day (Today, session start, summaries). */
export interface Prescription {
  plan_exercise_id: string | null;
  position: number;
  superset_group: number | null;
  is_main: boolean;
  exercise: ExerciseRef;
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
  target_rir: number;
  rest_seconds: number;
  progression_rule: ProgressionRule;
  load: Load;
  /** Warm-ups (set_type warmup) then `target_sets` working sets. */
  sets: PrescribedSet[];
  last_time: LastTime | null;
  caution: Caution | null;
  /** true only in a shortened Today response (§5.6) or when no substitute exists (§5.5). */
  dropped: boolean;
  drop_reason?: 'shortened' | 'no_equipment';
  /** On-the-fly re-adaptation (§5.5). */
  substituted_from?: ExerciseRef;
  substitution_reason?: SubstitutionReason;
  /** Reps/duration mode at the top with a harder variation available (§6.6). */
  suggest_variation?: ExerciseRef;
}

/** Plan exercise before it is saved (template preview, Fitzy proposal). */
export interface PlanDraftExercise {
  position: number;
  exercise: ExerciseRef;
  superset_group: number | null;
  target_sets: number;
  rep_min: number | null;
  rep_max: number | null;
  target_seconds: number | null;
  target_rir: number;
  rest_seconds: number;
  progression_rule: ProgressionRule;
  is_main: boolean;
  /** The template's original exercise when adaptation swapped it. */
  substituted_from: ExerciseRef | null;
  substitution_reason?: SubstitutionReason | null;
}

export interface PlanDraftDay {
  position: number;
  name: string;
  weekday: number | null;
  exercises: PlanDraftExercise[];
  estimated_minutes: number;
  focus_muscles: MuscleGroup[];
}

export interface PlanDraft {
  name: string;
  goal: TrainingGoal | null;
  schedule_mode: ScheduleMode;
  weekdays: number[];
  block_weeks: number;
  deload_every_weeks: number | null;
  days: PlanDraftDay[];
}

export interface PlanExercise extends PlanDraftExercise {
  /** plan_exercises.id */
  id: string;
  set_type_defaults: SetTypeDefaults | null;
  notes: string | null;
}

export interface PlanDay extends Omit<PlanDraftDay, 'exercises'> {
  id: string;
  notes: string | null;
  exercises: PlanExercise[];
}

/** Plan = PlanDraft + identity/state (§3.0). */
export interface Plan extends Omit<PlanDraft, 'days'> {
  id: string;
  source: PlanSource;
  template_key: string | null;
  template_version: number | null;
  status: PlanStatus;
  rotation_index: number;
  started_on: string | null;
  /** 1-based; null if never active. */
  week_number: number | null;
  version: number;
  created_at: string;
  updated_at: string;
  days: PlanDay[];
}

export type PlanListItem = Omit<Plan, 'days'> & { day_count: number; exercise_count: number };

export interface PlansListResponse {
  items: PlanListItem[];
  limits: { max_saved: number | null; saved: number };
}

export interface PlanResponse {
  plan: Plan;
}

// ============================================================================
// Training profile (§3.1)
// ============================================================================

export interface TrainingProfileDto {
  goal: TrainingGoal | null;
  experience: Experience | null;
  days_per_week: number | null;
  schedule_mode: ScheduleMode;
  weekdays: number[];
  session_minutes: SessionMinutes | null;
  /** 'HH:MM' local. */
  preferred_time: string | null;
  reminders_enabled: boolean;
  timezone: string | null;
  equipment_profiles: EquipmentProfile[];
  active_equipment_profile: EquipmentProfileKey;
  limitations: Limitation[];
  /** `answers` returned only to the owner (it is their data). */
  parq: { answers?: ParqAnswers; needs_clearance: boolean; answered_at: string } | null;
  clearance_acknowledged_at: string | null;
  unit: WeightUnit;
  completed_at: string | null;
  updated_at: string;
}

export interface TrainingProfilePrefill {
  goal: TrainingGoal | null;
  experience: Experience | null;
  days_per_week: number | null;
  unit: WeightUnit;
  timezone: string | null;
}

export interface TrainingProfileResponse {
  profile: TrainingProfileDto | null;
  prefill: TrainingProfilePrefill | null;
}

// ============================================================================
// Taxonomy (§3.2)
// ============================================================================

export interface TaxonomyResponse {
  version: number;
  muscle_groups: { key: MuscleGroup; label: string; region: MuscleRegion }[];
  equipment: { key: Equipment; label: string }[];
  movement_patterns: { key: MovementPattern; label: string }[];
  limitations: { key: Limitation; label: string }[];
  goals: { key: TrainingGoal; label: string }[];
  volume_bands: Record<Experience, [number, number]>;
}

// ============================================================================
// Templates (§3.4)
// ============================================================================

export interface TemplateSummary {
  key: TemplateKey;
  version: number;
  name: string;
  tagline: string;
  days_per_week: number;
  schedule_mode: ScheduleMode;
  level: ExerciseLevel;
  goal_fit: TrainingGoal[];
  equipment_fit: TemplateEquipmentFit;
  estimated_minutes: number;
  fits_profile: boolean;
  adaptations_needed: number;
}

export interface TemplatesListResponse {
  items: TemplateSummary[];
}

export interface TemplateAdaptation {
  day_position: number;
  position: number;
  from: ExerciseRef;
  /** null = dropped. */
  to: ExerciseRef | null;
  reason: SubstitutionReason;
}

export interface TemplateDetailResponse {
  template: TemplateSummary;
  preview: PlanDraft;
  adaptations: TemplateAdaptation[];
}

// ============================================================================
// Today (§3.6)
// ============================================================================

export interface ActiveSessionRef {
  client_session_id: string;
  id: string;
  started_at: string;
  plan_day_id: string | null;
  day_name: string | null;
}

export interface TodayResponse {
  date: string;
  kind: TodayKind;
  plan: { id: string; name: string; source: PlanSource; week_number: number | null; is_deload_week: boolean } | null;
  day: {
    id: string;
    name: string;
    position: number;
    focus_muscles: MuscleGroup[];
    estimated_minutes: number;
    shortened_to_minutes: number | null;
  } | null;
  exercises: Prescription[];
  next: { day_id: string; day_name: string; date: string | null } | null;
  active_session: ActiveSessionRef | null;
  /** Pro [P3]: today's primary muscles that are fatigued. */
  recovery: { warnings: { muscle: MuscleGroup; state: RecoveryState }[] } | null;
  auto_targets: { enabled: boolean; locked: boolean };
  actions: { can_shorten: boolean; can_swap: boolean; can_skip: boolean };
  /** Only when kind = done. */
  done_session_id?: string;
  /**
   * 1.2.0 Pro gate (§10): true when the caller lacks `workouts_training` — the kind is still
   * computed; the client renders the locked card and opens `paywall` instead of starting.
   * Never true for `in_progress` (a running session can always be resumed and finished).
   */
  locked?: boolean;
  /** Present when `locked` (trigger `workout_start`). */
  paywall?: WorkoutPaywall;
}

// ============================================================================
// Sessions (§3.7, §3.8)
// ============================================================================

export interface SessionSet {
  id: string;
  set_number: number;
  set_type: WorkoutSetType;
  reps: number | null;
  weight_kg: number | null;
  duration_seconds: number | null;
  distance_meters: number | null;
  rpe: number | null;
  is_completed: boolean;
  completed_at: string | null;
  target_reps: number | null;
  target_weight_kg: number | null;
  target_rir: number | null;
  target_seconds: number | null;
  pain_flag: boolean;
}

export interface SessionExercise {
  id: string;
  exercise: ExerciseRef;
  plan_exercise_id: string | null;
  position: number;
  superset_group: number | null;
  rest_seconds: number | null;
  effort: Effort | null;
  swapped_from_exercise_id: string | null;
  ended_reason: EndedReason | null;
  notes: string | null;
  sets: SessionSet[];
}

export interface Session {
  /** exercise_logs.id */
  id: string;
  client_session_id: string | null;
  status: SessionStatus;
  mode: SessionMode | null;
  plan_id: string | null;
  plan_day_id: string | null;
  day_name: string | null;
  started_at: string | null;
  ended_at: string | null;
  last_activity_at: string | null;
  duration_minutes: number;
  perceived_effort: number | null;
  shortened_to_minutes: number | null;
  exercises: SessionExercise[];
}

export interface SessionResponse {
  session: Session;
}

export interface SummaryPr {
  exercise: ExerciseRef;
  kind: PrKind;
  value: number;
  previous_value: number | null;
  weight_kg: number | null;
  reps: number | null;
  set_id: string | null;
}

export interface SummaryCompare {
  previous_log_id: string;
  previous_date: string;
  volume_delta_kg: number;
  sets_delta: number;
  duration_delta_minutes: number;
  same_day: boolean;
}

export interface SummaryFitzyNote {
  text: string;
  source: NoteSource;
}

export interface SessionSummary {
  version: 1;
  exercise_log_id: string;
  day_name: string | null;
  date: string;
  duration_minutes: number;
  active_seconds: number | null;
  sets_completed: number;
  working_sets: number;
  planned_sets: number;
  /** Σ reps × weight over completed working sets (warm-ups + assisted excluded). */
  volume_kg: number;
  exercises_completed: number;
  perceived_effort: number | null;
  /** Baselines (previous_value null) excluded. */
  prs: SummaryPr[];
  muscles: { muscle: MuscleGroup; hard_sets: number }[];
  compare: SummaryCompare | null;
  auto_closed: boolean;
  ended_due_to_pain: boolean;
  shortened_to_minutes: number | null;
  fitzy_note: SummaryFitzyNote | null;
}

/** `exercise_logs.summary` as stored (same shape; `planned_sets` etc. kept for replay). */
export type StoredSessionSummary = SessionSummary;

/** Legacy `DetectedPR` shape kept for code reuse in finish responses (§3.7). */
export interface LegacyDetectedPr {
  type: string;
  exercise_type: string;
  value: number;
  previous_value: number | null;
  unit: string;
}

export interface SessionFinishResponse {
  session: Session;
  summary: SessionSummary | null;
  new_personal_records?: LegacyDetectedPr[];
  /** Zero completed working sets → treated as abandon (§3.7 step 4). */
  discarded?: boolean;
}

export interface SessionDetailResponse {
  session: Session;
  summary: SessionSummary | null;
}

export interface ActiveSessionResponse {
  session: Session | null;
}

export interface SessionNoteResponse {
  note: SummaryFitzyNote;
}

/** Circle card payload (§3.7 share), snake_case like all system payloads. */
export interface WorkoutCardPayload {
  exercise_log_id: string;
  title: string;
  duration_minutes: number;
  exercise_count: number;
  set_count: number;
  pr_badges: { exercise_name: string; kind: PrKind }[];
  muscles: MuscleGroup[];
  sets_visible: boolean;
  /** Only when includeSets: working sets only. */
  exercises: { name: string; sets: { reps: number | null; weight_kg: number | null }[] }[] | null;
}

export const WORKOUT_CARD_RENDER_HINT = 'workout_card';

export interface SessionShareResponse {
  shared: { circle_id: string; message_id: string }[];
  skipped: { circle_id: string; reason: 'not_member' | (string & {}) }[];
}

// ============================================================================
// History, PRs, progress, volume (§3.9)
// ============================================================================

export interface HistoryItem {
  id: string;
  client_session_id: string | null;
  date: string;
  day_name: string | null;
  plan_name: string | null;
  duration_minutes: number;
  working_sets: number;
  volume_kg: number;
  pr_count: number;
  source: 'session' | 'log';
}

export interface HistoryResponse {
  items: HistoryItem[];
  next_cursor: string | null;
}

export interface PrTimelineItem {
  exercise: ExerciseRef;
  kind: PrKind;
  value: number;
  weight_kg: number | null;
  reps: number | null;
  previous_value: number | null;
  achieved_at: string;
  exercise_log_id: string;
}

export interface CurrentPr {
  exercise_id: string;
  kind: PrKind;
  value: number;
  weight_kg: number | null;
  reps: number | null;
  achieved_at: string;
}

export interface PrsResponse {
  items: PrTimelineItem[];
  current: CurrentPr[];
}

export interface ProgressEngineBlock {
  mode: ProgressionRule;
  working_weight_kg: number | null;
  rep_min: number | null;
  rep_max: number | null;
  stall_count: number;
  last_reason: ProgressionReason | null;
  last_reason_text: string | null;
}

export interface ProgressResponse {
  exercise: ExerciseRef;
  range: ProgressRange;
  best_set_series: { date: string; weight_kg: number; reps: number }[];
  volume_series: { date: string; volume_kg: number }[];
  /** Free: [] + locked.e1rm_series = true. */
  e1rm_series: { date: string; e1rm_kg: number }[];
  locked: { e1rm_series: boolean };
  /** Free: null (workouts_progression). */
  engine: ProgressEngineBlock | null;
}

export interface MuscleVolume {
  muscle: MuscleGroup;
  hard_sets: number;
  planned_sets?: number;
  status: VolumeStatus;
}

export interface VolumeResponse {
  week_of: string;
  band: { experience: Experience; min: number; max: number };
  /** All 19 muscles. */
  muscles: (MuscleVolume & { planned_sets: number })[];
}

// ============================================================================
// Recap (§3.10), proposals (§3.11, §8.6)
// ============================================================================

export interface RecapHighlight {
  kind: RecapHighlightKind;
  exercise: ExerciseRef | null;
  text: string;
}

export interface WeeklyRecap {
  week_of: string;
  sessions_done: number;
  sessions_planned: number | null;
  consistency_weeks: number;
  prs: { exercise: ExerciseRef; kind: PrKind; value: number }[];
  /** Free: null + locked. */
  volume: { band: { min: number; max: number }; muscles: MuscleVolume[] } | null;
  /** Free: null + locked. */
  e1rm_trends: { exercise: ExerciseRef; start_kg: number; end_kg: number }[] | null;
  highlights: RecapHighlight[];
  /** Free: [] + locked. */
  proposals: Proposal[];
  fitzy_note: { text: string; source: RecapNoteSource } | null;
  locked: { volume: boolean; e1rm_trends: boolean; proposals: boolean; fitzy_note: boolean };
}

/** Stored ops (server UUIDs, engine numbers). */
export type ProposalOp =
  | { op: 'swap_exercise'; plan_exercise_id: string; from_exercise_id: string; to_exercise_id: string }
  | {
      op: 'add_exercise';
      plan_day_id: string;
      position: number;
      exercise_id: string;
      target_sets: number;
      rep_min: number | null;
      rep_max: number | null;
      target_seconds: number | null;
      target_rir: number;
      rest_seconds: number;
      progression_rule: ProgressionRule;
      is_main: boolean;
      superset_group: number | null;
    }
  | { op: 'remove_exercise'; plan_exercise_id: string }
  | { op: 'move_exercise'; plan_exercise_id: string; to_plan_day_id: string; position: number }
  | { op: 'add_sets'; plan_exercise_id: string; delta: number }
  | { op: 'set_sets'; plan_exercise_id: string; target_sets: number }
  | { op: 'rename_day'; plan_day_id: string; name: string }
  | { op: 'deload_week'; week_of: string }
  | { op: 'set_started_on'; date: string }
  | { op: 'replace_plan'; plan: PlanWriteInput; activate: boolean; archive_current: boolean };

export type ProposalOpKind = ProposalOp['op'];

/**
 * "Something changed" (§8.10): what a message changes in the training profile. Every field is optional;
 * `{}` means a preference only. Applied when the person accepts the plan it came with.
 */
export interface ProfileDelta {
  /** Where they train now: switches the active equipment list. */
  location?: EquipmentProfileKey;
  /** The complete equipment list of the place they train (wins over add / remove). */
  equipment_only?: Equipment[];
  equipment_add?: Equipment[];
  equipment_remove?: Equipment[];
  days_per_week?: number;
  session_minutes?: SessionMinutes;
  goal?: TrainingGoal;
  /** Added only; a limitation is never removed from a message. */
  limitations_add?: Limitation[];
}

/** One line of the "what changed" list shown next to the new plan. `key` is open: clients ignore unknown keys. */
export interface ProfileChange {
  key: 'location' | 'equipment' | 'days_per_week' | 'weekdays' | 'session_minutes' | 'goal' | 'limitations';
  title: string;
  detail: string;
}

export interface ProposalProfilePart {
  delta: ProfileDelta;
  changes: ProfileChange[];
}

export type ProposalDiff =
  /** `target`: weekly proposals' kind target (plan_exercise_id / muscle / 'plan') for the §6.11 21-day decline rule. */
  | { ops: ProposalOp[]; base_plan_version: number | null; target?: string }
  /** `profile`: the training-profile change this plan was built for (§8.10), applied on accept. */
  | { plan: PlanWriteInput; profile?: ProposalProfilePart };

export interface Proposal {
  id: string;
  kind: ProposalKind;
  source: ProposalSource;
  status: ProposalStatus;
  plan_id: string | null;
  week_of: string | null;
  title: string;
  rationale: string | null;
  ops: ProposalOp[];
  /** PlanDraft for new_plan / new_block / reduce_days, else null. */
  preview: PlanDraft | null;
  /** Training-profile changes that accepting this suggestion also saves (§8.10). [] for every other suggestion. */
  profile_changes: ProfileChange[];
  expires_at: string | null;
  created_at: string;
}

export interface ProposalsListResponse {
  items: Proposal[];
}

export interface ProposalAcceptResponse {
  proposal: Proposal;
  plan: Plan;
}

export interface ProposalDeclineResponse {
  proposal: Proposal;
}

// ============================================================================
// Fitzy workout endpoints (§3.13, §8)
// ============================================================================

export interface FitzyPlanResponse {
  proposal: Proposal;
  /** true when the closest template was used (§8.5). */
  fallback: boolean;
}

export interface FitzyProposalEditResponse {
  proposal: Proposal | null;
  reply?: string;
}

export interface ExplainResponse {
  text: string;
  sections: { title: string; items: string[] }[];
  source: ExplainSource;
}

/** Validator result (§8.4). */
export const VALIDATION_CODES = [
  'V01_SCHEMA',
  'V02_UNKNOWN_EXERCISE',
  'V03_EQUIPMENT',
  'V04_CONTRAINDICATED',
  'V05_LEVEL',
  'V06_DAY_COUNT',
  'V07_EXERCISES_PER_DAY',
  'V08_MAINS',
  'V09_DUPLICATE',
  'V10_DURATION',
  'V11_VOLUME',
  'V12_TRACKING',
  'V13_TEXT',
  'V14_REFS',
] as const;
export type ValidationCode = (typeof VALIDATION_CODES)[number];

export interface ValidationError {
  code: ValidationCode;
  message: string;
  ref?: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

// ============================================================================
// Recovery (§6.10) [P3]
// ============================================================================

export interface RecoveryResponse {
  as_of: string;
  muscles: { muscle: MuscleGroup; score: number; state: RecoveryState }[];
  suggested_day: { day_id: string; day_name: string } | null;
}

// ============================================================================
// Home feed card props (§3.12.8)
// ============================================================================

export interface WorkoutTodayCardProps {
  kind: Extract<TodayKind, 'workout' | 'in_progress' | 'no_plan'>;
  day_name: string | null;
  focus_muscles: MuscleGroup[];
  estimated_minutes: number | null;
  /** ≤ 3; target_text e.g. "3 × 8–12 · 60 kg" or "3 × 8–12". */
  preview: { name: string; target_text: string }[];
  /** The live session's client session id (resume), else null. */
  active_session_id: string | null;
  /** Additive (§17): the plan day Start opens (workout) or the live session's day (in_progress). */
  plan_day_id: string | null;
}

// ============================================================================
// Request inputs (parsed from the camelCase wire by ./schemas.ts)
// ============================================================================

export type {
  PlanWriteInput,
  PlanWriteDayInput,
  PlanWriteExerciseInput,
  TrainingProfileUpdateInput,
  SessionExerciseWriteInput,
  SetWriteInput,
  SessionStartInput,
  SessionExercisesSyncInput,
  SessionFinishInput,
} from './schemas';

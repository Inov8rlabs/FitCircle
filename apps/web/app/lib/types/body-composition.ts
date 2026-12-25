// Body Composition — shared contract (FROZEN). docs/BODY_COMP_BUILD_CONTRACT.md §2.
// Owned by the backend; web pages and route handlers import DTO types + Zod schemas from here.
// Wire format is camelCase JSON. Canonical units: kg, kcal, percent-as-number (26.6). Clients
// convert kg↔lb (and HealthKit's 0–1 body-fat fraction ×100) at the UI/platform boundary only.
// Body-comp data is PRIVATE-ONLY: it must never appear in circles, feeds, leaderboards, or share cards.

import { z } from 'zod';

import type { FitzyAllowance, FoodScanAllowance } from '../usage/allowance';
import type { WorkoutsAccess } from '../workouts/types';

// ============================================================================
// Sources & feature keys
// ============================================================================

export const BODY_COMP_SOURCES = [
  'manual',
  'photo_scan',
  'healthkit',
  'health_connect',
  'dexa',
  'smart_scale',
] as const;
export type BodyCompSource = (typeof BODY_COMP_SOURCES)[number];

export type SubscriptionTier = 'free' | 'premium';

export const BODY_COMP_FEATURE_KEYS = [
  'body_comp_logging',
  'body_comp_photo_scan',
  'body_comp_trends',
  'body_comp_coach',
  'body_comp_segmental',
] as const;
export type BodyCompFeatureKey = (typeof BODY_COMP_FEATURE_KEYS)[number];

/** Pro gates seeded (dark) by migration 075, flipped live by 077. */
export const PRO_FEATURE_KEYS = [
  'food_ai_unlimited',
  'fitzy_unlimited',
  'history_extended',
  'circles_unlimited',
  'ads_removed',
  'data_export',
  'share_themes_custom',
  'streak_shields_bonus',
] as const;
export type ProFeatureKey = (typeof PRO_FEATURE_KEYS)[number];

/**
 * Workouts Pro gates (docs/WORKOUTS_SPEC.md §10.1), seeded `premium` by migration 142
 * (`workouts_training`, the 1.2.0 start/save gate: migration 144). Kept in sync with
 * `WORKOUT_FEATURE_KEYS` in lib/workouts/types.ts (asserted by the workouts integration test);
 * listed here so GET /api/mobile/entitlements always carries them (§3.12.7).
 */
export const WORKOUT_PRO_FEATURE_KEYS = [
  'workouts_ai_plans',
  'workouts_unlimited_plans',
  'workouts_progression',
  'workouts_analytics',
  'workouts_training',
] as const;

export const ALL_FEATURE_KEYS = [...BODY_COMP_FEATURE_KEYS, ...PRO_FEATURE_KEYS, ...WORKOUT_PRO_FEATURE_KEYS] as const;

// ============================================================================
// Entitlements (GET /api/mobile/entitlements and GET /api/entitlements)
// ============================================================================

export interface FeatureEntitlement {
  allowed: boolean;
  requiredTier: SubscriptionTier;
}

/** Daily quota numbers for display ("2 of 5 free scans"); null = unlimited. */
export interface EntitlementLimits {
  foodAiParsesPerDay: number | null;
  fitzyMessagesPerDay: number | null;
  maxActiveCreatedCircles: number | null;
  historyDays: number | null;
  /**
   * Additive (TRIAL_FIRST_SPEC §5): free users' LIFETIME AI food analyses (5) once
   * food_ai_unlimited is live; null for Pro / trial and while the gate is dark.
   */
  foodAiAnalysesTotal?: number | null;
  /** Additive: analyses left of foodAiAnalysesTotal (0 → open the paywall instead of uploading); null when not capped. */
  foodAiAnalysesRemaining?: number | null;
}

/** Subscription display state (cache of RevenueCat truth on profiles). */
export interface EntitlementSubscription {
  status: string | null;
  platform: string | null;
  productId: string | null;
  expiresAt: string | null;
  willRenew: boolean;
  /**
   * 'referral' = Pro time earned by inviting friends (docs/REFERRALS_SPEC.md);
   * 'rewarded_pass' = a Pro pass earned by watching a video (docs/REWARDED_PRO_SPEC.md §3.5).
   */
  source?: 'store' | 'referral' | 'complimentary' | 'rewarded_pass' | null;
  /** In a free trial right now (status 'trialing' with Pro access). ONBOARDING_V2 §3.2. */
  isTrial?: boolean;
  /** ISO-8601 end of the current free trial; null when not trialing. */
  trialEndsAt?: string | null;
}

/** `clientConfig.conversion` (docs/CONVERSION_SPRINT_SPEC.md §3.3). Every value comes from remote config. */
export interface EntitlementsConversionConfig {
  /** §8.1: 'all' = the free scan meter on every surface that starts a scan. */
  scanMeterSurfaces: 'legacy' | 'all';
  /** §8.2: trigger-specific paywall heroes. */
  triggerHeroes: boolean;
  /** §6.1: the first-meal result inside onboarding, and the longest wait for the analysis. */
  firstMealResult: { enabled: boolean; waitSeconds: number };
  /** §4: the comeback offer endpoints are worth calling for this person. */
  trialComeback: boolean;
  /** §6.2: the paywall may show "Tell Fitzy what changed" (the signed-in web reads it). */
  fitzyTile: boolean;
  /** §5: the web quiz funnel is live. */
  webFunnel: boolean;
}

export interface EntitlementsResponse {
  tier: SubscriptionTier;
  features: Record<string, FeatureEntitlement>;
  /** Added with subscriptions (additive — older clients ignore them). */
  limits?: EntitlementLimits;
  subscription?: EntitlementSubscription;
  /**
   * Master switch for the whole subscription surface (feature_flags row
   * 'subscriptions'). Clients hide every paywall/upgrade CTA when false.
   * Fail-CLOSED: absent or errored → false.
   */
  subscriptionsEnabled?: boolean;
  /**
   * Onboarding v2 hard gate (ONBOARDING_V2 §5.5): 'subscription_required' once a
   * hard-paywall (payload paywall "hard") user reached the paywall; stays set (re-lock on lapse) until an
   * admin release. Unknown → 'none' (fail open).
   */
  gate?: 'none' | 'subscription_required';
  /** gate === 'subscription_required' && tier !== 'premium' && subscriptionsEnabled. */
  locked?: boolean;
  /**
   * Home crown marker (1.1.0, USER_TARGETS_CONTRACT §4). marker: re-arm the dot for
   * the active offer; offerId: that offer (null = none, the client keeps its own schedule).
   */
  proBadge?: { marker: boolean; offerId: string | null };
  /** Earliest paid or trial start on record (ISO 8601), or null. */
  memberSince?: string | null;
  /**
   * 1.1.5 (docs/ENGAGEMENT_115_SPEC.md §2.3, §3.3): free allowances, computed for every tier
   * (Pro → mode 'unlimited'). Older clients ignore it.
   */
  allowances?: { foodScans: FoodScanAllowance; fitzy: FitzyAllowance };
  /** User-scoped client switches (1.1.5 + Wave 0), from remote config. */
  clientConfig?: {
    mealSharePrompt: boolean;
    streakSaveOffer: boolean;
    wave0Q5?: boolean;
    onboardingBlueprint?: boolean;
    starterSquad?: boolean;
    quickSave?: boolean;
    webWorkouts?: boolean;
    /**
     * Conversion sprint switches (docs/CONVERSION_SPRINT_SPEC.md §3.3). Present only for callers that
     * declared `conversion@1`. Absent = every feature of that spec is off on the client (no fallback).
     */
    conversion?: EntitlementsConversionConfig;
  };
  /**
   * Rewarded Pro pass (docs/REWARDED_PRO_SPEC.md §3.5): the countdown chip. Always present; {active:false} otherwise.
   * `keepPro` (CONVERSION_SPRINT_SPEC §3.3, §8.3): only for `conversion@1` callers holding an active pass while
   * `pass_keep_pro_hours` is above 0. The Keep Pro banner shows from `showFrom`; `serverTime` lets the client
   * correct its own clock.
   */
  proPass?: { active: boolean; expiresAt?: string; keepPro?: { showFrom: string; serverTime: string } };
  /**
   * Workouts 1.2.0 Pro gate (docs/WORKOUTS_SPEC.md §10.4). snake_case like every Workouts payload
   * (names fixed by WORKOUTS_PRO_GATE_CONTRACT §2). Omitted only when the lookup failed.
   */
  workouts_access?: WorkoutsAccess;
}

// ============================================================================
// Metric field validation (mirrors migration 071 CHECK ranges; wider fields get
// sane API-level bounds within their numeric(p,s) column precision)
// ============================================================================

// http(s) only: zod's .url() delegates to new URL(), which also accepts
// javascript:/data: schemes — those must never be stored and echoed back to a
// client that might render a photoUrl as an href/src.
const httpUrlSchema = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), { message: 'Only http(s) URLs are allowed' });

const weightKgSchema = z.number().min(20).max(400);
const bodyFatPctSchema = z.number().min(2).max(65);
const massKgSchema = z.number().positive().max(400);
const boneMassKgSchema = z.number().positive().max(99);
const visceralFatLevelSchema = z.number().positive().max(100);
const bmrKcalSchema = z.number().int().min(500).max(10000);

export const segmentalSegmentSchema = z.object({
  leanKg: z.number().positive().max(200),
  pctOfIdeal: z.number().positive().max(500).optional(),
});
export type SegmentalSegment = z.infer<typeof segmentalSegmentSchema>;

// Stored as given (display-only vendor construct) — no derivation, no advice.
export const segmentalDataSchema = z.object({
  trunk: segmentalSegmentSchema.optional(),
  leftArm: segmentalSegmentSchema.optional(),
  rightArm: segmentalSegmentSchema.optional(),
  leftLeg: segmentalSegmentSchema.optional(),
  rightLeg: segmentalSegmentSchema.optional(),
});
export type SegmentalData = z.infer<typeof segmentalDataSchema>;

// ============================================================================
// Tape measurements (migration 141, docs/BODY_MEASUREMENTS.md). Wire: camelCase cm values on
// `circumferences`; DB: body_composition_logs.circumferences jsonb with snake_case keys.
// ============================================================================

/** Wire key → stored jsonb key. Order = display order. */
export const CIRCUMFERENCE_FIELDS = {
  waistCm: 'waist_cm',
  hipsCm: 'hips_cm',
  chestCm: 'chest_cm',
  neckCm: 'neck_cm',
  leftArmCm: 'left_arm_cm',
  rightArmCm: 'right_arm_cm',
  leftThighCm: 'left_thigh_cm',
  rightThighCm: 'right_thigh_cm',
  leftCalfCm: 'left_calf_cm',
  rightCalfCm: 'right_calf_cm',
} as const;
export type CircumferenceKey = keyof typeof CIRCUMFERENCE_FIELDS;
export type Circumferences = Partial<Record<CircumferenceKey, number>>;

/**
 * X-Client-Features token: the client renders tape-only logs. Without it, GET /body-comp omits
 * logs that carry measurements but no weight / composition (shipped clients would show a blank
 * journal row). Every other field, `circumferences` included, is returned to every client.
 */
export const BODY_MEASUREMENTS_FEATURE = 'body_measurements';

export const CIRCUMFERENCE_MIN_CM = 10;
export const CIRCUMFERENCE_MAX_CM = 300;

const circumferenceCmSchema = z
  .number()
  .min(CIRCUMFERENCE_MIN_CM)
  .max(CIRCUMFERENCE_MAX_CM)
  .transform((n) => Math.round(n * 100) / 100);

/**
 * `circumferences` on create / update: every key optional, cm, 10–300, rounded to 2 decimals.
 * Unknown keys are stripped (reported by the dropped-keys alarm). An object with no values
 * (`{}`, or only nulls) means "none" → null.
 */
export const circumferencesSchema = z
  .object(
    Object.fromEntries(Object.keys(CIRCUMFERENCE_FIELDS).map((k) => [k, circumferenceCmSchema.optional()])) as Record<
      CircumferenceKey,
      z.ZodOptional<typeof circumferenceCmSchema>
    >
  )
  .transform((v): Circumferences | null => {
    const out: Circumferences = {};
    for (const key of Object.keys(CIRCUMFERENCE_FIELDS) as CircumferenceKey[]) {
      if (v[key] != null) out[key] = v[key];
    }
    return Object.keys(out).length > 0 ? out : null;
  });

/** The four "core" metrics — at least one must be present on every log (DB CHECK mirrors this). */
export const BODY_COMP_CORE_METRICS = [
  'weightKg',
  'bodyFatPct',
  'skeletalMuscleMassKg',
  'fatMassKg',
] as const;

function hasAtLeastOneCoreMetric(v: {
  weightKg?: number | null;
  bodyFatPct?: number | null;
  skeletalMuscleMassKg?: number | null;
  fatMassKg?: number | null;
}): boolean {
  return (
    v.weightKg != null || v.bodyFatPct != null || v.skeletalMuscleMassKg != null || v.fatMassKg != null
  );
}

/** A log may also be tape measurements only (migration 141 relaxed body_comp_has_metric). */
function hasCoreMetricOrMeasurements(v: Parameters<typeof hasAtLeastOneCoreMetric>[0] & { circumferences?: Circumferences | null }): boolean {
  return hasAtLeastOneCoreMetric(v) || v.circumferences != null;
}

// ============================================================================
// CRUD DTOs
// ============================================================================

export const bodyCompCreateSchema = z
  .object({
    measuredAt: z.string().datetime({ offset: true }),
    source: z.enum(BODY_COMP_SOURCES),
    weightKg: weightKgSchema.optional(),
    bodyFatPct: bodyFatPctSchema.optional(),
    fatMassKg: massKgSchema.optional(),
    skeletalMuscleMassKg: massKgSchema.optional(),
    leanBodyMassKg: massKgSchema.optional(),
    bodyWaterKg: massKgSchema.optional(),
    boneMassKg: boneMassKgSchema.optional(),
    visceralFatLevel: visceralFatLevelSchema.optional(),
    bmrKcal: bmrKcalSchema.optional(),
    segmental: segmentalDataSchema.optional(),
    circumferences: circumferencesSchema.optional(),
    notes: z.string().max(2000).optional(),
    photoUrls: z.array(httpUrlSchema).max(3).optional(),
    sourceExternalId: z.string().min(1).max(255).optional(),
  })
  .refine(hasCoreMetricOrMeasurements, {
    message: 'At least one of weightKg, bodyFatPct, skeletalMuscleMassKg, fatMassKg or circumferences is required',
  });
export type BodyCompCreate = z.infer<typeof bodyCompCreateSchema>;

// Partial update. `null` clears an optional metric (the ≥1-core-metric rule is
// re-checked server-side against the merged row).
export const bodyCompUpdateSchema = z
  .object({
    measuredAt: z.string().datetime({ offset: true }).optional(),
    weightKg: weightKgSchema.nullable().optional(),
    bodyFatPct: bodyFatPctSchema.nullable().optional(),
    fatMassKg: massKgSchema.nullable().optional(),
    skeletalMuscleMassKg: massKgSchema.nullable().optional(),
    leanBodyMassKg: massKgSchema.nullable().optional(),
    bodyWaterKg: massKgSchema.nullable().optional(),
    boneMassKg: boneMassKgSchema.nullable().optional(),
    visceralFatLevel: visceralFatLevelSchema.nullable().optional(),
    bmrKcal: bmrKcalSchema.nullable().optional(),
    segmental: segmentalDataSchema.nullable().optional(),
    /** Replaces the stored measurements as a whole; null or {} clears them. */
    circumferences: circumferencesSchema.nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });
export type BodyCompUpdate = z.infer<typeof bodyCompUpdateSchema>;

export const bodyCompListQuerySchema = z.object({
  start: z.string().datetime({ offset: true }).optional(),
  end: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().datetime({ offset: true }).optional(),
});
export type BodyCompListQuery = z.infer<typeof bodyCompListQuerySchema>;

/** Which fields the SERVER computed (fat mass from weight×BF%, lean mass from weight−fat). */
export interface BodyCompDerivedFlags {
  fatMassKg?: boolean;
  leanBodyMassKg?: boolean;
}

export interface BodyCompLog {
  id: string;
  measuredAt: string;
  weightKg?: number;
  bodyFatPct?: number;
  fatMassKg?: number;
  skeletalMuscleMassKg?: number;
  leanBodyMassKg?: number;
  bodyWaterKg?: number;
  boneMassKg?: number;
  visceralFatLevel?: number;
  bmrKcal?: number;
  segmental?: SegmentalData;
  /** Tape measurements in cm (migration 141); absent when none were logged. */
  circumferences?: Circumferences;
  /** waistCm / profile height_cm, 2 decimals; only when both are known. */
  waistToHeightRatio?: number;
  source: BodyCompSource;
  notes?: string;
  photoUrls?: string[];
  createdAt: string;
  updatedAt: string;
  derived: BodyCompDerivedFlags;
}

export interface BodyCompListResponse {
  logs: BodyCompLog[];
  hasMore: boolean;
  nextBefore: string | null;
}

// ============================================================================
// Platform import (POST /api/mobile/body-comp/import)
// ============================================================================

export const bodyCompImportItemSchema = z.object({
  externalId: z.string().min(1).max(255),
  measuredAt: z.string().datetime({ offset: true }),
  weightKg: weightKgSchema.optional(),
  bodyFatPct: bodyFatPctSchema.optional(),
  leanBodyMassKg: massKgSchema.optional(),
  bmrKcal: bmrKcalSchema.optional(),
});
export type BodyCompImportItem = z.infer<typeof bodyCompImportItemSchema>;

export const bodyCompImportRequestSchema = z.object({
  platform: z.enum(['healthkit', 'health_connect']),
  items: z.array(bodyCompImportItemSchema).max(500),
});
export type BodyCompImportRequest = z.infer<typeof bodyCompImportRequestSchema>;

/** Why one imported sample did not land in a log row. */
export type BodyCompImportSkipReason =
  | 'invalid_item'        // externalId / measuredAt missing or malformed
  | 'no_valid_metric'     // no metric, or every metric was out of range
  | 'already_imported'    // externalId already stored
  | 'deleted_by_user'     // the user deleted this imported entry (tombstone)
  | 'no_counted_metric'   // cluster holds only lean mass / BMR and no row to merge into yet
  | 'unchanged'           // re-sent sample, the stored row already has these values
  | 'rejected_by_storage'; // the database refused the values (constraint / range)

/** Per-sample outcome, aligned by index with the items passed to importBatch. */
export interface BodyCompImportItemOutcome {
  externalId: string;
  imported: boolean;
  reason?: BodyCompImportSkipReason;
}

export interface BodyCompImportResult {
  received: number;
  imported: number; // landed in a log row (new row or merged into a same-window row)
  skipped: number;  // externalId already imported, or item carried no metrics
  /** Additive (service-level): one outcome per item, same order as the request. */
  outcomes?: BodyCompImportItemOutcome[];
}

/** Additive wire fields of POST /body-comp/import (older clients ignore them). */
export interface BodyCompImportSkippedItem {
  index: number; // position in the request's `items`
  externalId?: string;
  reason: BodyCompImportSkipReason;
}

export interface BodyCompImportDroppedMetric {
  index: number;
  externalId: string;
  fields: string[]; // metric keys that were out of range and ignored; the rest imported
}

// ============================================================================
// Trends (GET /api/mobile/body-comp/trends)
// ============================================================================

export const bodyCompTrendsQuerySchema = z.object({
  lookbackDays: z.coerce.number().int().min(28).max(730).default(180),
});
export type BodyCompTrendsQuery = z.infer<typeof bodyCompTrendsQuerySchema>;

export type BodyCompTrendState =
  | 'recomposition'
  | 'losing'
  | 'gaining'
  | 'steady'
  | 'insufficient_data';

export interface BodyCompTrendPoint {
  date: string; // YYYY-MM-DD
  weightKgSmoothed?: number;
  fatMassKg?: number;
  skeletalMuscleMassKg?: number;
  bodyFatPct?: number;
  /** Tape waist (cm) logged that day (migration 141). */
  waistCm?: number;
}

export interface BodyCompDelta {
  metric: string; // camelCase metric name, e.g. 'bodyFatPct'
  delta: number;
  withinNoise: boolean;
}

export interface BodyCompProjection {
  goalBodyFatPct: number;
  earliestDate: string; // YYYY-MM-DD — at the 1% BW/week clamp
  latestDate: string;   // YYYY-MM-DD — at the 0.5% BW/week clamp
}

export interface BodyCompInsight {
  id: string;
  headline: string;
  detail: string;
}

export interface BodyCompTrends {
  state: BodyCompTrendState;
  series: BodyCompTrendPoint[];
  latestVsPrevious: BodyCompDelta[];
  projection: BodyCompProjection | null;
  insights: BodyCompInsight[]; // server-written, body-neutral — clients render verbatim
  disclaimer: string;
}

// ============================================================================
// Photo-parse draft (POST /api/mobile/body-comp/photo-parse) — draft only; the
// user confirms and the client then calls POST /body-comp with source 'photo_scan'.
// ============================================================================

export interface BodyCompDraftMetric {
  value: number;
  confidence: number; // 0..1
}

export interface BodyCompDraftMetrics {
  weightKg?: BodyCompDraftMetric;
  bodyFatPct?: BodyCompDraftMetric;
  fatMassKg?: BodyCompDraftMetric;
  skeletalMuscleMassKg?: BodyCompDraftMetric;
  bodyWaterKg?: BodyCompDraftMetric;
  boneMassKg?: BodyCompDraftMetric;
  visceralFatLevel?: BodyCompDraftMetric;
  bmrKcal?: BodyCompDraftMetric;
}

// overallConfidence < 0.6 → clients fall back to the manual form pre-filled with
// whatever parsed (same rule as nutrition photo-parse).
export interface BodyCompDraft {
  measuredAt: string | null; // extracted from the sheet; user confirms/edits
  metrics: BodyCompDraftMetrics;
  segmental: SegmentalData | null;
  overallConfidence: number; // 0..1
  warnings: string[];
  model: string;
  cached: boolean;
}

// ============================================================================
// Photo-parse internals (AI layer) — added by the AI-layer build; NOT part of
// the frozen wire contract. This is the Zod schema the vision model's raw
// output is validated against (generateText + Output.object) before the
// service cross-validates it and shapes the frozen BodyCompDraft above.
// ============================================================================

// Per-request / per-day caps for the vision parse (contract §2: daily soft cap 10,
// 1–3 images). Shared by the service and the route so they cannot drift.
export const BODY_COMP_PHOTO_PARSE_DAILY_SOFT_CAP = 10;
export const BODY_COMP_PHOTO_PARSE_MAX_IMAGES = 3;

// Robustness clamps at the model-output boundary (same rationale as the nutrition
// parse schemas): a single hallucinated field must be corrected, not fail the whole
// parse, and a glitchy confidence must never read as HIGH confidence.
const toFiniteNumber = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
// 0..1, clamped (per-metric and overall confidence).
const parseConfidence = z.preprocess(
  (v) => Math.min(1, Math.max(0, toFiniteNumber(v))),
  z.number().min(0).max(1)
);
// Any finite number; non-finite coerces to 0 and the service drops non-positive values.
const parseValue = z.preprocess(toFiniteNumber, z.number());

export const bodyCompParsedMetricSchema = z.object({
  value: parseValue.describe('The printed value, already in canonical units (kg / percent-number / kcal / level)'),
  confidence: parseConfidence.describe('0..1 confidence that this value was READ correctly from the image'),
});
export type BodyCompParsedMetric = z.infer<typeof bodyCompParsedMetricSchema>;

const parsedMetricOrNull = bodyCompParsedMetricSchema.nullable();

export const bodyCompParsedSegmentSchema = z.object({
  leanKg: parseValue.describe('Segment lean mass in kg'),
  pctOfIdeal: parseValue.nullable().describe('Printed % of ideal/standard for the segment; null if absent'),
});

/**
 * Raw vision-model output for one InBody printout / InBody app screenshot / DEXA
 * summary. `leanBodyMassKg` is extracted for server-side cross-checks ONLY — the
 * frozen BodyCompDraft.metrics deliberately has no lean field (the CRUD layer
 * derives lean mass on commit).
 */
export const bodyCompParseResultSchema = z.object({
  measuredAt: z
    .string()
    .nullable()
    .describe('Test date/time printed on the sheet as ISO 8601; null when no date is visible'),
  metrics: z.object({
    weightKg: parsedMetricOrNull,
    bodyFatPct: parsedMetricOrNull,
    fatMassKg: parsedMetricOrNull,
    skeletalMuscleMassKg: parsedMetricOrNull,
    leanBodyMassKg: parsedMetricOrNull.describe(
      'Lean Body Mass / Fat-Free Mass — used server-side for cross-checks only'
    ),
    bodyWaterKg: parsedMetricOrNull,
    boneMassKg: parsedMetricOrNull,
    visceralFatLevel: parsedMetricOrNull,
    bmrKcal: parsedMetricOrNull,
  }),
  segmental: z
    .object({
      trunk: bodyCompParsedSegmentSchema.nullable(),
      leftArm: bodyCompParsedSegmentSchema.nullable(),
      rightArm: bodyCompParsedSegmentSchema.nullable(),
      leftLeg: bodyCompParsedSegmentSchema.nullable(),
      rightLeg: bodyCompParsedSegmentSchema.nullable(),
    })
    .nullable()
    .describe('Per-segment lean analysis when printed; null when the sheet has none'),
  overallConfidence: parseConfidence.describe('Confidence in the extraction as a whole'),
  warnings: z.array(z.string()).describe('Anything the user should double-check; empty when clean'),
});
export type BodyCompParseResult = z.infer<typeof bodyCompParseResultSchema>;

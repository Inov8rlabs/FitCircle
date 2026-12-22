/**
 * Workouts — zod request schemas (docs/WORKOUTS_SPEC.md §3). Request bodies and query params are
 * camelCase (§0); responses are snake_case (./types.ts).
 *
 * Schemas validate shape, ranges and in-body consistency only. Rules that need the database or
 * the merged stored state (exercise visibility, plan limits, "complete requires goal…" on a
 * partial profile update, Monday-ness of `week`) live in the services.
 */

import { z } from 'zod';

import {
  EFFORTS,
  ENDED_REASONS,
  EQUIPMENT,
  EQUIPMENT_PROFILE_KEYS,
  EXPERIENCES,
  HEALTH_LINK_PLATFORMS,
  LEVELS,
  LIMITATIONS,
  MOVEMENT_PATTERNS,
  MUSCLE_GROUPS,
  PLAN_STATUSES,
  PROGRESS_RANGES,
  PROGRESSION_RULES,
  PROPOSAL_DECLINE_REASONS,
  PROPOSAL_STATUSES,
  REP_RANGE_KEYS,
  SCHEDULE_MODES,
  SESSION_MAX_EXERCISES,
  SESSION_MAX_SETS_PER_EXERCISE,
  SESSION_MINUTES,
  SESSION_MODES,
  SUBSTITUTE_REASONS,
  TRAINING_GOALS,
  WEIGHT_UNITS,
  WORKOUT_SET_TYPES,
  WORKOUT_TRACKING_TYPES,
  FITZY_REQUEST_MAX_CHARS,
  PLAN_MAX_DAYS,
  PLAN_MAX_EXERCISES_PER_DAY,
} from './types';

// ============================================================================
// Primitives
// ============================================================================

export const movementPatternSchema = z.enum(MOVEMENT_PATTERNS);
export const muscleGroupSchema = z.enum(MUSCLE_GROUPS);
export const equipmentSchema = z.enum(EQUIPMENT);
export const trackingTypeSchema = z.enum(WORKOUT_TRACKING_TYPES);
export const setTypeSchema = z.enum(WORKOUT_SET_TYPES);
export const levelSchema = z.enum(LEVELS);
export const limitationSchema = z.enum(LIMITATIONS);
export const trainingGoalSchema = z.enum(TRAINING_GOALS);
export const experienceSchema = z.enum(EXPERIENCES);
export const scheduleModeSchema = z.enum(SCHEDULE_MODES);
export const equipmentProfileKeySchema = z.enum(EQUIPMENT_PROFILE_KEYS);
export const progressionRuleSchema = z.enum(PROGRESSION_RULES);
export const sessionModeSchema = z.enum(SESSION_MODES);
export const effortSchema = z.enum(EFFORTS);
export const endedReasonSchema = z.enum(ENDED_REASONS);
export const weightUnitSchema = z.enum(WEIGHT_UNITS);
export const repRangeKeySchema = z.enum(REP_RANGE_KEYS);

/** One of 20/30/45/60/75/90 (§1.1). */
export const sessionMinutesSchema = z
  .number()
  .int()
  .refine((n) => (SESSION_MINUTES as readonly number[]).includes(n), {
    message: `Must be one of ${SESSION_MINUTES.join(', ')}`,
  });

/** ISO weekday 1=Mon … 7=Sun. */
export const isoWeekdaySchema = z.number().int().min(1).max(7);

/** YYYY-MM-DD that is a real calendar date. */
export const localDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Not a valid date');

/** Local wall-clock time "HH:MM" (24 h). */
export const localTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM');

/** ISO-8601 timestamp with offset or Z. */
export const timestampSchema = z.string().datetime({ offset: true });

/** IANA zone name (shape only; resolution with fallbacks happens in the service). */
export const timezoneSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_+\-/]+$/, 'Invalid time zone');

/**
 * Client-generated ids are compared with Postgres' lowercase uuid text in JS (snapshot pruning,
 * catalog / plan lookups), so every uuid input is normalized to lowercase. An uppercase id (iOS
 * `UUID().uuidString`) would otherwise prune the rows it just wrote.
 */
const uuid = z
  .string()
  .uuid()
  .transform((s) => s.toLowerCase());

const uniqueBy = <T>(items: T[], key: (t: T) => unknown) => new Set(items.map(key)).size === items.length;

/** Comma-separated query param → validated enum array (empty / missing → undefined). */
function csvEnum<T extends string>(values: readonly [T, ...T[]]) {
  const item = z.enum(values);
  return z
    .string()
    .max(500)
    .optional()
    .transform((raw, ctx) => {
      if (raw == null || raw.trim() === '') return undefined;
      const parts = [...new Set(raw.split(',').map((p) => p.trim()).filter(Boolean))];
      const out: T[] = [];
      for (const p of parts) {
        const r = item.safeParse(p);
        if (!r.success) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown value '${p}'` });
          return z.NEVER;
        }
        out.push(r.data);
      }
      return out;
    });
}

/** '1' | '0' query flag → boolean (missing → undefined so the route applies its default). */
const flagSchema = z
  .enum(['1', '0', 'true', 'false'])
  .optional()
  .transform((v) => (v == null ? undefined : v === '1' || v === 'true'));

const intParam = (min: number, max: number, dflt: number) =>
  z.coerce.number().int().min(min).max(max).optional().default(dflt);

// ============================================================================
// §3.1 Training profile — PUT /api/mobile/workouts/profile (partial upsert)
// ============================================================================

export const parqAnswersSchema = z.object({
  heartCondition: z.boolean(),
  chestPain: z.boolean(),
  dizziness: z.boolean(),
  doctorLimited: z.boolean(),
  boneJoint: z.boolean(),
  bpMedication: z.boolean(),
  pregnant: z.boolean(),
});

export const equipmentProfileInputSchema = z.object({
  key: equipmentProfileKeySchema,
  equipment: z
    .array(equipmentSchema)
    .max(EQUIPMENT.length)
    .transform((list) => [...new Set(list)]),
});

export const trainingProfileUpdateSchema = z
  .object({
    goal: trainingGoalSchema.nullable().optional(),
    experience: experienceSchema.nullable().optional(),
    daysPerWeek: z.number().int().min(1).max(7).nullable().optional(),
    scheduleMode: scheduleModeSchema.optional(),
    weekdays: z
      .array(isoWeekdaySchema)
      .max(7)
      .refine((w) => uniqueBy(w, (x) => x), 'Weekdays must be distinct')
      .optional(),
    sessionMinutes: sessionMinutesSchema.nullable().optional(),
    preferredTime: localTimeSchema.nullable().optional(),
    remindersEnabled: z.boolean().optional(),
    /** Entries merge by key (§3.1). */
    equipmentProfiles: z
      .array(equipmentProfileInputSchema)
      .max(EQUIPMENT_PROFILE_KEYS.length)
      .refine((p) => uniqueBy(p, (x) => x.key), 'One entry per key')
      .optional(),
    activeEquipmentProfile: equipmentProfileKeySchema.optional(),
    limitations: z
      .array(limitationSchema)
      .max(LIMITATIONS.length)
      .transform((l) => [...new Set(l)])
      .optional(),
    parq: parqAnswersSchema.optional(),
    clearanceAcknowledged: z.boolean().optional(),
    unit: weightUnitSchema.optional(),
    complete: z.boolean().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    // In-body check only; the service re-checks against the merged stored profile.
    if (
      b.scheduleMode === 'fixed' &&
      b.weekdays !== undefined &&
      typeof b.daysPerWeek === 'number' &&
      b.weekdays.length !== b.daysPerWeek
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['weekdays'],
        message: 'Fixed schedule needs one weekday per training day',
      });
    }
  });
export type TrainingProfileUpdateInput = z.infer<typeof trainingProfileUpdateSchema>;

// ============================================================================
// §3.5 Plans — PlanWrite
// ============================================================================

export const planWriteExerciseSchema = z
  .object({
    id: uuid.optional(),
    exerciseId: uuid,
    supersetGroup: z.number().int().min(1).max(20).nullable().optional(),
    targetSets: z.number().int().min(1).max(10).optional().default(3),
    repMin: z.number().int().min(1).max(100).nullable().optional(),
    repMax: z.number().int().min(1).max(100).nullable().optional(),
    targetSeconds: z.number().int().min(5).max(3600).nullable().optional(),
    /** Default 2 (§3.5). */
    targetRir: z.number().min(0).max(5).multipleOf(0.5).optional().default(2),
    /** Omitted → §6.12 default (service; depends on the exercise). */
    restSeconds: z.number().int().min(0).max(600).optional(),
    /** Omitted → §6.1 default (service; depends on the exercise + plan). */
    progressionRule: progressionRuleSchema.optional(),
    isMain: z.boolean().optional().default(false),
    setTypeDefaults: z.object({ lastSet: z.literal('amrap').optional() }).strict().nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  })
  .superRefine((e, ctx) => {
    if (e.repMin != null && e.repMax != null && e.repMax < e.repMin) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['repMax'], message: 'repMax must be ≥ repMin' });
    }
    if (e.repMin == null && e.targetSeconds == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repMin'],
        message: 'Set a rep range (repMin) or a time target (targetSeconds)',
      });
    }
  });
export type PlanWriteExerciseInput = z.infer<typeof planWriteExerciseSchema>;

export const planWriteDaySchema = z.object({
  id: uuid.optional(),
  name: z.string().trim().min(1).max(30),
  weekday: isoWeekdaySchema.nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  exercises: z.array(planWriteExerciseSchema).min(1).max(PLAN_MAX_EXERCISES_PER_DAY),
});
export type PlanWriteDayInput = z.infer<typeof planWriteDaySchema>;

const planWriteObject = z.object({
  name: z.string().trim().min(1).max(60),
  goal: trainingGoalSchema.nullable().optional(),
  scheduleMode: scheduleModeSchema.optional().default('rotation'),
  weekdays: z.array(isoWeekdaySchema).max(7).optional().default([]),
  blockWeeks: z.number().int().min(4).max(8).optional().default(6),
  deloadEveryWeeks: z.number().int().min(4).max(8).nullable().optional(),
  activate: z.boolean().optional().default(false),
  days: z.array(planWriteDaySchema).min(1).max(PLAN_MAX_DAYS),
});

type PlanWriteShape = z.infer<typeof planWriteObject>;

function refinePlanWrite(p: PlanWriteShape, ctx: z.RefinementCtx) {
  if (p.scheduleMode === 'fixed') {
    const weekdays = p.days.map((d) => d.weekday);
    if (weekdays.some((w) => w == null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['days'], message: 'Fixed schedule needs a weekday on every day' });
    } else if (!uniqueBy(weekdays, (w) => w)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['days'], message: 'Each day needs a different weekday' });
    }
  }
  const dayIds = p.days.map((d) => d.id).filter(Boolean);
  if (!uniqueBy(dayIds, (x) => x)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['days'], message: 'Duplicate day id' });
  }
  const exIds = p.days.flatMap((d) => d.exercises.map((e) => e.id)).filter(Boolean);
  if (!uniqueBy(exIds, (x) => x)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['days'], message: 'Duplicate exercise id' });
  }
}

export const planWriteSchema = planWriteObject.superRefine(refinePlanWrite);
export type PlanWriteInput = z.infer<typeof planWriteSchema>;

/** "Save last workout as a routine" (§3.5). */
export const planFromLogSchema = z.object({
  fromExerciseLogId: uuid,
  name: z.string().trim().min(1).max(60).optional(),
});
export type PlanFromLogInput = z.infer<typeof planFromLogSchema>;

/** POST /plans: PlanWrite, or `{ fromExerciseLogId, name? }`. */
export const planCreateSchema = z.union([planFromLogSchema.strict(), planWriteSchema]);
export type PlanCreateInput = z.infer<typeof planCreateSchema>;
export const isPlanFromLog = (b: PlanCreateInput): b is PlanFromLogInput => 'fromExerciseLogId' in b;

/** PUT /plans/{id}: PlanWrite + version (optimistic concurrency). */
export const planReplaceSchema = planWriteObject
  .extend({ version: z.number().int().min(1) })
  .superRefine(refinePlanWrite);
export type PlanReplaceInput = z.infer<typeof planReplaceSchema>;

/** PATCH /plans/{id}/exercises/{planExerciseId} (§3.5). */
export const planExercisePatchSchema = z
  .object({
    exerciseId: uuid.optional(),
    targetSets: z.number().int().min(1).max(10).optional(),
    repMin: z.number().int().min(1).max(100).nullable().optional(),
    repMax: z.number().int().min(1).max(100).nullable().optional(),
    targetSeconds: z.number().int().min(5).max(3600).nullable().optional(),
    targetRir: z.number().min(0).max(5).multipleOf(0.5).optional(),
    restSeconds: z.number().int().min(0).max(600).optional(),
    isMain: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to update')
  .refine((b) => b.repMin == null || b.repMax == null || b.repMax >= b.repMin, {
    path: ['repMax'],
    message: 'repMax must be ≥ repMin',
  });
export type PlanExercisePatchInput = z.infer<typeof planExercisePatchSchema>;

/** POST /plans/{id}/reorder (§3.5). */
export const planReorderSchema = z
  .object({
    days: z
      .array(
        z.object({
          id: uuid,
          exerciseIds: z
            .array(uuid)
            .max(PLAN_MAX_EXERCISES_PER_DAY * PLAN_MAX_DAYS)
            .refine((ids) => uniqueBy(ids, (x) => x), 'Duplicate exercise id')
            .optional(),
        })
      )
      .min(1)
      .max(PLAN_MAX_DAYS),
  })
  .refine((b) => uniqueBy(b.days, (d) => d.id), { path: ['days'], message: 'Duplicate day id' });
export type PlanReorderInput = z.infer<typeof planReorderSchema>;

/** POST /plans/{id}/activate (§3.5). */
export const planActivateSchema = z.object({ startOn: localDateSchema.optional() }).strict();
export type PlanActivateInput = z.infer<typeof planActivateSchema>;

/** GET /plans?status=active,inactive */
export const plansListQuerySchema = z.object({
  status: csvEnum(PLAN_STATUSES).transform((s) => s ?? (['active', 'inactive'] as const).slice()),
});

// ============================================================================
// §3.4 Templates
// ============================================================================

export const templateInstantiateSchema = z
  .object({
    activate: z.boolean().optional().default(true),
    name: z.string().trim().min(1).max(60).optional(),
    scheduleMode: scheduleModeSchema.optional(),
    weekdays: z
      .array(isoWeekdaySchema)
      .max(7)
      .refine((w) => uniqueBy(w, (x) => x), 'Weekdays must be distinct')
      .optional(),
  })
  .strict();
export type TemplateInstantiateInput = z.infer<typeof templateInstantiateSchema>;

// ============================================================================
// §3.6 Today
// ============================================================================

export const todayQuerySchema = z.object({
  minutes: z.coerce
    .number()
    .int()
    .refine((n) => (SESSION_MINUTES as readonly number[]).includes(n), {
      message: `Must be one of ${SESSION_MINUTES.join(', ')}`,
    })
    .optional(),
});
export type TodayQuery = z.infer<typeof todayQuerySchema>;

/** POST /today/swap — `planDayId: null` clears the override. */
export const todaySwapSchema = z.object({ planDayId: uuid.nullable() }).strict();
export type TodaySwapInput = z.infer<typeof todaySwapSchema>;

// ============================================================================
// §3.7 Sessions
// ============================================================================

export const setWriteSchema = z.object({
  id: uuid,
  setNumber: z.number().int().min(1).max(100),
  setType: setTypeSchema.optional().default('normal'),
  reps: z.number().int().min(0).max(1000).nullable().optional(),
  weightKg: z.number().min(0).max(2000).nullable().optional(),
  durationSeconds: z.number().int().min(0).max(86400).nullable().optional(),
  distanceMeters: z.number().min(0).max(1_000_000).nullable().optional(),
  rpe: z.number().min(1).max(10).nullable().optional(),
  /** Required: finish deletes sets with isCompleted = false (§3.7 step 2). */
  isCompleted: z.boolean(),
  completedAt: timestampSchema.nullable().optional(),
  targetReps: z.number().int().min(0).max(1000).nullable().optional(),
  targetWeightKg: z.number().min(0).max(2000).nullable().optional(),
  targetRir: z.number().min(0).max(5).nullable().optional(),
  targetSeconds: z.number().int().min(0).max(86400).nullable().optional(),
  painFlag: z.boolean().optional().default(false),
});
export type SetWriteInput = z.infer<typeof setWriteSchema>;

export const sessionExerciseWriteSchema = z
  .object({
    id: uuid,
    exerciseId: uuid.optional(),
    /** Offline custom exercise: server find-or-creates like the legacy nested write (§3.7). */
    customName: z.string().trim().min(1).max(120).optional(),
    trackingType: trackingTypeSchema.nullable().optional(),
    planExerciseId: uuid.nullable().optional(),
    position: z.number().int().min(0).max(200),
    supersetGroup: z.number().int().min(1).max(20).nullable().optional(),
    restSeconds: z.number().int().min(0).max(3600).nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
    effort: effortSchema.nullable().optional(),
    swappedFromExerciseId: uuid.nullable().optional(),
    endedReason: endedReasonSchema.nullable().optional(),
    sets: z
      .array(setWriteSchema)
      .max(SESSION_MAX_SETS_PER_EXERCISE)
      .refine((s) => uniqueBy(s, (x) => x.id), 'Duplicate set id')
      .optional()
      .default([]),
  })
  .refine((e) => Boolean(e.exerciseId) || Boolean(e.customName), {
    message: 'Either exerciseId or customName is required',
    path: ['exerciseId'],
  });
export type SessionExerciseWriteInput = z.infer<typeof sessionExerciseWriteSchema>;

const sessionExercisesArray = z
  .array(sessionExerciseWriteSchema)
  .max(SESSION_MAX_EXERCISES)
  .refine((ex) => uniqueBy(ex, (x) => x.id), 'Duplicate exercise id')
  .refine((ex) => uniqueBy(ex.flatMap((e) => e.sets.map((s) => s.id)), (x) => x), 'Duplicate set id');

/** PUT /sessions/{clientSessionId} — start / update header. */
export const sessionStartSchema = z.object({
  mode: sessionModeSchema,
  planDayId: uuid.nullable().optional(),
  startedAt: timestampSchema,
  timezone: timezoneSchema.optional(),
  shortenedToMinutes: sessionMinutesSchema.nullable().optional(),
  exercises: sessionExercisesArray.optional(),
});
export type SessionStartInput = z.infer<typeof sessionStartSchema>;

/** PUT /sessions/{clientSessionId}/exercises — incremental sync. */
export const sessionExercisesSyncSchema = z.object({
  exercises: sessionExercisesArray.optional().default([]),
  deletedExerciseIds: z.array(uuid).max(SESSION_MAX_EXERCISES).optional().default([]),
  deletedSetIds: z
    .array(uuid)
    .max(SESSION_MAX_EXERCISES * SESSION_MAX_SETS_PER_EXERCISE)
    .optional()
    .default([]),
});
export type SessionExercisesSyncInput = z.infer<typeof sessionExercisesSyncSchema>;

/** POST /sessions/{clientSessionId}/finish — authoritative COMPLETE snapshot. */
export const sessionFinishSchema = z
  .object({
    mode: sessionModeSchema,
    planDayId: uuid.nullable().optional(),
    startedAt: timestampSchema,
    endedAt: timestampSchema,
    activeDurationSeconds: z.number().int().min(0).max(86400),
    timezone: timezoneSchema.optional(),
    perceivedEffort: z.number().int().min(1).max(5).nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
    shortenedToMinutes: sessionMinutesSchema.nullable().optional(),
    exercises: sessionExercisesArray,
  })
  .refine((b) => Date.parse(b.endedAt) >= Date.parse(b.startedAt), {
    path: ['endedAt'],
    message: 'endedAt must not be before startedAt',
  });
export type SessionFinishInput = z.infer<typeof sessionFinishSchema>;

/** POST /sessions/{clientSessionId}/abandon */
export const sessionAbandonSchema = z.object({ reason: z.literal('user').optional().default('user') });
export type SessionAbandonInput = z.infer<typeof sessionAbandonSchema>;

/** POST /sessions/{clientSessionId}/health-link */
export const sessionHealthLinkSchema = z
  .object({
    platform: z.enum(HEALTH_LINK_PLATFORMS),
    externalId: z.string().trim().min(1).max(255),
  })
  .strict();
export type SessionHealthLinkInput = z.infer<typeof sessionHealthLinkSchema>;

/** POST /sessions/{clientSessionId}/share */
export const sessionShareSchema = z
  .object({
    circleIds: z
      .array(uuid)
      .min(1)
      .max(20)
      .transform((ids) => [...new Set(ids)]),
    includeSets: z.boolean().optional().default(false),
  })
  .strict();
export type SessionShareInput = z.infer<typeof sessionShareSchema>;

/** Path param: a client session id (UUID). */
export const clientSessionIdSchema = uuid;

// ============================================================================
// §3.3 Library, §3.9 history/progress, §3.10 recap — query params
// ============================================================================

export const libraryQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  pattern: csvEnum(MOVEMENT_PATTERNS),
  muscle: csvEnum(MUSCLE_GROUPS),
  equipment: csvEnum(EQUIPMENT),
  available: flagSchema,
  level: csvEnum(LEVELS),
  trackingType: trackingTypeSchema.optional(),
  /** Default: true when q is empty, false when q is set (route applies). */
  core: flagSchema,
  includeCustom: flagSchema.transform((v) => v ?? true),
  limit: intParam(1, 100, 50),
  cursor: z.string().max(200).optional(),
});
export type LibraryQuery = z.infer<typeof libraryQuerySchema>;

export const substitutesQuerySchema = z.object({
  reason: z.enum(SUBSTITUTE_REASONS).optional(),
  limit: intParam(1, 50, 8),
  includeContraindicated: flagSchema.transform((v) => v ?? false),
});
export type SubstitutesQuery = z.infer<typeof substitutesQuerySchema>;

export const historyQuerySchema = z.object({
  cursor: z.string().max(200).optional(),
  limit: intParam(1, 100, 20),
});
export type HistoryQuery = z.infer<typeof historyQuerySchema>;

export const prsQuerySchema = z.object({
  exerciseId: uuid.optional(),
  limit: intParam(1, 200, 50),
});
export type PrsQuery = z.infer<typeof prsQuerySchema>;

export const progressQuerySchema = z.object({
  range: z.enum(PROGRESS_RANGES).optional().default('12w'),
});
export type ProgressQuery = z.infer<typeof progressQuerySchema>;

/** `week` = a Monday (YYYY-MM-DD); the service checks Monday-ness and defaults. */
export const weekQuerySchema = z.object({ week: localDateSchema.optional() });
export type WeekQuery = z.infer<typeof weekQuerySchema>;

// ============================================================================
// §3.11 Proposals
// ============================================================================

export const proposalsListQuerySchema = z.object({
  status: csvEnum(PROPOSAL_STATUSES).transform((s) => s ?? (['pending'] as const).slice()),
});

/** POST /proposals/{id}/accept — `activate` / `name` apply to new_plan only. */
export const proposalAcceptSchema = z
  .object({
    activate: z.boolean().optional().default(true),
    name: z.string().trim().min(1).max(60).optional(),
  })
  .strict();
export type ProposalAcceptInput = z.infer<typeof proposalAcceptSchema>;

export const proposalDeclineSchema = z.object({ reason: z.enum(PROPOSAL_DECLINE_REASONS).optional() }).strict();
export type ProposalDeclineInput = z.infer<typeof proposalDeclineSchema>;

// ============================================================================
// §3.13 Fitzy workout endpoints
// ============================================================================

const fitzyText = z.string().trim().min(1).max(FITZY_REQUEST_MAX_CHARS);

export const fitzyPlanRequestSchema = z
  .object({
    request: fitzyText.optional(),
    overrides: z
      .object({
        daysPerWeek: z.number().int().min(1).max(7).optional(),
        sessionMinutes: sessionMinutesSchema.optional(),
        scheduleMode: scheduleModeSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type FitzyPlanRequestInput = z.infer<typeof fitzyPlanRequestSchema>;

export const fitzyPlanReviseSchema = z.object({ message: fitzyText }).strict();
export type FitzyPlanReviseInput = z.infer<typeof fitzyPlanReviseSchema>;

/** POST /fitzy/plan/update (§8.10): what changed, in the person's own words. */
export const fitzyPlanUpdateSchema = z.object({ message: fitzyText }).strict();
export type FitzyPlanUpdateInput = z.infer<typeof fitzyPlanUpdateSchema>;

export const fitzyPlanEditSchema = z.object({ planId: uuid, message: fitzyText }).strict();
export type FitzyPlanEditInput = z.infer<typeof fitzyPlanEditSchema>;

export const fitzyExplainSchema = z
  .object({
    exerciseId: uuid,
    question: fitzyText.optional(),
    decision: z.literal('progression').optional(),
  })
  .strict();
export type FitzyExplainInput = z.infer<typeof fitzyExplainSchema>;

// ============================================================================
// §8.3 LLM output schemas (V01_SCHEMA). Enums only — the server maps them to numbers.
// Counts (days, exercises/day) are NOT enforced here: auto-repair trims and V06/V07 judge.
// ============================================================================

const slugSchema = z.string().trim().min(1).max(140).regex(/^[a-z0-9][a-z0-9-]*$/, 'Expected an exercise slug');
export const llmVolumeSchema = z.enum(['low', 'normal', 'high']);

export const llmPlanExerciseSchema = z
  .object({
    exercise: slugSchema,
    main: z.boolean(),
    rep_range: repRangeKeySchema,
    volume: llmVolumeSchema,
    superset_with_next: z.boolean().optional().default(false),
  })
  .strict();

export const proposePlanOutputSchema = z.object({
  name: z.string().trim().min(1).max(40),
  rationale: z.string().trim().min(1).max(280),
  schedule_mode: scheduleModeSchema,
  days: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(24),
        exercises: z.array(llmPlanExerciseSchema).min(1).max(20),
      })
    )
    .min(1)
    .max(14),
});
export type ProposePlanOutput = z.infer<typeof proposePlanOutputSchema>;

const refSchema = z.string().regex(/^e\d{1,3}$/, 'Expected an exercise ref like e4');
const dayRefSchema = z.string().regex(/^d\d{1,2}$/, 'Expected a day ref like d2');

export const llmPlanChangeOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('swap'), ref: refSchema, to: slugSchema }).strict(),
  z
    .object({
      op: z.literal('add'),
      day: dayRefSchema,
      after: refSchema.nullable().optional(),
      exercise: slugSchema,
      rep_range: repRangeKeySchema,
      volume: llmVolumeSchema,
      main: z.boolean().optional().default(false),
    })
    .strict(),
  z.object({ op: z.literal('remove'), ref: refSchema }).strict(),
  z.object({ op: z.literal('move'), ref: refSchema, to_day: dayRefSchema }).strict(),
  z.object({ op: z.literal('rename_day'), day: dayRefSchema, name: z.string().trim().min(1).max(24) }).strict(),
  z.object({ op: z.literal('volume'), ref: refSchema, volume: llmVolumeSchema }).strict(),
]);

export const proposePlanChangeOutputSchema = z.object({
  reply: z.string().trim().min(1).max(280),
  ops: z.array(llmPlanChangeOpSchema).max(20),
});
export type ProposePlanChangeOutput = z.infer<typeof proposePlanChangeOutputSchema>;

// ============================================================================
// Helpers
// ============================================================================

/** zod error → `details` map (field path → message) for 400 VALIDATION_ERROR (§3.0). */
export function zodDetails(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.length ? issue.path.join('.') : '_';
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

/** URLSearchParams → plain object for the query schemas (last value wins). */
export function queryObject(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  params.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

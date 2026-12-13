/**
 * The ONE envelope / error module for every `/api/mobile/workouts/**` route and workouts
 * service (docs/WORKOUTS_SPEC.md §0, §10.3).
 *
 * - `WorkoutHttpError`: services throw it, routes turn it into the §0 error envelope. There is
 *   exactly one class: the planning (`services/plans-http.ts`) and session
 *   (`services/sessions-common.ts`) helper modules re-export it, so an error thrown by any
 *   workouts service maps correctly in any route (`instanceof` across tracks).
 * - Envelope: `{ success, data, error, meta }`, every response `Cache-Control: no-store`.
 * - Schema pending: a missing 142 table/column → `503 FEATURE_DISABLED` with
 *   `details.code = SCHEMA_PENDING` (§1.3 checklist, §14).
 * - Kill switch `WORKOUTS_ENABLED` (§0, default on).
 */
import { NextResponse } from 'next/server';
import { ZodError } from 'zod';

import { reportRouteError } from '@/lib/api/route-errors';
import { DEFAULT_TRIAL_DAYS, normalizeTrialDays } from '@/lib/config/trial';
import { zodDetails } from '@/lib/workouts/schemas';
import {
  SCHEMA_PENDING_DETAIL,
  WORKOUTS_ENABLED_ENV,
  WORKOUT_PAYWALL_BULLETS,
  WORKOUT_PAYWALL_CTA,
  WORKOUT_PAYWALL_HEADLINES,
  WORKOUT_TRAINING_CTA_SUBSCRIBE,
  WORKOUT_TRAINING_PAYWALL_BULLETS,
  WORKOUT_TRAINING_TRIGGERS,
  workoutTrainingTrialCta,
  type WorkoutPaywall,
  type WorkoutPaywallTrigger,
  type WorkoutTrainingTrigger,
} from '@/lib/workouts/types';

// ============================================================================
// Errors
// ============================================================================

export class WorkoutHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
    public readonly data: unknown = null,
    public readonly paywall?: WorkoutPaywall
  ) {
    super(message);
    this.name = 'WorkoutHttpError';
  }
}

export const notFound = (message = 'Not found', code = 'NOT_FOUND') => new WorkoutHttpError(404, code, message);
export const badRequest = (message: string, details: Record<string, unknown> = {}) =>
  new WorkoutHttpError(400, 'VALIDATION_ERROR', message, details);

export const isTrainingTrigger = (t: WorkoutPaywallTrigger): t is WorkoutTrainingTrigger =>
  (WORKOUT_TRAINING_TRIGGERS as readonly string[]).includes(t);

/**
 * §10.3 paywall payload. The pre-1.2.0 triggers keep their copy (old clients). `workout_start` /
 * `workout_plan_save` (§10.4) get the training bullets and a trial-aware cta: "Start {trial_days}-day
 * free trial" when `trialEligible`, else "Subscribe" (`trialDays` = remote config `trial_days`, resolved
 * by the caller; never hard-coded), plus additive `trial_eligible` / `trial_days`. Without `trial`
 * the training triggers fall back to the non-trial cta (never promise a trial we can't vouch for).
 */
export function workoutPaywall(trigger: WorkoutPaywallTrigger, trial?: { trialEligible: boolean; trialDays: number }): WorkoutPaywall {
  if (isTrainingTrigger(trigger)) {
    const eligible = trial?.trialEligible === true;
    const days = normalizeTrialDays(trial?.trialDays ?? DEFAULT_TRIAL_DAYS);
    return {
      trigger,
      headline: WORKOUT_PAYWALL_HEADLINES[trigger],
      bullets: [...WORKOUT_TRAINING_PAYWALL_BULLETS],
      cta: eligible ? workoutTrainingTrialCta(days) : WORKOUT_TRAINING_CTA_SUBSCRIBE,
      trial_eligible: eligible,
      trial_days: days,
    };
  }
  return {
    trigger,
    headline: WORKOUT_PAYWALL_HEADLINES[trigger],
    bullets: [...WORKOUT_PAYWALL_BULLETS],
    cta: WORKOUT_PAYWALL_CTA,
  };
}

/** Alias kept for the session-track call sites. */
export const paywallFor = workoutPaywall;

/** `403 PREMIUM_REQUIRED` + `details.feature` + `error.paywall` (§0, §10.3). */
export function premiumRequired(feature: string, trigger: WorkoutPaywallTrigger, details: Record<string, unknown> = {}) {
  return new WorkoutHttpError(
    403,
    'PREMIUM_REQUIRED',
    'This feature requires FitCircle Pro',
    { feature, ...details },
    null,
    workoutPaywall(trigger)
  );
}

// ============================================================================
// Envelope
// ============================================================================

const NO_STORE = { 'Cache-Control': 'no-store' };

export function ok(data: unknown, startTime: number, status = 200, meta: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json(
    { success: true, data, error: null, meta: { requestTime: Date.now() - startTime, ...meta } },
    { status, headers: NO_STORE }
  );
}

export function fail(
  status: number,
  code: string,
  message: string,
  opts: { details?: Record<string, unknown>; data?: unknown; paywall?: WorkoutPaywall } = {}
): NextResponse {
  const error: Record<string, unknown> = {
    code,
    message,
    details: opts.details ?? {},
    timestamp: new Date().toISOString(),
  };
  if (opts.paywall) error.paywall = opts.paywall;
  return NextResponse.json({ success: false, data: opts.data ?? null, error, meta: null }, { status, headers: NO_STORE });
}

export function schemaPendingResponse(): NextResponse {
  return fail(503, 'FEATURE_DISABLED', 'Workouts are not available yet', { details: { code: SCHEMA_PENDING_DETAIL } });
}

// ============================================================================
// DB errors
// ============================================================================

type PgError = { code?: string | null; message?: string | null } | null | undefined;

const SCHEMA_ERROR_CODES = new Set(['42P01', 'PGRST205', '42703', 'PGRST204']);

/** PostgREST / Postgres "relation or column does not exist" (migration 142 not applied). */
export function isSchemaMissingError(error: unknown): boolean {
  const e = error as PgError;
  if (!e || typeof e !== 'object') return false;
  if (typeof e.code === 'string' && SCHEMA_ERROR_CODES.has(e.code)) return true;
  const msg = (typeof e.message === 'string' ? e.message : '').toLowerCase();
  return /relation .* does not exist|could not find the table|column .* does not exist/.test(msg);
}

/** Alias kept for the planning-track call sites. */
export const isSchemaPendingError = isSchemaMissingError;

/**
 * Throw on a Supabase error, else return the data. Schema-missing errors keep their identity
 * (→ 503 SCHEMA_PENDING); with a `label`, other errors are re-thrown as an `Error` that names
 * the query (and keeps the Postgres `code`).
 */
export function check<T>(result: { data: T; error: unknown }, label?: string): T {
  if (!result.error) return result.data;
  if (!label || isSchemaMissingError(result.error)) throw result.error as Error; // PostgREST error object, rethrown as-is
  const pg = result.error as PgError;
  const err = new Error(`${label}: ${pg?.message ?? 'query failed'}`);
  (err as Error & { code?: string | null }).code = pg?.code ?? null;
  throw err;
}

// ============================================================================
// Error → envelope
// ============================================================================

/** Map anything a workouts route can throw to the §0 envelope. */
export function failFrom(error: unknown, label: string): NextResponse {
  if (error instanceof WorkoutHttpError) {
    if (error.status >= 500 && error.code !== 'FEATURE_DISABLED') {
      reportRouteError(label, error, { status: error.status, code: error.code });
    }
    return fail(error.status, error.code, error.message, {
      details: error.details,
      data: error.data,
      paywall: error.paywall,
    });
  }
  const message = (error as { message?: unknown } | null)?.message;
  if (message === 'Unauthorized') return fail(401, 'UNAUTHORIZED', 'Invalid or expired token');
  if (message === 'PREMIUM_REQUIRED') return fail(403, 'PREMIUM_REQUIRED', 'This feature requires FitCircle Pro');
  if (error instanceof ZodError || (error as { name?: unknown } | null)?.name === 'ZodError') {
    return fail(400, 'VALIDATION_ERROR', 'Invalid request', { details: zodDetails(error as ZodError) });
  }
  if (error instanceof SyntaxError) return fail(400, 'VALIDATION_ERROR', 'Request body must be JSON');
  if (isSchemaMissingError(error)) {
    reportRouteError(label, error, { status: 503, code: 'FEATURE_DISABLED' });
    return schemaPendingResponse();
  }
  reportRouteError(label, error, { code: 'INTERNAL_SERVER_ERROR' });
  return fail(500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred');
}

// ============================================================================
// Kill switch
// ============================================================================

/** `WORKOUTS_ENABLED=false` (or 0/off/no) → every `/workouts/*` route returns `503 FEATURE_DISABLED` (§0). */
export function workoutsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[WORKOUTS_ENABLED_ENV] ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(v);
}

export function disabledResponse(): NextResponse | null {
  return workoutsEnabled() ? null : fail(503, 'FEATURE_DISABLED', 'Workouts are turned off right now');
}

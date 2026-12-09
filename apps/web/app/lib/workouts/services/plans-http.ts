/**
 * Envelope + error mapping for the planning routes (docs/WORKOUTS_SPEC.md §0, §3):
 * /api/mobile/workouts/{profile,library,templates,plans,today}/**.
 *
 * Envelope: `{ success, data, error, meta }`, every response `Cache-Control: no-store`.
 * Services throw `WorkoutHttpError` for expected failures; PostgREST "missing table /
 * column" errors (migration 142 not applied) map to `503 FEATURE_DISABLED` with
 * `details.code = SCHEMA_PENDING` (§1.3 checklist, §14).
 */
import { type NextRequest, type NextResponse } from 'next/server';
import type { z } from 'zod';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { badRequest, disabledResponse, failFrom, ok } from '@/lib/workouts/http';
import { zodDetails } from '@/lib/workouts/schemas';

// The envelope, WorkoutHttpError and error mapping live in `lib/workouts/http.ts` (one class
// for every workouts track); re-exported here for the planning call sites.
export {
  WorkoutHttpError,
  badRequest,
  check,
  fail,
  failFrom,
  isSchemaPendingError,
  notFound,
  ok,
  premiumRequired,
  workoutPaywall,
  workoutsEnabled,
} from '@/lib/workouts/http';

export interface RouteContext {
  userId: string;
  startTime: number;
  request: NextRequest;
}

/**
 * Route wrapper: kill switch → auth → handler → envelope. Handlers return the `data`
 * payload (and optionally a status) or throw.
 */
export async function workoutRoute(
  label: string,
  request: NextRequest,
  handler: (ctx: RouteContext) => Promise<{ data: unknown; status?: number; meta?: Record<string, unknown> }>
): Promise<NextResponse> {
  const startTime = Date.now();
  const disabled = disabledResponse();
  if (disabled) return disabled;
  try {
    const user = await requireMobileAuth(request);
    const result = await handler({ userId: user.id as string, startTime, request });
    return ok(result.data, startTime, result.status ?? 200, result.meta ?? {});
  } catch (error) {
    return failFrom(error, label);
  }
}

/** Parse a JSON body with a zod schema → 400 VALIDATION_ERROR with field details. */
export async function parseBody<S extends z.ZodTypeAny>(request: NextRequest, schema: S, allowEmpty = false): Promise<z.output<S>> {
  let raw: unknown;
  const text = await request.text();
  if (text.trim() === '') {
    if (!allowEmpty) throw badRequest('Request body is required');
    raw = {};
  } else {
    try {
      raw = JSON.parse(text);
    } catch {
      throw badRequest('Request body must be JSON');
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest('Invalid request', zodDetails(parsed.error));
  return parsed.data;
}

/** Parse query params with a zod schema → 400 VALIDATION_ERROR. */
export function parseQuery<S extends z.ZodTypeAny>(params: Record<string, string>, schema: S): z.output<S> {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw badRequest('Invalid query', zodDetails(parsed.error));
  return parsed.data;
}

import { type NextRequest } from 'next/server';

import { parseLenient } from '@/lib/validation/lenient-parse';
import { clientSessionIdSchema, sessionStartSchema } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { ok, parseInput, readJson, resolveSessionTimezone, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';

/**
 * PUT /api/mobile/workouts/sessions/{clientSessionId} — start / update header (idempotent upsert).
 *   201 created | 200 updated → { session }. 409 ACTIVE_SESSION_EXISTS (data.session = the other one),
 *   409 SESSION_CLOSED (data.session) when already finished/discarded. Creating a NEW session is
 *   Pro (`workouts_training`, §10.4): 403 PREMIUM_REQUIRED + paywall `workout_start`, unless the
 *   client started it while the caller still had Pro. Updating an existing session is never gated.
 * GET /api/mobile/workouts/sessions/{idOrClientSessionId} → { session, summary } (legacy logs: summary on read).
 * docs/WORKOUTS_SPEC.md §3.7.
 */
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ clientSessionId: string }> };

export async function PUT(request: NextRequest, { params }: Ctx) {
  return workoutRoute(request, 'PUT /api/mobile/workouts/sessions/[id]', async ({ userId, startTime }) => {
    const clientSessionId = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    const input = parseLenient(sessionStartSchema, await readJson(request));
    const timezone = await resolveSessionTimezone(request, userId, input.timezone);
    const { session, created } = await WorkoutSessionService.start(userId, clientSessionId, input, {
      timezone,
      gate: (startedAt) => WorkoutAccessService.requireTraining(userId, 'workout_start', { action: 'session_start', startedAt, request }),
    });
    return ok({ session }, startTime, created ? 201 : 200);
  });
}

export async function GET(request: NextRequest, { params }: Ctx) {
  return workoutRoute(request, 'GET /api/mobile/workouts/sessions/[id]', async ({ userId, startTime }) => {
    const id = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    return ok(await WorkoutSessionService.detail(userId, id), startTime);
  });
}

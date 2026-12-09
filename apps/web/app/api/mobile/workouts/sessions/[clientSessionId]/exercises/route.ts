import { type NextRequest } from 'next/server';

import { parseLenient } from '@/lib/validation/lenient-parse';
import { clientSessionIdSchema, sessionExercisesSyncSchema } from '@/lib/workouts/schemas';
import { ok, parseInput, readJson, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';

/**
 * PUT /api/mobile/workouts/sessions/{clientSessionId}/exercises — incremental sync (docs/WORKOUTS_SPEC.md §3.7).
 * Upserts by client id; 404 SESSION_NOT_FOUND before the start arrived; 409 SESSION_CLOSED once finished;
 * 409 ID_CONFLICT (details.ids) when an id belongs to another session.
 */
export const dynamic = 'force-dynamic';

export async function PUT(request: NextRequest, { params }: { params: Promise<{ clientSessionId: string }> }) {
  return workoutRoute(request, 'PUT /api/mobile/workouts/sessions/[id]/exercises', async ({ userId, startTime }) => {
    const clientSessionId = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    const input = parseLenient(sessionExercisesSyncSchema, await readJson(request));
    return ok({ session: await WorkoutSessionService.syncExercises(userId, clientSessionId, input) }, startTime);
  });
}

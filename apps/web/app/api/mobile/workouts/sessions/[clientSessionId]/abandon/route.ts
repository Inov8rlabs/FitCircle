import { type NextRequest } from 'next/server';

import { parseLenient } from '@/lib/validation/lenient-parse';
import { clientSessionIdSchema, sessionAbandonSchema } from '@/lib/workouts/schemas';
import { ok, parseInput, readJson, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';

/**
 * POST /api/mobile/workouts/sessions/{clientSessionId}/abandon { reason: "user" } → { abandoned: true }.
 * Idempotent (also when the start never synced); 409 SESSION_CLOSED when completed. docs/WORKOUTS_SPEC.md §3.7.
 */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ clientSessionId: string }> }) {
  return workoutRoute(request, 'POST /api/mobile/workouts/sessions/[id]/abandon', async ({ userId, startTime }) => {
    const clientSessionId = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    parseLenient(sessionAbandonSchema, await readJson(request));
    return ok(await WorkoutSessionService.abandon(userId, clientSessionId), startTime);
  });
}

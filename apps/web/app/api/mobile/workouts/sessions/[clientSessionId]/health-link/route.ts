import { type NextRequest } from 'next/server';

import { parseLenient } from '@/lib/validation/lenient-parse';
import { clientSessionIdSchema, sessionHealthLinkSchema } from '@/lib/workouts/schemas';
import { ok, parseInput, readJson, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';

/**
 * POST /api/mobile/workouts/sessions/{clientSessionId}/health-link { platform, externalId } → { linked: true }.
 * Stamps healthkit_workout_id on the finished row so the later health import dedupes it
 * (unique_healthkit_workout). 409 ALREADY_LINKED. docs/WORKOUTS_SPEC.md §3.7, §11.8.
 */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ clientSessionId: string }> }) {
  return workoutRoute(request, 'POST /api/mobile/workouts/sessions/[id]/health-link', async ({ userId, startTime }) => {
    const clientSessionId = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    const input = parseLenient(sessionHealthLinkSchema, await readJson(request));
    return ok(await WorkoutSessionService.healthLink(userId, clientSessionId, input), startTime);
  });
}

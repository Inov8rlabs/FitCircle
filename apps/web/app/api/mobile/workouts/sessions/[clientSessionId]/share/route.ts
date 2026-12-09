import { type NextRequest } from 'next/server';

import { parseLenient } from '@/lib/validation/lenient-parse';
import { clientSessionIdSchema, sessionShareSchema } from '@/lib/workouts/schemas';
import { ok, parseInput, readJson, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutShareService } from '@/lib/workouts/services/share-service';

/**
 * POST /api/mobile/workouts/sessions/{clientSessionId}/share { circleIds, includeSets? }
 *   → { shared: [{ circle_id, message_id }], skipped: [{ circle_id, reason }] } (docs/WORKOUTS_SPEC.md §3.7).
 */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ clientSessionId: string }> }) {
  return workoutRoute(request, 'POST /api/mobile/workouts/sessions/[id]/share', async ({ userId, startTime }) => {
    const clientSessionId = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    const input = parseLenient(sessionShareSchema, await readJson(request));
    return ok(await WorkoutShareService.share(userId, clientSessionId, input), startTime);
  });
}

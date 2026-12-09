import { type NextRequest } from 'next/server';

import { requestShowsStreakCelebration } from '@/lib/streaks/celebration';
import { parseLenient } from '@/lib/validation/lenient-parse';
import { clientSessionIdSchema, sessionFinishSchema } from '@/lib/workouts/schemas';
import { ok, parseInput, readJson, resolveSessionTimezone, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';

/**
 * POST /api/mobile/workouts/sessions/{clientSessionId}/finish — authoritative COMPLETE snapshot
 * (docs/WORKOUTS_SPEC.md §3.7). → { session, summary, new_personal_records } + meta.streak;
 * zero completed working sets → { session, summary: null, discarded: true }; a replay of a
 * finished session → the stored result with meta.replayed = true (no side effects).
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(request: NextRequest, { params }: { params: Promise<{ clientSessionId: string }> }) {
  return workoutRoute(request, 'POST /api/mobile/workouts/sessions/[id]/finish', async ({ userId, startTime }) => {
    const clientSessionId = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    const input = parseLenient(sessionFinishSchema, await readJson(request));
    const timezone = await resolveSessionTimezone(request, userId, input.timezone);
    const result = await WorkoutSessionService.finish(userId, clientSessionId, input, {
      timezone,
      claim: { inAppCelebration: requestShowsStreakCelebration(request) },
    });
    const data = result.discarded
      ? { session: result.session, summary: null, discarded: true }
      : { session: result.session, summary: result.summary, new_personal_records: result.new_personal_records };
    return ok(data, startTime, 200, { streak: result.streak, ...(result.replayed ? { replayed: true } : {}) });
  });
}

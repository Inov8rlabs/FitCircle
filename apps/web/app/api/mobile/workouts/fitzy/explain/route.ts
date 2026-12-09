import type { NextRequest } from 'next/server';

import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { fitzyExplainSchema } from '@/lib/workouts/schemas';
import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { WorkoutHttpError, parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';

/**
 * POST /api/mobile/workouts/fitzy/explain { exerciseId, question?, decision? } → { text, sections, source }
 * (docs/WORKOUTS_SPEC.md §3.13, §8.7). Without a question: catalog content (free, no model). With
 * `decision: "progression"`: the engine's last decision (Pro `workouts_progression`). With a question:
 * Haiku answers only from the catalog text (Pro `workouts_ai_plans`, AI consent). 30 calls / day / user.
 */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/fitzy/explain', request, async ({ userId }) => {
    const input = await parseBody(request, fitzyExplainSchema);
    const limited = await enforceAbuseLimits(request, 'workout_explain', { userId });
    if (limited) throw new WorkoutHttpError(429, 'RATE_LIMITED', 'Too many explain requests today. Try again tomorrow.', { limit: 30, window: 'day' });
    return { data: await WorkoutFitzyService.explain(userId, input) };
  });
}

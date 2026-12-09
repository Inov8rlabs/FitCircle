import type { NextRequest } from 'next/server';

import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { fitzyPlanRequestSchema } from '@/lib/workouts/schemas';
import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { WorkoutHttpError, parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * POST /api/mobile/workouts/fitzy/plan { request?, overrides? } → 201 { proposal, fallback }
 * (docs/WORKOUTS_SPEC.md §3.13, §8.3–§8.5). Pro `workouts_ai_plans` (rewarded pass: one per pass),
 * AI consent, `WORKOUTS_AI_ENABLED`. Plan generations + revisions: 10 / day / user (429 RATE_LIMITED).
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/fitzy/plan', request, async ({ userId }) => {
    const input = await parseBody(request, fitzyPlanRequestSchema, true);
    const limited = await enforceAbuseLimits(request, 'workout_plan', { userId });
    if (limited) throw new WorkoutHttpError(429, 'RATE_LIMITED', 'Fitzy has built a lot of plans today. Try again tomorrow.', { limit: 10, window: 'day' });
    return { data: await WorkoutFitzyService.generatePlan(userId, input, headerTimeZone(request.headers)), status: 201 };
  });
}

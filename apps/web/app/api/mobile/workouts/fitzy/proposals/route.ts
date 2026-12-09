import type { NextRequest } from 'next/server';

import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { fitzyPlanEditSchema } from '@/lib/workouts/schemas';
import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { WorkoutHttpError, parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * POST /api/mobile/workouts/fitzy/proposals { planId, message } → 201 { proposal } (plan_edit), or
 * 200 { proposal: null, reply } when no change is needed or possible (docs/WORKOUTS_SPEC.md §3.13).
 * 30 edits / day / user (429 RATE_LIMITED).
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 90;

export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/fitzy/proposals', request, async ({ userId }) => {
    const input = await parseBody(request, fitzyPlanEditSchema);
    const limited = await enforceAbuseLimits(request, 'workout_plan_edit', { userId });
    if (limited) throw new WorkoutHttpError(429, 'RATE_LIMITED', 'Too many plan changes today. Try again tomorrow.', { limit: 30, window: 'day' });
    const res = await WorkoutFitzyService.editFromChat(userId, input.planId, input.message, headerTimeZone(request.headers));
    return { data: res, status: res.proposal ? 201 : 200 };
  });
}

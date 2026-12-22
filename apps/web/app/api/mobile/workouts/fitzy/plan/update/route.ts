import type { NextRequest } from 'next/server';

import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { fitzyPlanUpdateSchema } from '@/lib/workouts/schemas';
import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { WorkoutHttpError, parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * POST /api/mobile/workouts/fitzy/plan/update { message } → 201 { proposal, fallback }
 * (docs/WORKOUTS_SPEC.md §3.13, §8.10). "Something changed": the person says what is different (a new
 * gym, new equipment, fewer days, shorter sessions) and Fitzy rebuilds the plan around it.
 * `proposal.profile_changes` lists what accepting the plan also saves to the training profile; nothing
 * is saved before that. Same gates and daily limit as POST /fitzy/plan.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/fitzy/plan/update', request, async ({ userId }) => {
    const input = await parseBody(request, fitzyPlanUpdateSchema, true);
    const limited = await enforceAbuseLimits(request, 'workout_plan', { userId });
    if (limited) throw new WorkoutHttpError(429, 'RATE_LIMITED', 'Fitzy has built a lot of plans today. Try again tomorrow.', { limit: 10, window: 'day' });
    return { data: await WorkoutFitzyService.planForChanges(userId, input, headerTimeZone(request.headers)), status: 201 };
  });
}

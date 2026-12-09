import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { fitzyPlanReviseSchema } from '@/lib/workouts/schemas';
import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { WorkoutHttpError, parseBody, parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * POST /api/mobile/workouts/fitzy/plan/{proposalId}/revise { message } → 201 { proposal }
 * (docs/WORKOUTS_SPEC.md §3.13). The old proposal → superseded; ≤ 5 revisions (429 RATE_LIMITED).
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST(request: NextRequest, { params }: { params: Promise<{ proposalId: string }> }) {
  return workoutRoute('POST /api/mobile/workouts/fitzy/plan/[id]/revise', request, async ({ userId }) => {
    const { proposalId } = parseQuery(await params, z.object({ proposalId: z.string().uuid() }));
    const input = await parseBody(request, fitzyPlanReviseSchema);
    const limited = await enforceAbuseLimits(request, 'workout_plan', { userId });
    if (limited) throw new WorkoutHttpError(429, 'RATE_LIMITED', 'Fitzy has built a lot of plans today. Try again tomorrow.', { limit: 10, window: 'day' });
    return { data: await WorkoutFitzyService.revisePlan(userId, proposalId, input.message, headerTimeZone(request.headers)), status: 201 };
  });
}

import type { NextRequest } from 'next/server';

import { planActivateSchema } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { WorkoutPlanService } from '@/lib/workouts/services/plans-service';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * POST /api/mobile/workouts/plans/{id}/activate { startOn? } → { plan } (§3.5). Deactivates the
 * current active plan. Re-activating an archived plan counts toward the free limit.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return workoutRoute('POST /api/mobile/workouts/plans/[id]/activate', request, async ({ userId }) => {
    await WorkoutAccessService.requireTraining(userId, 'workout_plan_save', { action: 'plan_activate', request });
    const { id } = await params;
    const input = await parseBody(request, planActivateSchema, true);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: { plan: await WorkoutPlanService.activate(userId, id, input, ctx) } };
  });
}

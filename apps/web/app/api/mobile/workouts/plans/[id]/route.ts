import type { NextRequest } from 'next/server';

import { planReplaceSchema } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { WorkoutPlanService } from '@/lib/workouts/services/plans-service';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

type Params = { params: Promise<{ id: string }> };

/**
 * GET    /api/mobile/workouts/plans/{id} → { plan }
 * PUT    PlanWrite + version → { plan } (409 VERSION_CONFLICT with data.plan = current)
 * DELETE → { archived: true } (soft; history keeps plan_id)            (§3.5)
 */
export async function GET(request: NextRequest, { params }: Params) {
  return workoutRoute('GET /api/mobile/workouts/plans/[id]', request, async ({ userId }) => {
    const { id } = await params;
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: { plan: await WorkoutPlanService.get(userId, id, ctx) } };
  });
}

export async function PUT(request: NextRequest, { params }: Params) {
  return workoutRoute('PUT /api/mobile/workouts/plans/[id]', request, async ({ userId }) => {
    await WorkoutAccessService.requireTraining(userId, 'workout_plan_save', { action: 'plan_edit', request });
    const { id } = await params;
    const input = await parseBody(request, planReplaceSchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: { plan: await WorkoutPlanService.replace(userId, id, input, ctx) } };
  });
}

export async function DELETE(request: NextRequest, { params }: Params) {
  return workoutRoute('DELETE /api/mobile/workouts/plans/[id]', request, async ({ userId }) => {
    const { id } = await params;
    return { data: await WorkoutPlanService.archive(userId, id) };
  });
}

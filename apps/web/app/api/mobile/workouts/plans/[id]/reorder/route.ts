import type { NextRequest } from 'next/server';

import { planReorderSchema } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { WorkoutPlanService } from '@/lib/workouts/services/plans-service';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/** POST /api/mobile/workouts/plans/{id}/reorder { days: [{ id, exerciseIds? }] } → { plan } (§3.5). */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return workoutRoute('POST /api/mobile/workouts/plans/[id]/reorder', request, async ({ userId }) => {
    await WorkoutAccessService.requireTraining(userId, 'workout_plan_save', { action: 'plan_reorder', request });
    const { id } = await params;
    const input = await parseBody(request, planReorderSchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: { plan: await WorkoutPlanService.reorder(userId, id, input, ctx) } };
  });
}

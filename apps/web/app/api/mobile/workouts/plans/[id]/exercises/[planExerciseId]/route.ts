import type { NextRequest } from 'next/server';

import { planExercisePatchSchema } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { WorkoutPlanService } from '@/lib/workouts/services/plans-service';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * PATCH /api/mobile/workouts/plans/{id}/exercises/{planExerciseId}
 *   { exerciseId?, targetSets?, repMin?, repMax?, targetSeconds?, targetRir?, restSeconds?, isMain? }
 * → { plan }. "Swap always": a new exerciseId records substituted_from = the old exercise (§3.5).
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string; planExerciseId: string }> }) {
  return workoutRoute('PATCH /api/mobile/workouts/plans/[id]/exercises/[planExerciseId]', request, async ({ userId }) => {
    await WorkoutAccessService.requireTraining(userId, 'workout_plan_save', { action: 'plan_exercise_edit', request });
    const { id, planExerciseId } = await params;
    const input = await parseBody(request, planExercisePatchSchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: { plan: await WorkoutPlanService.patchExercise(userId, id, planExerciseId, input, ctx) } };
  });
}

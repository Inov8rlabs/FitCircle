import type { NextRequest } from 'next/server';

import { isPlanFromLog, planCreateSchema, plansListQuerySchema, queryObject } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { parseBody, parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { WorkoutPlanService } from '@/lib/workouts/services/plans-service';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * GET  /api/mobile/workouts/plans?status=active,inactive → { items, limits } (§3.5).
 * POST PlanWrite | { fromExerciseLogId, name? } → 201 { plan }.
 */
export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/plans', request, async ({ userId }) => {
    const query = parseQuery(queryObject(new URL(request.url).searchParams), plansListQuerySchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutPlanService.list(userId, [...query.status], ctx) };
  });
}

export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/plans', request, async ({ userId }) => {
    await WorkoutAccessService.requireTraining(userId, 'workout_plan_save', { action: 'plan_create', request });
    const input = await parseBody(request, planCreateSchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    const plan = isPlanFromLog(input)
      ? await WorkoutPlanService.createFromLog(userId, input, ctx)
      : await WorkoutPlanService.createFromWrite(userId, input, ctx);
    return { data: { plan }, status: 201 };
  });
}

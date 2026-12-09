import type { NextRequest } from 'next/server';

import { templateInstantiateSchema } from '@/lib/workouts/schemas';
import { parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutTemplateService } from '@/lib/workouts/services/templates-service';

/**
 * POST /api/mobile/workouts/templates/{key}/instantiate { activate?, name?, scheduleMode?, weekdays? }
 * → 201 { plan }. 403 PREMIUM_REQUIRED (+ paywall workout_plan_limit) past the free plan limit.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  return workoutRoute('POST /api/mobile/workouts/templates/[key]/instantiate', request, async ({ userId }) => {
    const { key } = await params;
    const input = await parseBody(request, templateInstantiateSchema, true);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: { plan: await WorkoutTemplateService.instantiate(userId, key, input, ctx) }, status: 201 };
  });
}

import type { NextRequest } from 'next/server';

import { workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutTemplateService } from '@/lib/workouts/services/templates-service';

/** GET /api/mobile/workouts/templates → { items } — fits first, then the fixed order (§3.4). */
export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/templates', request, async ({ userId }) => {
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutTemplateService.list(ctx) };
  });
}

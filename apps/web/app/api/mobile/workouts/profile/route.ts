import type { NextRequest } from 'next/server';

import { trainingProfileUpdateSchema } from '@/lib/workouts/schemas';
import { parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * GET /api/mobile/workouts/profile → { profile, prefill } (docs/WORKOUTS_SPEC.md §3.1).
 * PUT (partial upsert, camelCase body) → same body as GET.
 */
export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/profile', request, async ({ userId }) => ({
    data: await TrainingProfileService.get(userId, headerTimeZone(request.headers)),
  }));
}

export async function PUT(request: NextRequest) {
  return workoutRoute('PUT /api/mobile/workouts/profile', request, async ({ userId }) => {
    const input = await parseBody(request, trainingProfileUpdateSchema);
    return { data: await TrainingProfileService.update(userId, input, headerTimeZone(request.headers)) };
  });
}

import type { NextRequest } from 'next/server';

import { WorkoutLibraryService } from '@/lib/workouts/services/library-service';
import { workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/** GET /api/mobile/workouts/library/{idOrSlug} → { exercise, for_you } (§3.3). 404 if not visible. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ idOrSlug: string }> }) {
  return workoutRoute('GET /api/mobile/workouts/library/[idOrSlug]', request, async ({ userId }) => {
    const { idOrSlug } = await params;
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutLibraryService.detail(userId, decodeURIComponent(idOrSlug), ctx) };
  });
}

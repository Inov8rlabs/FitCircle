import type { NextRequest } from 'next/server';

import { queryObject, substitutesQuerySchema } from '@/lib/workouts/schemas';
import { WorkoutLibraryService } from '@/lib/workouts/services/library-service';
import { parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * GET /api/mobile/workouts/library/{id}/substitutes?reason=equipment|busy|pain|preference&limit=8
 *   &includeContraindicated=0 → { items } ordered by §4.3 (deterministic; no LLM).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ idOrSlug: string }> }) {
  return workoutRoute('GET /api/mobile/workouts/library/[idOrSlug]/substitutes', request, async ({ userId }) => {
    const { idOrSlug } = await params;
    const query = parseQuery(queryObject(new URL(request.url).searchParams), substitutesQuerySchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutLibraryService.substitutes(userId, decodeURIComponent(idOrSlug), query, ctx) };
  });
}

import type { NextRequest } from 'next/server';

import { libraryQuerySchema, queryObject } from '@/lib/workouts/schemas';
import { WorkoutLibraryService } from '@/lib/workouts/services/library-service';
import { parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * GET /api/mobile/workouts/library?q=&pattern=&muscle=&equipment=&available=&level=&trackingType=
 *   &core=&includeCustom=&limit=&cursor= → { items: LibraryItem[], next_cursor } (§3.3).
 */
export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/library', request, async ({ userId }) => {
    const query = parseQuery(queryObject(new URL(request.url).searchParams), libraryQuerySchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutLibraryService.list(userId, query, ctx) };
  });
}

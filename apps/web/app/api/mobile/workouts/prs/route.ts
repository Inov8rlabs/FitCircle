import { type NextRequest } from 'next/server';

import { prsQuerySchema, queryObject } from '@/lib/workouts/schemas';
import { PersonalRecordService } from '@/lib/workouts/services/prs-service';
import { ok, parseInput, workoutRoute } from '@/lib/workouts/services/sessions-common';

/**
 * GET /api/mobile/workouts/prs?exerciseId=&limit=50 → { items (timeline, newest first, no baselines),
 * current (newest row per exercise/kind incl. baselines) }. Free. docs/WORKOUTS_SPEC.md §3.9.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute(request, 'GET /api/mobile/workouts/prs', async ({ userId, startTime }) => {
    const query = parseInput(prsQuerySchema, queryObject(request.nextUrl.searchParams));
    return ok(await PersonalRecordService.timeline(userId, query), startTime);
  });
}

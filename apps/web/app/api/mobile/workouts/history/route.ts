import { type NextRequest } from 'next/server';

import { historyQuerySchema, queryObject } from '@/lib/workouts/schemas';
import { WorkoutHistoryService } from '@/lib/workouts/services/history-service';
import { ok, parseInput, workoutRoute } from '@/lib/workouts/services/sessions-common';

/**
 * GET /api/mobile/workouts/history?cursor=&limit=20 → { items, next_cursor } — completed
 * structured strength logs (live sessions + legacy structured logs), newest first. Free.
 * docs/WORKOUTS_SPEC.md §3.9. Detail via GET /workouts/sessions/{id}.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute(request, 'GET /api/mobile/workouts/history', async ({ userId, startTime }) => {
    const query = parseInput(historyQuerySchema, queryObject(request.nextUrl.searchParams));
    return ok(await WorkoutHistoryService.list(userId, query), startTime);
  });
}

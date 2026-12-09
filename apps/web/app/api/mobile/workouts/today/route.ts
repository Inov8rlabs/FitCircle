import type { NextRequest } from 'next/server';

import { queryObject, todayQuerySchema } from '@/lib/workouts/schemas';
import { parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutTodayService } from '@/lib/workouts/services/today-service';

/**
 * GET /api/mobile/workouts/today?minutes=30 → TodayResponse (§3.6). `minutes` = shorten preview
 * (20/30/45/60/75/90); dropped exercises stay in the list with `dropped: true`.
 */
export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/today', request, async ({ userId }) => {
    const query = parseQuery(queryObject(new URL(request.url).searchParams), todayQuerySchema);
    return { data: await WorkoutTodayService.get(userId, headerTimeZone(request.headers), { minutes: query.minutes }) };
  });
}

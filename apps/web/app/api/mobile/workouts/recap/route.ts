import { type NextRequest } from 'next/server';

import { createAdminSupabase } from '@/lib/supabase-admin';
import { queryObject, weekQuerySchema } from '@/lib/workouts/schemas';
import { WorkoutRecapService } from '@/lib/workouts/services/recap-service';
import { ok, parseInput, resolveWorkoutTimezone, workoutRoute } from '@/lib/workouts/services/sessions-common';

/**
 * GET /api/mobile/workouts/recap?week=YYYY-MM-DD (a Monday; default the most recent completed week,
 * Sunday from 17:00 local = the current week) → WeeklyRecap. Free gets the basic recap with the Pro
 * blocks locked (no fake numbers). docs/WORKOUTS_SPEC.md §3.10.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute(request, 'GET /api/mobile/workouts/recap', async ({ userId, startTime }) => {
    const { week } = parseInput(weekQuerySchema, queryObject(request.nextUrl.searchParams));
    const timezone = await resolveWorkoutTimezone(createAdminSupabase(), userId, request);
    return ok(await WorkoutRecapService.weekly(userId, week, timezone), startTime);
  });
}

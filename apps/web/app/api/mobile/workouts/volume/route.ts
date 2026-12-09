import { type NextRequest } from 'next/server';

import { createAdminSupabase } from '@/lib/supabase-admin';
import { queryObject, weekQuerySchema } from '@/lib/workouts/schemas';
import { ok, parseInput, resolveWorkoutTimezone, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutVolumeService } from '@/lib/workouts/services/volume-service';

/**
 * GET /api/mobile/workouts/volume?week=YYYY-MM-DD (a Monday; default current local week)
 * → { week_of, band, muscles: all 19 with hard_sets / planned_sets / status }.
 * Pro workouts_analytics (403 PREMIUM_REQUIRED + paywall workout_analytics). docs/WORKOUTS_SPEC.md §3.9, §6.9.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute(request, 'GET /api/mobile/workouts/volume', async ({ userId, startTime }) => {
    const { week } = parseInput(weekQuerySchema, queryObject(request.nextUrl.searchParams));
    const timezone = await resolveWorkoutTimezone(createAdminSupabase(), userId, request);
    return ok(await WorkoutVolumeService.weekly(userId, week, timezone), startTime);
  });
}

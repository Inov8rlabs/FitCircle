import { type NextRequest } from 'next/server';

import { createAdminSupabase } from '@/lib/supabase-admin';
import { WorkoutRecoveryService } from '@/lib/workouts/services/recovery-service';
import { ok, resolveWorkoutTimezone, workoutRoute } from '@/lib/workouts/services/sessions-common';

/**
 * GET /api/mobile/workouts/recovery → { as_of, muscles: [{ muscle, score, state }], suggested_day }.
 * Pro workouts_analytics (403 PREMIUM_REQUIRED + paywall workout_recovery). docs/WORKOUTS_SPEC.md §6.10.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute(request, 'GET /api/mobile/workouts/recovery', async ({ userId, startTime }) => {
    const timezone = await resolveWorkoutTimezone(createAdminSupabase(), userId, request);
    return ok(await WorkoutRecoveryService.current(userId, timezone), startTime);
  });
}

import { type NextRequest } from 'next/server';
import { z } from 'zod';

import { createAdminSupabase } from '@/lib/supabase-admin';
import { progressQuerySchema, queryObject } from '@/lib/workouts/schemas';
import { WorkoutProgressService } from '@/lib/workouts/services/progress-service';
import { ok, parseInput, resolveWorkoutTimezone, workoutRoute } from '@/lib/workouts/services/sessions-common';

/**
 * GET /api/mobile/workouts/progress/{exerciseId}?range=12w|6m|1y|all → best set + volume series (free),
 * e1RM series (Pro workouts_analytics; free: [] + locked), engine block (Pro workouts_progression; free: null).
 * docs/WORKOUTS_SPEC.md §3.9.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ exerciseId: string }> }) {
  return workoutRoute(request, 'GET /api/mobile/workouts/progress/[id]', async ({ userId, startTime }) => {
    const exerciseId = parseInput(z.string().uuid(), (await params).exerciseId);
    const { range } = parseInput(progressQuerySchema, queryObject(request.nextUrl.searchParams));
    const timezone = await resolveWorkoutTimezone(createAdminSupabase(), userId, request);
    return ok(await WorkoutProgressService.exerciseProgress(userId, exerciseId, range, timezone), startTime);
  });
}

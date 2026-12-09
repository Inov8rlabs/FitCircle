import type { NextRequest } from 'next/server';

import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';

/**
 * GET /api/mobile/workouts/fitzy/starters → { cards } — the Fitzy coach starter cards of the Workouts
 * header (docs/WORKOUTS_SPEC.md §3.13): Review my week · Fix a stalled lift · Plan next block ·
 * I'm sore / short on time. Server-driven copy and chat prompts; chat prompts go through the
 * existing Fitzy chat endpoint (and its quotas). No model call here.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/fitzy/starters', request, async ({ userId }) => ({
    data: await WorkoutFitzyService.starters(userId, headerTimeZone(request.headers)),
  }));
}

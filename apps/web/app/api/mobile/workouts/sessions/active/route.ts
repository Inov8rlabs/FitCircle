import { type NextRequest } from 'next/server';

import { ok, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';

/** GET /api/mobile/workouts/sessions/active → { session: Session | null } (docs/WORKOUTS_SPEC.md §3.7). */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute(request, 'GET /api/mobile/workouts/sessions/active', async ({ userId, startTime }) =>
    ok({ session: await WorkoutSessionService.active(userId) }, startTime)
  );
}

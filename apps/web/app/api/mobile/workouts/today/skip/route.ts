import type { NextRequest } from 'next/server';

import { workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutTodayService } from '@/lib/workouts/services/today-service';

/** POST /api/mobile/workouts/today/skip → { today } ("Not today"; rotation does not advance, §3.6). */
export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/today/skip', request, async ({ userId }) => ({
    data: { today: await WorkoutTodayService.skip(userId, headerTimeZone(request.headers)) },
  }));
}

import type { NextRequest } from 'next/server';

import { todaySwapSchema } from '@/lib/workouts/schemas';
import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { parseBody, workoutRoute } from '@/lib/workouts/services/plans-http';
import { headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutTodayService } from '@/lib/workouts/services/today-service';

/** POST /api/mobile/workouts/today/swap { planDayId | null } → { today } (Swap day; null clears, §3.6). */
export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/today/swap', request, async ({ userId }) => {
    await WorkoutAccessService.requireTraining(userId, 'workout_plan_save', { action: 'today_swap', request });
    const input = await parseBody(request, todaySwapSchema);
    return { data: { today: await WorkoutTodayService.swap(userId, input.planDayId, headerTimeZone(request.headers)) } };
  });
}

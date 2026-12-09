import type { NextRequest } from 'next/server';

import { proposalsListQuerySchema, queryObject } from '@/lib/workouts/schemas';
import { parseQuery, workoutRoute } from '@/lib/workouts/services/plans-http';
import { TrainingProfileService, headerTimeZone } from '@/lib/workouts/services/profile-service';
import { WorkoutProposalService } from '@/lib/workouts/services/proposals-service';

/** GET /api/mobile/workouts/proposals?status=pending → { items: [Proposal] } (docs/WORKOUTS_SPEC.md §3.11). */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/proposals', request, async ({ userId }) => {
    const query = parseQuery(queryObject(new URL(request.url).searchParams), proposalsListQuerySchema);
    const ctx = await TrainingProfileService.context(userId, headerTimeZone(request.headers));
    return { data: await WorkoutProposalService.list(userId, [...query.status], ctx) };
  });
}

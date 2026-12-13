import type { NextRequest } from 'next/server';

import { WorkoutAccessService } from '@/lib/workouts/services/access-service';
import { workoutRoute } from '@/lib/workouts/services/plans-http';

/**
 * POST /api/mobile/workouts/access/ended-sheet-seen → { ended_sheet_seen: true, seen_at }
 * (docs/WORKOUTS_SPEC.md §10.4). Marks the one-time "your trial ended" sheet seen; idempotent
 * (a repeat moves seen_at forward, which keeps `workouts_access.ended_sheet_seen` true for the
 * end it acknowledged). No body. Never gated.
 */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  return workoutRoute('POST /api/mobile/workouts/access/ended-sheet-seen', request, async ({ userId }) => ({
    data: await WorkoutAccessService.markEndedSheetSeen(userId),
  }));
}

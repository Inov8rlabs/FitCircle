import type { NextRequest } from 'next/server';

import { workoutRoute } from '@/lib/workouts/services/plans-http';
import { taxonomyResponse } from '@/lib/workouts/taxonomy';

/**
 * GET /api/mobile/workouts/taxonomy → static labels (muscle groups + map region, equipment,
 * movement patterns, limitations, goals, volume bands). docs/WORKOUTS_SPEC.md §3.2. No DB.
 */
export async function GET(request: NextRequest) {
  return workoutRoute('GET /api/mobile/workouts/taxonomy', request, async () => ({ data: taxonomyResponse() }));
}

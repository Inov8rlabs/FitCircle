import { type NextRequest } from 'next/server';

import { adsFailFrom, ok, requireAdsAdmin } from '@/lib/ads/http';
import { parsePeriod } from '@/lib/pmf/services/pmf-service';
import { WorkoutMetricsService } from '@/lib/workouts/services/metrics-service';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET /api/admin/workouts/metrics?period=7|28|90 → WorkoutsScorecard (lib/workouts/metrics/scorecard.ts):
 * the Workouts product-fit scorecard (docs/WORKOUTS_SPEC.md §10.8) — reach, gate, trial activation,
 * habit, plan adherence, conversion, content. DB facts only; real users only (the PMF test-account
 * rules). Every rate carries n; n < 20 is flagged low-sample; proposed thresholds ride as targets.
 * Same admin gate as GET /api/admin/pmf. Read-only.
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdsAdmin(request);
    return ok(await WorkoutMetricsService.scorecard(parsePeriod(request.nextUrl.searchParams.get('period'))));
  } catch (error) {
    return adsFailFrom(error, 'workouts-metrics');
  }
}

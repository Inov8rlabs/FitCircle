import { type NextRequest, NextResponse } from 'next/server';

import { WorkoutTrialEndedPushService } from '@/lib/workouts/services/trial-ended-push-service';

/**
 * GET /api/cron/workouts/trial-ended — hourly (docs/WORKOUTS_SPEC.md §10.6). The
 * `workouts_trial_ended` push: from 10:00 local the day after a trial / Pro pass ended, users with a
 * saved plan, once per ended episode. OFF unless WORKOUTS_TRIAL_ENDED_PUSH_ENABLED=true; no-op while
 * the `workouts_training` gate is open. CRON_SECRET-gated, fail closed.
 * Ops: ?userId=<uuid> (one user), ?dryRun=true (decide, don't send).
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userId = request.nextUrl.searchParams.get('userId') ?? undefined;
  if (userId && !/^[0-9a-f-]{36}$/i.test(userId)) return NextResponse.json({ error: 'userId must be a uuid' }, { status: 400 });
  const dryRun = request.nextUrl.searchParams.get('dryRun') === 'true';
  try {
    return NextResponse.json({ success: true, ...(await WorkoutTrialEndedPushService.run({ userId, dryRun })) });
  } catch (err: any) {
    console.error('[Cron workouts/trial-ended] failed:', err?.message);
    return NextResponse.json({ success: false, error: err?.message ?? 'workouts trial-ended push failed' }, { status: 500 });
  }
}

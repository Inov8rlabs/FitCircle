import { type NextRequest, NextResponse } from 'next/server';

import { ComebackPushService } from '@/lib/conversion/comeback-push-service';

/**
 * GET /api/cron/trial-comeback — hourly at :27 (docs/CONVERSION_SPRINT_SPEC.md §7.2, §4.4).
 * Persists passed comeback-offer windows (each after the purchase reconcile), creates the offer row
 * of the people it pushes to, and sends the `trial_comeback` push ("Your plan is saved") from 10:00
 * local the day after a trial ended, to lapsed trialists with a saved plan and a device that
 * declared conversion@1, while `trial_comeback_push` is `saved_plan`. Once per ended trial.
 * CRON_SECRET-gated, fail closed.
 * Ops: ?userId=<uuid> (one person, no expiry sweep), ?dryRun=1 (decide, write and send nothing).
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
  const dryRun = ['1', 'true'].includes(request.nextUrl.searchParams.get('dryRun') ?? '');
  try {
    return NextResponse.json({ success: true, ...(await ComebackPushService.run({ userId, dryRun })) });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[Cron trial-comeback] failed:', message);
    return NextResponse.json({ success: false, error: 'trial-comeback cron failed' }, { status: 500 });
  }
}

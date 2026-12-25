import { type NextRequest, NextResponse } from 'next/server';

import { TrialRecapPushService } from '@/lib/conversion/trial-recap/push-service';

/**
 * GET /api/cron/trial-recap — hourly at :35 (docs/CONVERSION_SPRINT_SPEC.md §7.1).
 * Sends the `trial_recap` push one day before the trial-ending reminder: from recapAt until 6 h
 * before the reminder, outside quiet hours, once per trial, to trialists with a device that
 * declared conversion@1, while `trial_recap_push` is on. A trial that will not renew gets no push.
 * People with no capable device are counted (`skipped_no_capable_device`) and left alone.
 * CRON_SECRET-gated, fail closed.
 * Ops: ?userId=<uuid> (one person), ?dryRun=1 (the decisions, nothing sent).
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
    return NextResponse.json({ success: true, ...(await TrialRecapPushService.run({ userId, dryRun })) });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[Cron trial-recap] failed:', message);
    return NextResponse.json({ success: false, error: 'trial-recap cron failed' }, { status: 500 });
  }
}

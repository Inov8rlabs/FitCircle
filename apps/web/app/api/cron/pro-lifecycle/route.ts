import { type NextRequest, NextResponse } from 'next/server';

import { ProLifecyclePushService } from '@/lib/services/pro-lifecycle-push-service';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';

/**
 * GET /api/cron/pro-lifecycle — "your free Pro ends tomorrow" pushes (10:00
 * local the day before) and the "your Pro ended" pushes that quiet hours
 * deferred (docs/PRO_LIFECYCLE_PROMPTS.md §4). Hourly. CRON_SECRET-gated,
 * FAIL CLOSED.
 *   ?dryRun=true   compute + report what would be sent; send / write nothing
 *   ?userId=<uuid> one user only
 * Kill switches: PRO_ENDING_PROMPTS_ENABLED=false, PRO_ENDING_PUSH_DRY_RUN=true,
 * the Admin Tools master switch and per-state push toggles.
 * Also: "Your Pro pass ends in 3 hours" for rewarded passes (docs/REWARDED_PRO_SPEC.md §7;
 * kill switch: remote config rewarded_ads_enabled = 0). Reported as `rewardedPass`; its failure
 * never fails the lifecycle run.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const params = request.nextUrl.searchParams;
  const userId = params.get('userId') ?? undefined;
  if (userId && !/^[0-9a-f-]{36}$/i.test(userId)) {
    return NextResponse.json({ error: 'userId must be a uuid' }, { status: 400 });
  }
  const dryRun = ['1', 'true', 'yes'].includes((params.get('dryRun') ?? '').toLowerCase());
  try {
    const result = await ProLifecyclePushService.run({ userId, dryRun });
    let rewardedPass: unknown = null;
    if (!userId) {
      try {
        rewardedPass = await RewardedProService.runPassEndingPushes({ dryRun });
      } catch (err: any) {
        console.error('[Cron pro-lifecycle] rewarded pass pushes failed:', err?.message);
        rewardedPass = { error: err?.message ?? 'failed' };
      }
    }
    return NextResponse.json({ success: true, ...result, rewardedPass });
  } catch (err: any) {
    console.error('[Cron pro-lifecycle] failed:', err?.message);
    return NextResponse.json({ success: false, error: err?.message ?? 'pro lifecycle pushes failed' }, { status: 500 });
  }
}

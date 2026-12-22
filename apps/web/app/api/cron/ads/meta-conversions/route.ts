import { type NextRequest, NextResponse } from 'next/server';

import { META_BATCH_BUDGET_MS, META_BATCH_LIMIT, MetaConversionService } from '@/lib/ads/services/meta-conversion-service';
import { verifyCronSecret } from '@/lib/utils/api-auth';

export const dynamic = 'force-dynamic';
/**
 * The run stops starting rows after META_BATCH_BUDGET_MS (20 s). The last row it starts
 * needs at most one request to Meta (8 s timeout) and a few queries, so a run ends well
 * inside this limit.
 */
export const maxDuration = 60;

/**
 * GET /api/cron/ads/meta-conversions (every 15 minutes) — the retry driver of the Meta
 * Conversions API outbox (lib/ads/services/meta-conversion-service.ts):
 *   1. queues recent PRODUCTION conversions that have no outbox row (the webhook's
 *      after-response task was lost),
 *   2. retries conversions whose backoff is over, re-checks the ones waiting for the
 *      device's tracking report, and reclaims attempts that died mid-flight,
 *   3. ends what can no longer be sent (too old for Meta, refused, opted out).
 *
 * Auth: CRON_SECRET bearer only. No parameters: the batch size and time budget are fixed
 * in code. While META_CAPI_ENABLED is not `true` (the kill switch) or the dataset / token
 * are unset it does nothing: no database access, no request.
 */
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!MetaConversionService.enabled()) {
    return NextResponse.json({ success: true, data: { status: 'disabled' } });
  }
  try {
    const data = await MetaConversionService.runBatch({ budgetMs: META_BATCH_BUDGET_MS, limit: META_BATCH_LIMIT });
    return NextResponse.json({ success: true, data });
  } catch (error: any) {
    console.error('[cron/ads/meta-conversions] failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

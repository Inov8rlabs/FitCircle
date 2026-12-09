import { type NextRequest, NextResponse } from 'next/server';

import { workoutsEnabled } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';

/**
 * GET /api/cron/workouts/sessions — hourly at :12 (docs/WORKOUTS_SPEC.md §3.14).
 * Auto-closes in-progress sessions idle > 4 h (≥ 1 completed working set → finished with server data,
 * summary.auto_closed = true, all side effects; else abandoned), ≤ 500 per run, and expires pending
 * proposals past expires_at. CRON_SECRET-gated, fail closed. Kill switch: WORKOUTS_ENABLED=false.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!workoutsEnabled()) return NextResponse.json({ success: true, enabled: false });
  try {
    const result = await WorkoutSessionService.autoCloseStale();
    if (result.scanned || result.proposalsExpired) console.log('[Cron workouts/sessions]', JSON.stringify(result));
    return NextResponse.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[Cron workouts/sessions] failed:', err?.message);
    return NextResponse.json({ success: false, error: err?.message ?? 'auto-close failed' }, { status: 500 });
  }
}

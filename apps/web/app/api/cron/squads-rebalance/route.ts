import { type NextRequest, NextResponse } from 'next/server';

import { StarterSquadService } from '@/lib/services/starter-squad-service';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET /api/cron/squads-rebalance — Day-4 quiet starter squad rebalancer
 * (docs/WAVE0_Q5_SPRINT_SPEC.md §4.3). CRON_SECRET-gated, fail-closed.
 * Kill switch: STARTER_SQUAD_REBALANCE_ENABLED === 'true' (dry_run=1 always works).
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const dryRun = ['1', 'true', 'yes'].includes((request.nextUrl.searchParams.get('dry_run') ?? '').toLowerCase());
  const result = await StarterSquadService.rebalanceQuietSquads({ dryRun });
  return NextResponse.json({ success: true, data: result });
}

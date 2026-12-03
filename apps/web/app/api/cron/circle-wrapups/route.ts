import { type NextRequest, NextResponse } from 'next/server';

import { reportRouteError } from '@/lib/api/route-errors';
import { CircleWrapupService } from '@/lib/services/circle-wrapup-service';
import { verifyCronSecret } from '@/lib/utils/api-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * GET /api/cron/circle-wrapups (hourly) — circle status by each member's local day,
 * then final standings + celebration email/push for circles whose last day ended
 * for everyone (docs/CIRCLE_WRAPUP_SPEC.md). Delivery needs CIRCLE_WRAPUPS_ENABLED=true.
 *
 * Operator actions (same cron secret):
 *   ?action=preview&circle=<id>&user=<memberId>&to=<email>  one member's email to `to`, no push
 *   ?action=deliver&circle=<id>                             email + push every member (idempotent per member)
 *   &round=<n> on either: a finished earlier round's results (after the next round started)
 */
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const params = request.nextUrl.searchParams;
    const action = params.get('action');
    const circleId = params.get('circle');
    if (action && circleId) {
      const round = Number(params.get('round')) || undefined;
      if (!round) {
        const fin = await CircleWrapupService.finalize(circleId);
        if (fin.outcome !== 'finalized' && fin.outcome !== 'already_final') return NextResponse.json({ success: false, outcome: fin.outcome }, { status: 409 });
      }
      if (action === 'preview') {
        const user = params.get('user');
        const to = params.get('to');
        if (!user || !to) return NextResponse.json({ error: 'user and to are required' }, { status: 400 });
        return NextResponse.json({ success: true, ...(await CircleWrapupService.deliver(circleId, { onlyUserIds: [user], overrideEmail: to, push: false, round })) });
      }
      if (action === 'deliver') {
        return NextResponse.json({ success: true, ...(await CircleWrapupService.deliver(circleId, { round })) });
      }
      return NextResponse.json({ error: 'unknown action' }, { status: 400 });
    }
    const summary = await CircleWrapupService.runDue();
    return NextResponse.json({ success: true, ...summary });
  } catch (err) {
    reportRouteError('cron/circle-wrapups', err);
    return NextResponse.json({ success: false }, { status: 500 });
  }
}

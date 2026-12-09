import { type NextRequest, NextResponse } from 'next/server';

import { WorkoutReminderService } from '@/lib/workouts/services/reminders-service';

/**
 * GET /api/cron/workouts/reminders — every 15 minutes (docs/WORKOUTS_SPEC.md §3.14, §11.7).
 * Training-day reminders at each user's preferred_time (15-min local window). Idempotent per
 * (user, local day) via the dedupe key. CRON_SECRET-gated, fail closed. Ops: ?userId=<uuid>.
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
  try {
    return NextResponse.json({ success: true, ...(await WorkoutReminderService.run({ userId })) });
  } catch (err: any) {
    console.error('[Cron workouts/reminders] failed:', err?.message);
    return NextResponse.json({ success: false, error: err?.message ?? 'workout reminders failed' }, { status: 500 });
  }
}

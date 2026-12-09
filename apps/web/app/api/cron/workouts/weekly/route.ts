import { type NextRequest, NextResponse } from 'next/server';

import { WorkoutReminderService } from '@/lib/workouts/services/reminders-service';

/**
 * GET /api/cron/workouts/weekly — hourly at :40 (docs/WORKOUTS_SPEC.md §3.14).
 * For users whose local time is Sunday 17:00–17:59: build + cache the weekly recap and send the
 * `workout_recap` push (only with ≥ 1 session that week). Idempotent per (user, week).
 * CRON_SECRET-gated, fail closed. Ops: ?userId=<uuid> runs it for one user regardless of the hour.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userId = request.nextUrl.searchParams.get('userId') ?? undefined;
  if (userId && !/^[0-9a-f-]{36}$/i.test(userId)) return NextResponse.json({ error: 'userId must be a uuid' }, { status: 400 });
  try {
    return NextResponse.json({ success: true, ...(await WorkoutReminderService.weekly({ userId })) });
  } catch (err: any) {
    console.error('[Cron workouts/weekly] failed:', err?.message);
    return NextResponse.json({ success: false, error: err?.message ?? 'weekly recap failed' }, { status: 500 });
  }
}

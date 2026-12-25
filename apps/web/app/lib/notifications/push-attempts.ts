/**
 * What notification_log already holds for one push of an hourly cron: the backstop of the
 * orchestrator's dedupe key (remembered for 24 h only), and the rule for when to stop trying.
 */
import type { createAdminSupabase } from '@/lib/supabase-admin';

const HISTORY_LIMIT = 50;
/** Orchestrator outcomes a later run can change. Anything else (a category switched off) ends the push. */
const RETRYABLE_REASONS: ReadonlySet<string> = new Set(['quiet_hours', 'frequency_cap', 'no_delivery', 'duplicate']);
/** Suppressions that only mean "not now": they clear with time and are not counted as attempts. */
const WAITING_REASONS: ReadonlySet<string> = new Set(['quiet_hours', 'frequency_cap']);
/** Attempts that reached nobody before a cron stops trying. */
export const PUSH_MAX_ATTEMPTS = 3;

export type EarlierPushAttempts = 'none' | 'already_sent' | 'gave_up';

/**
 *  - `already_sent`: a delivered row with this dedupe key;
 *  - `gave_up`: a suppression a later run cannot change, or PUSH_MAX_ATTEMPTS attempts that reached
 *    nobody (quiet hours and the daily cap aside);
 *  - `none`: go on.
 * Throws when the read fails.
 */
export async function earlierPushAttempts(
  db: ReturnType<typeof createAdminSupabase>,
  input: { userId: string; type: string; dedupeKey: string; since: Date }
): Promise<EarlierPushAttempts> {
  const { data, error } = await db
    .from('notification_log')
    .select('suppressed, suppression_reason, data, sent_at')
    .eq('user_id', input.userId)
    .eq('notification_type', input.type)
    .gte('sent_at', input.since.toISOString())
    .order('sent_at', { ascending: false })
    .limit(HISTORY_LIMIT);
  if (error) throw new Error(`notification_log read failed: ${error.message}`);
  const rows = ((data ?? []) as Array<{ suppressed: boolean | null; suppression_reason: string | null; data: { dedupeKey?: unknown } | null }>).filter(
    (r) => r.data?.dedupeKey === input.dedupeKey
  );
  if (rows.some((r) => r.suppressed !== true)) return 'already_sent';
  const reasons = rows.map((r) => r.suppression_reason ?? '');
  if (reasons.some((reason) => !RETRYABLE_REASONS.has(reason))) return 'gave_up';
  return reasons.filter((reason) => !WAITING_REASONS.has(reason)).length >= PUSH_MAX_ATTEMPTS ? 'gave_up' : 'none';
}

/**
 * `personal_records` upkeep for the legacy exercise-log routes (docs/WORKOUTS_SPEC.md §3.12.3–5,
 * §7.2, §7.3). The legacy responses (`newPersonalRecords`, the uncapped DetectedPR shape) are
 * unchanged; these hooks only keep the new PR table in step so `/workouts/prs`, summaries and
 * Fitzy see legacy logs too.
 *
 * Best effort by design: a failure (e.g. migration 142 not applied yet → missing table) is
 * logged and never fails the legacy request that already succeeded.
 */
import { logIgnoredQueryError } from '@/lib/api/route-errors';
import { createAdminSupabase } from '@/lib/supabase-admin';

import { PersonalRecordService } from './prs-service';

async function safely(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    logIgnoredQueryError(`LegacyPrHooks.${label}`, error as { message?: string; code?: string });
  }
}

export const LegacyPrHooks = {
  /** §3.12.5 `POST /exercises` with nested sets: record PRs for the new log. */
  async afterCreate(userId: string, logId: string | null | undefined, timezone?: string | null): Promise<void> {
    if (!logId) return;
    await safely('afterCreate', () => PersonalRecordService.recordForLog(userId, logId, { timezone: timezone ?? undefined }));
  },

  /**
   * §3.12.3 `PUT /exercises/{id}` that rewrote the nested sets: rebuild the PR chains of every
   * exercise the log had or now has (§7.3 recompute; engine state is not re-evaluated).
   */
  async afterEdit(userId: string, logId: string, timezone?: string | null): Promise<void> {
    await safely('afterEdit', async () => {
      const sb = createAdminSupabase();
      const [prRows, weRows] = await Promise.all([
        sb.from('personal_records').select('exercise_id').eq('user_id', userId).eq('exercise_log_id', logId),
        sb.from('workout_exercises').select('exercise_id').eq('exercise_log_id', logId),
      ]);
      if (prRows.error) throw prRows.error;
      if (weRows.error) throw weRows.error;
      const ids = new Set<string>();
      for (const r of (prRows.data ?? []) as { exercise_id: string }[]) ids.add(r.exercise_id);
      for (const r of (weRows.data ?? []) as { exercise_id: string }[]) ids.add(r.exercise_id);
      if (ids.size > 0) await PersonalRecordService.recomputeForExercises(userId, [...ids], { supabase: sb, timezone: timezone ?? undefined });
    });
  },

  /** §3.12.4 `DELETE /exercises/{id}`: drop the log's rows and rebuild the affected chains. */
  async afterDelete(userId: string, logId: string, timezone?: string | null): Promise<void> {
    await safely('afterDelete', () => PersonalRecordService.deleteForLog(userId, logId, { timezone: timezone ?? undefined }));
  },
};

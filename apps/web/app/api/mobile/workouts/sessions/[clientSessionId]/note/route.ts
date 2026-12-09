import { type NextRequest } from 'next/server';

import { createAdminSupabase } from '@/lib/supabase-admin';
import { clientSessionIdSchema } from '@/lib/workouts/schemas';
import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { check, ok, parseInput, WorkoutHttpError, workoutRoute } from '@/lib/workouts/services/sessions-common';
import { WorkoutSessionService } from '@/lib/workouts/services/sessions-service';
import { findLogByIdOrClientId, loadTree } from '@/lib/workouts/services/sessions-store';
import { deterministicNote } from '@/lib/workouts/services/summary-service';

/**
 * POST /api/mobile/workouts/sessions/{idOrClientSessionId}/note → { note: { text, source } }
 * (docs/WORKOUTS_SPEC.md §3.7, §8.7). Pain flagged → safety copy (never an LLM); otherwise the
 * deterministic template ladder; Pro users with AI consent get a validated Haiku note (§8.7), template
 * on any failure. A cached `summary.fitzy_note` is returned as is.
 */
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ clientSessionId: string }> }) {
  return workoutRoute(request, 'POST /api/mobile/workouts/sessions/[id]/note', async ({ userId, startTime }) => {
    const id = parseInput(clientSessionIdSchema, (await params).clientSessionId);
    const sb = createAdminSupabase();
    const log = await findLogByIdOrClientId(sb, userId, id);
    if (!log || log.is_deleted || log.status !== 'completed') throw new WorkoutHttpError(404, 'SESSION_NOT_FOUND', 'Session not found');
    const { summary } = await WorkoutSessionService.detail(userId, log.id, sb);
    if (!summary) throw new WorkoutHttpError(404, 'SESSION_NOT_FOUND', 'Session not found');
    if (summary.fitzy_note) return ok({ note: summary.fitzy_note }, startTime);

    const countRes = await sb
      .from('exercise_logs')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'completed')
      .eq('is_deleted', false)
      .eq('has_exercise_log', true);
    check(countRes, 'note.count');
    const tree = await loadTree(sb, log.id);
    let note = deterministicNote(summary, tree, { isFirstSession: (countRes.count ?? 0) <= 1 });
    // Pro (workouts_ai_plans + AI consent): a Haiku note (§8.7); null → keep the template.
    if (note.source !== 'safety') {
      const fitzy = await WorkoutFitzyService.sessionNote(userId, summary, tree).catch(() => null);
      if (fitzy) note = fitzy;
    }
    // Safety and Fitzy notes are final (cached); template notes are not, so a later Pro note can replace them.
    if (note.source !== 'template' && log.summary && (log.summary as { version?: number }).version === 1) {
      check(await sb.from('exercise_logs').update({ summary: { ...log.summary, fitzy_note: note } }).eq('id', log.id), 'note.cache');
    }
    return ok({ note }, startTime);
  });
}

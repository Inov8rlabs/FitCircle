/**
 * The reads behind `prefill` on GET /api/mobile/onboarding/status
 * (docs/CONVERSION_SPRINT_SPEC.md §5.11). The decision itself is pure and lives in
 * lib/onboarding/web-prefill.ts; this file only gathers what it needs.
 *
 * Called only for a caller that declared `conversion@1`, has not completed onboarding and has no
 * step to resume (the route checks those first, from reads it already made). Read-only: two small
 * selects, and only while `conversion_sprint_enabled` and `onboarding_web_prefill` are on.
 *
 * Fail-closed: a switch that is off, a failed read or a thrown error all answer null, and the
 * route then omits `prefill`. A failed progress read is never taken for "no saved step".
 */
import { ConversionFlags } from '@/lib/conversion/flags';
import type { WebPrefillCommitmentRow } from '@/lib/onboarding/web-prefill';
import { createAdminSupabase } from '@/lib/supabase-admin';

export interface WebPrefillReads {
  /** `onboarding_progress.step`, or null when the person has no row or no saved step. */
  savedStep: string | null;
  /** The newest `user_commitments` row with status `active`, or null. */
  commitment: WebPrefillCommitmentRow | null;
}

export async function readWebPrefillFacts(userId: string): Promise<WebPrefillReads | null> {
  try {
    // Master and pillar together; a config read failure resolves to the code default (never throws).
    if (!(await ConversionFlags.pillar('onboarding_web_prefill', { userId }))) return null;

    const supabase = createAdminSupabase();
    const [progress, commitment] = await Promise.all([
      supabase.from('onboarding_progress').select('step').eq('user_id', userId).maybeSingle(),
      supabase
        .from('user_commitments')
        .select('goal, equipment, days_per_week, template_key, start_date, end_date, duration_days, timezone, status')
        .eq('user_id', userId)
        .eq('status', 'active')
        .order('committed_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    if (progress.error || commitment.error) {
      console.warn('[onboarding/status] prefill read failed; field omitted:', progress.error?.message ?? commitment.error?.message);
      return null;
    }
    const step = (progress.data as { step?: unknown } | null)?.step;
    return {
      savedStep: typeof step === 'string' ? step : null,
      commitment: (commitment.data as WebPrefillCommitmentRow | null) ?? null,
    };
  } catch (err: unknown) {
    console.warn('[onboarding/status] prefill failed; field omitted:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

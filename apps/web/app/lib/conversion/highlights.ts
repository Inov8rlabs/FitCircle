/**
 * Paywall highlights (docs/CONVERSION_SPRINT_SPEC.md §3.4, §6.2).
 *
 * One helper decides whether the paywall may show "Tell Fitzy what changed". It is used by
 *  - GET /api/mobile/paywall/config (`highlights`, for callers that declare conversion@1),
 *  - EntitlementService (`clientConfig.conversion.fitzyTile`, read by the signed-in web /upgrade),
 *  - the /start/plan server component (resolved with `userId: null` and platform `web`).
 *
 * `fitzy_plan_update` is sent only when all four hold, which keeps the claim true:
 *   1. `paywall_fitzy_tile` is on,
 *   2. the master `conversion_sprint_enabled` is on,
 *   3. `WORKOUTS_AI_ENABLED` is on (Fitzy can rebuild a plan at all),
 *   4. the `workouts_ai_plans` gate is live (rebuilding a plan is something Pro adds).
 * Anything unknown (a failed gate read) resolves to no highlight. Never throws.
 *
 * Imports nothing from the entitlement or workouts services (both depend on this module's callers).
 */
import type { RemoteConfigContext } from '@/lib/remote-config';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { WORKOUTS_AI_ENABLED_ENV } from '@/lib/workouts/types';

import { ConversionFlags, type ResolvedConversionFlags } from './flags';

export const PAYWALL_HIGHLIGHT_FITZY_PLAN_UPDATE = 'fitzy_plan_update';

/** Values in version 1. Clients ignore a value they do not know. */
export type PaywallHighlight = typeof PAYWALL_HIGHLIGHT_FITZY_PLAN_UPDATE;

/** The feature_gates row that makes Fitzy plans a Pro feature. */
export const FITZY_PLANS_GATE_KEY = 'workouts_ai_plans';

/** What a caller already knows, so nothing is read twice. Every field is optional. */
export interface PaywallHighlightFacts {
  /** Flags already resolved for this caller (skips the remote-config reads). */
  flags?: Pick<ResolvedConversionFlags, 'paywallFitzyTile'>;
  /** Whether feature_gates.workouts_ai_plans requires Pro, when the caller already read the gates. */
  fitzyPlansGateLive?: boolean;
  /** Test seam; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

/** `WORKOUTS_AI_ENABLED=false` switches Fitzy workout plans off; anything else is on (same rule as workoutsAiEnabled). */
function workoutsAiOn(env: NodeJS.ProcessEnv): boolean {
  return (env[WORKOUTS_AI_ENABLED_ENV] ?? '').trim().toLowerCase() !== 'false';
}

/** feature_gates.required_tier for workouts_ai_plans is a paid tier. A missing row or a failed read is "not live". */
async function readFitzyPlansGateLive(): Promise<boolean> {
  try {
    const { data, error } = await createAdminSupabase()
      .from('feature_gates')
      .select('required_tier')
      .eq('feature_key', FITZY_PLANS_GATE_KEY)
      .maybeSingle();
    if (error) {
      console.warn('[conversion] highlights: feature gate read failed; no highlight', error.message ?? error);
      return false;
    }
    return data?.required_tier === 'premium' || data?.required_tier === 'enterprise';
  } catch (e: unknown) {
    console.warn('[conversion] highlights: feature gate read failed; no highlight', e instanceof Error ? e.message : String(e));
    return false;
  }
}

/**
 * The highlights this caller's paywall may show: `['fitzy_plan_update']` or `[]`.
 * `ctx.userId` may be null (signed-out /start/plan); pass `platform` there the way `web_funnel` is resolved.
 */
export async function resolvePaywallHighlights(ctx: RemoteConfigContext, known: PaywallHighlightFacts = {}): Promise<PaywallHighlight[]> {
  try {
    if (!workoutsAiOn(known.env ?? process.env)) return [];
    // paywallFitzyTile is already "the key is on AND the master is on".
    const tileOn = known.flags ? known.flags.paywallFitzyTile : await ConversionFlags.pillar('paywall_fitzy_tile', ctx);
    if (!tileOn) return [];
    const gateLive = known.fitzyPlansGateLive ?? (await readFitzyPlansGateLive());
    return gateLive ? [PAYWALL_HIGHLIGHT_FITZY_PLAN_UPDATE] : [];
  } catch (e: unknown) {
    console.warn('[conversion] highlights failed; no highlight', e instanceof Error ? e.message : String(e));
    return [];
  }
}

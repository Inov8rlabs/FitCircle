/**
 * What a SUCCESSFUL food parse response gains for a caller that declared `conversion@1`
 * (docs/CONVERSION_SPRINT_SPEC.md §6.1, §8.1). One helper for the three routes that count a
 * scan: photo-parse (this folder), voice-parse and estimate-item.
 *
 *  - `allowance`: `entitlements.allowances.foodScans` read AFTER the analysis was counted, with
 *    the inputs GET /api/mobile/entitlements uses (the effective tier, the `food_ai_unlimited`
 *    gate, X-Client-Timezone, and the request's platform / app version for the remote-config
 *    rules). A meter refreshes from the response instead of refetching entitlements.
 *  - `mealNote`: the two-rule line of lib/onboarding/first-meal-note.ts, only when the request
 *    carried the onboarding context and `first_meal_result` is on. Never on estimate-item.
 *
 * Locks (§1.1): no token, or `conversion_sprint_enabled` off, and NOTHING is added and nothing
 * is read: the response is exactly what shipped apps get today. The master switch therefore
 * also turns these extra reads off without a deploy.
 *
 * Never fails a parse: every read error ends in an omitted field. An allowance that cannot be
 * read is left out (the client keeps the number it has and its next entitlements fetch corrects
 * it); it is never estimated here.
 *
 * Read-only. The scan itself is counted by NutritionIntelligenceService exactly as before; the
 * onboarding scan uses one starter scan like any other (decision D6).
 */
import { declaresConversion } from '@/lib/conversion/client-feature';
import { ConversionFlags } from '@/lib/conversion/flags';
import { firstMealNote, isFirstMealContext, type FirstMealTotals } from '@/lib/onboarding/first-meal-note';
import { effectiveTier } from '@/lib/rewards/pro-state';
import { UsageService } from '@/lib/services/usage-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { createAdminSupabase } from '@/lib/supabase-admin';
import type { FoodParseConversionFields } from '@/lib/types/nutrition';
import type { FoodScanAllowance } from '@/lib/usage/allowance';

type HeaderSource = { headers: { get(name: string): string | null } };

export interface ParseConversionInput {
  /**
   * The raw onboarding context value (`analysis_context` form field / `analysisContext` JSON
   * field). Leave it out on a route that has no meal note (estimate-item).
   */
  analysisContext?: unknown;
  /** The draft's totals; the note is built from these two numbers only. */
  totals?: FirstMealTotals | null;
}

const NOTHING: FoodParseConversionFields = Object.freeze({});

/** The additive fields for this request; `{}` for a caller without the token or with the master off. */
export async function parseConversionFields(
  request: HeaderSource,
  userId: string,
  input: ParseConversionInput = {}
): Promise<FoodParseConversionFields> {
  if (!declaresConversion(request)) return NOTHING;
  try {
    // Never throws: a config read failure resolves to the code defaults.
    const flags = await ConversionFlags.resolve({ userId });
    if (!flags.master) return NOTHING;

    const allowance = await scanAllowanceNow(userId, request);
    const mealNote = flags.firstMealResult && isFirstMealContext(input.analysisContext) ? firstMealNote(input.totals) : null;
    return { ...(allowance ? { allowance } : {}), ...(mealNote ? { mealNote } : {}) };
  } catch (err: unknown) {
    console.warn('[food-parse] conversion fields failed; omitted:', err instanceof Error ? err.message : String(err));
    return NOTHING;
  }
}

/**
 * `data` with the additive fields beside its own. With nothing to add it returns `data` itself,
 * so a caller without the token gets the very object the route answered with before.
 */
export function withConversionFields<T extends object>(data: T, fields: FoodParseConversionFields): T & FoodParseConversionFields {
  return Object.keys(fields).length === 0 ? data : { ...data, ...fields };
}

/**
 * `allowances.foodScans` as GET /api/mobile/entitlements computes it, right now. Null when a
 * read failed. Same three inputs as EntitlementService.getEntitlements:
 *  - tier: `effectiveTier` of the profile (ended rewarded Pro time is free at once);
 *  - gate: `feature_gates.food_ai_unlimited` is premium (EntitlementService.normalizeTier);
 *  - zone: X-Client-Timezone when valid, else UsageService falls back to the profile zone.
 */
async function scanAllowanceNow(userId: string, request: HeaderSource): Promise<FoodScanAllowance | null> {
  try {
    const supabase = createAdminSupabase();
    const [profile, gate] = await Promise.all([
      supabase
        .from('profiles')
        .select('subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at')
        .eq('id', userId)
        .maybeSingle(),
      supabase.from('feature_gates').select('required_tier').eq('feature_key', 'food_ai_unlimited').maybeSingle(),
    ]);
    if (profile.error || gate.error) {
      console.warn('[food-parse] allowance read failed; omitted:', profile.error?.message ?? gate.error?.message);
      return null;
    }
    const requiredTier = (gate.data as { required_tier?: string | null } | null)?.required_tier;
    const gateLive = requiredTier === 'premium' || requiredTier === 'enterprise';
    // The same resolver the entitlements route uses (X-Client-Timezone when valid, else null).
    return await UsageService.foodScanAllowance(userId, effectiveTier(profile.data), gateLive, resolveClientTimezone(request));
  } catch (err: unknown) {
    console.warn('[food-parse] allowance failed; omitted:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

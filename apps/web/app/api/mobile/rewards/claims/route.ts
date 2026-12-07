import { type NextRequest } from 'next/server';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { createClaimBodySchema, fail, ok, readJson, rewardContext, rewardFailFrom } from '@/lib/rewards/http';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';
import { safeParseLenient, validationMessage } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/rewards/claims { offer, placement } (docs/REWARDED_PRO_SPEC.md §3.2) — create a
 * pending claim BEFORE showing the ad. → { claimId, ssv: { userId, customData }, expiresAt }.
 * 409 REWARD_UNAVAILABLE + error.details.reason (daily_cap | weekly_cap | window_closed | has_pro | disabled).
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const parsed = safeParseLenient(createClaimBodySchema, await readJson(request), { route: 'mobile/rewards/claims' });
    if (!parsed.success) return fail(400, 'VALIDATION_ERROR', validationMessage(parsed.error));
    return ok(await RewardedProService.createClaim(user.id, parsed.data, rewardContext(request)), startTime);
  } catch (error) {
    return rewardFailFrom(error, 'claims/create');
  }
}

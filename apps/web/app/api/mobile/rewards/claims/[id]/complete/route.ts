import { type NextRequest } from 'next/server';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { completeClaimBodySchema, fail, ok, readJson, rewardContext, rewardFailFrom } from '@/lib/rewards/http';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';
import { safeParseLenient, validationMessage } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/rewards/claims/{id}/complete { adRewarded, adNetwork, adUnitId }
 * (docs/REWARDED_PRO_SPEC.md §3.3) — called from the ad SDK's reward callback. Grants now when
 * rewarded_require_ssv = 0 or AdMob's SSV already arrived; otherwise status pending_verification
 * (poll GET …/claims/{id}). Idempotent: a granted claim answers with the same granted result.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const { id } = await params;
    const parsed = safeParseLenient(completeClaimBodySchema, await readJson(request), { route: 'mobile/rewards/claims/complete' });
    if (!parsed.success) return fail(400, 'VALIDATION_ERROR', validationMessage(parsed.error));
    return ok(await RewardedProService.completeClaim(user.id, id, parsed.data, rewardContext(request)), startTime);
  } catch (error) {
    return rewardFailFrom(error, 'claims/complete');
  }
}

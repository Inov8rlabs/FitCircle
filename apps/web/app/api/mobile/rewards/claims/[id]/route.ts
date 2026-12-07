import { type NextRequest } from 'next/server';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { ok, rewardContext, rewardFailFrom } from '@/lib/rewards/http';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mobile/rewards/claims/{id} (docs/REWARDED_PRO_SPEC.md §3.3) — poll a claim:
 * { claimId, status: pending | pending_verification | granted | rejected | expired, reward, proPass, fitzy: { bonusToday } }.
 * Another user's claim is 404.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const { id } = await params;
    return ok(await RewardedProService.getClaim(user.id, id, rewardContext(request)), startTime);
  } catch (error) {
    return rewardFailFrom(error, 'claims/get');
  }
}

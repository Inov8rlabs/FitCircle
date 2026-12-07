import { type NextRequest } from 'next/server';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { ok, rewardContext, rewardFailFrom } from '@/lib/rewards/http';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mobile/rewards (docs/REWARDED_PRO_SPEC.md §3.1) — the caller's rewarded offers:
 * { enabled, adUnit, proPass, offers[{offer, available, reward, title, cta, remainingToday, reason?}], paywall{skipAllowed} }.
 * Computed from remote config + the user's state (Pro, local-day caps, signup window). Never cached.
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    return ok(await RewardedProService.getRewards(user.id, rewardContext(request)), startTime);
  } catch (error) {
    return rewardFailFrom(error, 'get');
  }
}

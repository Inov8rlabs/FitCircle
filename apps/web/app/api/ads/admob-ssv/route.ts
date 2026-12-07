import { type NextRequest, NextResponse } from 'next/server';

import { reportRouteError } from '@/lib/api/route-errors';
import { rawQueryOf } from '@/lib/rewards/ssv';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';

export const dynamic = 'force-dynamic';

/**
 * GET /api/ads/admob-ssv — AdMob rewarded-ad server-side verification callback (public; AdMob
 * calls it). docs/REWARDED_PRO_SPEC.md §3.4.
 *  200  valid signature (granted, duplicate, unknown claim, user mismatch… — logged)
 *  400  missing / invalid signature or unknown key_id
 *  503  Google's verifier keys or reward_claims unavailable (AdMob retries)
 * The signature covers the raw query string, so it is read from the URL untouched.
 * Set this URL as the SSV callback on every rewarded ad unit in the AdMob console.
 */
export async function GET(request: NextRequest) {
  try {
    const { status, outcome } = await RewardedProService.handleSsv(rawQueryOf(request.url));
    if (status !== 200 || outcome !== 'granted') console.log('[admob-ssv]', status, outcome);
    return NextResponse.json({ ok: status === 200, outcome }, { status, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    reportRouteError('ads/admob-ssv', error);
    return NextResponse.json({ ok: false, outcome: 'error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
  }
}

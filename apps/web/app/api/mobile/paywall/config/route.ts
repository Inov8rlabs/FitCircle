/**
 * GET /api/mobile/paywall/config - Which plan a paywall pre-selects, which row gets
 * the "Most popular" badge, and whether paywalls show the trial timeline
 * (docs/PAYWALL_DEFAULT_PLAN.md; trialTimeline = docs/ENGAGEMENT_115_SPEC.md §14.1).
 *
 * Auth optional: the onboarding paywall can open before sign-up completes. A valid
 * Bearer token (or web session) adds the user to the remote config ctx; no token, or an
 * invalid one, resolves anonymously (admin defaults + platform / app version / country
 * rules; user-scoped rule conditions never match).
 *
 * Serves ONLY the three registry keys below, by name: the request can't pick a key.
 *
 * Response: { success, data: { defaultPlan, badgePlan, trialTimeline }, meta, error }, Cache-Control: no-store.
 * Rewarded Pro (docs/REWARDED_PRO_SPEC.md §3.7), additive and ONLY for X-Client-Features rewarded@1:
 * data.rewardedOption { offer: 'pro_pass', hours, available, cta, reason? } and data.skipAllowed
 * (onboarding_paywall_skip_allowed; always true when rewarded ads are off or the video is unavailable).
 * Old clients get the exact three fields above.
 * Never fails because of config: any internal error answers 200 with the code defaults
 * (`meta.degraded: true`).
 */
import { type NextRequest, NextResponse } from 'next/server';

import { readExperimentRequestInfo } from '@/lib/experiments/request-info';
import { verifyMobileAuth } from '@/lib/middleware/mobile-auth';
import { RemoteConfigService, codeDefault, type RemoteConfigContext } from '@/lib/remote-config';
import { declaresRewarded, rewardContext } from '@/lib/rewards/http';
import type { RewardedOption } from '@/lib/rewards/types';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const startTime = Date.now();
  let degraded = false;
  let defaultPlan = codeDefault('paywall_default_plan') as string;
  let badgePlan = codeDefault('paywall_badge_plan') as string;
  let trialTimeline = codeDefault('paywall_trial_timeline') === 'on';
  const rewarded = declaresRewarded(request);
  let rewardedExtra: { rewardedOption: RewardedOption; skipAllowed: boolean } | null = null;

  try {
    let userId: string | null = null;
    try {
      const user = await verifyMobileAuth(request);
      userId = typeof user?.id === 'string' ? user.id : null;
    } catch (authError: unknown) {
      // Auth trouble → anonymous, never an error.
      console.warn('[Mobile API] Paywall config auth failed; resolving anonymously:', authError instanceof Error ? authError.message : String(authError));
      userId = null;
    }
    const info = readExperimentRequestInfo(request);
    const ctx: RemoteConfigContext = {
      userId,
      platform: info.platform,
      appVersion: info.appVersion,
      country: info.ipCountry,
    };
    const [plan, badge, timeline] = await Promise.all([
      RemoteConfigService.enumValue('paywall_default_plan', ctx),
      RemoteConfigService.enumValue('paywall_badge_plan', ctx),
      RemoteConfigService.enumValue('paywall_trial_timeline', ctx),
    ]);
    defaultPlan = plan;
    badgePlan = badge;
    trialTimeline = timeline === 'on';
    if (rewarded) {
      rewardedExtra = await RewardedProService.paywallOption(userId, rewardContext(request)).catch((e: unknown) => {
        console.error('[Mobile API] Paywall rewarded option failed:', e instanceof Error ? e.message : String(e));
        return null;
      });
    }
  } catch (error: unknown) {
    degraded = true;
    console.error('[Mobile API] Paywall config failed; serving code defaults:', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return NextResponse.json(
    {
      success: true,
      data: {
        defaultPlan,
        badgePlan,
        trialTimeline,
        // Never trap a rewarded@1 client: no option computed → unavailable + skip allowed.
        ...(rewarded
          ? rewardedExtra ?? {
              rewardedOption: { offer: 'pro_pass', hours: codeDefault('rewarded_pro_pass_hours') as number, available: false, cta: 'Watch a video', reason: 'disabled' },
              skipAllowed: true,
            }
          : {}),
      },
      error: null,
      meta: { requestTime: Date.now() - startTime, ...(degraded ? { degraded } : {}) },
    },
    { headers: NO_STORE }
  );
}

/**
 * GET /api/mobile/paywall/config - Which plan a paywall pre-selects, which row gets
 * the "Most popular" badge, whether paywalls show the trial timeline, which RevenueCat
 * offering they load and (1.2.2+) the annual anchor and the exit-save offer
 * (docs/PAYWALL_DEFAULT_PLAN.md; trialTimeline = docs/ENGAGEMENT_115_SPEC.md §14.1).
 *
 * Auth optional: the onboarding paywall can open before sign-up completes. A valid
 * Bearer token (or web session) adds the user to the remote config ctx; no token, or an
 * invalid one, resolves anonymously (admin defaults + platform / app version / country
 * rules; user-scoped rule conditions never match).
 *
 * Serves ONLY registry keys it names itself: the request can't pick a key.
 *
 * Response: { success, data, meta, error }, Cache-Control: no-store. `data` always has
 * defaultPlan, badgePlan, trialTimeline. Optional, each OMITTED when it does not apply
 * (never null, never an empty object):
 *  - offeringId: RevenueCat offering override (paywall_offering_id, or the user's
 *    onboarding_paywall arm payload offering_id). Only while wave0_q5_enabled is on.
 *  - commitment: the active 21-day Blueprint commitment (Wave 0).
 *  - Rewarded Pro (docs/REWARDED_PRO_SPEC.md §3.7), ONLY for X-Client-Features rewarded@1:
 *    rewardedOption { offer: 'pro_pass', hours, available, cta, reason? } and skipAllowed
 *    (onboarding_paywall_skip_allowed; always true when rewarded ads are off or the video is unavailable).
 *  - Tiered pricing + exit-save (docs/PAYWALL_DEFAULT_PLAN.md §6), ONLY for X-Client-Features
 *    paywall_exit_save@1 (1.2.2+). One decision, lib/paywall/exit-save.ts:
 *      anchorMode ('monthly_12x' | 'reference_annual' | 'none'): only together with a tiered
 *        offeringId (q5_annual_3999_*). Absent = the paywall renders exactly as before.
 *      exitSave { enabled: true, offeringId, placements, triggerOnCancel, cooldownDays }: only when
 *        paywall_exit_save_enabled is on and the offering (remote config, or the arm payload
 *        exit_save_offering_id) is not 'none'. It has its own kill switch and is deliberately NOT
 *        under the Wave 0 master, the primary offering, or the rewarded suppression for hard arms.
 *        That is safe only because clients show it solely when the exit plan is really cheaper
 *        (same currency, at least 5 percent) than the annual plan on screen.
 *        It is also withheld for one request when the caller's arm cannot be read (a failed
 *        experiments read, or an Authorization header that could not be verified): the arm may say none.
 *    Callers WITHOUT the token get exactly the payload they got before this feature, and never a
 *    tiered offeringId: a tiered value is skipped for them at every level (arm, remote-config rule,
 *    admin default), so the next legacy value that still resolves (or RevenueCat's current offering)
 *    applies. The six new keys are not even read for them.
 *    Comeback lockout (docs/CONVERSION_SPRINT_SPEC.md §4.2): exitSave is also omitted while the
 *    signed-in caller is inside the lockout that follows an unredeemed comeback offer. It is read
 *    only when there is an exitSave to withhold; a failed read keeps the decision and is logged.
 *  - Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §3.4), ONLY for X-Client-Features conversion@1:
 *    highlights (string array; version 1 knows 'fitzy_plan_update'). One helper decides it,
 *    lib/conversion/highlights.ts. OMITTED when empty; clients ignore values they do not know and
 *    show nothing when the key is absent. Without the token nothing of it is read.
 * Never fails because of config: any internal error answers 200 with the code defaults
 * (`meta.degraded: true`), without anchorMode, exitSave or highlights.
 */
import { type NextRequest, NextResponse } from 'next/server';

import { declaresConversion } from '@/lib/conversion/client-feature';
import { resolvePaywallHighlights, type PaywallHighlight } from '@/lib/conversion/highlights';
import { readExperimentRequestInfo } from '@/lib/experiments/request-info';
import { verifyMobileAuth } from '@/lib/middleware/mobile-auth';
import {
  decidePaywallPricing,
  declaresPaywallExitSave,
  exitSaveLockedOut,
  isTieredPrimaryOffering,
  readPaywallArm,
  readPrimaryOfferingId,
  readTieredPaywallConfig,
  tieredPaywallConfigDefaults,
  type PaywallAnchorMode,
  type PaywallExitSaveDto,
  type PaywallPricingInput,
} from '@/lib/paywall/exit-save';
import { RemoteConfigService, codeDefault, type RemoteConfigContext } from '@/lib/remote-config';
import { declaresRewarded, rewardContext } from '@/lib/rewards/http';
import type { RewardedOption } from '@/lib/rewards/types';
import { CommitmentService } from '@/lib/services/commitment-service';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { Wave0Flags } from '@/lib/wave0/flags';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const startTime = Date.now();
  let degraded = false;
  let defaultPlan = codeDefault('paywall_default_plan') as string;
  let badgePlan = codeDefault('paywall_badge_plan') as string;
  let trialTimeline = codeDefault('paywall_trial_timeline') === 'on';
  let offeringId: string | null = null;
  let anchorMode: PaywallAnchorMode | null = null;
  let exitSave: PaywallExitSaveDto | null = null;
  let commitment: {
    commitmentKey: string;
    durationDays: number;
    dayNumber: number;
    templateName: string | null;
    daysPerWeek: number;
  } | null = null;
  const rewarded = declaresRewarded(request);
  // 1.2.2+ only. Without the token none of the tiered-pricing / exit-save keys is read or served.
  const capable = declaresPaywallExitSave(request);
  // 1.2.2+ only (conversion@1). Without the token no highlight is resolved or served.
  const conversion = declaresConversion(request);
  let highlights: PaywallHighlight[] = [];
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
    const [plan, badge, timeline, rcOffering, wave0, tiered, resolvedHighlights] = await Promise.all([
      RemoteConfigService.enumValue('paywall_default_plan', ctx),
      RemoteConfigService.enumValue('paywall_badge_plan', ctx),
      RemoteConfigService.enumValue('paywall_trial_timeline', ctx),
      // Not capable: tiered rules and defaults are skipped, so a legacy override underneath still applies.
      readPrimaryOfferingId(ctx, capable),
      Wave0Flags.resolve(ctx),
      capable ? readTieredPaywallConfig(ctx) : Promise.resolve(tieredPaywallConfigDefaults()),
      // The helper never throws; should it ever reject, that costs the highlight, never the paywall.
      conversion
        ? resolvePaywallHighlights(ctx).catch((e: unknown): PaywallHighlight[] => {
            console.warn('[Mobile API] Paywall config: highlights could not be resolved; none served:', e instanceof Error ? e.message : String(e));
            return [];
          })
        : Promise.resolve<PaywallHighlight[]>([]),
    ]);
    defaultPlan = plan;
    badgePlan = badge;
    trialTimeline = timeline === 'on';
    highlights = Array.isArray(resolvedHighlights) ? resolvedHighlights : [];
    const pricingInput: PaywallPricingInput = {
      capable,
      wave0Master: wave0.master,
      rcOfferingId: rcOffering,
      armOfferingId: undefined,
      ...tiered,
      armExitSaveOfferingId: undefined,
    };
    // Remote config alone first, the arm below: if the per-user block fails, the response keeps the
    // offering it kept before this decision existed (a legacy id only; see the catch).
    offeringId = decidePaywallPricing(pricingInput).offeringId;

    let suppressOnboardingRewarded = false;
    let armPayload: Record<string, unknown> | null = null;
    // Credentials were sent but did not verify: this is a signed-in person whose arm we cannot see.
    let armUnreadable = !userId && Boolean(request.headers.get('authorization')?.trim());
    if (userId) {
      const [arm, activeCommitment, profileRow] = await Promise.all([
        // A failed read is `unreadable`, never "no arm" (lib/paywall/exit-save.ts).
        readPaywallArm(userId),
        wave0.master && wave0.onboardingBlueprint ? CommitmentService.getActive(userId, resolveClientTimezone(request)).catch(() => null) : Promise.resolve(null),
        createAdminSupabase()
          .from('profiles')
          .select('onboarding_completed')
          .eq('id', userId)
          .maybeSingle()
          .then((r) => r.data, () => null),
      ]);
      armPayload = arm.payload;
      armUnreadable = arm.unreadable;
      const isHardArm = armPayload?.paywall === 'hard';
      const onboardingDone = profileRow?.onboarding_completed === true;
      // Never cannibalize the forced-trial onboarding paywall (variantE) with a 24h ad pass.
      if (isHardArm && !onboardingDone) {
        suppressOnboardingRewarded = true;
      }
      if (wave0.master && wave0.onboardingBlueprint && activeCommitment && activeCommitment.status === 'active') {
        commitment = {
          commitmentKey: activeCommitment.commitmentKey,
          durationDays: activeCommitment.durationDays,
          dayNumber: activeCommitment.dayNumber,
          templateName: activeCommitment.templateName,
          daysPerWeek: activeCommitment.daysPerWeek,
        };
      }
    }

    // The one pricing decision (lib/paywall/exit-save.ts): offering (arm payload offering_id beats remote
    // config, only under the Wave 0 master, tiered ids only for capable callers), anchor, exit-save offer.
    // exitSave is resolved here, outside the Wave 0 block and the rewarded suppression above, on purpose.
    // An arm that could not be read withholds only exitSave; the offering keeps its remote-config value.
    const pricing = decidePaywallPricing({
      ...pricingInput,
      armOfferingId: armPayload?.offering_id,
      armExitSaveOfferingId: armPayload?.exit_save_offering_id,
      armUnreadable,
    });
    offeringId = pricing.offeringId;
    anchorMode = pricing.anchorMode;
    exitSave = pricing.exitSave;
    for (const warning of pricing.warnings) console.warn(`[Mobile API] Paywall config: ${warning}`);
    // Comeback lockout (docs/CONVERSION_SPRINT_SPEC.md §4.2): after a comeback offer expired unredeemed,
    // the same price does not come back until lockout_until. Read only when there is an offer to
    // withhold; a failed read keeps the decision above and is logged.
    if (exitSave && (await exitSaveLockedOut(userId, ctx))) exitSave = null;

    if (rewarded && !suppressOnboardingRewarded) {
      rewardedExtra = await RewardedProService.paywallOption(userId, rewardContext(request)).catch((e: unknown) => {
        console.error('[Mobile API] Paywall rewarded option failed:', e instanceof Error ? e.message : String(e));
        return null;
      });
    }
  } catch (error: unknown) {
    degraded = true;
    // Degraded: no anchor, no exit-save offer, no highlights, and never a tiered offering without its anchor.
    anchorMode = null;
    exitSave = null;
    highlights = [];
    if (isTieredPrimaryOffering(offeringId)) offeringId = null;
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
        ...(offeringId ? { offeringId } : {}),
        ...(anchorMode ? { anchorMode } : {}),
        ...(exitSave ? { exitSave } : {}),
        ...(commitment ? { commitment } : {}),
        // Never trap a rewarded@1 client: no option computed → unavailable + skip allowed.
        ...(rewarded
          ? rewardedExtra ?? {
              rewardedOption: { offer: 'pro_pass', hours: codeDefault('rewarded_pro_pass_hours') as number, available: false, cta: 'Watch a video', reason: 'disabled' },
              skipAllowed: true,
            }
          : {}),
        // conversion@1 only. Omitted when empty: never null, never an empty array.
        ...(highlights.length > 0 ? { highlights } : {}),
      },
      error: null,
      meta: { requestTime: Date.now() - startTime, ...(degraded ? { degraded } : {}) },
    },
    { headers: NO_STORE }
  );
}

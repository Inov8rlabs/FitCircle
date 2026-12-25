import { type NextRequest, NextResponse } from 'next/server';

import { declaresConversion } from '@/lib/conversion/client-feature';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { decideWebPrefill } from '@/lib/onboarding/web-prefill';
import { AssessmentService } from '@/lib/services/assessment-service';
import { OnboardingFlowService } from '@/lib/services/onboarding-flow-service';

import { readWebPrefillFacts } from './prefill-facts';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/mobile/onboarding/status
 * Get current onboarding progress and next steps.
 *
 * Additive (docs/ONBOARDING_V2_EXPERIMENT_SPEC.md R2): `shouldResume` and
 * `resume` ({flow, step, data, updatedAt} from PATCH /onboarding/progress, or
 * null). shouldResume = not completed AND (a saved step AND account < 30 days,
 * OR no saved step AND profiles.onboarding_flow null AND account < 7 days); in
 * the second case `resume` is null and the client starts onboarding from the
 * beginning (OnboardingFlowService.shouldResumeOnboarding). Every legacy field
 * is unchanged.
 *
 * Additive (docs/CONVERSION_SPRINT_SPEC.md §5.11), only for callers that declare
 * `conversion@1` in X-Client-Features: `prefill` ({source, goal, equipment,
 * daysPerWeek, templateKey, startDate, dayNumber}) when the person saved a
 * 21-day plan on the web before app onboarding began. Present only while
 * `conversion_sprint_enabled` and `onboarding_web_prefill` are on, onboarding is
 * not completed, no onboarding step is saved and an active commitment exists
 * (lib/onboarding/web-prefill.ts). Absent otherwise: clients run today's
 * onboarding and never build it from anything else. A caller without the token
 * gets exactly today's response and costs no extra read; neither does a caller
 * who has finished onboarding or has a step to resume.
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();

  try {
    const user = await requireMobileAuth(request);

    const [status, resume] = await Promise.all([
      AssessmentService.getOnboardingStatus(user.id),
      OnboardingFlowService.getResume(user.id),
    ]);

    // §5.11. Only a conversion@1 caller who has not finished onboarding and has no step to resume
    // can get a prefill, so nobody else costs a read. readWebPrefillFacts never throws; null =
    // a switch is off or a read failed, and the field is then omitted.
    const conversion = declaresConversion(request);
    const prefillFacts = conversion && !status.hasCompletedOnboarding && !resume.resume ? await readWebPrefillFacts(user.id) : null;
    const prefill = prefillFacts
      ? decideWebPrefill({
          conversion,
          enabled: true,
          onboardingCompleted: status.hasCompletedOnboarding,
          savedStep: prefillFacts.savedStep,
          commitment: prefillFacts.commitment,
          now: new Date(),
        })
      : null;

    return NextResponse.json(
      {
        success: true,
        data: { ...status, shouldResume: resume.shouldResume, resume: resume.resume, ...(prefill ? { prefill } : {}) },
        meta: { requestTime: Date.now() - startTime },
        error: null,
      },
      { headers: NO_STORE }
    );
  } catch (error: any) {
    if (error.message === 'Unauthorized') {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'UNAUTHORIZED',
            message: 'Invalid or expired token',
            details: {},
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 401, headers: NO_STORE }
      );
    }

    console.error('[Mobile API] Get onboarding status error:', error.message);

    return NextResponse.json(
      {
        success: false,
        data: null,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected error occurred',
          details: {},
          timestamp: new Date().toISOString(),
        },
        meta: null,
      },
      { status: 500, headers: NO_STORE }
    );
  }
}

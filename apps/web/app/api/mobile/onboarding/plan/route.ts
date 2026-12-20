import { type NextRequest } from 'next/server';

import { mobileFailFrom, ok, readJson } from '@/lib/experiments/http';
import { readExperimentRequestInfo } from '@/lib/experiments/request-info';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { OnboardingFlowService, planWithBirthDateSchema } from '@/lib/services/onboarding-flow-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { parseLenient } from '@/lib/validation/lenient-parse';
import { Wave0Flags } from '@/lib/wave0/flags';

export const dynamic = 'force-dynamic';

/**
 * POST /api/mobile/onboarding/plan { goal, heightCm?, weightKg?, targetWeightKg?, sex?, age?, unitsSystem?, activityLevel?, equipment?, daysPerWeek?, birthYear?, dateOfBirth? }
 * → data: { calories, proteinG, waterMl, steps, basis: 'personal'|'default', assumptions: [...], blueprint?: {...} }
 *
 * v2 "Your plan" targets (docs/ONBOARDING_V2_EXPERIMENT_SPEC.md §5.3 step 4) +
 * Wave 0 additive 21-day Blueprint (gated by wave0_q5_enabled & onboarding_blueprint_enabled).
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const input = parseLenient(planWithBirthDateSchema, await readJson(request));
    await OnboardingFlowService.saveBirthDate(user.id, input);
    const tz = resolveClientTimezone(request);
    const info = readExperimentRequestInfo(request);
    const flags = await Wave0Flags.resolve({
      userId: user.id,
      platform: info.platform,
      appVersion: info.appVersion,
      country: info.ipCountry,
    });
    const full = OnboardingFlowService.plan(user, input, new Date(), tz);
    if (!flags.onboardingBlueprint) {
      const { blueprint: _omitted, ...legacyTargets } = full;
      return ok(legacyTargets, startTime);
    }
    return ok(full, startTime);
  } catch (error) {
    return mobileFailFrom(error, 'onboarding/plan');
  }
}

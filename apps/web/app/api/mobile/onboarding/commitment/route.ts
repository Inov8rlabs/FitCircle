import { type NextRequest } from 'next/server';

import { mobileFailFrom, ok, readJson } from '@/lib/experiments/http';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { commitmentSaveSchema } from '@/lib/onboarding/blueprint';
import { CommitmentService } from '@/lib/services/commitment-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { parseLenient } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mobile/onboarding/commitment
 * Returns the authenticated user's active 21-day commitment (or null).
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const tz = resolveClientTimezone(request);
    const commitment = await CommitmentService.getActive(user.id, tz);
    return ok({ commitment }, startTime);
  } catch (error) {
    return mobileFailFrom(error, 'onboarding/commitment GET');
  }
}

/**
 * POST /api/mobile/onboarding/commitment
 * Saves the user's 21-day Blueprint commitment (idempotent) and prefills training_profiles if absent.
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const input = parseLenient(commitmentSaveSchema, await readJson(request));
    const tz = resolveClientTimezone(request);
    const commitment = await CommitmentService.save(user.id, input, tz);
    return ok({ commitment }, startTime);
  } catch (error) {
    return mobileFailFrom(error, 'onboarding/commitment POST');
  }
}

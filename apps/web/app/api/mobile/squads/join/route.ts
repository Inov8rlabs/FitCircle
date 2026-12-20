import { type NextRequest } from 'next/server';
import { z } from 'zod';

import { mobileFailFrom, ok, readJson } from '@/lib/experiments/http';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { StarterSquadService } from '@/lib/services/starter-squad-service';
import { SQUAD_TRACKS } from '@/lib/squads/types';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { parseLenient } from '@/lib/validation/lenient-parse';

export const dynamic = 'force-dynamic';

const joinSchema = z
  .object({
    track: z.enum(SQUAD_TRACKS).nullish(),
    source: z.enum(['onboarding', 'home_feed', 'circles_tab', 'web_onboarding']).optional(),
  })
  .strip();

/**
 * POST /api/mobile/squads/join
 * Enrolls the authenticated user in a matched 21-day Starter Squad (idempotent).
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const raw = await readJson(request).catch(() => ({}));
    const input = parseLenient(joinSchema, raw ?? {});
    const tz = resolveClientTimezone(request);
    const result = await StarterSquadService.joinMatch(user.id, { track: input.track ?? null, timezone: tz });
    return ok(result, startTime);
  } catch (error) {
    return mobileFailFrom(error, 'squads/join POST');
  }
}

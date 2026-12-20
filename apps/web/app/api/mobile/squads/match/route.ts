import { type NextRequest } from 'next/server';

import { mobileFailFrom, ok } from '@/lib/experiments/http';
import { readExperimentRequestInfo } from '@/lib/experiments/request-info';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { StarterSquadService } from '@/lib/services/starter-squad-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { Wave0Flags } from '@/lib/wave0/flags';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mobile/squads/match?track=<optional SquadTrack>
 * Previews the matched 21-day starter circle (5–8 people) without joining.
 * Returns eligible: false when wave0_q5_enabled or starter_squad_enabled is off.
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();
  try {
    const user = await requireMobileAuth(request);
    const info = readExperimentRequestInfo(request);
    const flags = await Wave0Flags.resolve({
      userId: user.id,
      platform: info.platform,
      appVersion: info.appVersion,
      country: info.ipCountry,
    });
    const track = request.nextUrl.searchParams.get('track');
    const tz = resolveClientTimezone(request);
    const preview = await StarterSquadService.previewMatch(user.id, { track, timezone: tz });
    if (!flags.starterSquad) {
      return ok({ ...preview, eligible: false }, startTime);
    }
    return ok(preview, startTime);
  } catch (error) {
    return mobileFailFrom(error, 'squads/match GET');
  }
}

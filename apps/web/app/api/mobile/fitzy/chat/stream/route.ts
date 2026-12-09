import { type NextRequest } from 'next/server';
import { z } from 'zod';

import { parseFitzyContext } from '@/lib/fitzy/context';
import { describeFitzyError, fitzyFail, readJson } from '@/lib/fitzy/http';
import { hasClientFeature } from '@/lib/integrity/contract';
import { checkIntegrity } from '@/lib/integrity/enforcement';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { declaresRewarded, rewardContext } from '@/lib/rewards/http';
import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { ConsentService } from '@/lib/services/consent-service';
import { FitzyService, type FitzyStreamEvent } from '@/lib/services/fitzy-service';
import { JourneyService } from '@/lib/services/journey-service';
import { RewardedProService } from '@/lib/services/rewarded-pro-service';
import { UpgradeRequiredError } from '@/lib/services/usage-service';
import { runAfterResponse } from '@/lib/utils/after-response';
import { safeParseLenient } from '@/lib/validation/lenient-parse';
import { WORKOUTS_CLIENT_FEATURE } from '@/lib/workouts/types';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const HEARTBEAT_MS = 10_000;

const bodySchema = z.object({
  message: z.string().trim().min(1).max(4000),
  conversationId: z.string().uuid().optional(),
  circleId: z.string().trim().min(1).max(100).optional(),
  clientMessages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(4000) }))
    .max(50)
    .optional(),
  /** 'onboarding' → short onboarding answer (v2 tour "Ask Fitzy"). Any other value is ignored (normal chat). */
  context: z.string().max(40).optional(),
});

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * POST /api/mobile/fitzy/chat/stream → text/event-stream (docs/FITZY_V2_SPEC.md §3.1).
 * Events: meta → delta* → (replace) → done, or a single error. `: ping` every 10 s.
 * Text is guarded sentence by sentence before it leaves the server.
 * Auth and body validation fail as plain JSON (401/400) before the stream opens, so clients'
 * 401 → token-refresh → retry path works like every other mobile route.
 */
export async function POST(request: NextRequest) {
  let user: Awaited<ReturnType<typeof requireMobileAuth>>;
  try {
    user = await requireMobileAuth(request);
  } catch (error) {
    return fitzyFail(error);
  }
  // Abuse limits (per user + device), then the Android device check (before the body is read).
  const limited = await enforceAbuseLimits(request, 'fitzy', { userId: user.id });
  if (limited) return limited;
  const integrity = await checkIntegrity(request, { action: 'fitzy', userId: user.id });
  if (!integrity.allowed) return integrity.response!;
  // First Fitzy open → profiles.fitzy_opened_at (ACTIVATION_JOURNEY_SPEC §6). Zero queries once set.
  runAfterResponse(() => JourneyService.markFitzyOpened(user.id, user), 'fitzy opened');
  const parsed = safeParseLenient(bodySchema, await readJson(request));
  if (!parsed.success) {
    return fitzyFail({ code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? 'Invalid request body' });
  }
  const body = parsed.data;

  const encoder = new TextEncoder();
  const headers = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const write = (s: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(s));
        } catch {
          closed = true;
        }
      };
      const heartbeat = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS);
      const close = () => {
        clearInterval(heartbeat);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      };
      // The 1.1.5 weekly refusal adds details {feature, used, limit, window, resetsAt}
      // (ENGAGEMENT_115_SPEC §3.3); the daily refusal frame is unchanged.
      // Rewarded Pro (REWARDED_PRO_SPEC §3.6): rewarded@1 clients get details (incl. details.rewarded)
      // on a quota refusal when a "watch a video for N more messages" unlock is available.
      const sendError = async (error: unknown) => {
        const d = describeFitzyError(error, 'mobile/fitzy/chat/stream');
        let details = d.details && (d.code === 'AI_CONSENT_REQUIRED' || d.details.window === 'week') ? d.details : undefined;
        if (error instanceof UpgradeRequiredError && declaresRewarded(request)) {
          const rewarded = await RewardedProService.fitzyDetail(user.id, rewardContext(request));
          if (rewarded) details = { ...(d.details ?? {}), rewarded };
        }
        write(frame('error', { code: d.code, message: d.message, ...(d.paywall ? { paywall: d.paywall } : {}), ...(details ? { details } : {}) }));
      };

      try {
        await FitzyService.streamChat(
          user.id,
          {
            message: body.message,
            conversationId: body.conversationId ?? null,
            circleId: body.circleId,
            clientMessages: body.conversationId ? undefined : body.clientMessages,
            timezone: request.headers.get('x-client-timezone'),
            ...(parseFitzyContext(body.context) ? { context: parseFitzyContext(body.context) } : {}),
            assertAiConsent: () => ConsentService.assertUserAi(user.id, request, 'fitzy_chat'),
            // Workout actions only for clients declaring workouts@1 (WORKOUTS_SPEC §3.12.9).
            ...(hasClientFeature(request.headers.get('x-client-features'), WORKOUTS_CLIENT_FEATURE) ? { workoutActions: true } : {}),
          },
          (e: FitzyStreamEvent) => write(frame(e.event, e.data)),
          request.signal
        );
      } catch (error) {
        await sendError(error);
      } finally {
        close();
      }
    },
  });

  return new Response(stream, { status: 200, headers });
}

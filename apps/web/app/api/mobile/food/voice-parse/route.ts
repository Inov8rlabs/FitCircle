import { after, type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { foodAiUpgradeDetails, foodAiUpgradeMessage } from '@/lib/fitzy/paywall';
import { checkIntegrity } from '@/lib/integrity/enforcement';
import { includeDraftsFor } from '@/lib/meal-drafts/config';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { isFirstMealContext } from '@/lib/onboarding/first-meal-note';
import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { AI_CONSENT_MESSAGE, AiConsentRequiredError, ConsentService, aiConsentErrorDetails } from '@/lib/services/consent-service';
import { MealDraftService } from '@/lib/services/meal-draft-service';
import { NutritionIntelligenceService } from '@/lib/services/nutrition-intelligence-service';
import { NutritionTrainingService } from '@/lib/services/nutrition-training-service';
import { UpgradeRequiredError } from '@/lib/services/usage-service';
import { ANALYSIS_CONTEXT_ONBOARDING_FIRST_MEAL } from '@/lib/types/nutrition';
import { readAnalysisJobId } from '@/lib/validation/analysis-job-id';
import { safeParseLenient } from '@/lib/validation/lenient-parse';
import { PARSE_FALLBACK_KEYS, readParseFallbackOptionsFromJson } from '@/lib/validation/nutrition-parse-options';

import { parseConversionFields, withConversionFields } from '../photo-parse/conversion-fields';

// LLM parse can exceed the platform default function timeout; give it room.
export const maxDuration = 60;

/**
 * POST /api/mobile/food/voice-parse
 * PRD v4 §6.1 / §7.6 — spoken food description → structured nutrition DRAFT.
 *
 * Native STT runs ON THE CLIENT (Speech framework / SpeechRecognizer / Web Speech API) and
 * produces TEXT; this endpoint receives that transcript and parses it into the SAME draft shape
 * as photo-parse. JSON body `{ transcript: string }`. Returns a draft the client shows on a
 * "tap to fix" card; it does NOT create a food log entry. The user confirms, then the existing
 * POST /api/mobile/food-log (or PATCH) commits the entry with the draft's values.
 *
 * Optional body fields `skip_fallback_save` (true) and `existing_entry_id` (uuid) switch off
 * the Option-B fallback save for form prefill / re-analysis of a saved entry — see
 * lib/validation/nutrition-parse-options.ts. Without them the route behaves exactly as before.
 *
 * Optional `source`: "voice" (default — speech-to-text transcript) | "text" (typed into the
 * manual food form's "Estimate with AI"). Tunes the prompt wording and is recorded on the training
 * sample; any other value reads as "voice". The draft carries `assumptions` (0–3 short strings)
 * naming what the model assumed because the text did not say (quantity, size, preparation).
 *
 * Optional `analysisContext`: "onboarding_first_meal" (onboarding step 6, apps 1.2.2+); any other
 * value reads as absent. Callers that declare `conversion@1` (docs/CONVERSION_SPRINT_SPEC.md §6.1),
 * while `conversion_sprint_enabled` is on, get two additive fields in a successful `data`:
 * `allowance` (entitlements.allowances.foodScans after this analysis was counted) and, with that
 * context and `first_meal_result` on, `mealNote` ({ text }). Every other caller gets exactly the
 * response described above, and the analysis is counted the same either way.
 *
 * Thin route: all nutrition logic lives in NutritionIntelligenceService (§7.2.1).
 */

const bodySchema = z.object({
  transcript: z.string().trim().min(1, 'Transcript is empty').max(1000, 'Transcript too long'),
  // Lenient: absent / null / unknown → 'voice', so no client can be rejected over this field.
  source: z.preprocess(
    (v) => (typeof v === 'string' && v.trim().toLowerCase() === 'text' ? 'text' : 'voice'),
    z.enum(['voice', 'text']),
  ),
  // Lenient like `source`: the one known value, else absent. No client can be rejected over it.
  analysisContext: z.preprocess(
    (v) => (isFirstMealContext(v) ? ANALYSIS_CONTEXT_ONBOARDING_FIRST_MEAL : undefined),
    z.literal(ANALYSIS_CONTEXT_ONBOARDING_FIRST_MEAL).optional(),
  ),
});

export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    const user = await requireMobileAuth(request);

    // Abuse limits (per user + device), then the Android device check (before the body is read).
    const limited = await enforceAbuseLimits(request, 'food_ai', { userId: user.id });
    if (limited) return limited;
    const integrity = await checkIntegrity(request, { action: 'food_ai', userId: user.id });
    if (!integrity.allowed) return integrity.response!;

    let json: unknown;
    try {
      json = await request.json();
    } catch {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: 'VALIDATION_ERROR', message: 'Invalid JSON body', details: {}, timestamp: new Date().toISOString() },
          meta: null,
        },
        { status: 400 }
      );
    }

    // The fallback keys are read beside the schema (readParseFallbackOptionsFromJson).
    const parsed = safeParseLenient(bodySchema, json, { ignore: PARSE_FALLBACK_KEYS });
    // Both absent (every shipped client today) → the Option-B save below is unchanged.
    const fallback = readParseFallbackOptionsFromJson(json);
    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Invalid request body',
            details: { issues: parsed.error.issues },
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 400 }
      );
    }

    try {
      // Server-side AI consent (docs/PRIVACY_COMPLIANCE_SPEC.md §4); refused → 403 + Option-B save.
      await ConsentService.assertUserAi(user.id, request, parsed.data.source === 'text' ? 'food_text' : 'food_voice');
      const jobId = readAnalysisJobId(request);
      const draft = await NutritionIntelligenceService.parseVoice(user.id, parsed.data.transcript, {
        source: parsed.data.source,
        jobId,
      });
      // Draft meals (ENGAGEMENT_115_SPEC §14.6): see photo-parse. Not for re-analysis / prefill.
      const analysisId =
        includeDraftsFor(request) && !fallback.skipFallbackSave && !fallback.existingEntryId ? MealDraftService.newAnalysisId() : null;
      if (analysisId) {
        after(() =>
          MealDraftService.recordAnalysis({
            id: analysisId,
            userId: user.id,
            method: parsed.data.source === 'text' ? 'text' : 'voice',
            draft,
            jobId,
            timezone: request.headers.get('x-client-timezone'),
          })
        );
      }

      // Production accuracy signal (see photo-parse): draft row written after the response.
      const latencyMs = Date.now() - startTime;
      after(() =>
        NutritionTrainingService.captureDraft({
          userId: user.id,
          draft,
          latencyMs,
          imageCount: null,
          inputSource: parsed.data.source,
        }),
      );

      // conversion@1 only (never throws; `{}` for every other caller, who gets today's `data`).
      const conversionFields = await parseConversionFields(request, user.id, {
        analysisContext: parsed.data.analysisContext,
        totals: draft.totals,
      });

      return NextResponse.json({
        success: true,
        data: withConversionFields(analysisId ? { ...draft, analysisId } : draft, conversionFields),
        meta: { requestTime: Date.now() - startTime },
        error: null,
      });
    } catch (parseError: any) {
      // Option B (§6.1): a failed OR rate-limited parse must not lose the user's spoken note.
      // Save the transcript as a normal food-log entry and return its id so the client can drop
      // the user into that entry to finish manually.
      const isUpgrade = parseError instanceof UpgradeRequiredError;
      const isRate = parseError?.message === 'RateLimited' || isUpgrade;
      const isConsent = parseError instanceof AiConsentRequiredError;
      if (!isRate && !isConsent && parseError?.message !== 'ParseFailed') {
        throw parseError; // Unauthorized / unexpected → outer catch
      }

      let saved: { entryId: string } | null = null;
      if (fallback.skipFallbackSave) {
        // The client is prefilling a form it saves itself, or re-running the AI on an
        // entry that already exists: a fallback entry would only be a duplicate.
        // Echo the existing id ONLY when it really is this user's entry.
        if (
          fallback.existingEntryId &&
          (await NutritionIntelligenceService.ownsFoodLogEntry(user.id, fallback.existingEntryId))
        ) {
          saved = { entryId: fallback.existingEntryId };
        }
      } else {
        try {
          saved = await NutritionIntelligenceService.saveUnparsedVoice(user.id, parsed.data.transcript);
        } catch (saveError) {
          console.error('[Mobile API] Voice parse fallback save failed:', saveError);
        }
      }

      // Route-level correlation log for a real analysis failure (rate-limits skipped).
      // The service logs WHY the parse failed ([nutrition-parse-failure]); this ties it
      // to the saved entry the user sees, plus request latency.
      if (!isRate && !isConsent) {
        console.error(
          '[nutrition-parse-failure:route]',
          JSON.stringify({
            source: parsed.data.source,
            userId: user.id,
            code: 'PARSE_FAILED',
            transcriptLength: parsed.data.transcript.length,
            requestMs: Date.now() - startTime,
            fallbackSaved: !!saved && !fallback.skipFallbackSave,
            fallbackSkipped: fallback.skipFallbackSave,
            savedEntryId: saved?.entryId ?? null,
          })
        );
      }

      if (isConsent) {
        return NextResponse.json(
          {
            success: false,
            data: null,
            error: {
              code: 'AI_CONSENT_REQUIRED',
              message: saved && !fallback.skipFallbackSave ? `${AI_CONSENT_MESSAGE} We saved your note so you can add the details.` : AI_CONSENT_MESSAGE,
              details: {
                ...aiConsentErrorDetails(parseError.feature),
                ...(saved ? { savedEntryId: saved.entryId } : {}),
                ...(fallback.skipFallbackSave ? { fallbackSaved: false } : {}),
              },
              timestamp: new Date().toISOString(),
            },
            meta: { requestTime: Date.now() - startTime },
          },
          { status: 403 }
        );
      }

      // Nothing was saved when the fallback is skipped, so the copy must not claim it was.
      const limitName = parsed.data.source === 'text' ? 'AI-estimate' : 'voice-estimate';
      const message = fallback.skipFallbackSave
        ? isUpgrade
          ? foodAiUpgradeMessage(parseError.limit, parseError.trialEligible === true, false, parseError.trialDays, parseError.extra?.phase)
          : isRate
            ? `You've reached today's ${limitName} limit — you can add the details yourself.`
            : "Couldn't understand that — you can add the details yourself."
        : isUpgrade
          ? `${foodAiUpgradeMessage(parseError.limit, parseError.trialEligible === true, false, parseError.trialDays, parseError.extra?.phase)} We saved your note so you can add the details.`
          : isRate
            ? `You've reached today's ${limitName} limit — we saved your note so you can add the details.`
            : "Couldn't understand that — we saved your note so you can add the details.";

      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: isUpgrade ? 'UPGRADE_REQUIRED' : isRate ? 'RATE_LIMITED' : 'PARSE_FAILED',
            message,
            details: {
              ...(saved ? { savedEntryId: saved.entryId } : {}),
              // Only present when the client asked for the fallback to be skipped:
              // tells it that `savedEntryId` (if any) is ITS OWN entry, not a new copy.
              ...(fallback.skipFallbackSave ? { fallbackSaved: false } : {}),
              // Trial-first (TRIAL_FIRST_SPEC §5): legacy {feature, used, limit} + additive paywall.
              ...(isUpgrade ? foodAiUpgradeDetails(parseError) : {}),
            },
            timestamp: new Date().toISOString(),
          },
          meta: { requestTime: Date.now() - startTime },
        },
        { status: isRate ? 429 : 422 }
      );
    }
  } catch (error: any) {
    console.error('[Mobile API] Voice parse error:', {
      message: error?.message,
      stack: process.env.NODE_ENV === 'development' ? error?.stack : undefined,
    });

    if (error?.message === 'Unauthorized') {
      return NextResponse.json(
        { success: false, data: null, error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token', details: {}, timestamp: new Date().toISOString() }, meta: null },
        { status: 401 }
      );
    }

    return NextResponse.json(
      { success: false, data: null, error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred', details: {}, timestamp: new Date().toISOString() }, meta: null },
      { status: 500 }
    );
  }
}

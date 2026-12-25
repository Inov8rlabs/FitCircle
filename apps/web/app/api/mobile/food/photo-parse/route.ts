import * as Sentry from '@sentry/nextjs';
import { after, type NextRequest, NextResponse } from 'next/server';

import { foodAiUpgradeDetails, foodAiUpgradeMessage } from '@/lib/fitzy/paywall';
import { checkIntegrity } from '@/lib/integrity/enforcement';
import { includeDraftsFor } from '@/lib/meal-drafts/config';
import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { enforceAbuseLimits } from '@/lib/security/abuse-limits';
import { AI_CONSENT_MESSAGE, AiConsentRequiredError, ConsentService, aiConsentErrorDetails } from '@/lib/services/consent-service';
import { MealDraftService } from '@/lib/services/meal-draft-service';
import { NutritionIntelligenceService } from '@/lib/services/nutrition-intelligence-service';
import { NutritionTrainingService } from '@/lib/services/nutrition-training-service';
import { UpgradeRequiredError } from '@/lib/services/usage-service';
import { PHOTO_PARSE_MAX_IMAGES, PHOTO_PARSE_MAX_NOTE_CHARS } from '@/lib/types/nutrition';
import { readAnalysisJobId } from '@/lib/validation/analysis-job-id';
import { readParseFallbackOptions } from '@/lib/validation/nutrition-parse-options';
import { readRefineRequest } from '@/lib/validation/nutrition-refine';

import { parseConversionFields, withConversionFields } from './conversion-fields';

// The vision parse routinely takes 20-40s. Without this, the function is killed at
// the platform default (~10s) and the request appears to "time out". 60s is the max
// allowed on every Vercel plan and leaves headroom for the LLM (≤50s) + DB grounding.
export const maxDuration = 60;

/**
 * POST /api/mobile/food/photo-parse
 * PRD v4 §6.1 / §7.6 — multimodal photo → structured nutrition DRAFT.
 *
 * Multipart form-data: 1–5 `image` fields (jpeg/png/webp/heic) — multiple photos of the SAME
 * meal are analyzed together in one vision call — plus an optional `note` the user typed about
 * the meal, which is fed to the model as context (and preserved if the parse fails). Returns a
 * draft the client shows on a "tap to fix" card; it does NOT create a food log entry. The user
 * confirms, then the existing POST /api/mobile/food-log (or PATCH) commits the entry.
 *
 * Optional form fields `skip_fallback_save` ("true") and `existing_entry_id` (uuid) switch
 * off the Option-B fallback save for re-analysis of a saved entry / "add photo to this
 * meal" / form prefill — see lib/validation/nutrition-parse-options.ts. Without them the
 * route behaves exactly as before.
 *
 * Optional header `X-Analysis-Job-Id` (ENGAGEMENT_115_SPEC §14.4 item 3): a repeat of an analysis
 * already counted in the last 10 minutes (same job id or identical bytes) is not counted again.
 *
 * Callers that declare `conversion@1` (docs/CONVERSION_SPRINT_SPEC.md §6.1), while
 * `conversion_sprint_enabled` is on, get two additive fields in a successful `data`:
 * `allowance` (entitlements.allowances.foodScans after this scan was counted) and, when the
 * optional form field `analysis_context` is `onboarding_first_meal` and `first_meal_result` is
 * on, `mealNote` ({ text }). Any other value of the field is ignored. The scan is counted the
 * same with or without the field. Every other caller gets exactly the response above.
 *
 * Thin route: all nutrition logic lives in NutritionIntelligenceService (§7.2.1).
 */

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const MAX_BYTES = 12 * 1024 * 1024; // 12MB per image
const MAX_IMAGES = PHOTO_PARSE_MAX_IMAGES;
const MAX_NOTE_CHARS = PHOTO_PARSE_MAX_NOTE_CHARS;

export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    const user = await requireMobileAuth(request);

    // Abuse limits (per user + device), then the Android device check. The integrity
    // check hashes the raw multipart bytes, so it runs before formData() reads them.
    const limited = await enforceAbuseLimits(request, 'food_ai', { userId: user.id });
    if (limited) return limited;
    const integrity = await checkIntegrity(request, { action: 'food_ai', userId: user.id });
    if (!integrity.allowed) return integrity.response!;

    const formData = await request.formData();
    const files = formData.getAll('image').filter((f): f is File => typeof f !== 'string');
    // Optional caption the user typed about the food — fed to the vision model as context,
    // and preserved on the fallback entry if the parse fails. A note sent as a file part
    // (non-string) is ignored rather than crashing the request.
    const rawNote = formData.get('note');
    const note = typeof rawNote === 'string' ? rawNote.trim().slice(0, MAX_NOTE_CHARS) || null : null;
    // Both absent (every shipped client today) → the Option-B save below is unchanged.
    const fallback = readParseFallbackOptions((key) => formData.get(key));
    // Onboarding step 6 (1.2.2+) marks its upload; only read for the meal note of a successful parse.
    const analysisContext = formData.get('analysis_context');
    // "Fix": `correction` (what the user says is wrong) + `draft` (the items they are looking at,
    // JSON) + optional `parseHash` of that draft. Re-runs the vision model; never cached.
    const refine = readRefineRequest((key) => formData.get(key));
    if (refine === 'invalid') {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: 'VALIDATION_ERROR', message: 'Invalid correction or draft', details: {}, timestamp: new Date().toISOString() },
          meta: null,
        },
        { status: 400 }
      );
    }

    if (files.length === 0) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: 'VALIDATION_ERROR', message: 'Missing image file', details: {}, timestamp: new Date().toISOString() },
          meta: null,
        },
        { status: 400 }
      );
    }

    if (files.length > MAX_IMAGES) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Too many images: send at most ${MAX_IMAGES} per meal`,
            details: { maxImages: MAX_IMAGES },
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 400 }
      );
    }

    const badType = files.find((f) => !ALLOWED_TYPES.includes(f.type));
    if (badType) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: `Unsupported image type: ${badType.type}`,
            details: { allowed: ALLOWED_TYPES },
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 415 }
      );
    }

    if (files.some((f) => f.size > MAX_BYTES)) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: 'PAYLOAD_TOO_LARGE', message: 'Image exceeds 12MB', details: {}, timestamp: new Date().toISOString() },
          meta: null,
        },
        { status: 413 }
      );
    }

    const images = await Promise.all(
      files.map(async (f) => ({ bytes: Buffer.from(await f.arrayBuffer()), mimeType: f.type }))
    );

    try {
      // Server-side AI consent (docs/PRIVACY_COMPLIANCE_SPEC.md §4). Refused → 403
      // AI_CONSENT_REQUIRED below, with the same Option-B save so the meal is never lost.
      await ConsentService.assertUserAi(user.id, request, 'food_photo');
      const jobId = readAnalysisJobId(request);
      const draft = await NutritionIntelligenceService.parsePhoto(user.id, images, note, refine ? { refine } : { jobId });
      // Draft meals (ENGAGEMENT_115_SPEC §14.6): 1.1.5+ clients get an `analysisId`; the result
      // (and photo) is held after the response and becomes a Draft meal if left unsaved 30 min.
      // Not for re-analysis of an existing entry / outbox entry / form prefill (the entry exists).
      const analysisId =
        includeDraftsFor(request) && !fallback.skipFallbackSave && !fallback.existingEntryId ? MealDraftService.newAnalysisId() : null;
      if (analysisId) {
        after(() =>
          MealDraftService.recordAnalysis({
            id: analysisId,
            userId: user.id,
            method: 'photo',
            draft,
            jobId,
            timezone: request.headers.get('x-client-timezone'),
            images,
          })
        );
      }

      // Production accuracy signal: record the draft AFTER responding so the user never
      // waits on it; the food-log create route links the saved entry to this row.
      const latencyMs = Date.now() - startTime;
      after(() =>
        NutritionTrainingService.captureDraft({
          userId: user.id,
          draft,
          latencyMs,
          imageCount: images.length,
          correction: refine?.correction ?? null,
          refinedFromHash: refine?.previousParseHash ?? null,
        }),
      );

      // conversion@1 only (never throws; `{}` for every other caller, who gets today's `data`).
      const conversionFields = await parseConversionFields(request, user.id, { analysisContext, totals: draft.totals });

      return NextResponse.json({
        success: true,
        data: withConversionFields(analysisId ? { ...draft, analysisId } : draft, conversionFields),
        meta: { requestTime: Date.now() - startTime },
        error: null,
      });
    } catch (parseError: any) {
      // Option B (§6.1): a failed OR rate-limited parse must not lose the user's photo. Save it
      // as a normal food-log entry (blank macros) and hand the client its id so it can drop the
      // user straight into that entry to finish manually.
      const isUpgrade = parseError instanceof UpgradeRequiredError;
      const isRate = parseError?.message === 'RateLimited' || isUpgrade;
      const isConsent = parseError instanceof AiConsentRequiredError;

      // Only a genuine auth failure should escape — that one has to become a 401.
      if (parseError?.message === 'Unauthorized') {
        throw parseError;
      }

      // Everything else from the parse stage is, to the user, a failed parse.
      // This used to be an allow-list keyed on `parseError.message`, so any error
      // whose message wasn't literally 'ParseFailed' or 'RateLimited' — an AI SDK
      // error, a cache/quota fault, anything thrown outside the service's own
      // try/catch — was rethrown into a 500 AND took the user's photo with it,
      // because the fallback save below never ran. Recovery is now the default and
      // the unexpected cases are reported rather than dropped.
      if (!isRate && !isConsent && parseError?.message !== 'ParseFailed') {
        Sentry.captureException(parseError, {
          level: 'error',
          tags: { feature: 'nutrition_parse', parse_source: 'photo', parse_error_kind: 'route_unexpected' },
          extra: { imageCount: files.length, hasNote: !!note, requestMs: Date.now() - startTime },
          user: { id: user.id },
        });
      }

      let saved: { entryId: string } | null = null;
      if (fallback.skipFallbackSave) {
        // The client is working on an entry that already exists (or on a form it will
        // save itself): creating a fallback entry would only leave a duplicate behind.
        // Echo the existing id ONLY when it really is this user's entry.
        if (
          fallback.existingEntryId &&
          (await NutritionIntelligenceService.ownsFoodLogEntry(user.id, fallback.existingEntryId))
        ) {
          saved = { entryId: fallback.existingEntryId };
        }
      } else {
        try {
          // Dedupe: the same photo(s) refused again within 24 h (iOS background retries, or a free
          // user past the AI allowance re-uploading) reuse the entry already saved — no blank duplicates.
          const result = await NutritionIntelligenceService.saveUnparsedPhoto(user.id, note, {
            dedupeKey: NutritionIntelligenceService.unparsedPhotoKey(images, note),
          });
          saved = { entryId: result.entryId };
          // Attach the photos AFTER responding: a failed parse has already burned up to
          // ~50s of the 60s budget, and image processing/upload for up to 5 photos would
          // blow past maxDuration mid-loop. The entry (with savedEntryId) is what the
          // client needs now; the images land moments later. A reused entry already has them.
          const entryId = result.entryId;
          if (!result.reused) after(() => NutritionIntelligenceService.attachFallbackImages(entryId, user.id, files));
        } catch (saveError) {
          console.error('[Mobile API] Photo parse fallback save failed:', saveError);
        }
      }

      // Route-level correlation log for a real analysis failure (rate-limits are
      // expected and already gated, so skip those). The service logs WHY the AI
      // parse failed ([nutrition-parse-failure]); this ties that failure to the
      // saved entry the user sees, plus the request's file metadata + latency.
      if (!isRate && !isConsent) {
        console.error(
          '[nutrition-parse-failure:route]',
          JSON.stringify({
            source: 'photo',
            userId: user.id,
            code: 'PARSE_FAILED',
            imageCount: files.length,
            mimeType: files[0].type,
            fileBytes: files.reduce((a, f) => a + f.size, 0),
            hasNote: !!note,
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
              message: saved && !fallback.skipFallbackSave ? `${AI_CONSENT_MESSAGE} We saved your photo so you can add the details.` : AI_CONSENT_MESSAGE,
              details: {
                ...aiConsentErrorDetails('food_photo'),
                ...(saved ? { savedEntryId: saved.entryId, imageUrls: [] } : {}),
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
      const message = fallback.skipFallbackSave
        ? isUpgrade
          ? foodAiUpgradeMessage(parseError.limit, parseError.trialEligible === true, false, parseError.trialDays, parseError.extra?.phase)
          : isRate
            ? "You've reached today's photo-estimate limit — you can add the details yourself."
            : "Couldn't auto-detect the food — you can add the details yourself."
        : isUpgrade
          ? foodAiUpgradeMessage(parseError.limit, parseError.trialEligible === true, true, parseError.trialDays, parseError.extra?.phase)
          : isRate
            ? "You've reached today's photo-estimate limit — we saved your photo so you can add the details."
            : "Couldn't auto-detect the food — we saved your photo so you can add the details.";

      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: isUpgrade ? 'UPGRADE_REQUIRED' : isRate ? 'RATE_LIMITED' : 'PARSE_FAILED',
            message,
            details: {
              ...(saved ? { savedEntryId: saved.entryId, imageUrls: [] } : {}),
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
    console.error('[Mobile API] Photo parse error:', {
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


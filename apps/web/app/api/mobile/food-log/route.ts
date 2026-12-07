/**
 * Food Log API Routes
 * POST /api/mobile/food-log - Create new food log entry
 * GET /api/mobile/food-log - Get user's food log entries (paginated)
 */

import { after, type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { promosConfig } from '@/lib/promos/config';
import { ConversionMilestoneService } from '@/lib/services/conversion-milestone-service';
import { FeatureFlagService } from '@/lib/services/feature-flag-service';
import { shareMealsByDefault } from '@/lib/services/food-entry-privacy';
import { FoodLogImageService } from '@/lib/services/food-log-image-service';
import { FoodLogService } from '@/lib/services/food-log-service';
import { NutritionTrainingService } from '@/lib/services/nutrition-training-service';
import { PromoService } from '@/lib/services/promo-service';
import { StreakClaimingService } from '@/lib/services/streak-claiming-service';
import { VitalsService } from '@/lib/services/vitals-service';
import { MealShareService } from '@/lib/services/meal-share-service';
import { requestShowsStreakCelebration } from '@/lib/streaks/celebration';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { runAfterResponse } from '@/lib/utils/after-response';
import { entryDateIn, queryDaysIn, resolveEntryTimezone } from '@/lib/utils/entry-date';
import {
  CreateFoodLogEntrySchema,
  FoodLogQuerySchema,
  normalizeFoodLogEntryAliases,
} from '@/lib/validation/food-log-validation';
import { parseLenient, validationMessage } from '@/lib/validation/lenient-parse';
import { includeDraftsFor, isDraftEntry } from '@/lib/meal-drafts/config';
import { MealDraftService, isAnalysisId } from '@/lib/services/meal-draft-service';

/**
 * GET /api/mobile/food-log
 * Get user's food log entries with pagination and filters
 *
 * Query params:
 * - page: number (default: 1)
 * - limit: number (default: 20, max: 100)
 * - entry_type: 'food' | 'water' | 'supplement' | 'all'
 * - start_date: ISO date string
 * - end_date: ISO date string
 * - meal_type: 'breakfast' | 'lunch' | 'dinner' | 'snack' | 'other'
 * - tags: comma-separated string
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();

  try {
    // Verify authentication
    const user = await requireMobileAuth(request);

    // Check feature flag
    const supabase = createAdminSupabase();
    const featureAccess = await FeatureFlagService.isFeatureEnabled('food_logging', user.id, supabase);

    if (!featureAccess.enabled) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'FEATURE_DISABLED',
            message: 'Food logging feature is not available for your account',
            details: { reason: featureAccess.reason },
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 403 }
      );
    }

    // Parse and validate query parameters
    const { searchParams } = new URL(request.url);
    const queryParams = {
      page: searchParams.get('page'),
      limit: searchParams.get('limit'),
      entry_type: searchParams.get('entry_type'),
      start_date: searchParams.get('start_date'),
      end_date: searchParams.get('end_date'),
      meal_type: searchParams.get('meal_type'),
      tags: searchParams.get('tags'),
    };

    const validatedQuery = FoodLogQuerySchema.parse(queryParams);
    const days = await queryDaysIn(request, validatedQuery, user.id, supabase, user);

    // Parse tags if provided
    const tags = validatedQuery.tags ? validatedQuery.tags.split(',') : undefined;

    // Get entries from service (convert null to undefined)
    const result = await FoodLogService.getEntries(
      user.id,
      {
        page: validatedQuery.page ?? undefined,
        limit: validatedQuery.limit ?? undefined,
        entry_type: validatedQuery.entry_type ?? undefined,
        start_date: days.start_date,
        end_date: days.end_date,
        meal_type: validatedQuery.meal_type ?? undefined,
        tags,
        // Draft meals (ENGAGEMENT_115_SPEC §14.6): only for clients declaring X-Client-Features: meal_drafts.
        includeDrafts: includeDraftsFor(request),
      },
      supabase
    );

    if (result.error) {
      throw result.error;
    }

    // For entries with images, attach a list of image URLs (ordered by
    // display_order). Clients show the first as a thumbnail and use the
    // full list for carousels in the detail view.
    const apiBase = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;
    const entriesWithImageUrls = await FoodLogImageService.withPhotoUrls(result.data, supabase, apiBase);

    const response = NextResponse.json({
      success: true,
      data: entriesWithImageUrls,
      pagination: {
        page: validatedQuery.page || 1,
        limit: validatedQuery.limit || 20,
        total: result.total,
        hasMore: result.hasMore,
      },
      meta: {
        requestTime: Date.now() - startTime,
      },
      error: null,
    });

    // Add cache headers (1 minute cache)
    response.headers.set('Cache-Control', 'private, no-cache, no-store, must-revalidate');

    return response;
  } catch (error: any) {
    console.error('[Mobile API] Get food log entries error:', {
      userId: error.userId,
      message: error.message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });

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
        { status: 401 }
      );
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid query parameters',
            details: error.errors.reduce((acc: any, err) => {
              acc[err.path.join('.')] = err.message;
              return acc;
            }, {}),
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 400 }
      );
    }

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
      { status: 500 }
    );
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/mobile/food-log
 * Create a new food log entry
 *
 * - `id` (optional, UUID): client-generated entry id. Honoured on create, so a
 *   retried request never duplicates: the same id from the same user returns the
 *   stored entry with 200 (+ meta.duplicate); another user's id → 409. A missing
 *   or non-UUID id is ignored (server generates one), as before.
 * - Water entries also return `data.hydration: { todayMl, goalMl, date }` —
 *   today's total in the user's timezone — so the apps needn't re-fetch
 *   /vitals/summary. Optional: omitted if it can't be computed.
 * - `timezone` (optional, IANA): the zone the entry was logged in. Dates the
 *   entry (when no entry_date is sent) and its streak claim, so an entry queued
 *   offline and synced after travel lands on the day it was logged. Invalid →
 *   ignored (meta.ignoredTimezone) and the header / profile zone is used, as
 *   before. meta.entryTimezone reports the zone used and its source.
 * - `data.image_urls` (always, may be []) and `data.photo_url` (when any): the
 *   entry's photos, same shape as GET.
 * - `meta.milestones` (optional, string[]): once-per-user conversion milestones
 *   this create reached — today only "meals_logged_3_days" (first food entry
 *   on the user's 3rd distinct local day). Omitted when none. Clients log it
 *   as an analytics / ad conversion event (ConversionMilestoneService).
 * - Round trips (water, day already claimed): auth (blacklist ∥ profile) → flag
 *   → insert → (streak ∥ hydration). The audit row, circle meal post and the
 *   training reconcile run after the response.
 * - Privacy (docs/FOOD_ENTRY_PRIVACY_SPEC.md): `share_with_circles` (bool) is the
 *   user's explicit choice. Without it the entry is private unless the user's
 *   default (preferences.privacy.share_meals_with_circles) is on; a legacy
 *   `is_private:true` / `visibility:'private'` is honoured, a legacy
 *   `is_private:false` / `visibility:'circle'` is NOT (shipped clients send it
 *   as a hard-coded default). Water / supplements are always private.
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    // Verify authentication
    const user = await requireMobileAuth(request);

    // Check feature flag (reuses the profile auth just loaded)
    const supabase = createAdminSupabase();
    const featureAccess = await FeatureFlagService.isFeatureEnabled('food_logging', user.id, supabase, user);

    if (!featureAccess.enabled) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'FEATURE_DISABLED',
            message: 'Food logging feature is not available for your account',
            details: { reason: featureAccess.reason },
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 403 }
      );
    }

    // Parse and validate request body
    // Tolerant parse: `entry_type: "snack"` is an alias for food + meal_type snack
    // (iOS 1.0 sends it), and an explicit JSON null on an optional field is treated
    // as "not sent" instead of a 400.
    const body = await request.json();
    const validatedData = parseLenient(
      CreateFoodLogEntrySchema,
      normalizeFoodLogEntryAliases(body),
      { ignore: ['id', 'timezone', 'analysis_id'] } // read from the raw body below
    );

    // File the entry under the day it was eaten in the person's timezone AT LOG
    // TIME (body `timezone`, for entries synced later, e.g. after travel), else
    // the request's / profile's zone. The streak claim uses the same zone.
    const entryTz = await resolveEntryTimezone(request, body?.timezone, user.id, supabase, user);
    validatedData.entry_date = entryDateIn(validatedData, entryTz.timezone);

    const clientId = typeof body?.id === 'string' && UUID_RE.test(body.id) ? body.id : undefined;
    const isWater = validatedData.entry_type === 'water';

    // Create entry (idempotent on the client id). The audit row and circle meal
    // post are scheduled after the response.
    // Privacy: private unless the body carries share_with_circles:true or the
    // user's saved default is on (docs/FOOD_ENTRY_PRIVACY_SPEC.md). The default
    // comes from the profile auth just loaded — no extra read.
    const createOpts = {
      defer: (task: () => unknown) => runAfterResponse(task, 'food-log create side effect'),
      shareByDefault: user && 'preferences' in user ? shareMealsByDefault(user.preferences) : undefined,
    };
    // Draft meals (ENGAGEMENT_115_SPEC §14.6): the AI result this save came from (`analysis_id`,
    // the parse response's `analysisId`). Resolved BEFORE the insert: a result the cron already
    // turned into a draft is confirmed with this content instead of being saved twice.
    const analysisId = isAnalysisId(body?.analysis_id) ? (body.analysis_id as string) : null;
    const link = analysisId ? await MealDraftService.claimForSave(user.id, analysisId) : ({ kind: 'none' } as const);
    let result =
      link.kind === 'drafted'
        ? await MealDraftService.saveOntoDraft(user.id, link.entryId, validatedData, supabase, createOpts)
        : await FoodLogService.createEntry(user.id, validatedData, supabase, { id: clientId, ...createOpts });
    // A create whose client `id` is the caller's own Draft meal (the client saved the draft row
    // through the normal create, e.g. its offline outbox, without `analysis_id`) IS a save of that
    // draft: confirm it with this body. Before this, the stored draft came back as a `duplicate`
    // still in entry_status "draft", so the draft card never went away.
    let savedOntoDraft = link.kind === 'drafted';
    if (!savedOntoDraft && result.duplicate && result.data && isDraftEntry(result.data)) {
      result = await MealDraftService.saveOntoDraft(user.id, result.data.id, validatedData, supabase, createOpts);
      savedOntoDraft = true;
    }
    if (analysisId && link.kind === 'pending' && result.data) {
      const savedId = result.data.id;
      runAfterResponse(() => MealDraftService.linkSaved(user.id, analysisId, savedId), 'meal analysis link');
    }
    // 1.1.5 offline-outbox share: remember the rows the user saw (share_seen_circle_ids). Never fails the create.
    if (result.data && Array.isArray(validatedData.share_seen_circle_ids)) {
      await MealShareService.rememberFromEntryBody(user.id, validatedData);
    }

    if (result.conflict) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'ID_CONFLICT',
            message: 'This entry id is already in use',
            details: {},
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 409 }
      );
    }

    if (result.error) {
      throw result.error;
    }

    // Promo conversion hook (first_meal / log_meal_now). Lives here, not in
    // FoodLogService: that service is also bundled into a web client component,
    // and the promo engine is server-only (node:crypto). Only scheduled while
    // promos are on, so the create path is untouched otherwise. Never throws.
    if (result.data?.entry_type === 'food' && promosConfig().enabled) {
      runAfterResponse(() => PromoService.recordConversion(user.id, 'meal_logged'), 'promo conversion');
    }

    // Production accuracy signal: tie this entry back to the AI draft it came from (if
    // any) and score the user's edits. After the response; never affects the create.
    // (Food only — reconcileEntry ignores water/supplements — and not for a retry.)
    if (result.data && !result.duplicate && !isWater && NutritionTrainingService.enabled) {
      const saved = result.data;
      const explicit = {
        input_method: validatedData.input_method,
        nutrition_source: validatedData.nutrition_source,
        llm_confidence: validatedData.llm_confidence,
      };
      after(() => NutritionTrainingService.reconcileEntry(user.id, saved, explicit));
    }

    // Logging a meal is a manual action → it claims the streak day the meal
    // was eaten on (server-side, so every client and the offline sync queue
    // get identical behaviour). Never fails the create. Stays BEFORE the
    // response: iOS (StreakAutoClaimRelay) and Android (StreakEvents) read
    // meta.streak to update the streak UI / celebrate milestones. When the day
    // is already claimed (the usual case for water) it's a single read.
    // A retried create re-runs it too: idempotent, and the first response was lost.
    // Today's hydration total is independent of the claim, so it's read in parallel.
    // meta.milestones (once per user, e.g. meals_logged_3_days — the user's 3rd
    // distinct local day with food): the apps log it as an ad conversion event.
    // Food only; water skips it entirely. Never fails the create.
    const [streak, hydration, milestones] = await Promise.all([
      StreakClaimingService.autoClaimForManualLog(user.id, {
        // Claim the day the entry was filed under, so the two can never disagree.
        // (A save onto a draft claims the day the draft was eaten, not today.)
        occurredAt: (savedOntoDraft ? result.data?.entry_date : validatedData.entry_date) ?? result.data?.logged_at ?? null,
        // With no zone from the client or profile, the claim keeps its own
        // fallback (the last claim's zone).
        timezone: entryTz.source === 'default' ? null : entryTz.timezone,
        source: 'food_log',
        inAppCelebration: requestShowsStreakCelebration(request),
        referenceId: result.data?.id,
      }),
      isWater
        ? VitalsService.hydrationForResponse(user.id, request, user, entryTz.source === 'body' ? entryTz.timezone : null)
        : Promise.resolve(undefined),
      result.data?.entry_type === 'food'
        ? ConversionMilestoneService.forFoodLogCreate(supabase, user.id, result.data, { duplicate: result.duplicate })
        : Promise.resolve([]),
    ]);

    // Photo URLs in the list endpoint's shape (`image_urls`, always; `photo_url`
    // when there is one). A fresh entry has none, so this reads nothing; a retried
    // create reports the photos already uploaded.
    const apiBase = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;
    const entry = result.data
      ? (await FoodLogImageService.withPhotoUrls([result.data], supabase, apiBase, { alwaysIncludeList: true }))[0]
      : null;

    return NextResponse.json(
      {
        success: true,
        data: hydration && entry ? { ...entry, hydration } : entry,
        meta: {
          requestTime: Date.now() - startTime,
          streak,
          entryTimezone: { timezone: entryTz.timezone, source: entryTz.source },
          ...(entryTz.rejected !== undefined ? { ignoredTimezone: entryTz.rejected } : {}),
          ...(result.duplicate ? { duplicate: true } : {}),
          ...(milestones.length > 0 ? { milestones } : {}),
        },
        error: null,
      },
      { status: result.duplicate ? 200 : 201 }
    );
  } catch (error: any) {
    console.error('[Mobile API] Create food log entry error:', {
      userId: error.userId,
      message: error.message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });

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
        { status: 401 }
      );
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'VALIDATION_ERROR',
            message: validationMessage(error),
            details: error.errors.reduce((acc: any, err) => {
              acc[err.path.join('.')] = err.message;
              return acc;
            }, {}),
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 400 }
      );
    }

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
      { status: 500 }
    );
  }
}

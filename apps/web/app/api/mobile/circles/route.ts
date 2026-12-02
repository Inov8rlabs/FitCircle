import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { CircleLobbyService } from '@/lib/services/circle-lobby-service';
import { CircleService } from '@/lib/services/circle-service';
import { UsageService } from '@/lib/services/usage-service';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import {
  createCircleSchema,
  normalizeCreateCircleBody,
  normalizeVisibility,
  toCalendarDate,
} from '@/lib/validation/circle-validation';
import { parseLenient, validationMessage } from '@/lib/validation/lenient-parse';

/**
 * GET /api/mobile/circles
 * Get all circles for the authenticated user
 *
 * Query params:
 * - status: filter by status (active, upcoming, completed) - optional
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();

  try {
    // Verify authentication
    const user = await requireMobileAuth(request);

    // Parse query parameters
    const { searchParams } = new URL(request.url);
    const statusFilter = searchParams.get('status') as 'active' | 'upcoming' | 'completed' | null;

    // Get user's circles (where they are members)
    const memberCircles = await CircleService.getUserCircles(user.id, resolveClientTimezone(request));

    // Also get circles where the user is the creator. Exclude is_official
    // rows: those are platform-curated circles whose `creator_id` happens
    // to point at whoever ran the seed, NOT at a user who's actually
    // participating. They should only show up in someone's Active list
    // after they explicitly join via the Library.
    const supabase = await import('@/lib/supabase-admin').then(m => m.createAdminSupabase());
    const { data: createdCircles } = await supabase
      .from('fitcircles')
      .select('*')
      .eq('creator_id', user.id)
      .eq('is_official', false)
      .order('created_at', { ascending: false });

    // Combine and deduplicate circles
    const allCirclesMap = new Map();

    // Add member circles
    for (const circle of [...memberCircles.active, ...memberCircles.upcoming, ...memberCircles.completed]) {
      allCirclesMap.set(circle.id, circle);
    }

    // Add created circles (if not already in the map)
    for (const circle of createdCircles || []) {
      if (!allCirclesMap.has(circle.id)) {
        allCirclesMap.set(circle.id, circle);
      }
    }

    // Flatten circles into a single array for iOS
    let allCircles = Array.from(allCirclesMap.values());

    // Apply status filter if provided
    if (statusFilter) {
      if (statusFilter === 'active') {
        allCircles = memberCircles.active;
      } else if (statusFilter === 'upcoming') {
        allCircles = memberCircles.upcoming;
      } else if (statusFilter === 'completed') {
        allCircles = memberCircles.completed;
      }
    }

    const response = NextResponse.json({
      success: true,
      data: allCircles, // Return flat array for iOS
      meta: {
        requestTime: Date.now() - startTime,
      },
      error: null,
    });

    // Add cache headers (2 minutes cache for circles)
    response.headers.set('Cache-Control', 'private, no-store');

    return response;
  } catch (error: any) {
    console.error('[Mobile API] Get circles error:', {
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

/**
 * POST /api/mobile/circles
 * Create a new circle
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    // Verify authentication
    const user = await requireMobileAuth(request);

    // Parse and validate request body.
    // Two shapes are accepted (see lib/validation/circle-validation.ts):
    //   Android / original contract: camelCase keys, YYYY-MM-DD dates
    //   iOS 1.0: snake_case keys, ISO-8601 datetimes
    // An explicit JSON null on an optional field is treated as "not sent".
    const body = await request.json();
    const parsed = parseLenient(createCircleSchema, normalizeCreateCircleBody(body));

    // Circles start and end on calendar days. A datetime is reduced to the day
    // it falls on for the client (x-client-timezone), else to its date part.
    const clientTimezone = resolveClientTimezone(request);
    const validatedData = {
      ...parsed,
      startDate: toCalendarDate(parsed.startDate, clientTimezone),
      endDate: toCalendarDate(parsed.endDate, clientTimezone),
    };
    const visibility = normalizeVisibility(parsed.visibility);

    // Free tier caps active created circles once the circles_unlimited gate is live.
    const circleCap = await UsageService.checkCircleCreation(user.id);
    if (circleCap) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'UPGRADE_REQUIRED',
            message: `Free accounts can run ${circleCap.limit} active circles — go Pro for unlimited.`,
            details: { feature: 'circles_unlimited', used: circleCap.used, limit: circleCap.limit },
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 403 }
      );
    }

    // Validate dates
    const startDate = new Date(validatedData.startDate);
    const endDate = new Date(validatedData.endDate);

    if (endDate <= startDate) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: 'INVALID_DATE_RANGE',
            message: 'End date must be after start date',
            details: {
              startDate: validatedData.startDate,
              endDate: validatedData.endDate,
            },
            timestamp: new Date().toISOString(),
          },
          meta: null,
        },
        { status: 400 }
      );
    }

    // Lobby ("start when N friends join"): only for circles that would start now —
    // a future-dated (e.g. seasonal) circle already waits for its start date.
    const today = toCalendarDate(new Date().toISOString(), clientTimezone);
    const lobbyPlan =
      parsed.lobby && validatedData.startDate <= today
        ? CircleLobbyService.plan(validatedData.startDate, validatedData.endDate, parsed.lobby.minMembers)
        : null;

    // Create the circle
    const circle = await CircleService.createCircle(user.id, {
      name: validatedData.name,
      description: validatedData.description,
      type: validatedData.type ?? 'custom',
      start_date: lobbyPlan?.start_date ?? validatedData.startDate,
      end_date: lobbyPlan?.end_date ?? validatedData.endDate,
      ...(lobbyPlan ? { metadata: { lobby: lobbyPlan.lobby } } : {}),
      allow_late_join: validatedData.allowLateJoin,
      late_join_deadline: validatedData.lateJoinDeadline,
      // Stored only when the client sent one; otherwise the column default applies.
      ...(visibility ? { visibility } : {}),
    }, clientTimezone);

    // Get invite code
    const inviteCode = circle.invite_code;

    return NextResponse.json(
      {
        success: true,
        data: {
          // iOS 1.0 decodes `data` as the circle itself (APIResponse<FitCircle>),
          // Android and the original contract read `data.circle` / `data.inviteCode`.
          // Both are served: the circle's own fields at the top level, plus the
          // two original keys (which win if a column is ever named the same).
          ...circle,
          lobby: CircleLobbyService.view(circle, 1),
          circle: { ...circle, lobby: CircleLobbyService.view(circle, 1) },
          inviteCode,
        },
        meta: {
          requestTime: Date.now() - startTime,
        },
        error: null,
      },
      { status: 201 }
    );
  } catch (error: any) {
    console.error('[Mobile API] Create circle error:', {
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

import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { requireMobileAuth } from '@/lib/middleware/mobile-auth';
import { ExerciseService } from '@/lib/services/exercise-service';
import { StreakClaimingService } from '@/lib/services/streak-claiming-service';
import { requestShowsStreakCelebration } from '@/lib/streaks/celebration';
import { resolveClientTimezone } from '@/lib/streaks/client-timezone';
import { workoutCountsForStreak } from '@/lib/streaks/workout-claim-policy';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { parseLenient, validationMessage } from '@/lib/validation/lenient-parse';
import { isoInstant, optionalPositiveMeasure } from '@/lib/validators/exercise-fields';
import {
  exercisesArraySchema,
  mapExercisesToInput,
} from '@/lib/validators/exercise-nested';
import { exerciseSourceInputSchema, resolveExerciseSource } from '@/lib/validators/exercise-source';
import { LegacyPrHooks } from '@/lib/workouts/services/legacy-pr-hooks';

const createExerciseSchema = z.object({
  exerciseType: z.string().min(1).max(50),
  category: z.enum(['cardio', 'strength', 'flexibility', 'sports', 'outdoor', 'other']),
  durationMinutes: z.number().int().min(1).max(1440),
  caloriesBurned: optionalPositiveMeasure,
  distanceMeters: optionalPositiveMeasure,
  avgHeartRate: z.number().int().min(1).max(300).optional(),
  effortLevel: z.number().int().min(1).max(10).optional(),
  locationType: z.enum(['home', 'gym', 'outdoor', 'studio']).optional(),
  workoutCompanion: z.enum(['solo', 'group', 'trainer', 'virtual_class']).optional(),
  isIndoor: z.boolean().optional(),
  notes: z.string().max(2000).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startedAt: isoInstant.optional(),
  healthkitWorkoutId: z.string().max(100).optional(),
  sourceDeviceName: z.string().max(100).optional(),
  // Accepts health_connect / google_fit too; stored as 'healthkit' + source_platform
  // (see lib/validators/exercise-source.ts for why the stored value never changes).
  source: exerciseSourceInputSchema.optional().default('manual'),
  autoClaimStreak: z.boolean().optional(),
  exercises: exercisesArraySchema.optional(),
});

/**
 * POST /api/mobile/exercises
 * Create a single exercise log (manual entry)
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    const user = await requireMobileAuth(request);
    const body = await request.json();
    const validated = parseLenient(createExerciseSchema, body, { ignore: ['timezone'] }); // timezone: read below
    const { source, sourcePlatform } = resolveExerciseSource(validated.source, 'manual');

    const supabaseAdmin = createAdminSupabase();
    const timezone = resolveClientTimezone(request, body?.timezone);

    const result = await ExerciseService.createExercise(
      user.id,
      {
        timezone,
        exercise_type: validated.exerciseType,
        category: validated.category,
        duration_minutes: validated.durationMinutes,
        calories_burned: validated.caloriesBurned,
        distance_meters: validated.distanceMeters,
        avg_heart_rate: validated.avgHeartRate,
        effort_level: validated.effortLevel,
        location_type: validated.locationType,
        workout_companion: validated.workoutCompanion,
        is_indoor: validated.isIndoor,
        notes: validated.notes,
        date: validated.date,
        started_at: validated.startedAt,
        healthkit_workout_id: validated.healthkitWorkoutId,
        source_device_name: validated.sourceDeviceName,
        source,
        source_platform: sourcePlatform,
        auto_claim_streak: validated.autoClaimStreak,
        exercises: validated.exercises ? mapExercisesToInput(validated.exercises) : undefined,
      },
      supabaseAdmin
    );

    if (result.error) {
      return NextResponse.json(
        { success: false, data: null, error: { code: 'CREATE_FAILED', message: result.error.message } },
        { status: 400 }
      );
    }

    // §3.12.5: keep personal_records in step for structured logs (best effort; response unchanged).
    if (validated.exercises && validated.exercises.length > 0) {
      await LegacyPrHooks.afterCreate(user.id, result.data?.exercise?.id, timezone);
    }

    // A workout claims the streak day it was done on: any manual log, or a
    // synced HealthKit / Health Connect session of >= 10 minutes (real effort
    // is real effort, however it was recorded). The request's legacy
    // `autoClaimStreak` flag no longer decides — the policy lives server-side
    // in workout-claim-policy so all clients behave identically.
    const countsForStreak = workoutCountsForStreak(validated.durationMinutes, source);
    const streak = countsForStreak
      ? await StreakClaimingService.autoClaimForManualLog(user.id, {
          occurredAt: result.data?.exercise?.exercise_date ?? validated.date ?? validated.startedAt ?? null,
          timezone,
          source: 'exercise_log',
          referenceId: result.data?.exercise?.id,
          inAppCelebration: requestShowsStreakCelebration(request),
        })
      : null;

    return NextResponse.json({
      success: true,
      data: result.data?.exercise,
      newMilestones: result.data?.new_milestones || [],
      newPersonalRecords: result.data?.new_personal_records || [],
      meta: { requestTime: Date.now() - startTime, streak },
      error: null,
    });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid token' } },
        { status: 401 }
      );
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: validationMessage(error),
            details: error.errors.reduce(
              (acc: Record<string, string>, err) => {
                acc[err.path.join('.')] = err.message;
                return acc;
              },
              {}
            ),
          },
        },
        { status: 400 }
      );
    }

    console.error('[POST /api/mobile/exercises] Error:', error);
    return NextResponse.json(
      { success: false, data: null, error: { code: 'INTERNAL_SERVER_ERROR' } },
      { status: 500 }
    );
  }
}

/**
 * GET /api/mobile/exercises
 * Get exercise logs with date range filter and pagination
 */
export async function GET(request: NextRequest) {
  const startTime = Date.now();

  try {
    const user = await requireMobileAuth(request);
    const { searchParams } = new URL(request.url);

    const startDate = searchParams.get('startDate') || undefined;
    const endDate = searchParams.get('endDate') || undefined;
    const category = searchParams.get('category') || undefined;
    const page = searchParams.get('page') ? parseInt(searchParams.get('page')!) : 1;
    const requestedLimit = searchParams.get('limit') ? parseInt(searchParams.get('limit')!) : 20;
    const limit = Math.min(requestedLimit, 100);

    const supabaseAdmin = createAdminSupabase();

    const result = await ExerciseService.getExercises(
      user.id,
      { startDate, endDate, category, page, limit },
      supabaseAdmin
    );

    if (result.error) {
      return NextResponse.json(
        { success: false, data: null, error: { code: 'FETCH_FAILED', message: result.error.message } },
        { status: 400 }
      );
    }

    const response = NextResponse.json({
      success: true,
      data: result.data,
      meta: {
        totalCount: result.total,
        totalMinutes: result.totalMinutes,
        totalCalories: result.totalCalories,
        page,
        limit,
        hasMore: result.hasMore,
        requestTime: Date.now() - startTime,
      },
      error: null,
    });

    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid token' } },
        { status: 401 }
      );
    }

    console.error('[GET /api/mobile/exercises] Error:', error);
    return NextResponse.json(
      { success: false, data: null, error: { code: 'INTERNAL_SERVER_ERROR' } },
      { status: 500 }
    );
  }
}

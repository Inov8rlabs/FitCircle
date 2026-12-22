/**
 * CommitmentService — Wave 0 Pillar 1 (docs/WAVE0_Q5_SPRINT_SPEC.md §3).
 *
 * Persists a user's 21-day Blueprint commitment (`user_commitments`, migration 150)
 * and prefills `training_profiles` when none exists yet so Workouts v1.2.0 starts
 * tailored to their chosen equipment and days/week.
 */
import {
  commitmentDayBounds,
  DEFAULT_COMMITMENT_DURATION_DAYS,
  DEFAULT_COMMITMENT_KEY,
  localDateIn,
  matchBlueprintWorkout,
  templateNameFor,
  type BlueprintEquipment,
  type CommitmentSaveInput,
  type UserCommitmentView,
} from '../onboarding/blueprint';
import { addDays, isValidTimezone } from '../streaks/streak-calculator';
import { createAdminSupabase } from '../supabase-admin';
import { completedOnly, withWorkoutSessionColumns } from '../workouts/session-columns';
import { SESSION_MINUTES, type SessionMinutes, type TemplateKey, type TrainingGoal } from '../workouts/types';

type Row = Record<string, any>;

const isMissingTable = (e: { code?: string } | null | undefined) =>
  !!e && ['42P01', 'PGRST205', 'PGRST204', '42703'].includes(e.code ?? '');

function toEquipmentProfileKey(eq: BlueprintEquipment | null | undefined): 'gym' | 'home' | 'travel' {
  if (eq === 'bodyweight') return 'travel';
  if (eq === 'home_dumbbells') return 'home';
  return 'gym';
}

/** Onboarding goal → a `training_profiles.goal` the table accepts (TRAINING_GOALS; there is no fat-loss goal). */
export function toTrainingGoal(goal: string): TrainingGoal {
  const g = goal.toLowerCase();
  if (g === 'build_muscle' || g === 'muscle_gain') return 'build_muscle';
  if (g === 'get_stronger' || g === 'strength') return 'get_stronger';
  return 'general_fitness';
}

/** Nearest session length the table accepts (SESSION_MINUTES); a tie goes to the longer one (25 → 30, 35 → 30). */
export function toSessionMinutes(minutes: number): SessionMinutes {
  return SESSION_MINUTES.reduce((best, m) => (Math.abs(m - minutes) <= Math.abs(best - minutes) ? m : best));
}

export class CommitmentService {
  /** Save or update the user's 21-day commitment (idempotent per commitment_key). */
  static async save(
    userId: string,
    input: CommitmentSaveInput,
    timezone?: string | null,
    now: Date = new Date()
  ): Promise<UserCommitmentView> {
    const db = createAdminSupabase();
    const tz = isValidTimezone(timezone) ? timezone : 'America/New_York';
    const commitmentKey = input.commitmentKey ?? DEFAULT_COMMITMENT_KEY;
    const durationDays = input.durationDays ?? DEFAULT_COMMITMENT_DURATION_DAYS;
    const matched = matchBlueprintWorkout({
      goal: input.goal,
      equipment: input.equipment ?? null,
      daysPerWeek: input.daysPerWeek ?? null,
    });
    const templateKey = (input.templateKey ?? matched.templateKey) as TemplateKey;
    const daysPerWeek = input.daysPerWeek ?? matched.daysPerWeek;
    const equipment = (input.equipment ?? matched.equipment);

    // Preserve existing start_date if the user already committed to this key.
    const { data: existing, error: readErr } = await db
      .from('user_commitments')
      .select('*')
      .eq('user_id', userId)
      .eq('commitment_key', commitmentKey)
      .maybeSingle();
    if (readErr && !isMissingTable(readErr)) {
      throw new Error(`user_commitments read failed: ${readErr.message}`);
    }

    const todayStr = localDateIn(tz, now);
    const startDate = existing?.start_date ? String(existing.start_date).slice(0, 10) : todayStr;
    const endDate = existing?.end_date ? String(existing.end_date).slice(0, 10) : addDays(startDate, durationDays - 1);

    let savedRow: Row | null = null;
    if (!readErr) {
      const { data, error } = await db
        .from('user_commitments')
        .upsert(
          {
            user_id: userId,
            commitment_key: commitmentKey,
            goal: input.goal,
            template_key: templateKey,
            equipment,
            days_per_week: daysPerWeek,
            duration_days: durationDays,
            start_date: startDate,
            end_date: endDate,
            timezone: tz,
            status: 'active',
            updated_at: now.toISOString(),
          },
          { onConflict: 'user_id,commitment_key' }
        )
        .select('*')
        .single();
      if (error) throw new Error(`user_commitments upsert failed: ${error.message}`);
      savedRow = data as Row;
    }

    // Best-effort prefill of training_profiles if not yet created (never overwrites user edits).
    await this.prefillTrainingProfileIfMissing(userId, {
      goal: input.goal,
      daysPerWeek,
      equipment,
      sessionMinutes: matched.sessionMinutes,
    }).catch(() => {});

    if (!savedRow) {
      // Fail-soft before migration 150 is applied
      const bounds = commitmentDayBounds(startDate, endDate, durationDays, todayStr);
      return {
        id: 'pending-migration',
        commitmentKey,
        goal: input.goal,
        templateKey,
        templateName: templateNameFor(templateKey),
        equipment,
        daysPerWeek,
        durationDays,
        startDate,
        endDate,
        status: 'active',
        dayNumber: bounds.dayNumber,
        daysRemaining: bounds.daysRemaining,
        completedDaysCount: 0,
        workoutsCompletedCount: 0,
        workoutsTarget: Math.min(durationDays, Math.max(3, daysPerWeek * 3)),
        committedAt: now.toISOString(),
      };
    }

    return this.hydrate(userId, savedRow, tz, now);
  }

  /** Fetch the user's active commitment, or null if none (fail-soft before migration 150). */
  static async getActive(
    userId: string,
    timezone?: string | null,
    now: Date = new Date()
  ): Promise<UserCommitmentView | null> {
    try {
      const db = createAdminSupabase();
      const { data, error } = await db
        .from('user_commitments')
        .select('*')
        .eq('user_id', userId)
        .eq('status', 'active')
        .order('committed_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) {
        if (isMissingTable(error)) return null;
        throw error;
      }
      if (!data) return null;
      const tz = isValidTimezone(timezone) ? timezone : isValidTimezone(data.timezone) ? data.timezone : 'America/New_York';
      return this.hydrate(userId, data as Row, tz, now);
    } catch {
      return null;
    }
  }

  private static async hydrate(
    userId: string,
    row: Row,
    timezone: string,
    now: Date
  ): Promise<UserCommitmentView> {
    const db = createAdminSupabase();
    const startDate = String(row.start_date).slice(0, 10);
    const endDate = String(row.end_date).slice(0, 10);
    const durationDays = Number(row.duration_days) || DEFAULT_COMMITMENT_DURATION_DAYS;
    const daysPerWeek = Number(row.days_per_week) || 3;
    const todayStr = localDateIn(timezone, now);
    const { dayNumber, daysRemaining } = commitmentDayBounds(startDate, endDate, durationDays, todayStr);

    const [{ count: claimCount }, { count: workoutCount }] = await Promise.all([
      db
        .from('streak_claims')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .gte('claim_date', startDate)
        .lte('claim_date', endDate),
      // Completed workouts only: a live (in_progress) or abandoned session is not a workout done (§3.12.1).
      withWorkoutSessionColumns((has) =>
        completedOnly(
          db
            .from('exercise_logs')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', userId)
            .gte('exercise_date', startDate)
            .lte('exercise_date', endDate),
          has
        )
      ),
    ]);

    const templateKey = (row.template_key as TemplateKey | null) ?? null;
    const status: 'active' | 'completed' | 'abandoned' =
      row.status === 'active' && todayStr > endDate ? 'completed' : row.status;

    return {
      id: String(row.id),
      commitmentKey: String(row.commitment_key),
      goal: String(row.goal),
      templateKey,
      templateName: templateNameFor(templateKey),
      equipment: (row.equipment as BlueprintEquipment | null) ?? null,
      daysPerWeek,
      durationDays,
      startDate,
      endDate,
      status,
      dayNumber,
      daysRemaining,
      completedDaysCount: claimCount ?? 0,
      workoutsCompletedCount: workoutCount ?? 0,
      workoutsTarget: Math.min(durationDays, Math.max(3, daysPerWeek * 3)),
      committedAt: String(row.committed_at),
    };
  }

  private static async prefillTrainingProfileIfMissing(
    userId: string,
    opts: { goal: string; daysPerWeek: number; equipment: BlueprintEquipment; sessionMinutes: number }
  ): Promise<void> {
    const db = createAdminSupabase();
    const { data: existing, error } = await db
      .from('training_profiles')
      .select('user_id')
      .eq('user_id', userId)
      .maybeSingle();
    if (error || existing) return;

    const { error: insertError } = await db.from('training_profiles').insert({
      user_id: userId,
      goal: toTrainingGoal(opts.goal),
      days_per_week: opts.daysPerWeek,
      schedule_mode: 'rotation',
      session_minutes: toSessionMinutes(opts.sessionMinutes),
      active_equipment_profile: toEquipmentProfileKey(opts.equipment),
    });
    // Best-effort, but never silent: a rejected prefill means the user meets Workouts setup from scratch.
    if (insertError && insertError.code !== '23505') {
      console.error('[commitment] training profile prefill failed:', insertError.message);
    }
  }
}

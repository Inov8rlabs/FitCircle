import { createAdminSupabase } from '../supabase-admin';

// ============================================================================
// TYPES
// ============================================================================

export interface NotificationPreferences {
  id: string;
  user_id: string;
  journey_enabled: boolean;
  momentum_enabled: boolean;
  circle_enabled: boolean;
  challenge_enabled: boolean;
  social_enabled: boolean;
  celebration_enabled: boolean;
  /** "Coaching tips from Fitzy" (migration 107). Absent before 107 / null → on. */
  coach_enabled?: boolean | null;
  quiet_hours_start: string | null; // TIME format "HH:MM"
  quiet_hours_end: string | null;
  quiet_hours_timezone: string;
  updated_at: string;
}

export type NotificationCategory =
  | 'journey'
  | 'momentum'
  | 'circle'
  | 'challenge'
  | 'social'
  | 'celebration'
  // Fitzy coaching tips (docs/FITZY_PUSH_NOTIFICATIONS.md) — its own toggle.
  | 'coach';

// Maps notification type prefix to category
const TYPE_CATEGORY_MAP: Record<string, NotificationCategory> = {
  // Journey (J1-J11)
  day1_nothing_logged: 'journey',
  day1_morning: 'journey',
  day3_circle_invite: 'journey',
  day14_challenge_nudge: 'journey',
  day30_monthly_recap: 'journey',
  dormant_7d: 'journey',
  dormant_14d: 'journey',
  dormant_30d: 'journey',
  win_back_60d: 'journey',

  // State - Momentum (S1-S4b)
  momentum_at_risk: 'momentum',
  near_milestone: 'momentum',
  reset_encouragement: 'momentum',
  meal_reminder_breakfast: 'momentum',
  meal_reminder_lunch: 'momentum',
  meal_reminder_snack: 'momentum',
  meal_reminder_dinner: 'momentum',
  shield_applied: 'momentum',
  streak_lost: 'momentum',
  // 1.1.5 next-day push (ENGAGEMENT_115_SPEC §5.2).
  dont_miss_twice: 'momentum',
  streak_save_offer: 'momentum',
  // 1.1.5 "Snap your first meal" (ENGAGEMENT_115_SPEC §14.7): the meal-reminder (momentum) toggle mutes it.
  first_meal_nudge: 'momentum',
  // Workouts (docs/WORKOUTS_SPEC.md §11.7): the reminders toggle lives in the training profile; momentum mutes too.
  workout_reminder: 'momentum',
  workout_recap: 'momentum',
  // Workouts 1.2.0 (docs/WORKOUTS_SPEC.md §10.6): "your plan is saved" the day after a trial / pass
  // ends. A journey nudge, not transactional: the journey toggle, cap and quiet hours apply.
  workouts_trial_ended: 'journey',
  // Conversion sprint (docs/CONVERSION_SPRINT_SPEC.md §7.1, §7.2): the trial recap and the post-trial
  // "your plan is saved" push. Journey nudges, not transactional: the journey toggle, the daily cap
  // and quiet hours apply.
  trial_recap: 'journey',
  trial_comeback: 'journey',
  shield_earned: 'celebration',

  // State - Circle (S5/S6/S12)
  circle_boost_threshold: 'circle',
  perfect_day: 'circle',
  friend_joined_circle: 'circle',

  // State - Challenge (S7/S8/S9)
  challenge_halfway: 'challenge',
  challenge_ending_tomorrow: 'challenge',
  challenge_completed: 'challenge',

  // State - Summary (S10-S15)
  weekly_summary: 'journey',
  daily_drop: 'challenge',
  milestone_achieved: 'celebration',
  circle_invite_received: 'social',

  // Circle Chat
  chat_message: 'social',
  chat_mention: 'social',
  chat_rally: 'celebration',
  chat_reaction: 'social',
  chat_cheer: 'social',
  circle_daily_summary: 'social',

  // Referrals
  referral_friend_joined: 'social',
  referral_reward_earned: 'celebration',
  referral_reward_banked: 'celebration',
  referral_lifetime: 'celebration',
  referral_invitee_welcome: 'celebration',
  referral_nudge: 'social',
  referral_progress: 'celebration',
  circle_streak_saved: 'circle',
  circle_streak_milestone: 'circle',
  circle_kickoff: 'circle',
  circle_wrapup: 'circle',
  circle_round_started: 'circle',
  squad_rebalanced: 'circle',

  // Campaigns (docs/CAMPAIGNS_SPEC.md §5) — the Challenges toggle silences them.
  campaign: 'challenge',

  // Fitzy coaching tips (docs/FITZY_PUSH_NOTIFICATIONS.md) — "Coaching tips from Fitzy".
  fitzy_daily_focus: 'coach',
  fitzy_weekly_recap: 'coach',
  fitzy_weekly_plan: 'coach',
  fitzy_hydration_nudge: 'coach',
  fitzy_protein_nudge: 'coach',
  fitzy_intro: 'coach',

  // Transactional (ONBOARDING_V2 §3.2): listed for reporting; never gated by a
  // category toggle, see TRANSACTIONAL_TYPES.
  trial_ending_reminder: 'journey',

  // "Finish setting up" nudge for sign-ups who left onboarding (OnboardingNudgeService).
  onboarding_finish_reminder: 'journey',

  // Transactional (docs/PRO_LIFECYCLE_PROMPTS.md): free Pro ending / ended — see TRANSACTIONAL_TYPES.
  pro_expiring_reminder: 'journey',
  pro_expired: 'journey',
  // Rewarded Pro pass ending (docs/REWARDED_PRO_SPEC.md §7): NOT transactional — the journey toggle,
  // the daily cap and quiet hours all apply.
  pro_pass_ending: 'journey',

  // Win-back ladder for lapsed users (docs/PUSH_NOTIFICATIONS.md §8.4) — the journey toggle silences it.
  winback_day3: 'journey',
  winback_day7: 'journey',
  winback_day14: 'journey',
  winback_day30: 'journey',

  // A circle member moved past you on the leaderboard (§8.6) — the Circles toggle.
  leaderboard_overtaken: 'circle',

  // Background health sync brought something worth seeing (§8.5) — the Celebrations toggle.
  health_sync_update: 'celebration',
};

/**
 * Account/billing messages the user must get whatever their category toggles
 * say (only the push master switch can silence them).
 */
export const TRANSACTIONAL_TYPES: ReadonlySet<string> = new Set(['trial_ending_reminder', 'pro_expiring_reminder', 'pro_expired']);

// ============================================================================
// SERVICE
// ============================================================================

export class NotificationPreferencesService {
  /**
   * Get preferences for a user, creating defaults if none exist.
   */
  static async getPreferences(userId: string): Promise<NotificationPreferences> {
    const supabaseAdmin = createAdminSupabase();

    const { data, error } = await supabaseAdmin
      .from('notification_preferences')
      .select('*')
      .eq('user_id', userId)
      .single();

    if (error && error.code === 'PGRST116') {
      // No record found — create defaults
      return this.createDefaults(userId);
    }

    if (error) {
      console.error('[NotificationPreferencesService.getPreferences] Error:', error);
      throw error;
    }

    return data as NotificationPreferences;
  }

  /**
   * Partially update notification preferences.
   */
  static async updatePreferences(
    userId: string,
    updates: Partial<Omit<NotificationPreferences, 'id' | 'user_id' | 'updated_at'>>
  ): Promise<NotificationPreferences> {
    const supabaseAdmin = createAdminSupabase();

    // Ensure record exists
    await this.getPreferences(userId);

    const { data, error } = await supabaseAdmin
      .from('notification_preferences')
      .update({
        ...updates,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .select()
      .single();

    if (error) {
      console.error('[NotificationPreferencesService.updatePreferences] Error:', error);
      throw error;
    }

    console.log(`[NotificationPreferencesService] Updated preferences for user ${userId}`);
    return data as NotificationPreferences;
  }

  /**
   * Check if a specific notification type is enabled for a user.
   */
  static async isTypeEnabled(userId: string, notificationType: string): Promise<boolean> {
    const category = TYPE_CATEGORY_MAP[notificationType];
    if (!category) {
      // Unknown type — allow by default
      console.warn(`[NotificationPreferencesService] Unknown notification type: ${notificationType}`);
      return true;
    }

    const [prefs, masterEnabled] = await Promise.all([
      this.getPreferences(userId),
      this.isPushMasterEnabled(userId),
    ]);
    if (!masterEnabled) return false;
    if (TRANSACTIONAL_TYPES.has(notificationType)) return true;
    const enabledKey = `${category}_enabled` as keyof NotificationPreferences;
    // coach_enabled arrives with migration 107 and is nullable: only an explicit false turns it off.
    if (category === 'coach') return prefs.coach_enabled !== false;
    return prefs[enabledKey] as boolean;
  }

  /**
   * Legacy master switch. Older app builds and the web settings page stored a
   * `notifications.push` boolean inside `profiles.preferences`. Category
   * preferences in `notification_preferences` are the source of truth, but a
   * user who explicitly turned push off there must stay off.
   */
  static async isPushMasterEnabled(userId: string): Promise<boolean> {
    const supabaseAdmin = createAdminSupabase();
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('preferences')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      console.error('[NotificationPreferencesService.isPushMasterEnabled] Error:', error);
      return true; // fail open on a read error; category prefs still apply
    }
    const push = (data?.preferences as { notifications?: { push?: unknown } } | null)
      ?.notifications?.push;
    return push !== false;
  }

  /**
   * Get the category for a notification type.
   */
  static getCategoryForType(notificationType: string): NotificationCategory | null {
    return TYPE_CATEGORY_MAP[notificationType] || null;
  }

  // --------------------------------------------------------------------------
  // PRIVATE
  // --------------------------------------------------------------------------

  private static async createDefaults(userId: string): Promise<NotificationPreferences> {
    const supabaseAdmin = createAdminSupabase();

    // Upsert, not insert: a user's first notifications often fan out in
    // parallel (chat recipients, cron batches), and two concurrent callers
    // both see "no row". With a plain insert the loser threw on the unique
    // user_id key and the whole send aborted. ignoreDuplicates makes the
    // race a no-op; whoever won, we then read the row back.
    const { error: upsertError } = await supabaseAdmin.from('notification_preferences').upsert(
      {
        user_id: userId,
        journey_enabled: true,
        momentum_enabled: true,
        circle_enabled: true,
        challenge_enabled: true,
        social_enabled: true,
        celebration_enabled: true,
        // Default quiet window (PRD: 10pm–7am). Null means the user turned it off.
        quiet_hours_start: '22:00',
        quiet_hours_end: '07:00',
        quiet_hours_timezone: 'America/New_York',
      },
      { onConflict: 'user_id', ignoreDuplicates: true }
    );
    if (upsertError) {
      console.error('[NotificationPreferencesService.createDefaults] Error:', upsertError);
      throw upsertError;
    }

    const { data, error } = await supabaseAdmin
      .from('notification_preferences')
      .select('*')
      .eq('user_id', userId)
      .single();
    if (error) {
      console.error('[NotificationPreferencesService.createDefaults] Read-back error:', error);
      throw error;
    }
    return data as NotificationPreferences;
  }
}

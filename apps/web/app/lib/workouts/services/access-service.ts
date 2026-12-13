/**
 * Workouts access (docs/WORKOUTS_SPEC.md §10.4): the 1.2.0 Pro gate `workouts_training`, the
 * `workouts_access` entitlements block, the one-time "trial ended" sheet and the gate counter.
 *
 * - `requireTraining` is the ONE server-side gate for starting a session and saving / activating /
 *   editing a plan: 403 PREMIUM_REQUIRED with a trial-aware `error.paywall` (`workout_start` |
 *   `workout_plan_save`). A session the client started while the caller still had Pro (offline /
 *   outbox replay after the trial or pass ended) is let through (`startedWhilePro`); continuing,
 *   logging, finishing and discarding an existing session never come here.
 * - A missing `workouts_training` gate row is OPEN (EntitlementService fails open): the gate goes
 *   live when migration 144 seeds it `premium`, and flipping it to `free` reopens everything.
 * - Pure mapping in `lib/workouts/access.ts`; this file only loads facts. Every read is fail-soft
 *   except the gate decision itself.
 */
import { trialEligibleFromProfile } from '@/lib/entitlements/trial-eligibility';
import { REWARDED_PASS_PRODUCT } from '@/lib/rewards/types';
import { EntitlementService } from '@/lib/services/entitlement-service';
import { TrialConfig } from '@/lib/services/trial-config';
import { isValidTimezone } from '@/lib/streaks/streak-calculator';
import { createAdminSupabase } from '@/lib/supabase-admin';
import { runAfterResponse } from '@/lib/utils/after-response';
import { accessStateOf, endedSheetSeen, startedWhilePro, type AccessFacts, type AccessProfile, type AccessStateResult } from '@/lib/workouts/access';
import { localDateOf } from '@/lib/workouts/engine';
import { WorkoutHttpError, isSchemaMissingError, workoutPaywall } from '@/lib/workouts/http';
import {
  WORKOUTS_DEFAULT_TIMEZONE,
  WORKOUTS_TRAINING_FEATURE,
  type PlanDayRow,
  type WorkoutPaywall,
  type WorkoutsAccess,
  type WorkoutTrainingTrigger,
} from '@/lib/workouts/types';

import { isoWeekday, nextFixedDay, planWeekNumber, rotationDay } from './today-schedule';

/** Profile columns the access state + trial eligibility need. */
export const ACCESS_PROFILE_COLUMNS =
  'subscription_tier, subscription_status, subscription_platform, subscription_product_id, subscription_expires_at, subscription_will_renew, trial_started_at, trial_ends_at, trial_converted_at, timezone, weight_unit_preference';

export interface AccessProfileRow extends AccessProfile {
  timezone?: string | null;
  weight_unit_preference?: string | null;
}

/** The plan the access block / teaser / push talk about: the active plan, else the latest saved one. */
export interface PlanSnapshot {
  has_plan: boolean;
  plan_id: string | null;
  plan_name: string | null;
  /** The day the user would train next (rotation: the day at rotation_index; fixed: today's or the next weekday). */
  next_day_id: string | null;
  next_day_name: string | null;
  /** §5.2 week number (1-based) of that plan; null when never activated. */
  week_number: number | null;
}

export const NO_PLAN: PlanSnapshot = { has_plan: false, plan_id: null, plan_name: null, next_day_id: null, next_day_name: null, week_number: null };

interface PlanRowLite {
  id: string;
  name: string;
  status: string;
  schedule_mode: 'rotation' | 'fixed';
  rotation_index: number | null;
  started_on: string | null;
  updated_at: string | null;
}

/** Pure: active plan first, else the most recently updated non-archived one; the next day to train. */
export function planSnapshotOf(plans: readonly PlanRowLite[], days: readonly Pick<PlanDayRow, 'id' | 'plan_id' | 'name' | 'position' | 'weekday'>[], today: string): PlanSnapshot {
  const live = plans.filter((p) => p.status === 'active' || p.status === 'inactive');
  if (live.length === 0) return NO_PLAN;
  const plan =
    live.find((p) => p.status === 'active') ??
    [...live].sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))[0];
  const own = days.filter((d) => d.plan_id === plan.id).map((d) => ({ id: d.id, name: d.name, position: d.position, weekday: d.weekday ?? null }));
  let next: { id: string; name: string } | null = null;
  if (plan.schedule_mode === 'fixed') {
    const wd = isoWeekday(today);
    next = own.filter((d) => d.weekday === wd).sort((a, b) => a.position - b.position)[0] ?? nextFixedDay(own, today)?.day ?? null;
  } else {
    next = rotationDay(own, Number(plan.rotation_index ?? 0));
  }
  return {
    has_plan: true,
    plan_id: plan.id,
    plan_name: plan.name,
    next_day_id: next?.id ?? null,
    next_day_name: next?.name ?? null,
    week_number: planWeekNumber(plan.started_on, today),
  };
}

export interface LoadedAccess {
  result: AccessStateResult;
  profile: AccessProfileRow | null;
  trialEligible: boolean;
}

const softly = async <T>(run: () => Promise<T>, fallback: T, label: string): Promise<T> => {
  try {
    return await run();
  } catch (err) {
    if (!isSchemaMissingError(err)) console.warn(`[workouts-access] ${label} failed:`, (err as Error)?.message ?? err);
    return fallback;
  }
};

function timezoneOf(profile: AccessProfileRow | null, tz?: string | null): string {
  if (isValidTimezone(tz)) return tz;
  const own = profile?.timezone;
  if (isValidTimezone(own)) return own;
  return WORKOUTS_DEFAULT_TIMEZONE;
}

/** Request headers → platform / app version for the gate counter. */
function clientOf(request?: { headers: { get(name: string): string | null } } | null): { platform: string | null; app_version: string | null } {
  if (!request) return { platform: null, app_version: null };
  const platform = (request.headers.get('x-app-platform') ?? request.headers.get('x-platform') ?? '').trim().toLowerCase().slice(0, 16) || null;
  const version = (request.headers.get('x-app-version') ?? '').trim().slice(0, 32) || null;
  return { platform, app_version: version };
}

export class WorkoutAccessService {
  // ------------------------------------------------------------------ facts

  static async loadProfile(userId: string): Promise<AccessProfileRow | null> {
    const { data, error } = await createAdminSupabase().from('profiles').select(ACCESS_PROFILE_COLUMNS).eq('id', userId).maybeSingle();
    if (error) throw error;
    return (data as AccessProfileRow | null) ?? null;
  }

  /** Granted Pro-pass / winner ends + complimentary grants (only needed when the user is not Pro now). */
  static async loadEndedPro(userId: string): Promise<Pick<AccessFacts, 'passEnds' | 'winnerEnds' | 'grants'>> {
    const sb = createAdminSupabase();
    const [claims, grants] = await Promise.all([
      softly(
        async () => {
          const { data, error } = await sb
            .from('reward_claims')
            .select('offer, reward, granted_at')
            .eq('user_id', userId)
            .eq('status', 'granted')
            .in('offer', ['pro_pass', 'winner_pro'])
            .order('granted_at', { ascending: false })
            .limit(50);
          if (error) throw error;
          return (data ?? []) as Array<{ offer: string; reward: { expiresAt?: string } | null }>;
        },
        [] as Array<{ offer: string; reward: { expiresAt?: string } | null }>,
        'reward_claims'
      ),
      softly(
        async () => {
          const { data, error } = await sb.from('complimentary_grants').select('expires_at, revoked_at').eq('user_id', userId).limit(50);
          if (error) throw error;
          return (data ?? []) as Array<{ expires_at: string | null; revoked_at: string | null }>;
        },
        [] as Array<{ expires_at: string | null; revoked_at: string | null }>,
        'complimentary_grants'
      ),
    ]);
    return {
      passEnds: claims.filter((c) => c.offer === 'pro_pass').map((c) => c.reward?.expiresAt ?? null),
      winnerEnds: claims.filter((c) => c.offer === 'winner_pro').map((c) => c.reward?.expiresAt ?? null),
      grants,
    };
  }

  /** The access state (+ the profile it came from). */
  static async load(userId: string, opts: { now?: Date; profile?: AccessProfileRow | null } = {}): Promise<LoadedAccess> {
    const now = opts.now ?? new Date();
    const profile = opts.profile !== undefined ? opts.profile : await this.loadProfile(userId);
    const quick = accessStateOf({ profile }, now);
    // Pro now: nothing else to read. Otherwise the ended passes / grants decide.
    const result = ['pro', 'trial', 'pass'].includes(quick.state) ? quick : accessStateOf({ profile, ...(await this.loadEndedPro(userId)) }, now);
    // A rewarded pass pinned on the profile that just ended counts too (before the claim row is read).
    const pinnedPassEnded =
      profile?.subscription_product_id === REWARDED_PASS_PRODUCT && result.state === 'free' && profile.subscription_expires_at
        ? accessStateOf({ profile, passEnds: [profile.subscription_expires_at] }, now)
        : null;
    return { result: pinnedPassEnded ?? result, profile, trialEligible: trialEligibleFromProfile(profile) };
  }

  static async planSnapshot(userId: string, today: string): Promise<PlanSnapshot> {
    const sb = createAdminSupabase();
    const { data: plans, error } = await sb
      .from('workout_plans')
      .select('id, name, status, schedule_mode, rotation_index, started_on, updated_at')
      .eq('user_id', userId)
      .in('status', ['active', 'inactive'])
      .order('updated_at', { ascending: false })
      .limit(20);
    if (error) throw error;
    const rows = (plans ?? []) as PlanRowLite[];
    if (rows.length === 0) return NO_PLAN;
    const pick = rows.find((p) => p.status === 'active') ?? rows[0];
    const { data: days, error: daysError } = await sb.from('plan_days').select('id, plan_id, name, position, weekday').eq('plan_id', pick.id);
    if (daysError) throw daysError;
    return planSnapshotOf([pick], (days ?? []) as PlanDayRow[], today);
  }

  /** Is `workouts_training` open for this user? (Missing gate row → open.) */
  static allowed(userId: string): Promise<boolean> {
    return EntitlementService.isFeatureAllowed(userId, WORKOUTS_TRAINING_FEATURE);
  }

  /** Is the `workouts_training` gate live (row present and not `free`)? Missing row / error → false (open). */
  static async gateLive(): Promise<boolean> {
    const { data, error } = await createAdminSupabase().from('feature_gates').select('required_tier').eq('feature_key', WORKOUTS_TRAINING_FEATURE).maybeSingle();
    if (error || !data) return false;
    const tier = String((data as { required_tier?: string | null }).required_tier ?? '').toLowerCase();
    return tier !== '' && tier !== 'free';
  }

  /** The user's last acknowledgement of the trial-ended sheet (migration 144), or null. */
  static async endedSheetSeenAt(userId: string): Promise<string | null> {
    const { data, error } = await createAdminSupabase().from('workout_access_state').select('ended_sheet_seen_at').eq('user_id', userId).maybeSingle();
    if (error) throw error;
    return (data as { ended_sheet_seen_at?: string | null } | null)?.ended_sheet_seen_at ?? null;
  }

  // ------------------------------------------------------------------ entitlements block

  /**
   * `workouts_access` for GET /api/mobile/entitlements. `locked` = !features.workouts_training.allowed
   * (the caller already computed it). Never throws for a secondary read: plan / sheet fall back to
   * "no plan" / "seen".
   */
  static async block(
    userId: string,
    opts: { locked: boolean; now?: Date; timezone?: string | null; trialDays?: number; profile?: AccessProfileRow | null }
  ): Promise<WorkoutsAccess> {
    const now = opts.now ?? new Date();
    const [loaded, trialDays] = await Promise.all([
      this.load(userId, { now, profile: opts.profile }),
      opts.trialDays !== undefined ? Promise.resolve(opts.trialDays) : TrialConfig.days(userId),
    ]);
    const today = localDateOf(now.toISOString(), timezoneOf(loaded.profile, opts.timezone));
    const ended = ['trial_ended', 'pass_ended', 'lapsed'].includes(loaded.result.state);
    const [plan, seenAt] = await Promise.all([
      softly(() => this.planSnapshot(userId, today), NO_PLAN, 'plan snapshot'),
      ended && opts.locked ? softly(() => this.endedSheetSeenAt(userId), null, 'sheet state') : Promise.resolve(null),
    ]);
    return toBlock(loaded, plan, { locked: opts.locked, trialDays, seenAt });
  }

  // ------------------------------------------------------------------ paywall + gate

  /** Trial-aware `workout_start` / `workout_plan_save` paywall for this user. */
  static async paywall(userId: string, trigger: WorkoutTrainingTrigger, loaded?: LoadedAccess): Promise<WorkoutPaywall> {
    const [access, trialDays] = await Promise.all([
      loaded ? Promise.resolve(loaded) : softly(() => this.load(userId), null, 'paywall access'),
      TrialConfig.days(userId),
    ]);
    return workoutPaywall(trigger, { trialEligible: access?.trialEligible === true, trialDays });
  }

  /**
   * THE gate (§10.4). Resolves when the caller may start a session / save a plan; else records a
   * gate event (after the response) and throws 403 PREMIUM_REQUIRED + `error.paywall`.
   * `startedAt` (session creation only): a session started while the caller still had Pro passes.
   */
  static async requireTraining(
    userId: string,
    trigger: WorkoutTrainingTrigger,
    opts: { action: string; startedAt?: string | null; request?: { headers: { get(name: string): string | null } } | null; now?: Date } = { action: 'unknown' }
  ): Promise<void> {
    if (await this.allowed(userId)) return;
    const now = opts.now ?? new Date();
    const loaded = await softly(() => this.load(userId, { now }), null, 'gate access');
    if (opts.startedAt && loaded && startedWhilePro(opts.startedAt, loaded.result, now)) return;
    const paywall = await this.paywall(userId, trigger, loaded ?? undefined);
    this.recordGateEvent(userId, trigger, opts.action, loaded?.result.state ?? null, clientOf(opts.request));
    throw new WorkoutHttpError(
      403,
      'PREMIUM_REQUIRED',
      trigger === 'workout_start' ? 'Starting a workout is part of FitCircle Pro' : 'Saving a plan is part of FitCircle Pro',
      { feature: WORKOUTS_TRAINING_FEATURE, ...(loaded ? { access_state: loaded.result.state } : {}) },
      null,
      paywall
    );
  }

  /** One `workout_gate_events` row (migration 144) for the product-fit scorecard. After the response; never throws. */
  static recordGateEvent(userId: string, trigger: string, action: string, accessState: string | null, client: { platform: string | null; app_version: string | null }): void {
    runAfterResponse(async () => {
      const { error } = await createAdminSupabase()
        .from('workout_gate_events')
        .insert({ user_id: userId, paywall_trigger: trigger, action: action.slice(0, 40), access_state: accessState, platform: client.platform, app_version: client.app_version });
      if (error && !isSchemaMissingError(error)) console.warn('[workouts-access] gate event insert failed:', error.message);
    }, 'workout gate event');
  }

  /** POST /api/mobile/workouts/access/ended-sheet-seen (idempotent). */
  static async markEndedSheetSeen(userId: string, now: Date = new Date()): Promise<{ ended_sheet_seen: true; seen_at: string }> {
    const seenAt = now.toISOString();
    const { error } = await createAdminSupabase()
      .from('workout_access_state')
      .upsert({ user_id: userId, ended_sheet_seen_at: seenAt, updated_at: seenAt }, { onConflict: 'user_id' });
    if (error) throw error;
    return { ended_sheet_seen: true, seen_at: seenAt };
  }
}

/** Pure: the contract block from the loaded facts. */
export function toBlock(loaded: LoadedAccess, plan: PlanSnapshot, opts: { locked: boolean; trialDays: number; seenAt: string | null }): WorkoutsAccess {
  const r = loaded.result;
  const block: WorkoutsAccess = {
    state: r.state,
    trial_eligible: loaded.trialEligible,
    trial_days: opts.trialDays,
    has_plan: plan.has_plan,
    plan_name: plan.plan_name,
    next_day_name: plan.next_day_name,
    ended_sheet_seen: endedSheetSeen(r.state, r.endedAt, opts.seenAt, opts.locked),
    locked: opts.locked,
  };
  if (r.state === 'trial') block.trial_days_left = r.trialDaysLeft ?? 0;
  if (r.state === 'pass' && r.passEndsAt) block.pass_ends_at = r.passEndsAt;
  if (r.state === 'trial_ended' || r.state === 'pass_ended' || r.state === 'lapsed') block.ended_at = r.endedAt;
  return block;
}

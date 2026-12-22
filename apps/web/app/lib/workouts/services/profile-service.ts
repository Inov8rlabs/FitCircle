/**
 * Training profile (docs/WORKOUTS_SPEC.md §2, §3.1) + the per-request training context
 * every planning service needs (unit, time zone, active equipment, limitations, experience).
 *
 * PAR-Q answers are health data: owner-only, never logged or sent to analytics (§2.2).
 */
import { createAdminSupabase } from '@/lib/supabase-admin';
import type { TrainingProfileUpdateInput } from '@/lib/workouts/schemas';
import {
  EQUIPMENT,
  EQUIPMENT_PROFILE_KEYS,
  LEVELS,
  WORKOUTS_DEFAULT_TIMEZONE,
  type Equipment,
  type EquipmentProfile,
  type EquipmentProfileKey,
  type Experience,
  type Limitation,
  type ParqAnswers,
  type ParqStored,
  type TrainingProfileDto,
  type TrainingProfilePrefill,
  type TrainingProfileResponse,
  type TrainingProfileRow,
  type WeightUnit,
} from '@/lib/workouts/types';

import { effectiveLimitations, parqLimitations } from './limitations';
import { badRequest, check } from './plans-http';

// ============================================================================
// Defaults (§2.1)
// ============================================================================

export const DEFAULT_EQUIPMENT_PROFILES: readonly EquipmentProfile[] = [
  { key: 'gym', equipment: [...EQUIPMENT] },
  { key: 'home', equipment: ['dumbbell', 'bench', 'band', 'bodyweight'] },
  { key: 'travel', equipment: ['band', 'bodyweight'] },
];

/** `bodyweight` is always implicitly available (§2.1): the server adds it. */
function withBodyweight(list: readonly Equipment[]): Equipment[] {
  const set = new Set<Equipment>(list);
  set.add('bodyweight');
  // Stable, canonical order.
  return EQUIPMENT.filter((e) => set.has(e));
}

/** Exactly the three keys, defaults for missing ones, bodyweight added. */
export function normalizeEquipmentProfiles(raw: unknown): EquipmentProfile[] {
  const byKey = new Map<EquipmentProfileKey, Equipment[]>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const key = (entry as { key?: unknown })?.key;
      const list = (entry as { equipment?: unknown })?.equipment;
      if (!(EQUIPMENT_PROFILE_KEYS as readonly string[]).includes(key as string) || !Array.isArray(list)) continue;
      byKey.set(
        key as EquipmentProfileKey,
        list.filter((e): e is Equipment => (EQUIPMENT as readonly string[]).includes(e as string))
      );
    }
  }
  return EQUIPMENT_PROFILE_KEYS.map((key) => ({
    key,
    equipment: withBodyweight(byKey.get(key) ?? DEFAULT_EQUIPMENT_PROFILES.find((p) => p.key === key)!.equipment),
  }));
}

// ============================================================================
// Time zone (§0)
// ============================================================================

export function isValidTimeZone(tz: string | null | undefined): tz is string {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** `x-client-timezone` → training_profiles.timezone → profiles.timezone → America/New_York. */
export function resolveTimeZone(...candidates: (string | null | undefined)[]): string {
  for (const c of candidates) if (isValidTimeZone(c)) return c;
  return WORKOUTS_DEFAULT_TIMEZONE;
}

export function headerTimeZone(headers: Headers): string | null {
  const raw = headers.get('x-client-timezone');
  return isValidTimeZone(raw) ? raw : null;
}

// ============================================================================
// Context
// ============================================================================

export interface ProfilesRow {
  weight_unit_preference?: string | null;
  timezone?: string | null;
  fitness_level?: string | null;
}

export interface TrainingContext {
  userId: string;
  profile: TrainingProfileRow | null;
  /** completed_at set. */
  profileComplete: boolean;
  unit: WeightUnit;
  timezone: string;
  /** Active equipment profile ∪ {bodyweight}. */
  equipment: Equipment[];
  limitations: Limitation[];
  experience: Experience | null;
  /** Derived PAR-Q flag (§2.2): treated as beginner rules downstream. */
  needsClearance: boolean;
}

export function unitOf(row: ProfilesRow | null | undefined): WeightUnit {
  return row?.weight_unit_preference === 'lb' ? 'lb' : 'kg';
}

/** Onboarding fitness_level → experience (expert / athlete collapse to advanced). */
export function experienceFromFitnessLevel(level: string | null | undefined): Experience | null {
  if (!level) return null;
  if ((LEVELS as readonly string[]).includes(level)) return level as Experience;
  if (level === 'expert' || level === 'athlete') return 'advanced';
  return null;
}

function activeEquipment(profile: TrainingProfileRow | null): Equipment[] {
  const profiles = normalizeEquipmentProfiles(profile?.equipment_profiles ?? null);
  const key = profile?.active_equipment_profile ?? 'gym';
  return (profiles.find((p) => p.key === key) ?? profiles[0]).equipment;
}

export class TrainingProfileService {
  static async loadRow(userId: string): Promise<TrainingProfileRow | null> {
    const supabase = createAdminSupabase();
    const row = check(await supabase.from('training_profiles').select('*').eq('user_id', userId).maybeSingle());
    return (row as TrainingProfileRow | null) ?? null;
  }

  static async loadProfilesRow(userId: string): Promise<ProfilesRow | null> {
    const supabase = createAdminSupabase();
    const { data, error } = await supabase
      .from('profiles')
      .select('weight_unit_preference, timezone, fitness_level')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      console.warn('[workouts/profile] profiles read failed:', error.message ?? error);
      return null;
    }
    return (data as ProfilesRow | null) ?? null;
  }

  static async context(userId: string, headerTz: string | null): Promise<TrainingContext> {
    const [profile, profilesRow] = await Promise.all([this.loadRow(userId), this.loadProfilesRow(userId)]);
    return buildContext(userId, profile, profilesRow, headerTz);
  }

  // ------------------------------------------------------------------ GET

  static async get(userId: string, headerTz: string | null): Promise<TrainingProfileResponse> {
    const [profile, profilesRow] = await Promise.all([this.loadRow(userId), this.loadProfilesRow(userId)]);
    if (!profile) {
      return { profile: null, prefill: prefillFrom(profilesRow, headerTz) };
    }
    return { profile: toDto(profile, unitOf(profilesRow)), prefill: null };
  }

  // ------------------------------------------------------------------ PUT

  static async update(
    userId: string,
    input: TrainingProfileUpdateInput,
    headerTz: string | null,
    now: Date = new Date()
  ): Promise<TrainingProfileResponse> {
    const supabase = createAdminSupabase();
    const [existing, profilesRow] = await Promise.all([this.loadRow(userId), this.loadProfilesRow(userId)]);
    const nowIso = now.toISOString();
    const merged = mergeProfile(userId, existing, input, nowIso);

    if (headerTz) merged.timezone = headerTz;

    // Cross-field rules against the MERGED profile (§3.1).
    if (merged.schedule_mode === 'fixed') {
      if (merged.days_per_week == null || merged.weekdays.length !== merged.days_per_week) {
        throw badRequest('Fixed schedule needs one weekday per training day', {
          weekdays: 'Pick exactly daysPerWeek weekdays',
        });
      }
    }
    if (input.complete === true) {
      const missing: Record<string, string> = {};
      if (!merged.goal) missing.goal = 'Required to complete the profile';
      if (!merged.experience) missing.experience = 'Required to complete the profile';
      if (merged.days_per_week == null) missing.daysPerWeek = 'Required to complete the profile';
      if (merged.session_minutes == null) missing.sessionMinutes = 'Required to complete the profile';
      if (Object.keys(missing).length) throw badRequest('Profile is incomplete', missing);
      if (!merged.completed_at) merged.completed_at = nowIso;
    }

    const { created_at: _c, updated_at: _u, ...writable } = merged;
    const saved = check(
      await supabase
        .from('training_profiles')
        .upsert({ ...writable, updated_at: nowIso }, { onConflict: 'user_id' })
        .select('*')
        .single()
    ) as TrainingProfileRow;

    let unit = unitOf(profilesRow);
    if (input.unit && input.unit !== unit) {
      const { error } = await supabase.from('profiles').update({ weight_unit_preference: input.unit }).eq('id', userId);
      if (error) throw error;
      unit = input.unit;
    }
    return { profile: toDto(saved ?? merged, unit), prefill: null };
  }

  /**
   * Put back the fields a plan suggestion's profile change touches (the plan it came with could not
   * be created). Only those columns, so an unrelated edit made in the meantime is kept.
   */
  static async restoreChangeFields(before: TrainingProfileRow): Promise<void> {
    check(
      await createAdminSupabase()
        .from('training_profiles')
        .update({
          goal: before.goal,
          days_per_week: before.days_per_week,
          weekdays: before.weekdays,
          session_minutes: before.session_minutes,
          equipment_profiles: before.equipment_profiles,
          active_equipment_profile: before.active_equipment_profile,
          limitations: before.limitations,
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', before.user_id)
    );
  }
}

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export function buildContext(
  userId: string,
  profile: TrainingProfileRow | null,
  profilesRow: ProfilesRow | null,
  headerTz: string | null
): TrainingContext {
  const needsClearance = profile?.parq?.needs_clearance === true;
  const experience = profile?.experience ?? experienceFromFitnessLevel(profilesRow?.fitness_level) ?? null;
  return {
    userId,
    profile,
    profileComplete: !!profile?.completed_at,
    unit: unitOf(profilesRow),
    timezone: resolveTimeZone(headerTz, profile?.timezone, profilesRow?.timezone),
    equipment: activeEquipment(profile),
    // Stored ∪ PAR-Q-derived: a limitations-only PUT never drops pregnancy / hypertension_valsalva.
    limitations: effectiveLimitations(profile),
    experience: needsClearance ? 'beginner' : experience,
    needsClearance,
  };
}

/**
 * `ctx` as it would be with `row` as the profile: the derived fields (active equipment, limitations,
 * experience, clearance) are recomputed, nothing is read or written. Used to plan against a profile
 * change the person has not accepted yet.
 */
export function withProfileRow(ctx: TrainingContext, row: TrainingProfileRow): TrainingContext {
  const needsClearance = row.parq?.needs_clearance === true;
  return {
    ...ctx,
    profile: row,
    profileComplete: !!row.completed_at,
    equipment: activeEquipment(row),
    limitations: effectiveLimitations(row),
    experience: needsClearance ? 'beginner' : (row.experience ?? ctx.experience),
    needsClearance,
  };
}

export function parqToStored(input: NonNullable<TrainingProfileUpdateInput['parq']>, nowIso: string): ParqStored {
  const answers: ParqAnswers = {
    heart_condition: input.heartCondition,
    chest_pain: input.chestPain,
    dizziness: input.dizziness,
    doctor_limited: input.doctorLimited,
    bone_joint: input.boneJoint,
    bp_medication: input.bpMedication,
    pregnant: input.pregnant,
  };
  return { answers, needs_clearance: Object.values(answers).some(Boolean), answered_at: nowIso };
}

/** PAR-Q → derived limitations (§2.2); see `limitations.ts`. */
export { parqLimitations } from './limitations';

export function mergeProfile(
  userId: string,
  existing: TrainingProfileRow | null,
  input: TrainingProfileUpdateInput,
  nowIso: string
): TrainingProfileRow {
  const base: TrainingProfileRow = existing
    ? { ...existing, equipment_profiles: normalizeEquipmentProfiles(existing.equipment_profiles) }
    : {
        user_id: userId,
        goal: null,
        experience: null,
        days_per_week: null,
        schedule_mode: 'rotation',
        weekdays: [],
        session_minutes: null,
        preferred_time: null,
        reminders_enabled: false,
        timezone: null,
        equipment_profiles: normalizeEquipmentProfiles(null),
        active_equipment_profile: 'gym',
        limitations: [],
        parq: null,
        clearance_acknowledged_at: null,
        completed_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
  const out: TrainingProfileRow = { ...base };

  if (input.goal !== undefined) out.goal = input.goal;
  if (input.experience !== undefined) out.experience = input.experience;
  if (input.daysPerWeek !== undefined) out.days_per_week = input.daysPerWeek;
  if (input.scheduleMode !== undefined) out.schedule_mode = input.scheduleMode;
  if (input.weekdays !== undefined) out.weekdays = [...input.weekdays].sort((a, b) => a - b);
  if (input.sessionMinutes !== undefined) out.session_minutes = input.sessionMinutes as TrainingProfileRow['session_minutes'];
  if (input.preferredTime !== undefined) out.preferred_time = input.preferredTime;
  if (input.remindersEnabled !== undefined) out.reminders_enabled = input.remindersEnabled;
  if (input.activeEquipmentProfile !== undefined) out.active_equipment_profile = input.activeEquipmentProfile;
  if (input.equipmentProfiles !== undefined) {
    const byKey = new Map(out.equipment_profiles.map((p) => [p.key, p.equipment]));
    for (const p of input.equipmentProfiles) byKey.set(p.key, p.equipment);
    out.equipment_profiles = normalizeEquipmentProfiles([...byKey.entries()].map(([key, equipment]) => ({ key, equipment })));
  }
  if (input.limitations !== undefined) out.limitations = [...input.limitations];
  if (input.parq !== undefined) out.parq = parqToStored(input.parq, nowIso);
  // PAR-Q-derived limitations are always re-merged while a stored PAR-Q implies them.
  if (input.limitations !== undefined || input.parq !== undefined) {
    out.limitations = [...new Set([...out.limitations, ...parqLimitations(out.parq)])];
  }
  if (input.clearanceAcknowledged !== undefined) {
    out.clearance_acknowledged_at = input.clearanceAcknowledged ? (out.clearance_acknowledged_at ?? nowIso) : null;
  }
  return out;
}

/** Postgres TIME 'HH:MM:SS' → 'HH:MM'. */
function hhmm(t: string | null | undefined): string | null {
  if (!t) return null;
  const m = /^(\d{2}):(\d{2})/.exec(t);
  return m ? `${m[1]}:${m[2]}` : null;
}

export function toDto(row: TrainingProfileRow, unit: WeightUnit): TrainingProfileDto {
  return {
    goal: row.goal ?? null,
    experience: row.experience ?? null,
    days_per_week: row.days_per_week ?? null,
    schedule_mode: row.schedule_mode ?? 'rotation',
    weekdays: [...(row.weekdays ?? [])].map(Number).sort((a, b) => a - b),
    session_minutes: row.session_minutes != null ? (Number(row.session_minutes) as TrainingProfileDto['session_minutes']) : null,
    preferred_time: hhmm(row.preferred_time),
    reminders_enabled: row.reminders_enabled === true,
    timezone: row.timezone ?? null,
    equipment_profiles: normalizeEquipmentProfiles(row.equipment_profiles),
    active_equipment_profile: row.active_equipment_profile ?? 'gym',
    limitations: [...(row.limitations ?? [])],
    parq: row.parq
      ? { answers: row.parq.answers, needs_clearance: row.parq.needs_clearance === true, answered_at: row.parq.answered_at }
      : null,
    clearance_acknowledged_at: row.clearance_acknowledged_at ?? null,
    unit,
    completed_at: row.completed_at ?? null,
    updated_at: row.updated_at,
  };
}

export function prefillFrom(profilesRow: ProfilesRow | null, headerTz: string | null): TrainingProfilePrefill {
  return {
    goal: null,
    experience: experienceFromFitnessLevel(profilesRow?.fitness_level),
    days_per_week: null,
    unit: unitOf(profilesRow),
    timezone: headerTz ?? (isValidTimeZone(profilesRow?.timezone) ? profilesRow.timezone : null),
  };
}

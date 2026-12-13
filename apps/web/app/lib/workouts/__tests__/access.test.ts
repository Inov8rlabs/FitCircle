/**
 * Workouts 1.2.0 Pro gate (docs/WORKOUTS_SPEC.md §10.4): the access-state mapping, the "started while
 * Pro" rule, the one-time sheet, the entitlements block and the trial-aware paywall copy. Pure.
 */
import { describe, expect, it } from 'vitest';

import { accessStateOf, endedSheetSeen, startedWhilePro, type AccessProfile } from '../access';
import { workoutPaywall } from '../http';
import { NO_PLAN, planSnapshotOf, toBlock, type LoadedAccess } from '../services/access-service';
import { WORKOUT_PAYWALL_BULLETS, WORKOUT_PAYWALL_TRIGGERS } from '../types';

const NOW = new Date('2026-12-11T15:00:00Z');
const H = 3_600_000;
const D = 24 * H;
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

const free: AccessProfile = { subscription_tier: 'free', subscription_status: null, subscription_platform: null, subscription_product_id: null, subscription_expires_at: null };

describe('accessStateOf — the documented mapping', () => {
  it('never had Pro → free', () => {
    expect(accessStateOf({ profile: free }, NOW)).toMatchObject({ state: 'free', endedAt: null });
    expect(accessStateOf({ profile: null }, NOW).state).toBe('free');
  });

  it('store trial running → trial with days left (rounded up)', () => {
    const p: AccessProfile = { ...free, subscription_tier: 'premium', subscription_status: 'trialing', subscription_platform: 'app_store', subscription_expires_at: at(5 * D + H), trial_started_at: at(-2 * D), trial_ends_at: at(5 * D + H) };
    expect(accessStateOf({ profile: p }, NOW)).toMatchObject({ state: 'trial', trialDaysLeft: 6 });
  });

  it('paid store subscription, complimentary grant, winner days → pro', () => {
    expect(accessStateOf({ profile: { ...free, subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'play_store', subscription_expires_at: at(20 * D) } }, NOW).state).toBe('pro');
    expect(accessStateOf({ profile: { ...free, subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: 'complimentary', subscription_expires_at: at(3 * D) } }, NOW).state).toBe('pro');
    expect(accessStateOf({ profile: { ...free, subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: 'winner_pro', subscription_expires_at: at(3 * D) } }, NOW).state).toBe('pro');
  });

  it('24 h video pass running → pass with its end', () => {
    const p: AccessProfile = { ...free, subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass', subscription_expires_at: at(5 * H) };
    expect(accessStateOf({ profile: p }, NOW)).toMatchObject({ state: 'pass', passEndsAt: at(5 * H) });
  });

  it('an ended pass is free immediately (effectiveTier) → pass_ended at the pass end', () => {
    const pinned: AccessProfile = { ...free, subscription_tier: 'premium', subscription_status: 'active', subscription_platform: 'promotional', subscription_product_id: 'rewarded_pass', subscription_expires_at: at(-2 * H) };
    expect(accessStateOf({ profile: pinned, passEnds: [at(-2 * H)] }, NOW)).toMatchObject({ state: 'pass_ended', endedAt: at(-2 * H) });
    // After the downgrade the claim row is the only trace.
    expect(accessStateOf({ profile: free, passEnds: [at(-30 * D), at(-3 * D), null] }, NOW)).toMatchObject({ state: 'pass_ended', endedAt: at(-3 * D) });
  });

  it('trial that ended unpaid → trial_ended at trial_ends_at', () => {
    const p: AccessProfile = { ...free, subscription_status: 'cancelled', subscription_platform: 'app_store', subscription_expires_at: at(-1 * D), trial_started_at: at(-8 * D), trial_ends_at: at(-1 * D) };
    expect(accessStateOf({ profile: p }, NOW)).toMatchObject({ state: 'trial_ended', endedAt: at(-1 * D) });
  });

  it('trial cancelled / refunded before its planned end → trial_ended at the period end', () => {
    const p: AccessProfile = { ...free, subscription_status: 'cancelled', subscription_platform: 'play_store', subscription_expires_at: at(-3 * H), trial_started_at: at(-2 * D), trial_ends_at: at(5 * D) };
    expect(accessStateOf({ profile: p }, NOW)).toMatchObject({ state: 'trial_ended', endedAt: at(-3 * H) });
  });

  it('a paid subscription that ended → lapsed (converted trial, renewal past the trial, or no trial)', () => {
    const converted: AccessProfile = { ...free, subscription_status: 'cancelled', subscription_platform: 'app_store', subscription_expires_at: at(-4 * D), trial_started_at: at(-40 * D), trial_ends_at: at(-33 * D), trial_converted_at: at(-33 * D) };
    expect(accessStateOf({ profile: converted }, NOW)).toMatchObject({ state: 'lapsed', endedAt: at(-4 * D) });
    const renewed: AccessProfile = { ...converted, trial_converted_at: null };
    expect(accessStateOf({ profile: renewed }, NOW).state).toBe('lapsed');
    const direct: AccessProfile = { ...free, subscription_status: 'cancelled', subscription_platform: 'stripe', subscription_expires_at: at(-1 * D) };
    expect(accessStateOf({ profile: direct }, NOW)).toMatchObject({ state: 'lapsed', endedAt: at(-1 * D) });
  });

  it('an ended referral / complimentary grant or winner days → lapsed; the latest end wins', () => {
    expect(accessStateOf({ profile: free, grants: [{ expires_at: at(-2 * D), revoked_at: null }] }, NOW)).toMatchObject({ state: 'lapsed', endedAt: at(-2 * D) });
    expect(accessStateOf({ profile: free, grants: [{ expires_at: at(10 * D), revoked_at: at(-1 * D) }] }, NOW)).toMatchObject({ state: 'lapsed', endedAt: at(-1 * D) });
    expect(accessStateOf({ profile: free, winnerEnds: [at(-6 * D)], passEnds: [at(-1 * D)] }, NOW)).toMatchObject({ state: 'pass_ended', endedAt: at(-1 * D) });
    const trialThenPass: AccessProfile = { ...free, subscription_platform: 'app_store', subscription_expires_at: at(-10 * D), trial_started_at: at(-17 * D), trial_ends_at: at(-10 * D) };
    expect(accessStateOf({ profile: trialThenPass, passEnds: [at(-2 * D)] }, NOW).state).toBe('pass_ended');
    expect(accessStateOf({ profile: trialThenPass, passEnds: [at(-12 * D)] }, NOW).state).toBe('trial_ended');
  });

  it('a running grant never reads as ended', () => {
    expect(accessStateOf({ profile: free, grants: [{ expires_at: at(3 * D), revoked_at: null }] }, NOW).state).toBe('free');
  });
});

describe('startedWhilePro (offline start / outbox replay after the end)', () => {
  const ended = { state: 'trial_ended' as const, endedAt: at(-6 * H) };
  it('a session started before the end (15 min skew) may still be created', () => {
    expect(startedWhilePro(at(-7 * H), ended, NOW)).toBe(true);
    expect(startedWhilePro(at(-6 * H + 10 * 60_000), ended, NOW)).toBe(true);
  });
  it('after the end, without a start time, never-Pro users, or a future start → no', () => {
    expect(startedWhilePro(at(-5 * H), ended, NOW)).toBe(false);
    expect(startedWhilePro(null, ended, NOW)).toBe(false);
    expect(startedWhilePro(at(-7 * H), { state: 'free', endedAt: null }, NOW)).toBe(false);
    expect(startedWhilePro(at(2 * H), { state: 'pass_ended', endedAt: at(3 * H) }, NOW)).toBe(false);
  });
});

describe('endedSheetSeen', () => {
  it('false until acknowledged after the end; a later end re-arms it; nothing to announce → true', () => {
    expect(endedSheetSeen('trial_ended', at(-D), null, true)).toBe(false);
    expect(endedSheetSeen('trial_ended', at(-D), at(-H), true)).toBe(true);
    expect(endedSheetSeen('pass_ended', at(-H), at(-D), true)).toBe(false);
    expect(endedSheetSeen('free', null, null, true)).toBe(true);
    expect(endedSheetSeen('pro', null, null, false)).toBe(true);
    // Gate open (workouts_training free / no row): nothing was taken away.
    expect(endedSheetSeen('trial_ended', at(-D), null, false)).toBe(true);
  });
});

describe('planSnapshotOf', () => {
  const plan = (over: Record<string, unknown>) => ({ id: 'p1', name: 'Full Body 3x', status: 'active', schedule_mode: 'rotation' as const, rotation_index: 1, started_on: '2026-12-01', updated_at: '2026-12-09T00:00:00Z', ...over });
  const days = [
    { id: 'd1', plan_id: 'p1', name: 'Full Body A', position: 0, weekday: 1 },
    { id: 'd2', plan_id: 'p1', name: 'Full Body B', position: 1, weekday: 3 },
  ];
  it('rotation: the day at rotation_index; week number from started_on', () => {
    expect(planSnapshotOf([plan({})], days, '2026-12-11')).toEqual({ has_plan: true, plan_id: 'p1', plan_name: 'Full Body 3x', next_day_id: 'd2', next_day_name: 'Full Body B', week_number: 2 });
  });
  it('fixed: today’s weekday day, else the next one; archived plans do not count', () => {
    expect(planSnapshotOf([plan({ schedule_mode: 'fixed' })], days, '2026-12-14').next_day_name).toBe('Full Body A'); // Monday
    expect(planSnapshotOf([plan({ schedule_mode: 'fixed' })], days, '2026-12-11').next_day_name).toBe('Full Body A'); // Fri → next Mon
    expect(planSnapshotOf([plan({ status: 'archived' })], days, '2026-12-11')).toEqual(NO_PLAN);
  });
});

describe('toBlock (GET /entitlements workouts_access)', () => {
  const loaded = (result: LoadedAccess['result'], trialEligible = true): LoadedAccess => ({ result, profile: null, trialEligible });
  const base = { endedAt: null, passEndsAt: null, trialEndsAt: null, trialDaysLeft: null };
  const plan = { has_plan: true, plan_id: 'p1', plan_name: 'Full Body', next_day_id: 'd1', next_day_name: 'Full Body A', week_number: 2 };

  it('trial: trial_days_left only; no ended fields', () => {
    const b = toBlock(loaded({ ...base, state: 'trial', trialDaysLeft: 6 }, false), plan, { locked: false, trialDays: 7, seenAt: null });
    expect(b).toEqual({ state: 'trial', trial_eligible: false, trial_days: 7, trial_days_left: 6, has_plan: true, plan_name: 'Full Body', next_day_name: 'Full Body A', ended_sheet_seen: true, locked: false });
  });
  it('trial_ended: ended_at + the sheet flag; pass: pass_ends_at', () => {
    const ended = toBlock(loaded({ ...base, state: 'trial_ended', endedAt: at(-D) }, false), plan, { locked: true, trialDays: 7, seenAt: null });
    expect(ended).toMatchObject({ state: 'trial_ended', ended_at: at(-D), ended_sheet_seen: false, locked: true });
    expect(ended).not.toHaveProperty('trial_days_left');
    const pass = toBlock(loaded({ ...base, state: 'pass', passEndsAt: at(5 * H) }), NO_PLAN, { locked: false, trialDays: 7, seenAt: null });
    expect(pass).toMatchObject({ state: 'pass', pass_ends_at: at(5 * H), has_plan: false, plan_name: null, next_day_name: null });
    expect(pass).not.toHaveProperty('ended_at');
  });
});

describe('workoutPaywall — 403 payloads', () => {
  it('workout_start / workout_plan_save: contract copy, trial-aware cta, never a hard-coded 7', () => {
    expect(workoutPaywall('workout_start', { trialEligible: true, trialDays: 3 })).toEqual({
      trigger: 'workout_start',
      headline: 'Start training with Pro',
      bullets: ['Guided sessions with form demos and rest timer', 'Plans that fit your equipment and days', 'Next weights set for you after every session'],
      cta: 'Start 3-day free trial',
      trial_eligible: true,
      trial_days: 3,
    });
    expect(workoutPaywall('workout_plan_save', { trialEligible: false, trialDays: 7 })).toMatchObject({ headline: 'Save your plan with Pro', cta: 'Subscribe', trial_eligible: false });
    // Unknown eligibility → never promise a trial.
    expect(workoutPaywall('workout_start').cta).toBe('Subscribe');
  });
  it('the pre-1.2.0 triggers keep their copy (old clients)', () => {
    for (const t of WORKOUT_PAYWALL_TRIGGERS.filter((x) => x !== 'workout_start' && x !== 'workout_plan_save')) {
      const p = workoutPaywall(t, { trialEligible: true, trialDays: 7 });
      expect(p.cta).toBe('Unlock Fitzy Pro');
      expect(p.bullets).toEqual([...WORKOUT_PAYWALL_BULLETS]);
      expect(p).not.toHaveProperty('trial_eligible');
    }
  });
});

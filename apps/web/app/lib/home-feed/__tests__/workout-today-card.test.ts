import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));

import { targetText, workoutCardEnabled, workoutTodayCardProps } from '@/lib/workouts/home-card';
import type { Prescription, TodayResponse, WorkoutTodayCardProps } from '@/lib/workouts/types';

import { buildCandidates, parseClientCards } from '../candidates';
import { DEFAULT_ORDER } from '../catalog';
import { composeFeed } from '../compose';
import { buildFeedContext, type ContextLoaders } from '../context';


import { IOS_CARDS, SPEC_SUPPORT, makeCtx, types } from './helpers';

// docs/WORKOUTS_SPEC.md §3.12.8 — the workout_today@1 home card.

const NEW_CLIENT = parseClientCards(`${IOS_CARDS},workout_today@1`);

const ref = (name: string) => ({
  id: name,
  slug: null,
  name,
  tracking_type: 'weight_reps' as const,
  movement_pattern: null,
  primary_muscle_groups: [],
  secondary_muscle_groups: [],
  equipment_needed: [],
  level: null,
  mechanic: null,
  laterality: null,
  is_core: true,
  is_custom: false,
  has_media: false,
  has_animation: false,
  thumbnail_url: null,
  animation_url: null,
});

function rx(name: string, over: Partial<Prescription> = {}, load: Partial<Prescription['load']> = {}): Prescription {
  return {
    plan_exercise_id: `pe-${name}`,
    position: 0,
    superset_group: null,
    is_main: true,
    exercise: ref(name),
    target_sets: 3,
    rep_min: 8,
    rep_max: 12,
    target_seconds: null,
    target_rir: 2,
    rest_seconds: 120,
    progression_rule: 'double',
    load: { mode: 'last_time', weight_kg: 60, display_unit: 'kg', display_weight: 60, reason: null, reason_text: null, locked: false, ...load },
    sets: [],
    last_time: null,
    caution: null,
    dropped: false,
    ...over,
  };
}

function today(over: Partial<TodayResponse>): TodayResponse {
  return {
    date: '2026-12-07',
    kind: 'workout',
    plan: { id: 'p1', name: 'Full Body 3x', source: 'template', week_number: 2, is_deload_week: false },
    day: { id: 'd2', name: 'Full Body B', position: 1, focus_muscles: ['hamstrings', 'lats'], estimated_minutes: 50, shortened_to_minutes: null },
    exercises: [rx('Bench'), rx('Plank', { rep_min: null, rep_max: null, target_seconds: 30 }, { mode: 'none', display_weight: null }), rx('Row', { dropped: true }), rx('Squat', {}, { mode: 'calibrate', display_weight: null }), rx('Curl')],
    next: null,
    active_session: null,
    recovery: null,
    auto_targets: { enabled: false, locked: true },
    actions: { can_shorten: true, can_swap: true, can_skip: true },
    ...over,
  };
}

const PROPS: WorkoutTodayCardProps = {
  kind: 'workout',
  day_name: 'Full Body B',
  focus_muscles: ['hamstrings', 'lats'],
  estimated_minutes: 50,
  preview: [
    { name: 'Bench', target_text: '3 × 8–12 · 60 kg' },
    { name: 'Plank', target_text: '3 × 30 s' },
    { name: 'Squat', target_text: '3 × 8–12' },
  ],
  active_session_id: null,
  plan_day_id: 'd2',
};

afterEach(() => {
  delete process.env.HOME_FEED_WORKOUT_CARD;
  delete process.env.WORKOUTS_ENABLED;
});

describe('workout_today props', () => {
  it('workout: ≤ 3 non-dropped exercises; weights only from engine / last time, never invented', () => {
    expect(workoutTodayCardProps(today({}), { noPlanSnoozed: false })).toEqual(PROPS);
    expect(targetText(rx('x', { rep_min: 5, rep_max: 5 }))).toBe('3 × 5 · 60 kg');
    expect(targetText(rx('x', {}, { locked: true }))).toBe('3 × 8–12');
    expect(targetText(rx('x', {}, { display_unit: 'lb', display_weight: 132.5 }))).toBe('3 × 8–12 · 132.5 lb');
  });

  it('in_progress carries the live session; no_plan is a door, snoozed for 7 days after a dismissal', () => {
    const live = workoutTodayCardProps(
      today({ kind: 'in_progress', day: null, exercises: [], active_session: { client_session_id: 'cs1', id: 'log1', started_at: '…', plan_day_id: 'd2', day_name: 'Full Body B' } }),
      { noPlanSnoozed: false }
    );
    expect(live).toMatchObject({ kind: 'in_progress', day_name: 'Full Body B', active_session_id: 'cs1', plan_day_id: 'd2', preview: [] });
    const door = today({ kind: 'no_plan', plan: null, day: null, exercises: [] });
    expect(workoutTodayCardProps(door, { noPlanSnoozed: false })).toMatchObject({ kind: 'no_plan', day_name: null, preview: [] });
    expect(workoutTodayCardProps(door, { noPlanSnoozed: true })).toBeNull();
  });

  it('rest / done / skipped / needs_profile → no card', () => {
    for (const kind of ['rest', 'done', 'skipped', 'needs_profile'] as const) {
      expect(workoutTodayCardProps(today({ kind }), { noPlanSnoozed: false })).toBeNull();
    }
  });

  it('kill switches', () => {
    expect(workoutCardEnabled()).toBe(true);
    process.env.HOME_FEED_WORKOUT_CARD = 'false';
    expect(workoutCardEnabled()).toBe(false);
    delete process.env.HOME_FEED_WORKOUT_CARD;
    process.env.WORKOUTS_ENABLED = 'false';
    expect(workoutCardEnabled()).toBe(false);
  });
});

describe('workout_today in the feed', () => {
  it('never sent to clients that did not declare it; not in the shipped fallback order', () => {
    const { response } = composeFeed({ support: SPEC_SUPPORT, ctx: makeCtx({ workoutToday: PROPS }) });
    expect(types(response.cards)).not.toContain('workout_today');
    expect(DEFAULT_ORDER).not.toContain('workout_today');
  });

  it('declared → right under header/campaign, before hydration, dismissible, with props', () => {
    const { response } = composeFeed({
      support: NEW_CLIENT,
      ctx: makeCtx({ workoutToday: PROPS, campaign: { present: true, slug: 'hold_the_line', phase: 'live' } }),
    });
    const order = types(response.cards);
    expect(order.indexOf('workout_today')).toBeGreaterThan(order.indexOf('campaign'));
    expect(order.indexOf('workout_today')).toBeLessThan(order.indexOf('hydration'));
    expect(response.cards.find((c) => c.type === 'workout_today')).toEqual({
      id: 'workout_today',
      type: 'workout_today',
      version: 1,
      props: { ...PROPS },
      dismissible: true,
    });
  });

  it('no props (nothing due / unknown / no context) → suppressed', () => {
    expect(buildCandidates(makeCtx({ workoutToday: null }), NEW_CLIENT).suppressed.map((c) => c.type)).toContain('workout_today');
    expect(buildCandidates(null, NEW_CLIENT).suppressed.map((c) => c.type)).toContain('workout_today');
  });

  it('the context loads Today only for clients that declare the card', async () => {
    const workoutToday = vi.fn(async () => PROPS);
    const loaders: ContextLoaders = {
      campaign: async () => ({ present: false, slug: null, phase: null }),
      referralProgramEnabled: async () => false,
      subscriptionsEnabled: async () => true,
      activeCircleCount: async () => 0,
      checkedIn: async () => false,
      waterTodayMl: async () => 0,
      workoutToday,
    };
    const info = { platform: 'ios' as const, appVersion: '1.2.0', appBuild: 1, clientTimezone: 'America/New_York' };
    const profile = { id: 'u1', timezone: 'America/New_York', created_at: '2026-01-01T00:00:00Z' } as never;
    const off = await buildFeedContext(profile, info, { loaders });
    expect(workoutToday).not.toHaveBeenCalled();
    expect(off.workoutToday).toBeUndefined();
    const on = await buildFeedContext(profile, info, { loaders, wantWorkoutToday: true });
    expect(on.workoutToday).toEqual(PROPS);
  });
});

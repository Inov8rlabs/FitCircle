/**
 * CommitmentService training-profile prefill and QuickSaveService commitment flavouring,
 * against an in-memory DB with the written values checked against what production accepts.
 *
 * Both shipped broken with green tests (2026-12-21): the prefill wrote goal 'fat_loss' /
 * 'hypertrophy' and 25- or 35-minute sessions, all rejected by the training_profiles CHECKs
 * (and the error was swallowed); and the save card kept saying "day 21 of 21" after the
 * commitment had ended.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', async () => {
  const { getHomeFeedDb } = await import('@/lib/home-feed/__tests__/fake-db');
  return { createAdminSupabase: () => getHomeFeedDb().client() };
});
vi.mock('../../supabase-admin', async () => {
  const { getHomeFeedDb } = await import('@/lib/home-feed/__tests__/fake-db');
  return { createAdminSupabase: () => getHomeFeedDb().client() };
});
vi.mock('../../wave0/flags', () => ({
  Wave0Flags: {
    resolve: async () => ({ master: true, onboardingBlueprint: true, starterSquad: true, quickSave: true, webWorkouts: true }),
  },
}));


import { HomeFeedFakeDb, setHomeFeedDb } from '@/lib/home-feed/__tests__/fake-db';
import { BLUEPRINT_EQUIPMENT, BLUEPRINT_TEMPLATES } from '@/lib/onboarding/blueprint';
import { EQUIPMENT_PROFILE_KEYS, SESSION_MINUTES, TRAINING_GOALS } from '@/lib/workouts/types';

import snapshot from '../../../../__tests__/fixtures/db-schema-snapshot.json';
import { CommitmentService, toSessionMinutes, toTrainingGoal } from '../commitment-service';
import { QuickSaveService } from '../quick-save-service';

const relations = snapshot.relations as Record<string, string[]>;
const U = '11111111-1111-4111-8111-111111111111';
const ONBOARDING_GOALS = ['lose_weight', 'eat_healthier', 'build_muscle', 'stay_active'];

let db: HomeFeedFakeDb;

beforeEach(() => {
  db = new HomeFeedFakeDb();
  Object.assign(db.tables, {
    user_commitments: [], training_profiles: [], streak_claims: [], exercise_logs: [],
    quick_save_logs: [], home_feed_events: [], engagement_streaks: [],
  });
  db.unique.training_profiles = ['user_id'];
  setHomeFeedDb(db);
});

describe('training profile values the table accepts', () => {
  it('maps every onboarding goal to a TRAINING_GOALS value', () => {
    for (const goal of [...ONBOARDING_GOALS, 'weight_loss', 'muscle_gain', 'get_stronger', 'anything else']) {
      expect(TRAINING_GOALS).toContain(toTrainingGoal(goal));
    }
    expect(toTrainingGoal('build_muscle')).toBe('build_muscle');
    expect(toTrainingGoal('lose_weight')).toBe('general_fitness');
  });

  it('snaps every blueprint session length to a SESSION_MINUTES value', () => {
    for (const t of Object.values(BLUEPRINT_TEMPLATES)) expect(SESSION_MINUTES).toContain(toSessionMinutes(t.sessionMinutes));
    expect(toSessionMinutes(25)).toBe(30);
    expect(toSessionMinutes(35)).toBe(30);
    expect(toSessionMinutes(45)).toBe(45);
    expect(toSessionMinutes(5)).toBe(20);
    expect(toSessionMinutes(500)).toBe(90);
  });
});

describe('CommitmentService.save', () => {
  const NOW = new Date('2026-12-26T15:00:00Z');

  it.each(ONBOARDING_GOALS.flatMap((goal) => BLUEPRINT_EQUIPMENT.map((equipment) => [goal, equipment] as const)))(
    'prefills a training profile production would accept (%s, %s)',
    async (goal, equipment) => {
      const view = await CommitmentService.save(U, { goal, equipment }, 'America/New_York', NOW);
      expect(view).toMatchObject({ status: 'active', dayNumber: 1, durationDays: 21 });

      const [profile] = db.rows('training_profiles');
      expect(profile).toBeDefined();
      // (`id` is added by the fake DB on insert; training_profiles is keyed by user_id.)
      expect(Object.keys(profile).filter((k) => k !== 'id' && !relations.training_profiles.includes(k))).toEqual([]);
      expect(TRAINING_GOALS).toContain(profile.goal);
      expect(SESSION_MINUTES).toContain(profile.session_minutes);
      expect(EQUIPMENT_PROFILE_KEYS).toContain(profile.active_equipment_profile);
      expect(profile.days_per_week).toBeGreaterThanOrEqual(1);
      expect(profile.days_per_week).toBeLessThanOrEqual(7);
    }
  );

  it('never overwrites a training profile the user already has', async () => {
    db.rows('training_profiles').push({ user_id: U, goal: 'get_stronger', session_minutes: 60, days_per_week: 5 });
    await CommitmentService.save(U, { goal: 'lose_weight', equipment: 'bodyweight' }, 'America/New_York', NOW);
    expect(db.rows('training_profiles')).toMatchObject([{ user_id: U, goal: 'get_stronger', session_minutes: 60, days_per_week: 5 }]);
  });
});

describe('QuickSaveService and an ended commitment', () => {
  const profile = { id: U };
  const commit = (start: string, end: string) =>
    db.rows('user_commitments').push({
      id: 'c1', user_id: U, commitment_key: 'beat_quitters_2027', goal: 'lose_weight', template_key: 'express_30', equipment: 'bodyweight',
      days_per_week: 3, duration_days: 21, start_date: start, end_date: end, timezone: 'America/New_York',
      status: 'active', // the stored status never changes; it is only hydrated as completed past end_date
      committed_at: `${start}T15:00:00Z`,
    });
  const info = (localDate: string) => ({
    platform: 'ios' as const, appVersion: '1.2.1', timezone: 'America/New_York', localDate, localHour: 20, checkedInToday: false,
  });

  it('flavours the evening card with the day while the commitment is live', async () => {
    commit('2026-12-01', '2026-12-21');
    const card = await QuickSaveService.feedCard(profile, info('2026-12-10'), new Date('2026-12-11T01:00:00Z'));
    expect(card).toMatchObject({ reason: 'evening_save', commitment_day: 10, commitment_total_days: 21, title: 'Save day 10 of 21' });
  });

  it('shows no "day 21 of 21" card once the commitment has ended', async () => {
    commit('2026-12-01', '2026-12-21');
    // Dec 30, 8 pm, no streak: with no live commitment there is nothing to save, so no card.
    expect(await QuickSaveService.feedCard(profile, info('2026-12-30'), new Date('2026-12-31T01:00:00Z'))).toBeNull();

    // With a streak the evening card still shows, as the plain one.
    db.rows('engagement_streaks').push({ user_id: U, current_streak: 4 });
    db.rows('streak_claims').push({ user_id: U, claim_date: '2026-12-29' });
    const card = await QuickSaveService.feedCard(profile, info('2026-12-30'), new Date('2026-12-31T01:00:00Z'));
    expect(card).toMatchObject({ reason: 'evening_save', commitment_day: null, commitment_total_days: null, title: 'Lock in today in 5 minutes' });
  });
});

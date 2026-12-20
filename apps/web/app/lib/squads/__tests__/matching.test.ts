import { describe, expect, it } from 'vitest';

import {
  cohortKeyForDate,
  pickBestPod,
  spotsFilledBand,
  squadDateRange,
  trackForGoal,
  type CandidatePod,
} from '../matching';

describe('Wave 0 Starter Squad matching', () => {
  it('maps onboarding goals to deterministic squad tracks', () => {
    expect(trackForGoal('lose_weight')).toBe('weight_loss_reset');
    expect(trackForGoal('weight_loss')).toBe('weight_loss_reset');
    expect(trackForGoal('build_muscle')).toBe('strength_starter');
    expect(trackForGoal('eat_healthier')).toBe('steps_and_protein');
    expect(trackForGoal('stay_active')).toBe('consistency_habit');
    expect(trackForGoal(null)).toBe('consistency_habit');
  });

  it('computes stable ISO-week cohort keys and inclusive 21-day date ranges', () => {
    expect(cohortKeyForDate('2026-12-28')).toBe('fresh_start_2026_w53');
    expect(cohortKeyForDate('2027-01-04')).toBe('fresh_start_2027_w01');
    expect(cohortKeyForDate('2027-01-10')).toBe('fresh_start_2027_w01');
    expect(squadDateRange('2027-01-01')).toEqual({ firstDay: '2027-01-01', lastDay: '2027-01-21' });
  });

  it('fills pods with 3–7 members first and ignores full or stale pods', () => {
    const pods: CandidatePod[] = [
      { id: 'full', name: 'Full', memberCount: 8, maxMembers: 8, startDate: '2027-01-02', endDate: '2027-01-22' },
      { id: 'stale', name: 'Stale', memberCount: 5, maxMembers: 8, startDate: '2026-12-25', endDate: '2027-01-14' },
      { id: 'small', name: 'Small', memberCount: 2, maxMembers: 8, startDate: '2027-01-02', endDate: '2027-01-22' },
      { id: 'mid', name: 'Mid', memberCount: 5, maxMembers: 8, startDate: '2027-01-01', endDate: '2027-01-21' },
      { id: 'almost', name: 'Almost', memberCount: 7, maxMembers: 8, startDate: '2027-01-02', endDate: '2027-01-22' },
    ];
    expect(pickBestPod(pods, '2027-01-03')?.id).toBe('almost');
  });

  it('buckets spots_filled cleanly for privacy-safe analytics', () => {
    expect(spotsFilledBand(0)).toBe('0');
    expect(spotsFilledBand(2)).toBe('1_3');
    expect(spotsFilledBand(5)).toBe('4_6');
    expect(spotsFilledBand(7)).toBe('7_plus');
  });
});

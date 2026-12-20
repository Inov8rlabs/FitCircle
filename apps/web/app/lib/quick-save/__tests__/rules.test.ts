import { describe, expect, it } from 'vitest';

import { buildQuickSaveCard, commitmentDayBand } from '../rules';

const baseInput = {
  enabled: true,
  checkedInToday: false,
  alreadySavedToday: false,
  dismissedToday: false,
  missedYesterday: false,
  hasPriorActivity: true,
  localHour: 12,
  currentStreak: 4,
  commitmentDay: 9,
  commitmentTotalDays: 21,
};

describe('Wave 0 Quick Save card rules', () => {
  it('hides when disabled, already checked in, already saved, or dismissed', () => {
    expect(buildQuickSaveCard({ ...baseInput, enabled: false, missedYesterday: true })).toBeNull();
    expect(buildQuickSaveCard({ ...baseInput, checkedInToday: true, missedYesterday: true })).toBeNull();
    expect(buildQuickSaveCard({ ...baseInput, alreadySavedToday: true, missedYesterday: true })).toBeNull();
    expect(buildQuickSaveCard({ ...baseInput, dismissedToday: true, missedYesterday: true })).toBeNull();
  });

  it('triggers missed_yesterday only for users with prior activity', () => {
    expect(buildQuickSaveCard({ ...baseInput, missedYesterday: true, hasPriorActivity: false })).toBeNull();
    const card = buildQuickSaveCard({ ...baseInput, missedYesterday: true, hasPriorActivity: true });
    expect(card).not.toBeNull();
    expect(card?.reason).toBe('missed_yesterday');
    expect(card?.commitment_day).toBe(9);
    expect(card?.actions).toHaveLength(3);
  });

  it('triggers evening_save at 17:00+ when user has an active commitment or streak >= 2', () => {
    expect(buildQuickSaveCard({ ...baseInput, localHour: 16 })).toBeNull();
    expect(buildQuickSaveCard({ ...baseInput, localHour: 18, currentStreak: 1, commitmentDay: null, commitmentTotalDays: null })).toBeNull();
    const card = buildQuickSaveCard({ ...baseInput, localHour: 18 });
    expect(card?.reason).toBe('evening_save');
    expect(card?.title).toContain('day 9 of 21');
  });

  it('contains zero emoji across all returned copy', () => {
    const c1 = buildQuickSaveCard({ ...baseInput, missedYesterday: true });
    const c2 = buildQuickSaveCard({ ...baseInput, localHour: 19 });
    const serialized = JSON.stringify([c1, c2]);
    expect(serialized).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it('buckets commitment day bands cleanly', () => {
    expect(commitmentDayBand(null)).toBe('none');
    expect(commitmentDayBand(3)).toBe('d1_7');
    expect(commitmentDayBand(11)).toBe('d8_14');
    expect(commitmentDayBand(21)).toBe('d15_21');
    expect(commitmentDayBand(25)).toBe('d22_plus');
  });
});

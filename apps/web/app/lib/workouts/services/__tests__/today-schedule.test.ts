import { describe, expect, it } from 'vitest';

import { isDeloadWeek, isoWeekday, nextFixedDay, planWeekNumber, resolveSchedule, type ScheduleInput } from '../today-schedule';

const days = [
  { id: 'a', position: 0, name: 'A', weekday: null },
  { id: 'b', position: 1, name: 'B', weekday: null },
  { id: 'c', position: 2, name: 'C', weekday: null },
];
const fixedDays = [
  { id: 'mon', position: 0, name: 'Push', weekday: 1 },
  { id: 'wed', position: 1, name: 'Pull', weekday: 3 },
  { id: 'fri', position: 2, name: 'Legs', weekday: 5 },
];

// 2026-12-07 is a Monday.
const base: ScheduleInput = {
  today: '2026-12-07',
  schedule_mode: 'rotation',
  rotation_index: 0,
  today_override: null,
  skipped_on: null,
  days,
  in_progress: false,
  done_today: false,
};

describe('isoWeekday', () => {
  it('Monday = 1 … Sunday = 7', () => {
    expect(isoWeekday('2026-12-07')).toBe(1);
    expect(isoWeekday('2026-12-09')).toBe(3);
    expect(isoWeekday('2026-12-13')).toBe(7);
  });
});

describe('resolveSchedule — rotation (§5.1)', () => {
  it('rotation_index picks the day; next = following day, no date', () => {
    const r = resolveSchedule({ ...base, rotation_index: 1 });
    expect(r.kind).toBe('workout');
    expect(r.day?.id).toBe('b');
    expect(r.next).toEqual({ day: days[2], date: null });
  });

  it('wraps rotation_index mod n', () => {
    expect(resolveSchedule({ ...base, rotation_index: 4 }).day?.id).toBe('b');
    expect(resolveSchedule({ ...base, rotation_index: 2 }).next?.day.id).toBe('a');
  });

  it('in-progress session wins over everything', () => {
    expect(resolveSchedule({ ...base, in_progress: true, done_today: true }).kind).toBe('in_progress');
  });

  it('done today → done; next = the (already advanced) rotation day', () => {
    const r = resolveSchedule({ ...base, done_today: true, rotation_index: 2 });
    expect(r.kind).toBe('done');
    expect(r.next?.day.id).toBe('c');
  });

  it('Not today → skipped; next = the same day tomorrow; rotation untouched', () => {
    const r = resolveSchedule({ ...base, skipped_on: '2026-12-07', rotation_index: 1 });
    expect(r.kind).toBe('skipped');
    expect(r.next).toEqual({ day: days[1], date: '2026-12-08' });
  });

  it('a stale skip (yesterday) is ignored', () => {
    expect(resolveSchedule({ ...base, skipped_on: '2026-12-06' }).kind).toBe('workout');
  });

  it('swap-day override dated today returns that day; stale overrides are ignored', () => {
    const swapped = resolveSchedule({ ...base, today_override: { date: '2026-12-07', plan_day_id: 'c' } });
    expect(swapped.day?.id).toBe('c');
    expect(swapped.next?.day.id).toBe('a');
    const stale = resolveSchedule({ ...base, today_override: { date: '2026-12-06', plan_day_id: 'c' } });
    expect(stale.day?.id).toBe('a');
  });

  it('skip beats a swap the same day', () => {
    const r = resolveSchedule({
      ...base,
      skipped_on: '2026-12-07',
      today_override: { date: '2026-12-07', plan_day_id: 'c' },
    });
    expect(r.kind).toBe('skipped');
  });
});

describe('resolveSchedule — fixed (§5.1)', () => {
  const fixed: ScheduleInput = { ...base, schedule_mode: 'fixed', days: fixedDays };

  it('weekday match → workout; next is the next weekday with its date', () => {
    const r = resolveSchedule(fixed);
    expect(r.kind).toBe('workout');
    expect(r.day?.id).toBe('mon');
    expect(r.next).toEqual({ day: fixedDays[1], date: '2026-12-09' });
  });

  it('no day today → rest with next.date', () => {
    const r = resolveSchedule({ ...fixed, today: '2026-12-08' });
    expect(r.kind).toBe('rest');
    expect(r.day).toBeNull();
    expect(r.next).toEqual({ day: fixedDays[1], date: '2026-12-09' });
  });

  it('next wraps to the following week', () => {
    expect(nextFixedDay(fixedDays, '2026-12-12')).toEqual({ day: fixedDays[0], date: '2026-12-14' });
  });

  it('swap day on a rest day trains that day', () => {
    const r = resolveSchedule({ ...fixed, today: '2026-12-08', today_override: { date: '2026-12-08', plan_day_id: 'fri' } });
    expect(r.kind).toBe('workout');
    expect(r.day?.id).toBe('fri');
  });
});

describe('week number + deload week (§5.2)', () => {
  it('week_number = floor(days / 7) + 1', () => {
    expect(planWeekNumber(null, '2026-12-07')).toBeNull();
    expect(planWeekNumber('2026-12-07', '2026-12-07')).toBe(1);
    expect(planWeekNumber('2026-11-30', '2026-12-07')).toBe(2);
    expect(planWeekNumber('2026-12-10', '2026-12-07')).toBe(1);
  });

  it('every deload_every_weeks-th week, unless a deload in the last 21 days', () => {
    const input = { today: '2026-12-07', started_on: '2026-11-02', deload_every_weeks: 6, deload_week_of: null, last_deload_at: null };
    expect(planWeekNumber(input.started_on, input.today)).toBe(6);
    expect(isDeloadWeek(input)).toBe(true);
    expect(isDeloadWeek({ ...input, last_deload_at: '2026-11-25' })).toBe(false);
    expect(isDeloadWeek({ ...input, last_deload_at: '2026-11-01' })).toBe(true);
    expect(isDeloadWeek({ ...input, deload_every_weeks: null })).toBe(false);
    expect(isDeloadWeek({ ...input, today: '2026-12-14' })).toBe(false);
  });

  it('an accepted deload_week proposal for this Monday', () => {
    expect(
      isDeloadWeek({ today: '2026-12-09', started_on: '2026-12-01', deload_every_weeks: null, deload_week_of: '2026-12-07', last_deload_at: null })
    ).toBe(true);
  });
});

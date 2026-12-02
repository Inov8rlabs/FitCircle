import { describe, expect, it } from 'vitest';

import { circleDays, circleViewFor, endedEverywhere, pastLastDay, phaseOn, startedAnywhere } from '../circle-days';

// Nov steps challenge as stored: 2026-11-02 00:00+00 → 2026-11-30 00:00+00 (end = last day, inclusive).
const START = '2026-11-02 00:00:00+00';
const END = '2026-11-30 00:00:00+00';

describe('circle days: end_date is the inclusive last day', () => {
  it('reads first/last day from the date part, whatever the stored time', () => {
    expect(circleDays(START, END)).toEqual({ first_day: '2026-11-02', last_day: '2026-11-30', total_days: 29 });
    expect(circleDays('2026-10-01T00:00:00Z', '2026-10-31T23:59:59Z').last_day).toBe('2026-10-31');
    expect(circleDays('2026-10-05', '2026-10-01').last_day).toBe('2026-10-05'); // never before the start
  });

  it('Nov 30 still counts in Toronto at 7pm (the old bug ended it at 00:00Z)', () => {
    const v = circleViewFor(START, END, 'America/Toronto', new Date('2026-12-01T00:30:00Z')); // Nov 30, 7:30pm ET
    expect(v.today).toBe('2026-11-30');
    expect(v.status).toBe('active');
    expect(v.days_remaining).toBe(1);
  });

  it('completes after local midnight at the end of the last day', () => {
    expect(circleViewFor(START, END, 'America/Toronto', new Date('2026-12-01T05:01:00Z')).status).toBe('completed');
    expect(circleViewFor(START, END, 'Asia/Kolkata', new Date('2026-11-30T18:31:00Z')).status).toBe('completed'); // Dec 1 00:01 IST
    expect(circleViewFor(START, END, 'Asia/Kolkata', new Date('2026-11-30T18:00:00Z')).status).toBe('active'); // Nov 30 23:30 IST
  });

  it('is over for the circle only when every member is past the last day', () => {
    const zones = ['America/Toronto', 'Asia/Kolkata'];
    expect(endedEverywhere('2026-11-30', zones, new Date('2026-11-30T20:00:00Z'))).toBe(false);
    expect(endedEverywhere('2026-11-30', zones, new Date('2026-12-01T05:00:00Z'))).toBe(true);
    // No known zones: UTC-12 decides (latest midnight on Earth).
    expect(endedEverywhere('2026-11-30', [], new Date('2026-12-01T11:00:00Z'))).toBe(false);
    expect(endedEverywhere('2026-11-30', [], new Date('2026-12-01T12:00:00Z'))).toBe(true);
    expect(pastLastDay(END, new Date('2026-12-01T05:00:00Z'))).toBe(false);
  });

  it('upcoming / day counts', () => {
    expect(phaseOn({ first_day: '2026-11-02', last_day: '2026-11-30' }, '2026-11-01')).toBe('upcoming');
    const v = circleViewFor(START, END, 'America/Toronto', new Date('2026-10-31T16:00:00Z'));
    expect(v.status).toBe('upcoming');
    expect(v.days_until_start).toBe(2);
    expect(v.days_remaining).toBe(0);
    expect(circleViewFor(START, END, 'America/Toronto', new Date('2026-11-02T15:00:00Z')).days_remaining).toBe(29);
    expect(startedAnywhere('2026-11-02', new Date('2026-11-01T10:00:00Z'))).toBe(true); // UTC+14 is already on Nov 2
  });
});

import { describe, expect, it } from 'vitest';

import {
  currentRoundOf,
  defaultRoundName,
  lastDayOfMonth,
  nextRoundDefaults,
  pastRoundsOf,
  resolveRoundInput,
  roundParticipants,
  roundViews,
  stepsTemplateId,
} from '../circle-rounds';

const NOV = { start_date: '2026-11-02 00:00:00+00', end_date: '2026-11-30 00:00:00+00', metadata: {} };

describe('next round defaults', () => {
  it('Nov circle seen on Dec 3: December round, Dec 1–31 (synced steps since Dec 1 count)', () => {
    expect(nextRoundDefaults(NOV, '2026-12-03', 10, 8000)).toEqual({
      number: 2,
      name: 'December round',
      first_day: '2026-12-01',
      last_day: '2026-12-31',
      daily_goal_steps: 8000,
      member_count: 10,
      earliest_first_day: '2026-12-01',
      latest_first_day: '2027-01-02',
    });
  });

  it('a long-finished circle starts today with the previous length', () => {
    const d = nextRoundDefaults(NOV, '2027-02-10', 4, null);
    expect(d).toMatchObject({ first_day: '2027-02-10', last_day: '2027-03-10', name: 'Round 2', earliest_first_day: '2027-02-03' });
  });

  it('counts on from the current round number', () => {
    expect(nextRoundDefaults({ ...NOV, metadata: { round: { number: 3, name: 'Jan round' } } }, '2026-12-03', 2, null).number).toBe(4);
  });

  it('helpers', () => {
    expect(defaultRoundName(2, '2027-01-01')).toBe('January round');
    expect(defaultRoundName(5, '2027-01-15')).toBe('Round 5');
    expect(lastDayOfMonth('2028-02-01')).toBe('2028-02-29');
    expect(stepsTemplateId(8000)).toBe('steps-8k-daily');
    expect(stepsTemplateId(7500)).toBeNull();
  });
});

describe('resolveRoundInput', () => {
  const d = nextRoundDefaults(NOV, '2026-12-03', 10, 8000);
  it('omitted fields use the defaults', () => {
    expect(resolveRoundInput({}, d, true)).toEqual({ ok: true, name: 'December round', first_day: '2026-12-01', last_day: '2026-12-31', daily_goal_steps: 8000 });
  });
  it('a moved first day keeps the default length and renames', () => {
    expect(resolveRoundInput({ first_day: '2026-12-15' }, d, true)).toMatchObject({ ok: true, first_day: '2026-12-15', last_day: '2027-01-14', name: 'Round 2' });
  });
  it('rejects overlap with the last round, far future, inverted and too long rounds, bad goals', () => {
    expect(resolveRoundInput({ first_day: '2026-11-30' }, d, true).ok).toBe(false);
    expect(resolveRoundInput({ first_day: '2027-02-01' }, d, true).ok).toBe(false);
    expect(resolveRoundInput({ first_day: '2026-12-05', last_day: '2026-12-04' }, d, true).ok).toBe(false);
    expect(resolveRoundInput({ last_day: '2027-04-30' }, d, true).ok).toBe(false);
    expect(resolveRoundInput({ daily_goal_steps: 500 }, d, true).ok).toBe(false);
  });
  it('a one-day round and non-steps circles (no goal)', () => {
    expect(resolveRoundInput({ first_day: '2026-12-05', last_day: '2026-12-05' }, d, false)).toMatchObject({ ok: true, daily_goal_steps: null });
  });
});

describe('round metadata', () => {
  const meta = {
    round: { number: 2, name: 'December round', opted_out: ['B'], daily_goal_steps: 8000, challenge_id: 'c2' },
    rounds: [{ number: 1, name: 'Round 1', first_day: '2026-11-02', last_day: '2026-11-30', total_days: 29, winner_names: ['Sandy'], wrapup: null }],
  };
  it('reads the current round (round 1 when absent) and history', () => {
    expect(currentRoundOf({})).toMatchObject({ number: 1, name: 'Round 1', opted_out: [] });
    expect(currentRoundOf(meta)).toMatchObject({ number: 2, challenge_id: 'c2', opted_out: ['B'] });
    expect(pastRoundsOf(meta)[0]).toMatchObject({ number: 1, winner_names: ['Sandy'] });
  });
  it('opted-out members are not participants (case-insensitive)', () => {
    expect(roundParticipants(meta, ['a', 'b', 'c'])).toEqual(['a', 'c']);
  });
  it('round views for the viewer', () => {
    const v = roundViews({ start_date: '2026-12-01', end_date: '2026-12-31', metadata: meta }, ['a', 'b', 'c'], 'b');
    expect(v.round).toEqual({ number: 2, name: 'December round', first_day: '2026-12-01', last_day: '2026-12-31', total_days: 31, daily_goal_steps: 8000, participant_count: 2, me_opted_out: true, winner_names: [] });
    expect(v.past_rounds).toEqual([{ number: 1, name: 'Round 1', first_day: '2026-11-02', last_day: '2026-11-30', total_days: 29, winner_names: ['Sandy'], has_results: false }]);
  });
});

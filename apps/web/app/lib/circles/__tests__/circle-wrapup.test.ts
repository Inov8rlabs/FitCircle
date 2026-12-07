import { describe, expect, it } from 'vitest';

import { compactNumber, dateRangeLabel, rankStandings, roundWinners, wrapupFor, type WrapupSnapshot } from '../circle-wrapup';
import { circleWrapupEmail, finishMessage } from '@/lib/email/circle-wrapup-email';

const row = (display_name: string, value: number | null) => ({ display_name, value, user_id: display_name.toLowerCase(), avatar_url: null, days_goal_met: null });

describe('rankStandings', () => {
  it('best first, ties share a rank, no-data members share the last rank', () => {
    const r = rankStandings([row('Cy', 100), row('Al', 300), row('Bo', 300), row('Di', null), row('Ed', null)]);
    expect(r.map((x) => [x.display_name, x.rank])).toEqual([['Al', 1], ['Bo', 1], ['Cy', 3], ['Di', 4], ['Ed', 4]]);
  });
});

describe('labels', () => {
  it('compact numbers and calendar date ranges (no timezone shift)', () => {
    expect(compactNumber(2_015_078)).toBe('2.0M');
    expect(compactNumber(458_982)).toBe('459K');
    expect(compactNumber(9_999)).toBe('9,999');
    expect(dateRangeLabel('2026-11-02', '2026-11-30')).toBe('Nov 2 – Nov 30, 2026');
    expect(dateRangeLabel('2026-12-15', '2027-01-14')).toBe('Dec 15, 2026 – Jan 14, 2027');
  });

  it('finish copy by place', () => {
    expect(finishMessage(1, 10, 27, 29).headline).toBe('You won the circle');
    expect(finishMessage(2, 10, 25, 29).headline).toBe('You finished 2nd of 10');
    expect(finishMessage(5, 10, 10, 29).message).toContain('10 days at your goal');
    expect(finishMessage(9, 10, 0, 29).message).toContain('Showing up');
  });
});

const snap: WrapupSnapshot = {
  version: 1, finalized_at: '2026-12-01T12:00:00Z', first_day: '2026-11-02', last_day: '2026-11-30', total_days: 29,
  metric: { key: 'total_steps', label: 'Total steps', unit: 'steps' }, daily_goal_label: '8,000 steps a day', member_count: 3,
  combined_value: 1_000_000, combined_label: '1.0M steps', combined_goal_days: 40,
  standings: [
    { rank: 1, user_id: 'A', display_name: 'Sandy Shivoham', avatar_url: null, value: 500000, value_label: '500,000 steps', days_goal_met: 25 },
    { rank: 2, user_id: 'B', display_name: 'Minu', avatar_url: null, value: 300000, value_label: '300,000 steps', days_goal_met: 10 },
    { rank: 3, user_id: 'C', display_name: 'Ani <b>', avatar_url: null, value: 200000, value_label: '200,000 steps', days_goal_met: 5 },
  ],
};

describe('wrapupFor', () => {
  it('marks the viewer (case-insensitive) and builds their finish', () => {
    const w = wrapupFor({ id: 'c1', name: 'Nov', type: 'step_count' }, snap, 'b', false);
    expect(w.standings.filter((s) => s.is_me).map((s) => s.display_name)).toEqual(['Minu']);
    expect(w.me).toMatchObject({ rank: 2, of: 3, headline: 'You finished 2nd of 3', days_goal_met: 10, total_days: 29 });
    expect(w.group).toEqual({ members: 3, combined_label: '1.0M steps together' });
  });
  it('non-ranked viewer gets no finish card', () => {
    expect(wrapupFor({ id: 'c1', name: 'Nov', type: 'step_count' }, snap, 'zz', true).me).toBeNull();
  });
});

describe('circleWrapupEmail', () => {
  const email = circleWrapupEmail({
    recipientUserId: 'b', recipientFirstName: 'Minu', circleName: 'Nov steps challenge', dateRange: 'Nov 2 – Nov 30, 2026',
    totalDays: 29, memberCount: 3, dailyGoalLabel: '8,000 steps a day', combinedLabel: '1.0M steps', combinedGoalDays: 40,
    metricLabel: 'Total steps', standings: snap.standings, ctaUrl: 'https://fitcircle.ai/open', unsubscribeUrl: 'https://www.fitcircle.ai/u?t=x', postalAddress: '1 Main St',
  });
  it('personalised subject/preheader, escaped names, unsubscribe + address', () => {
    expect(email.subject).toBe('Nov steps challenge is complete. See the final standings');
    expect(email.preheader).toContain('Sandy Shivoham took 1st');
    expect(email.preheader).toContain('You finished 2nd of 3');
    expect(email.html).toContain('Ani &lt;b&gt;');
    expect(email.html).not.toContain('Ani <b>');
    expect(email.html).toContain('https://www.fitcircle.ai/u?t=x');
    expect(email.html).toContain('1 Main St');
    expect(email.text).toContain('1. Sandy Shivoham: 500,000 steps');
    expect(email.text).toContain('You finished 2nd of 3');
  });
});

describe('winner Pro days (REWARDED_PRO_SPEC §3.5)', () => {
  it('winners = rank 1 with a positive result (ties all win; nobody moved → no winner)', () => {
    expect(roundWinners(snap)).toEqual(['A']);
    const tie = { standings: [{ ...snap.standings[0] }, { ...snap.standings[1], rank: 1, value: 500000 }, snap.standings[2]] };
    expect(roundWinners(tie)).toEqual(['A', 'B']);
    expect(roundWinners({ standings: snap.standings.map((s) => ({ ...s, rank: 1, value: 0 })) })).toEqual([]);
    expect(roundWinners({ standings: snap.standings.map((s) => ({ ...s, rank: 1, value: null })) })).toEqual([]);
  });

  it('winnerReward only for the viewer who won; absent for everyone else and for old snapshots', () => {
    const withRewards: WrapupSnapshot = { ...snap, winner_rewards: { A: { days: 7, granted: true } } };
    expect(wrapupFor({ id: 'c1', name: 'Nov', type: 'step_count' }, withRewards, 'a', false).winnerReward).toEqual({ type: 'pro_days', days: 7, granted: true });
    expect(wrapupFor({ id: 'c1', name: 'Nov', type: 'step_count' }, withRewards, 'b', false)).not.toHaveProperty('winnerReward');
    expect(wrapupFor({ id: 'c1', name: 'Nov', type: 'step_count' }, snap, 'a', false)).not.toHaveProperty('winnerReward');
    // A subscriber who won: badge only.
    const paying: WrapupSnapshot = { ...snap, winner_rewards: { A: { days: 7, granted: false } } };
    expect(wrapupFor({ id: 'c1', name: 'Nov', type: 'step_count' }, paying, 'A', false).winnerReward).toEqual({ type: 'pro_days', days: 7, granted: false });
  });
});

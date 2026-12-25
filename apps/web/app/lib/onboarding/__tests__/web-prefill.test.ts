/**
 * Onboarding prefill from a commitment saved on the web (docs/CONVERSION_SPRINT_SPEC.md §5.11):
 * the pure decision. Each condition is removed alone, and the payload is pinned key by key.
 */
import { describe, expect, it } from 'vitest';

import snapshot from '../../../../__tests__/fixtures/db-schema-snapshot.json';
import { decideWebPrefill, WEB_PREFILL_COMMITMENT_COLUMNS, type WebPrefillCommitmentRow, type WebPrefillFacts } from '../web-prefill';

// A commitment saved on the web on 2 January 2027 (New York), as CommitmentService.save writes it.
const ROW: WebPrefillCommitmentRow = {
  goal: 'build_muscle',
  equipment: 'home_dumbbells',
  days_per_week: 3,
  template_key: 'home_dumbbell_3x',
  start_date: '2027-01-02',
  end_date: '2027-01-22',
  duration_days: 21,
  timezone: 'America/New_York',
  status: 'active',
};
// 3 January 2027, 10:00 in New York: day 2.
const NOW = new Date('2027-01-03T15:00:00Z');

const facts = (over: Partial<WebPrefillFacts> = {}): WebPrefillFacts => ({
  conversion: true,
  enabled: true,
  onboardingCompleted: false,
  savedStep: null,
  commitment: ROW,
  now: NOW,
  ...over,
});

describe('decideWebPrefill', () => {
  it('token, switches on, onboarding open, no saved step, active commitment: the spec payload', () => {
    expect(decideWebPrefill(facts())).toEqual({
      source: 'commitment',
      goal: 'build_muscle',
      equipment: 'home_dumbbells',
      daysPerWeek: 3,
      templateKey: 'home_dumbbell_3x',
      startDate: '2027-01-02',
      dayNumber: 2,
    });
  });

  it('carries exactly seven keys: no body measurement, no activity level, no ids', () => {
    const noisy = { ...ROW, id: 'c-1', user_id: 'u-1', height_cm: 180, weight_kg: 80, activity_level: 'active', committed_at: '2027-01-02T15:00:00Z' };
    const prefill = decideWebPrefill(facts({ commitment: noisy as WebPrefillCommitmentRow }));
    expect(Object.keys(prefill!).sort()).toEqual(['dayNumber', 'daysPerWeek', 'equipment', 'goal', 'source', 'startDate', 'templateKey']);
    expect(JSON.stringify(prefill)).not.toMatch(/height|weight|activity|sex|age|birth|user_id|c-1|u-1/i);
  });

  it.each([
    ['no conversion@1 token', { conversion: false }],
    ['a switch is off', { enabled: false }],
    ['onboarding already completed', { onboardingCompleted: true }],
    ['an onboarding step is saved', { savedStep: 'v3_goal' }],
    ['no commitment', { commitment: null }],
    ['no commitment (undefined)', { commitment: undefined }],
    ['the commitment is completed', { commitment: { ...ROW, status: 'completed' } }],
    ['the commitment is abandoned', { commitment: { ...ROW, status: 'abandoned' } }],
  ] as Array<[string, Partial<WebPrefillFacts>]>)('absent when %s', (_label, over) => {
    expect(decideWebPrefill(facts(over))).toBeNull();
  });

  it('onboarding_completed null or false both count as not completed; a blank step is no step', () => {
    expect(decideWebPrefill(facts({ onboardingCompleted: null }))).not.toBeNull();
    expect(decideWebPrefill(facts({ onboardingCompleted: undefined }))).not.toBeNull();
    expect(decideWebPrefill(facts({ savedStep: '' }))).not.toBeNull();
    expect(decideWebPrefill(facts({ savedStep: '   ' }))).not.toBeNull();
    expect(decideWebPrefill(facts({ savedStep: undefined }))).not.toBeNull();
  });

  describe('dayNumber: from the start date, in the commitment time zone', () => {
    // 2027-01-03T03:00Z is still 2 January in Los Angeles (19:00) and already 3 January in Tokyo (12:00).
    const at = new Date('2027-01-03T03:00:00Z');
    it('Los Angeles: still the start day → day 1', () => {
      expect(decideWebPrefill(facts({ now: at, commitment: { ...ROW, timezone: 'America/Los_Angeles' } }))?.dayNumber).toBe(1);
    });
    it('Tokyo: the next calendar day → day 2', () => {
      expect(decideWebPrefill(facts({ now: at, commitment: { ...ROW, timezone: 'Asia/Tokyo' } }))?.dayNumber).toBe(2);
    });
    it('an unusable stored zone falls back to the column default (New York)', () => {
      for (const timezone of ['Not/AZone', '', null, 7]) {
        // 03:00Z on 3 January is 22:00 on 2 January in New York: day 1.
        expect(decideWebPrefill(facts({ now: at, commitment: { ...ROW, timezone } }))?.dayNumber).toBe(1);
      }
    });
    it('the last day is day 21 and still prefills; the day after, the commitment is over', () => {
      const lastDay = new Date('2027-01-22T15:00:00Z');
      expect(decideWebPrefill(facts({ now: lastDay }))?.dayNumber).toBe(21);
      const dayAfter = new Date('2027-01-23T15:00:00Z');
      expect(decideWebPrefill(facts({ now: dayAfter }))).toBeNull();
      // 04:30Z on the 23rd is still 23:30 on the 22nd in New York.
      expect(decideWebPrefill(facts({ now: new Date('2027-01-23T04:30:00Z') }))?.dayNumber).toBe(21);
    });
    it('never below 1 (a start date that is still tomorrow in the stored zone)', () => {
      expect(decideWebPrefill(facts({ now: new Date('2027-01-01T15:00:00Z') }))?.dayNumber).toBe(1);
    });
    it('a missing duration reads as 21 days', () => {
      expect(decideWebPrefill(facts({ now: new Date('2027-01-22T15:00:00Z'), commitment: { ...ROW, duration_days: null } }))?.dayNumber).toBe(21);
    });
  });

  it('optional columns: an unknown training place or no template reads as null, never a guess', () => {
    expect(decideWebPrefill(facts({ commitment: { ...ROW, equipment: null, template_key: null } }))).toMatchObject({ equipment: null, templateKey: null });
    expect(decideWebPrefill(facts({ commitment: { ...ROW, equipment: 'rowing_machine', template_key: '  ' } }))).toMatchObject({ equipment: null, templateKey: null });
    for (const equipment of ['full_gym', 'home_dumbbells', 'bodyweight']) {
      expect(decideWebPrefill(facts({ commitment: { ...ROW, equipment } }))?.equipment).toBe(equipment);
    }
  });

  it('a row that cannot be used is no prefill (nothing is synthesized)', () => {
    const bad: Array<Partial<WebPrefillCommitmentRow>> = [
      { goal: '' },
      { goal: null },
      { goal: 12 },
      { start_date: null },
      { start_date: 'tomorrow' },
      { start_date: '2027-13-40' },
      { end_date: null },
      { days_per_week: 0 },
      { days_per_week: 8 },
      { days_per_week: 2.5 },
      { days_per_week: null },
    ];
    for (const over of bad) expect(decideWebPrefill(facts({ commitment: { ...ROW, ...over } }))).toBeNull();
  });

  it('accepts the shapes PostgREST can return: a timestamp for a date, a numeric string for a number', () => {
    expect(
      decideWebPrefill(facts({ commitment: { ...ROW, start_date: '2027-01-02T00:00:00+00:00', end_date: '2027-01-22T00:00:00+00:00', days_per_week: '4' } }))
    ).toMatchObject({ startDate: '2027-01-02', daysPerWeek: 4, dayNumber: 2 });
  });

  it('every column it reads exists on user_commitments in the production schema snapshot', () => {
    const columns = (snapshot.relations as Record<string, string[]>).user_commitments;
    expect(columns).toBeDefined();
    for (const column of WEB_PREFILL_COMMITMENT_COLUMNS) expect(columns).toContain(column);
    // The row above uses only those columns, so the fixture cannot drift from the schema either.
    expect(Object.keys(ROW).sort()).toEqual([...WEB_PREFILL_COMMITMENT_COLUMNS].sort());
    // What the web cannot have saved is not there to leak: profiles has no activity-level column.
    expect((snapshot.relations as Record<string, string[]>).profiles).not.toContain('activity_level');
  });
});

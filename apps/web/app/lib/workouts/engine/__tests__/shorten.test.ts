import { describe, expect, it } from 'vitest';

import {
  estimateDayMinutes,
  estimateDaySeconds,
  exerciseSeconds,
  roundUpTo5Minutes,
  shortenDay,
  workSeconds,
  type ShortenExercise,
} from '../shorten';

/** Full Body A (§4.1 / §5.6 worked example). */
const fullBodyA: ShortenExercise[] = [
  { key: 'squat', position: 0, is_main: true, target_sets: 3, rep_max: 8, target_seconds: null, rest_seconds: 150, superset_group: null },
  { key: 'bench', position: 1, is_main: true, target_sets: 3, rep_max: 8, target_seconds: null, rest_seconds: 150, superset_group: null },
  { key: 'row', position: 2, is_main: false, target_sets: 3, rep_max: 12, target_seconds: null, rest_seconds: 90, superset_group: null },
  { key: 'lateral', position: 3, is_main: false, target_sets: 2, rep_max: 15, target_seconds: null, rest_seconds: 60, superset_group: null },
  { key: 'plank', position: 4, is_main: false, target_sets: 2, rep_max: null, target_seconds: 30, rest_seconds: 60, superset_group: null },
];

describe('duration estimate (§5.6)', () => {
  it('work time per set', () => {
    expect(workSeconds({ target_seconds: 30, rep_max: null })).toBe(30);
    expect(workSeconds({ target_seconds: null, rep_max: 6 })).toBe(30);
    expect(workSeconds({ target_seconds: null, rep_max: 8 })).toBe(45);
    expect(workSeconds({ target_seconds: null, rep_max: null })).toBe(45);
  });

  it('worked example: per-exercise seconds and 1755 s → 30 min', () => {
    expect(fullBodyA.map((e) => exerciseSeconds(e, e.rest_seconds))).toEqual([495, 495, 375, 210, 180]);
    expect(estimateDaySeconds(fullBodyA)).toBe(1755);
    expect(estimateDayMinutes(fullBodyA)).toBe(30);
  });

  it('rounds up to 5 minutes; exact multiples stay', () => {
    expect(roundUpTo5Minutes(1800)).toBe(30);
    expect(roundUpTo5Minutes(1801)).toBe(35);
    expect(roundUpTo5Minutes(990)).toBe(20);
    expect(roundUpTo5Minutes(0)).toBe(0);
  });

  it('warm-ups add 85 s each while their exercise is kept', () => {
    const withWarmups = fullBodyA.map((e) => (e.key === 'squat' ? { ...e, warmup_sets: 3 } : e));
    expect(estimateDaySeconds(withWarmups)).toBe(1755 + 255);
    expect(estimateDayMinutes(withWarmups)).toBe(35);
  });

  it('superset rest: 15 s after a non-last exercise of the group', () => {
    const expressA: ShortenExercise[] = [
      { key: 'goblet', position: 0, is_main: true, target_sets: 3, rep_max: 12, target_seconds: null, rest_seconds: 60, superset_group: 1 },
      { key: 'dbbench', position: 1, is_main: true, target_sets: 3, rep_max: 12, target_seconds: null, rest_seconds: 60, superset_group: 1 },
      { key: 'row', position: 2, is_main: false, target_sets: 3, rep_max: 12, target_seconds: null, rest_seconds: 60, superset_group: 2 },
      { key: 'lateral', position: 3, is_main: false, target_sets: 2, rep_max: 15, target_seconds: null, rest_seconds: 60, superset_group: 2 },
      { key: 'plank', position: 4, is_main: false, target_sets: 1, rep_max: null, target_seconds: 30, rest_seconds: 30, superset_group: null },
    ];
    // 225 + 315 + 225 + 210 + 90
    expect(estimateDaySeconds(expressA)).toBe(1065);
    expect(estimateDayMinutes(expressA)).toBeLessThanOrEqual(30);
    // dropping the last member makes the remaining one the group's last
    expect(estimateDaySeconds([...expressA.slice(0, 3), { ...expressA[3], dropped: true } as ShortenExercise, expressA[4]])).toBe(225 + 315 + 315 + 90);
  });
});

describe('shorten to N minutes (§5.6)', () => {
  it('worked example: shorten to 20 drops plank, lateral raise, row', () => {
    const r = shortenDay(fullBodyA, 20);
    expect(r.estimated_minutes).toBe(20);
    expect(r.estimated_seconds).toBe(990);
    expect(r.shortened_to_minutes).toBe(20);
    expect(r.dropped_keys).toEqual(['row', 'lateral', 'plank']);
    expect(r.exercises.filter((e) => !e.dropped).map((e) => e.key)).toEqual(['squat', 'bench']);
    expect(r.exercises.find((e) => e.key === 'squat')!.target_sets).toBe(3);
  });

  it('drops one at a time and stops as soon as it fits', () => {
    const r = shortenDay(fullBodyA, 25);
    expect(r.dropped_keys).toEqual(['lateral', 'plank']);
    expect(r.estimated_minutes).toBe(25);
  });

  it('unchanged when it already fits or no target is given', () => {
    expect(shortenDay(fullBodyA, 30)).toMatchObject({ estimated_minutes: 30, shortened_to_minutes: null, dropped_keys: [] });
    expect(shortenDay(fullBodyA, null)).toMatchObject({ estimated_minutes: 30, shortened_to_minutes: null });
  });

  it('then removes main sets last to first, one per pass, minimum 2', () => {
    const r15 = shortenDay(fullBodyA, 15);
    expect(r15.estimated_minutes).toBe(15);
    expect(r15.exercises.find((e) => e.key === 'bench')!.target_sets).toBe(2);
    expect(r15.exercises.find((e) => e.key === 'squat')!.target_sets).toBe(3);

    const r10 = shortenDay(fullBodyA, 10);
    expect(r10.estimated_minutes).toBe(10);
    expect(r10.exercises.filter((e) => !e.dropped).map((e) => e.target_sets)).toEqual([2, 2]);
    expect(r10.exercises.find((e) => e.key === 'squat')!.rest_seconds).toBe(150);
  });

  it('then caps rests at 90 s and returns the real estimate when still over', () => {
    const r = shortenDay(fullBodyA, 5);
    const kept = r.exercises.filter((e) => !e.dropped);
    expect(kept.map((e) => [e.target_sets, e.rest_seconds])).toEqual([
      [2, 90],
      [2, 90],
    ]);
    expect(r.estimated_seconds).toBe(480);
    expect(r.estimated_minutes).toBe(10);
    expect(r.shortened_to_minutes).toBe(5);
  });

  it('does not mutate its input', () => {
    const copy = JSON.parse(JSON.stringify(fullBodyA));
    shortenDay(fullBodyA, 5);
    expect(fullBodyA).toEqual(copy);
  });
});

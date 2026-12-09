import { describe, expect, it } from 'vitest';

import {
  EMPTY_PR_HISTORY,
  advanceHistory,
  badgeKind,
  buildPrChain,
  detectPrs,
  historyFromLogs,
  isBeaten,
  maxRepsAtOrAbove,
  prKindsFor,
  type PrHistory,
} from '../prs';
import type { PerformedSet } from '../types';

import { durationSets, sets } from './fixtures';

const byKind = (records: ReturnType<typeof detectPrs>) => Object.fromEntries(records.map((r) => [r.kind, r]));

describe('PR kinds per tracking type (§7.1)', () => {
  it('maps tracking types to kinds; assisted / distance have none', () => {
    expect(prKindsFor('weight_reps')).toEqual(['e1rm', 'weight', 'reps_at_weight', 'volume']);
    expect(prKindsFor('reps_only')).toEqual(['reps_at_weight']);
    expect(prKindsFor('duration')).toEqual(['duration']);
    expect(prKindsFor('assisted')).toEqual([]);
    expect(prKindsFor('distance_duration')).toEqual([]);
    expect(detectPrs('assisted', sets(30, [10]), null)).toEqual([]);
  });
});

describe('spec vectors (§7.1)', () => {
  it('history e1rm 77.5 / weight 72.5; today 70×4 → e1rm 79.33 beats 77.5, weight no', () => {
    const history: PrHistory = {
      e1rm: 77.5,
      weight: 72.5,
      volume: 2000,
      duration: null,
      rep_points: [
        { weight_kg: 72.5, reps: 2 },
        { weight_kg: 70, reps: 5 },
      ],
    };
    const r = byKind(detectPrs('weight_reps', sets(70, [4]), history));
    expect(r.e1rm).toMatchObject({ value: 79.33, previous_value: 77.5, weight_kg: 70, reps: 4, is_baseline: false, set_id: 'set-1' });
    expect(r.weight).toBeUndefined();
    expect(r.reps_at_weight).toBeUndefined(); // 4 ≤ 5 at ≥ 70
    expect(r.volume).toBeUndefined();
  });

  it('today 60×12 after history max reps at ≥ 60 = 10 → reps_at_weight 12 @ 60 (no e1rm from that set)', () => {
    const history: PrHistory = {
      e1rm: 80,
      weight: 70,
      volume: 5000,
      duration: null,
      rep_points: [
        { weight_kg: 60, reps: 10 },
        { weight_kg: 70, reps: 3 },
        { weight_kg: 50, reps: 15 },
      ],
    };
    const r = byKind(detectPrs('weight_reps', sets(60, [12]), history));
    expect(r.reps_at_weight).toMatchObject({ value: 12, weight_kg: 60, reps: 12, previous_value: 10, is_baseline: false });
    expect(r.e1rm).toBeUndefined();
    expect(r.weight).toBeUndefined();
  });

  it('bodyweight push-ups 20 after max 18 → reps_at_weight 20 @ 0', () => {
    const history = historyFromLogs('reps_only', [{ sets: sets(null, [18, 15]) }]);
    const r = detectPrs('reps_only', sets(null, [20, 16]), history);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: 'reps_at_weight', value: 20, weight_kg: 0, previous_value: 18, is_baseline: false });
  });

  it('E16: 100×12 → no e1rm; counts for weight and reps_at_weight', () => {
    const history: PrHistory = { e1rm: 110, weight: 95, volume: 900, duration: null, rep_points: [{ weight_kg: 95, reps: 8 }] };
    const r = byKind(detectPrs('weight_reps', sets(100, [12]), history));
    expect(r.e1rm).toBeUndefined();
    expect(r.weight).toMatchObject({ value: 100, previous_value: 95 });
    expect(r.reps_at_weight).toMatchObject({ value: 12, weight_kg: 100, previous_value: 0 });
    expect(r.volume).toMatchObject({ value: 1200, previous_value: 900 });
  });
});

describe('detection rules', () => {
  it('first-ever data → baseline rows only (previous_value null)', () => {
    const r = detectPrs('weight_reps', sets(60, [8, 8, 6]), null);
    expect(r.map((x) => x.kind)).toEqual(['e1rm', 'weight', 'reps_at_weight', 'volume']);
    expect(r.every((x) => x.is_baseline && x.previous_value === null)).toBe(true);
    expect(byKind(r).e1rm.value).toBe(76);
    expect(byKind(r).volume.value).toBe(1320);
    expect(byKind(r).reps_at_weight).toMatchObject({ value: 8, weight_kg: 60, set_id: 'set-1' });
    expect(badgeKind(r)).toBeNull();
  });

  it('reps_at_weight picks the heaviest qualifying set (ties: more reps)', () => {
    const history: PrHistory = { ...EMPTY_PR_HISTORY, e1rm: 1, rep_points: [{ weight_kg: 60, reps: 8 }, { weight_kg: 80, reps: 1 }] };
    const s: PerformedSet[] = [
      ...sets(50, [12]),
      { ...sets(70, [3])[0], id: 'b', set_number: 2 },
      { ...sets(70, [4])[0], id: 'c', set_number: 3 },
      { ...sets(60, [8])[0], id: 'd', set_number: 4 }, // 8 is not > 8
    ];
    const r = byKind(detectPrs('weight_reps', s, history));
    expect(r.reps_at_weight).toMatchObject({ value: 4, weight_kg: 70, set_id: 'c', previous_value: 1 });
  });

  it('must beat by ≥ 0.01', () => {
    expect(isBeaten(77.51, 77.5)).toBe(true);
    expect(isBeaten(77.504, 77.5)).toBe(false);
    expect(isBeaten(77.5, 77.5)).toBe(false);
    expect(isBeaten(80, null)).toBe(false);
    const history: PrHistory = { e1rm: 79.33, weight: 70, volume: 280, duration: null, rep_points: [{ weight_kg: 70, reps: 4 }] };
    expect(detectPrs('weight_reps', sets(70, [4]), history)).toEqual([]);
  });

  it('warm-ups and drop sets never count', () => {
    const s: PerformedSet[] = [
      { set_number: 1, set_type: 'warmup', reps: 5, weight_kg: 120, is_completed: true },
      { set_number: 2, set_type: 'drop', reps: 20, weight_kg: 40, is_completed: true },
      ...sets(60, [5]).map((x) => ({ ...x, set_number: 3 })),
    ];
    const r = byKind(detectPrs('weight_reps', s, null));
    expect(r.weight.value).toBe(60);
    expect(r.volume.value).toBe(300);
  });

  it('duration PR', () => {
    const base = detectPrs('duration', durationSets([40, 45]), null);
    expect(base).toEqual([
      expect.objectContaining({ kind: 'duration', value: 45, is_baseline: true, set_id: 'set-2' }),
    ]);
    const h = historyFromLogs('duration', [{ sets: durationSets([40, 45]) }]);
    expect(detectPrs('duration', durationSets([50]), h)[0]).toMatchObject({ value: 50, previous_value: 45 });
    expect(detectPrs('duration', durationSets([45]), h)).toEqual([]);
  });

  it('maxRepsAtOrAbove looks at every load ≥ w', () => {
    const pts = [{ weight_kg: 60, reps: 10 }, { weight_kg: 80, reps: 12 }, { weight_kg: 40, reps: 20 }];
    expect(maxRepsAtOrAbove(pts, 60)).toBe(12);
    expect(maxRepsAtOrAbove(pts, 90)).toBe(0);
    expect(maxRepsAtOrAbove(pts, 0)).toBe(20);
  });

  it('badge priority: weight > e1rm > reps_at_weight > volume > duration', () => {
    expect(badgeKind([{ kind: 'volume', is_baseline: false }, { kind: 'e1rm', is_baseline: false }])).toBe('e1rm');
    expect(badgeKind([{ kind: 'e1rm', is_baseline: false }, { kind: 'weight', is_baseline: false }])).toBe('weight');
    expect(badgeKind([{ kind: 'weight', is_baseline: true }, { kind: 'reps_at_weight', is_baseline: false }])).toBe('reps_at_weight');
  });
});

describe('chain (backfill / recompute, §7.3)', () => {
  it('produces baselines first, then only beaten records', () => {
    const chain = buildPrChain('weight_reps', [
      { log_id: 'a', sets: sets(60, [8, 8]) },
      { log_id: 'b', sets: sets(60, [8, 8]) },
      { log_id: 'c', sets: sets(62.5, [8, 7]) },
    ]);
    expect(chain[0].records.every((r) => r.is_baseline)).toBe(true);
    expect(chain[1].records).toEqual([]);
    const c = byKind(chain[2].records);
    expect(c.weight).toMatchObject({ value: 62.5, previous_value: 60 });
    expect(c.e1rm).toMatchObject({ value: 79.17, previous_value: 76 });
    expect(c.reps_at_weight).toMatchObject({ value: 8, weight_kg: 62.5, previous_value: 0 });
    expect(c.volume).toBeUndefined(); // 937.5 < 960
  });

  it('advanceHistory keeps the max of each kind', () => {
    const h = advanceHistory(advanceHistory(EMPTY_PR_HISTORY, 'weight_reps', sets(60, [10])), 'weight_reps', sets(50, [5]));
    expect(h.e1rm).toBe(80);
    expect(h.weight).toBe(60);
    expect(h.volume).toBe(600);
    expect(h.rep_points).toEqual([{ weight_kg: 60, reps: 10 }, { weight_kg: 50, reps: 5 }]);
  });
});

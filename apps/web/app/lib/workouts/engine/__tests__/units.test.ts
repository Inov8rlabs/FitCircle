import { describe, expect, it } from 'vitest';

import {
  LB,
  baseFor,
  decrease,
  equipmentDefaultIncrement,
  gridFor,
  hasLoadProgression,
  increase,
  incrementFor,
  rD,
  rN,
  round2,
  toDisplay,
  toKg,
} from '../units';

import { bench, dumbbellCurl, plank, pushUp, squat } from './fixtures';

describe('rounding helpers (§6.2)', () => {
  it('rN rounds to nearest, ties go down', () => {
    expect(rN(57, 2.5)).toBe(57.5);
    expect(rN(56.2, 2.5)).toBe(55);
    expect(rN(3.75, 2.5)).toBe(2.5); // tie → down
    expect(rN(1.25, 2.5)).toBe(0); // tie → down
    expect(rN(11, 2)).toBe(10); // tie → down
    expect(rN(11.01, 2)).toBe(12);
    expect(rN(134.99, 0.5)).toBe(135);
  });

  it('rD rounds down to the grid', () => {
    expect(rD(66, 2.5)).toBe(65);
    expect(rD(66.5, 2.5)).toBe(65);
    expect(rD(65, 2.5)).toBe(65);
    expect(rD(22, 2)).toBe(22);
    expect(rD(11, 2)).toBe(10);
    expect(rD(92.11, 2.5)).toBe(90);
    expect(rD(148.5, 5)).toBe(145);
  });

  it('has no floating-point noise on the grid', () => {
    expect(rN(0.3 * 100, 2.5)).toBe(30);
    expect(rD(57.5 - 1e-12, 2.5)).toBe(57.5); // within epsilon of the grid line
    expect(rD(2.5 * 23, 2.5)).toBe(57.5);
    expect(round2(63.502932)).toBe(63.5);
    expect(round2(1.005)).toBe(1.01);
  });
});

describe('unit conversion', () => {
  it('toDisplay: kg 2 decimals, lb nearest 0.5', () => {
    expect(toDisplay(61.234, 'kg')).toBe(61.23);
    expect(toDisplay(61.23, 'lb')).toBe(135);
    expect(toDisplay(20, 'lb')).toBe(44);
    expect(toDisplay(100, 'lb')).toBe(220.5);
  });

  it('toKg: kg as is, lb × 0.45359237 with 2 decimals', () => {
    expect(toKg(62.5, 'kg')).toBe(62.5);
    expect(toKg(140, 'lb')).toBe(63.5);
    expect(toKg(225, 'lb')).toBe(102.06);
    expect(toKg(135, 'lb')).toBe(61.23);
    expect(LB).toBe(0.45359237);
  });
});

describe('increments and base (§6.2)', () => {
  it('equipment defaults follow the priority table', () => {
    expect(equipmentDefaultIncrement(['barbell', 'bench'], 'kg')).toBe(2.5);
    expect(equipmentDefaultIncrement(['bench', 'smith'], 'kg')).toBe(2.5);
    expect(equipmentDefaultIncrement(['dumbbell'], 'kg')).toBe(2);
    expect(equipmentDefaultIncrement(['kettlebell'], 'kg')).toBe(4);
    expect(equipmentDefaultIncrement(['cable'], 'kg')).toBe(2.5);
    expect(equipmentDefaultIncrement(['machine'], 'kg')).toBe(2.5);
    expect(equipmentDefaultIncrement(['dumbbell'], 'lb')).toBe(5);
    expect(equipmentDefaultIncrement(['kettlebell'], 'lb')).toBe(5);
    // barbell wins over dumbbell regardless of array order
    expect(equipmentDefaultIncrement(['dumbbell', 'barbell'], 'kg')).toBe(2.5);
    expect(equipmentDefaultIncrement(['band'], 'kg')).toBeNull();
    expect(equipmentDefaultIncrement(['bodyweight'], 'kg')).toBeNull();
    expect(equipmentDefaultIncrement(['other'], 'kg')).toBeNull();
  });

  it('override (kg users) → exercise increment → equipment default', () => {
    const ex = { ...squat, load_increment_kg: 1.25, load_increment_lb: 2.5 };
    expect(incrementFor(ex, 'kg', { increment_kg_override: 1 })).toBe(1);
    expect(incrementFor(ex, 'lb', { increment_kg_override: 1 })).toBe(2.5); // override is kg-only
    expect(incrementFor(ex, 'kg', null)).toBe(1.25);
    expect(incrementFor(squat, 'kg', null)).toBe(2.5);
    expect(incrementFor(squat, 'lb', null)).toBe(5);
    expect(incrementFor(dumbbellCurl, 'kg', null)).toBe(2);
  });

  it('base: barbell 20 kg → 45 lb; no base → s', () => {
    expect(baseFor(squat, 'kg', 2.5)).toBe(20);
    expect(baseFor(squat, 'lb', 5)).toBe(45);
    expect(baseFor(dumbbellCurl, 'kg', 2)).toBe(2);
    expect(gridFor(bench, 'lb')).toEqual({ unit: 'lb', s: 5, base: 45 });
  });

  it('hasLoadProgression is false for bodyweight / duration exercises', () => {
    expect(hasLoadProgression(squat)).toBe(true);
    expect(hasLoadProgression(pushUp)).toBe(false);
    expect(hasLoadProgression(plank)).toBe(false);
    expect(hasLoadProgression({ equipment_needed: ['band'], load_increment_kg: 1 })).toBe(true);
  });
});

describe('increase / decrease (§6.2)', () => {
  it('increase: 10% cap but one increment always allowed', () => {
    expect(increase(60, 1, 2.5)).toEqual({ value: 62.5, capped: false });
    expect(increase(60, 2, 2.5)).toEqual({ value: 65, capped: false });
    expect(increase(20, 2, 2)).toEqual({ value: 22, capped: true });
    expect(increase(10, 1, 2)).toEqual({ value: 12, capped: false });
    expect(increase(20, 1, 2.5)).toEqual({ value: 22.5, capped: false }); // cap rD(22) = 20 < W+s
  });

  it('decrease: at least one increment lighter, never below base', () => {
    expect(decrease(60, 0.95, 2.5, 20)).toBe(57.5);
    expect(decrease(80, 0.9, 2.5, 20)).toBe(72.5);
    expect(decrease(70, 0.9, 2.5, 20)).toBe(62.5);
    expect(decrease(70, 0.8, 2.5, 20)).toBe(55);
    expect(decrease(70, 0.7, 2.5, 20)).toBe(50);
    expect(decrease(21, 0.95, 2.5, 20)).toBe(20); // floor at base
    expect(decrease(10, 0.99, 2, 2)).toBe(8); // rN(9.9)=10 → W−s wins
  });
});

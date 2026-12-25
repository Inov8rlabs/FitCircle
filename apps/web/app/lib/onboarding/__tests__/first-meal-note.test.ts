/**
 * The first-meal note (docs/CONVERSION_SPRINT_SPEC.md §6.1): two rules over the draft's own totals,
 * in the app's voice. Pure, so every case is a plain call.
 */
import { describe, expect, it } from 'vitest';

import { ANALYSIS_CONTEXT_ONBOARDING_FIRST_MEAL } from '../../types/nutrition';
import { FIRST_MEAL_NOTE_PROTEIN_MIN_G, firstMealNote, isFirstMealContext } from '../first-meal-note';

const PROTEIN = (g: number) => `${g} g of protein in one meal. That is a strong start to Day 1.`;
const KCAL = (kcal: number) => `${kcal} kcal counted in seconds. Log your next meal and today's total keeps adding up.`;

describe('firstMealNote', () => {
  it('rule 1: protein of at least 25 g names the protein (the spec example)', () => {
    expect(firstMealNote({ calories: 610, proteinG: 45, carbsG: 52, fatG: 22 } as never)).toEqual({ text: PROTEIN(45) });
    expect(firstMealNote({ calories: 300, proteinG: 25 })).toEqual({ text: PROTEIN(25) });
    expect(FIRST_MEAL_NOTE_PROTEIN_MIN_G).toBe(25);
  });

  it('rule 2: below 25 g of protein, calories above 0 names the calories', () => {
    expect(firstMealNote({ calories: 420, proteinG: 12 })).toEqual({ text: KCAL(420) });
    expect(firstMealNote({ calories: 95, proteinG: 0 })).toEqual({ text: KCAL(95) });
    expect(firstMealNote({ calories: 1250 })).toEqual({ text: KCAL(1250) });
  });

  it('neither rule: no note (the caller omits the field)', () => {
    expect(firstMealNote({ calories: 0, proteinG: 0 })).toBeNull();
    expect(firstMealNote({ calories: 0, proteinG: 24 })).toBeNull();
    expect(firstMealNote({})).toBeNull();
    expect(firstMealNote(null)).toBeNull();
    expect(firstMealNote(undefined)).toBeNull();
  });

  it('the rule is decided on the number the person reads (rounded to a whole number)', () => {
    // 24.6 g prints as 25 g on the result card, so the note may say 25 g.
    expect(firstMealNote({ calories: 500, proteinG: 24.6 })).toEqual({ text: PROTEIN(25) });
    // 24.4 g prints as 24 g: the protein sentence would overstate it.
    expect(firstMealNote({ calories: 500.4, proteinG: 24.4 })).toEqual({ text: KCAL(500) });
    expect(firstMealNote({ calories: 610.5, proteinG: 44.5 })).toEqual({ text: PROTEIN(45) });
    // Less than half a calorie reads "0 kcal": nothing to say.
    expect(firstMealNote({ calories: 0.4, proteinG: 0.2 })).toBeNull();
  });

  it('values that are not usable numbers read as 0 and never reach the text', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -40, '45', null, undefined, {}, []]) {
      expect(firstMealNote({ calories: bad, proteinG: bad })).toBeNull();
    }
    expect(firstMealNote({ calories: 300, proteinG: Number.NaN })).toEqual({ text: KCAL(300) });
    expect(firstMealNote({ calories: '300', proteinG: 30 })).toEqual({ text: PROTEIN(30) });
  });

  it('speaks in the app’s own voice: no Fitzy, no emoji, no urgency or price words, one line', () => {
    const notes = [
      firstMealNote({ calories: 610, proteinG: 45 }),
      firstMealNote({ calories: 420, proteinG: 12 }),
      firstMealNote({ calories: 9999, proteinG: 300 }),
      firstMealNote({ calories: 1, proteinG: 0 }),
    ];
    for (const note of notes) {
      expect(note).not.toBeNull();
      const text = note!.text;
      expect(Object.keys(note!)).toEqual(['text']);
      expect(text).not.toMatch(/fitzy/i);
      expect(text).not.toMatch(/unlimited|one-time|last chance|first year|only today|hurry|limited|squad/i);
      expect(text).not.toMatch(/[$%€£]/);
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(text).not.toMatch(/[\r\n]/);
      // Refers to nobody but the reader (they/them rule: no third-person pronoun at all).
      expect(text).not.toMatch(/\b(he|she|his|her|him)\b/i);
    }
  });
});

describe('isFirstMealContext', () => {
  it('accepts exactly the one onboarding value', () => {
    expect(ANALYSIS_CONTEXT_ONBOARDING_FIRST_MEAL).toBe('onboarding_first_meal');
    expect(isFirstMealContext('onboarding_first_meal')).toBe(true);
    expect(isFirstMealContext(' onboarding_first_meal\n')).toBe(true);
  });

  it('ignores any other value, casing or type', () => {
    for (const other of ['', 'onboarding', 'Onboarding_First_Meal', 'ONBOARDING_FIRST_MEAL', 'true', 'food_log', null, undefined, true, 1, {}, ['onboarding_first_meal']]) {
      expect(isFirstMealContext(other)).toBe(false);
    }
  });
});

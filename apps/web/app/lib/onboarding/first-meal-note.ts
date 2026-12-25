/**
 * The one-line note under the first meal a person analyses during onboarding
 * (docs/CONVERSION_SPRINT_SPEC.md §6.1). Pure: a two-rule template over the draft's own totals.
 * No model call, no I/O, no reads of anything but the two numbers it is given.
 *
 * Voice: the app's own. Fitzy does not comment on meals anywhere else in the product, so the step
 * before the paywall must not be the one place it appears to (decision D14, deferred X8). The
 * sentences never name Fitzy and never use an avatar; a test pins that.
 *
 * Honesty: both sentences only restate a number the result card shows next to them. The rule is
 * decided on the ROUNDED value, the one printed, so a note can never contradict its own number
 * (24.6 g reads "25 g" on the card and gets the protein sentence; 24.4 g reads "24 g" and does not).
 *
 *   protein at least 25 g  -> "{protein} g of protein in one meal. That is a strong start to Day 1."
 *   else calories above 0  -> "{kcal} kcal counted in seconds. Log your next meal and today's total keeps adding up."
 *   else                   -> no note (the caller omits the field; clients show no line)
 */
import { ANALYSIS_CONTEXT_ONBOARDING_FIRST_MEAL, type MealNoteDTO } from '../types/nutrition';

/** Protein (g, rounded) from which the first sentence applies. */
export const FIRST_MEAL_NOTE_PROTEIN_MIN_G = 25;

/** The totals the note is built from: `NutritionDraftDTO.totals`, or anything shaped like it. */
export interface FirstMealTotals {
  calories?: unknown;
  proteinG?: unknown;
}

/** A whole number of at least 0; anything that is not a finite number reads as 0. */
function whole(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** The note for a draft's totals, or null when neither rule applies. */
export function firstMealNote(totals: FirstMealTotals | null | undefined): MealNoteDTO | null {
  const protein = whole(totals?.proteinG);
  if (protein >= FIRST_MEAL_NOTE_PROTEIN_MIN_G) {
    return { text: `${protein} g of protein in one meal. That is a strong start to Day 1.` };
  }
  const kcal = whole(totals?.calories);
  if (kcal > 0) {
    return { text: `${kcal} kcal counted in seconds. Log your next meal and today's total keeps adding up.` };
  }
  return null;
}

/**
 * Is this the onboarding context value? The apps send it as the multipart field `analysis_context`
 * (photo-parse) or the JSON field `analysisContext` (voice-parse). Exactly one value exists; any
 * other value, type or casing is ignored (never an error), so the field can grow later.
 * Surrounding whitespace is tolerated (a multipart text part can carry it).
 */
export function isFirstMealContext(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === ANALYSIS_CONTEXT_ONBOARDING_FIRST_MEAL;
}

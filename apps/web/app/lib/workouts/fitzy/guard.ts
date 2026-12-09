/**
 * Output guard for workout texts (docs/WORKOUTS_SPEC.md §8.1): the production Fitzy guard
 * (`FitzyService.containsForbiddenContent`) plus the workout-only rule that Fitzy never talks
 * about body weight, body shape, calories or diets in workout answers (§8.8).
 *
 * NOTE: do not import this module from anything FitzyService itself imports (cycle). The chat
 * grounding uses ./chat-context.ts, which has no guard dependency.
 */
import { FitzyService } from '@/lib/services/fitzy-service';

/** §8.8 "No talk about body weight, body shape, calories or diets in workout answers." */
const WORKOUT_OFF_TOPIC =
  /\b(calori\w*|kcal|macros?|diet(?:s|ing)?|body[\s-]?weight\s+(?:loss|gain)|lose\s+weight|weight[\s-]?loss|fat[\s-]?loss|burn\s+fat|body\s+shape|tone\s+up|slim(?:mer|ming)?|bulk(?:ing)?\s+up)\b/i;

export function containsWorkoutForbidden(text: string): boolean {
  if (!text) return false;
  return FitzyService.containsForbiddenContent(text) || WORKOUT_OFF_TOPIC.test(text);
}

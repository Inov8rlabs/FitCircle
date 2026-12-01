/**
 * Food Log Validation Schemas
 * Zod schemas for validating food log API requests
 */

import { z } from 'zod';

import { QueryDaySchema } from './query-day';

// `nutrition_data` is a JSONB passthrough that carries the macro summary AND the rich
// AI breakdown (per-ingredient `items`, `health_score`). iOS/Android round-trip the full
// object on create AND on the re-analyze PATCH, so accept the known numeric fields plus
// extra keys (.passthrough). The old `z.record(z.number())` wrongly rejected `items: [...]`,
// which 400'd any entry that carried an ingredient breakdown.
const nutritionDataSchema = z
  .object({
    calories: z.number().optional(),
    protein_g: z.number().optional(),
    carbs_g: z.number().optional(),
    fat_g: z.number().optional(),
    fiber_g: z.number().optional(),
    sugar_g: z.number().optional(),
    sodium_mg: z.number().optional(),
    health_score: z.number().optional(),
    items: z.array(z.record(z.any())).max(100).optional(),
  })
  .passthrough();

/**
 * `entry_type: "snack"` alias (create + update).
 *
 * The backend models a snack as `entry_type: "food"` + `meal_type: "snack"` (the
 * `food_log_entries_entry_type_check` constraint only allows food|water|supplement),
 * but shipped clients send `entry_type: "snack"` for the manual Snack card: iOS 1.0
 * (`FoodCategory.snack`, sent with NO meal_type) and older Android builds. That was a
 * 400, and iOS kept the entry locally with a "Sync failed" badge forever.
 *
 * Rewrites ONLY that one value, before validation:
 *   entry_type "snack" → "food", and `meal_type` becomes "snack" unless the client
 *   sent another meal_type.
 * Every other body is returned untouched, so requests accepted before behave the same.
 * The stored / returned value is always `food` — a value every client decodes.
 */
export function normalizeFoodLogEntryAliases(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const input = body as Record<string, unknown>;
  if (input.entry_type !== 'snack') return body;

  const mealType = input.meal_type;
  const hasMealType = typeof mealType === 'string' && mealType.trim().length > 0;
  return {
    ...input,
    entry_type: 'food',
    meal_type: hasMealType ? mealType : 'snack',
  };
}

// Provenance (migration 054 columns). Optional on create/update so a client can state
// where an entry's nutrition came from; when absent, the backend infers photo/voice
// provenance by reconciling the entry with its AI draft (NutritionTrainingService).
const provenanceFields = {
  input_method: z.enum(['photo', 'voice', 'barcode', 'search', 'recent', 'manual', 'imported']).optional(),
  nutrition_source: z
    .enum(['llm_vision', 'llm_voice', 'foods_db', 'user', 'healthkit', 'healthconnect', 'mfp'])
    .optional(),
  llm_confidence: z.number().min(0).max(1).optional(),
  food_id: z.string().uuid().optional(),
};

export const CreateFoodLogEntrySchema = z.object({
  entry_type: z.enum(['food', 'water', 'supplement']),
  ...provenanceFields,
  logged_at: z.string().datetime().optional(),
  entry_date: z.string().date().optional(),
  meal_type: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'other']).optional(),
  title: z.string().max(200).optional(),
  description: z.string().max(1000).optional(),
  notes: z.string().max(2000).optional(),
  nutrition_data: nutritionDataSchema.optional(),
  water_ml: z.number().int().min(1).max(10000).optional(),
  supplement_name: z.string().max(200).optional(),
  supplement_dosage: z.string().max(100).optional(),
  // Legacy privacy fields: shipped clients send these from a hard-coded default,
  // so only a request for privacy is honoured (lib/services/food-entry-privacy.ts).
  is_private: z.boolean().optional(),
  visibility: z.enum(['private', 'shared', 'circle']).optional(),
  // The user's explicit per-entry choice (clients with the sharing control).
  share_with_circles: z.boolean().optional(),
  // 1.1.5: the circles to share with (only with share_with_circles:true). Absent = legacy rule.
  share_circle_ids: z.array(z.string().uuid()).max(50).optional(),
  // 1.1.5: the rows the user saw on the share card → remembered per circle (offline outbox shares).
  share_seen_circle_ids: z.array(z.string().uuid()).max(100).optional(),
  tags: z.array(z.string().max(50)).max(10).optional(),
}).refine(
  (data) => {
    if (data.entry_type === 'food') return !!data.meal_type;
    if (data.entry_type === 'water') return !!data.water_ml;
    if (data.entry_type === 'supplement') return !!data.supplement_name;
    return false;
  },
  {
    message: 'Invalid entry data for entry type',
  }
);

export const UpdateFoodLogEntrySchema = z.object({
  ...provenanceFields,
  logged_at: z.string().datetime().optional(),
  entry_date: z.string().date().optional(),
  meal_type: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'other']).optional(),
  title: z.string().max(200).optional(),
  description: z.string().max(1000).optional(),
  notes: z.string().max(2000).optional(),
  nutrition_data: nutritionDataSchema.optional(),
  water_ml: z.number().int().min(1).max(10000).optional(),
  supplement_name: z.string().max(200).optional(),
  supplement_dosage: z.string().max(100).optional(),
  // Legacy privacy fields: shipped clients send these from a hard-coded default,
  // so only a request for privacy is honoured (lib/services/food-entry-privacy.ts).
  is_private: z.boolean().optional(),
  visibility: z.enum(['private', 'shared', 'circle']).optional(),
  // The user's explicit per-entry choice (clients with the sharing control).
  share_with_circles: z.boolean().optional(),
  // 1.1.5: the circles to share with (only with share_with_circles:true). Absent = legacy rule.
  share_circle_ids: z.array(z.string().uuid()).max(50).optional(),
  // 1.1.5: the rows the user saw on the share card → remembered per circle (offline outbox shares).
  share_seen_circle_ids: z.array(z.string().uuid()).max(100).optional(),
  tags: z.array(z.string().max(50)).max(10).optional(),
});

// Day-grouped chronological view (breakfast → lunch → dinner ordering).
export const FoodLogDayQuerySchema = z.object({
  date: z.string().date(),
});

export const ShareFoodLogSchema = z.object({
  share_with: z.enum(['user', 'circle']),
  user_ids: z.array(z.string().uuid()).optional(),
  circle_id: z.string().uuid().optional(),
  can_comment: z.boolean().optional(),
  expires_at: z.string().datetime().optional(),
  message: z.string().max(500).optional(),
}).refine(
  (data) => {
    if (data.share_with === 'user') return !!data.user_ids && data.user_ids.length > 0;
    if (data.share_with === 'circle') return !!data.circle_id;
    return false;
  },
  {
    message: 'Must provide user_ids or circle_id based on share_with value',
  }
);

export const FoodLogQuerySchema = z.object({
  page: z.string().transform(Number).pipe(z.number().int().positive()).optional().nullable(),
  limit: z.string().transform(Number).pipe(z.number().int().positive().max(100)).optional().nullable(),
  entry_type: z.enum(['food', 'water', 'supplement', 'all']).optional().nullable(),
  start_date: QueryDaySchema.optional().nullable(),
  end_date: QueryDaySchema.optional().nullable(),
  meal_type: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'other']).optional().nullable(),
  tags: z.string().optional().nullable(), // comma-separated
});

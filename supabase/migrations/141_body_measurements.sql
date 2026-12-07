-- 141: Tape measurements on body-composition logs (docs/BODY_MEASUREMENTS.md).
-- Columns and constraints only. No functions, triggers or procedures: validation (keys, 10–300 cm,
-- rounding) lives in apps/web/app/lib/types/body-composition.ts.
--
-- APPLIED to prod 2026-12-07 (alone, + history row, snapshot refreshed). How it was applied:
--   npx -y supabase@latest db query --linked -f supabase/migrations/141_body_measurements.sql
--   then insert the supabase_migrations.schema_migrations history row, refresh the DB contract
--   snapshot (node scripts/db-contract/refresh-snapshot.mjs) and drop the 141 entry from
--   PENDING_COLUMNS in apps/web/__tests__/unit/db-contract.test.ts.
-- The code works before and after: until the column exists it reads / writes without it.
--
-- RLS / grants: unchanged. The table's existing owner-only policies and table-level grants cover
-- the new column (the API uses the service role).

-- {"waist_cm": 82.5, "hips_cm": 98, "chest_cm", "neck_cm", "left_arm_cm", "right_arm_cm",
--  "left_thigh_cm", "right_thigh_cm", "left_calf_cm", "right_calf_cm"}: all optional, cm.
-- Nullable, no default: no table rewrite.
alter table public.body_composition_logs add column if not exists circumferences jsonb;

comment on column public.body_composition_logs.circumferences is
  'Tape measurements in cm, all keys optional: {"waist_cm":82.5,"hips_cm":98,"chest_cm":..,"neck_cm":..,"left_arm_cm":..,"right_arm_cm":..,"left_thigh_cm":..,"right_thigh_cm":..,"left_calf_cm":..,"right_calf_cm":..}. NULL when none. Validated by the API (10–300 cm, 2 decimals). PRIVATE-ONLY like the rest of the row.';

alter table public.body_composition_logs drop constraint if exists body_comp_circumferences_object;
alter table public.body_composition_logs
  add constraint body_comp_circumferences_object
  check (circumferences is null or jsonb_typeof(circumferences) = 'object');

-- A row needs at least one core metric OR non-empty tape measurements.
-- (Every existing row has a core metric, so this only widens the rule.)
alter table public.body_composition_logs drop constraint if exists body_comp_has_metric;
alter table public.body_composition_logs
  add constraint body_comp_has_metric
  check (
    num_nonnulls(weight_kg, body_fat_pct, skeletal_muscle_mass_kg, fat_mass_kg) > 0
    or (circumferences is not null and circumferences <> '{}'::jsonb)
  );

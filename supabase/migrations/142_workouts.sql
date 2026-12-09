-- ============================================================================
-- 142: Workouts — taxonomy, training profiles, plans, live sessions, PRs,
-- progression state, Fitzy training proposals. docs/WORKOUTS_SPEC.md §1.
-- ADDITIVE + IDEMPOTENT. No functions, no triggers beyond update_updated_at.
--
-- APPLIED to prod 2026-12-08 (alone, via db query + history row).
--   npx -y supabase@latest db query --linked -f supabase/migrations/142_workouts.sql
--   then insert the supabase_migrations.schema_migrations history row, refresh the DB contract
--   snapshot (node scripts/db-contract/refresh-snapshot.mjs) and drop the 142 entries from
--   PENDING_RELATIONS / PENDING_COLUMNS in apps/web/__tests__/unit/db-contract.test.ts.
-- Before applying (read-only checks):
--   1. no two GLOBAL exercises share a slug (the partial unique index below would fail):
--        select slug, count(*) from exercises where is_custom = false and created_by is null group by slug having count(*) > 1;
--   2. no user-owned row poses as global (079's RLS let a user flip is_custom/is_public on their own
--      custom row; section 1b below turns such rows back into private customs):
--        select id, slug, created_by from exercises where is_custom = false and created_by is not null;
-- Locking: every statement takes short locks; `lock_timeout` makes a blocked ALTER fail fast
-- instead of queueing every exercise_logs write behind it (re-run: the file is idempotent). The
-- exercise_logs CHECKs are added NOT VALID and then validated. Apply at low traffic.
--
-- The library seed (taxonomy values, content) is migration 143 (generated; separate track).
-- Legacy code keeps working before and after: every new exercise_logs column defaults so that
-- pre-142 rows and legacy writes are status = 'completed'.
--
-- `DO $$ … $$` blocks are anonymous guards (like 079's), not stored functions.
-- ============================================================================

SET lock_timeout = '5s';

-- ---------- 1. exercises: taxonomy + content --------------------------------
ALTER TABLE exercises
  ADD COLUMN IF NOT EXISTS movement_pattern        VARCHAR(30),
  ADD COLUMN IF NOT EXISTS primary_muscle_groups   TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS secondary_muscle_groups TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS equipment_needed        TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS level                   VARCHAR(12),
  ADD COLUMN IF NOT EXISTS mechanic                VARCHAR(10),
  ADD COLUMN IF NOT EXISTS laterality              VARCHAR(10),
  ADD COLUMN IF NOT EXISTS load_increment_kg       NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS load_increment_lb       NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS base_weight_kg          NUMERIC(6,2),   -- empty bar etc.; null = 0
  ADD COLUMN IF NOT EXISTS substitution_group      VARCHAR(40),
  ADD COLUMN IF NOT EXISTS contraindications       TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS default_rep_ranges      JSONB,          -- {"strength":[3,6],"hypertrophy":[6,12],"endurance":[12,20]}
  ADD COLUMN IF NOT EXISTS is_core                 BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sort_rank               INTEGER NOT NULL DEFAULT 1000,
  ADD COLUMN IF NOT EXISTS media                   JSONB,          -- §1.4; null = no licensed media
  ADD COLUMN IF NOT EXISTS instructions            JSONB,          -- ["step", …] 3–6
  ADD COLUMN IF NOT EXISTS setup                   JSONB,          -- ["tip", …] 0–3
  ADD COLUMN IF NOT EXISTS cues                    JSONB,          -- ["cue", …] exactly 3 when reviewed
  ADD COLUMN IF NOT EXISTS mistakes                JSONB,          -- ["mistake", …] 2
  ADD COLUMN IF NOT EXISTS safety                  JSONB,          -- ["note", …] 1–2
  ADD COLUMN IF NOT EXISTS breathing               JSONB,          -- ["text"] exactly 1
  ADD COLUMN IF NOT EXISTS variations              JSONB,          -- {"easier":["slug"],"harder":["slug"]}
  ADD COLUMN IF NOT EXISTS content_reviewed        BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS content_reviewed_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS content_version         INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS content_source          VARCHAR(30);    -- 'fitcircle' | 'free-exercise-db'

-- exercises_tracking_type_check is the auto-generated name of 079's inline CHECK.
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_tracking_type_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_tracking_type_check
  CHECK (tracking_type IN ('weight_reps','reps_only','duration','distance_duration','assisted'));
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_movement_pattern_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_movement_pattern_check CHECK (movement_pattern IS NULL OR movement_pattern IN
  ('squat','hinge','lunge','horizontal_push','vertical_push','horizontal_pull','vertical_pull','carry',
   'core_anti_extension','core_anti_rotation','core_flexion','isolation','conditioning','mobility'));
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_level_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_level_check CHECK (level IS NULL OR level IN ('beginner','intermediate','advanced'));
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_mechanic_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_mechanic_check CHECK (mechanic IS NULL OR mechanic IN ('compound','isolation'));
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_laterality_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_laterality_check CHECK (laterality IS NULL OR laterality IN ('bilateral','unilateral'));
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_muscle_groups_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_muscle_groups_check CHECK (
  primary_muscle_groups <@ ARRAY['chest','front_delts','side_delts','rear_delts','lats','upper_back','traps','biceps','triceps',
    'forearms','abs','obliques','lower_back','glutes','quads','hamstrings','adductors','abductors','calves']::text[]
  AND secondary_muscle_groups <@ ARRAY['chest','front_delts','side_delts','rear_delts','lats','upper_back','traps','biceps','triceps',
    'forearms','abs','obliques','lower_back','glutes','quads','hamstrings','adductors','abductors','calves']::text[]);
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_equipment_needed_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_equipment_needed_check CHECK (equipment_needed <@ ARRAY['barbell','dumbbell',
  'kettlebell','cable','machine','smith','bench','pull_up_bar','band','bodyweight','cardio_machine','other']::text[]);
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_contraindications_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_contraindications_check CHECK (contraindications <@ ARRAY['shoulder','lower_back',
  'knee','wrist','hip','neck','pregnancy','hypertension_valsalva']::text[]);
ALTER TABLE exercises DROP CONSTRAINT IF EXISTS exercises_increment_check;
ALTER TABLE exercises ADD CONSTRAINT exercises_increment_check CHECK (
  (load_increment_kg IS NULL OR load_increment_kg > 0) AND (load_increment_lb IS NULL OR load_increment_lb > 0));

-- ---------- 1b. exercises: the global catalog is server-owned ----------------
-- A global row has no owner (created_by IS NULL, is_custom = false). 079's policies let a user
-- UPDATE any column of their own row (incl. is_custom / is_public) and the new content columns are
-- shown to everyone as trusted catalog text, so: (a) user-owned rows posing as global go back to
-- private customs (they would also squat a library slug in the index below), (b) users may only
-- insert / update private custom rows, and (c) authenticated may update only the custom-exercise
-- columns (taxonomy, content, media, flags are service-role only).
UPDATE exercises SET is_custom = true, is_public = false
  WHERE created_by IS NOT NULL AND (is_custom = false OR is_public = true);

DROP POLICY IF EXISTS "exercises_insert_own_custom" ON exercises;
CREATE POLICY "exercises_insert_own_custom" ON exercises FOR INSERT TO authenticated
  WITH CHECK (created_by = auth.uid() AND is_custom = true AND is_public = false);
DROP POLICY IF EXISTS "exercises_update_own" ON exercises;
CREATE POLICY "exercises_update_own" ON exercises FOR UPDATE TO authenticated
  USING (created_by = auth.uid() AND is_custom = true)
  WITH CHECK (created_by = auth.uid() AND is_custom = true AND is_public = false);
DROP POLICY IF EXISTS "exercises_delete_own" ON exercises;
CREATE POLICY "exercises_delete_own" ON exercises FOR DELETE TO authenticated
  USING (created_by = auth.uid() AND is_custom = true);
REVOKE INSERT, UPDATE, TRUNCATE, REFERENCES, TRIGGER ON exercises FROM anon, authenticated;
GRANT INSERT (name, slug, aliases, primary_muscle, secondary_muscles, equipment, movement, tracking_type, is_custom, is_public, created_by)
  ON exercises TO authenticated;
GRANT UPDATE (name, aliases, primary_muscle, secondary_muscles, equipment, movement, tracking_type, is_deleted)
  ON exercises TO authenticated;

-- Global catalog rows are addressed by slug (migration 143 upserts by it).
-- 143's generator fails if two global rows share a slug (check against prod before applying).
CREATE UNIQUE INDEX IF NOT EXISTS idx_exercises_global_slug ON exercises(slug) WHERE is_custom = false;
CREATE INDEX IF NOT EXISTS idx_exercises_pattern ON exercises(movement_pattern) WHERE is_custom = false AND is_deleted = false;
CREATE INDEX IF NOT EXISTS idx_exercises_subgroup ON exercises(substitution_group) WHERE is_custom = false AND is_deleted = false;
CREATE INDEX IF NOT EXISTS idx_exercises_primary_groups ON exercises USING gin (primary_muscle_groups);
CREATE INDEX IF NOT EXISTS idx_exercises_core_rank ON exercises(is_core, sort_rank) WHERE is_custom = false AND is_deleted = false;

-- ---------- 2. training_profiles (one per user) ----------------------------
CREATE TABLE IF NOT EXISTS training_profiles (
  user_id                   UUID PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  goal                      VARCHAR(20) CHECK (goal IS NULL OR goal IN ('build_muscle','get_stronger','general_fitness','build_habit')),
  experience                VARCHAR(12) CHECK (experience IS NULL OR experience IN ('beginner','intermediate','advanced')),
  days_per_week             SMALLINT CHECK (days_per_week IS NULL OR days_per_week BETWEEN 1 AND 7),
  schedule_mode             VARCHAR(10) NOT NULL DEFAULT 'rotation' CHECK (schedule_mode IN ('rotation','fixed')),
  weekdays                  SMALLINT[] NOT NULL DEFAULT '{}',   -- ISO 1=Mon … 7=Sun (fixed mode)
  session_minutes           SMALLINT CHECK (session_minutes IS NULL OR session_minutes IN (20,30,45,60,75,90)),
  preferred_time            TIME,                               -- local wall-clock time
  reminders_enabled         BOOLEAN NOT NULL DEFAULT false,
  timezone                  VARCHAR(64),
  equipment_profiles        JSONB NOT NULL DEFAULT '[]'::jsonb, -- §2.1
  active_equipment_profile  VARCHAR(12) NOT NULL DEFAULT 'gym' CHECK (active_equipment_profile IN ('gym','home','travel')),
  limitations               TEXT[] NOT NULL DEFAULT '{}',
  parq                      JSONB,                              -- §2.2 (health data: owner-only, never in analytics)
  clearance_acknowledged_at TIMESTAMPTZ,
  completed_at              TIMESTAMPTZ,                        -- null = profile flow not finished
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT training_profiles_weekdays_check CHECK (weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  CONSTRAINT training_profiles_limitations_check CHECK (limitations <@ ARRAY['shoulder','lower_back','knee','wrist','hip','neck',
    'pregnancy','hypertension_valsalva']::text[])
);

-- ---------- 3. workout_plans / plan_days / plan_exercises -------------------
CREATE TABLE IF NOT EXISTS workout_plans (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name                VARCHAR(60) NOT NULL,
  source              VARCHAR(10) NOT NULL CHECK (source IN ('template','fitzy','manual','history')),
  template_key        VARCHAR(40),
  template_version    SMALLINT,
  goal                VARCHAR(20) CHECK (goal IS NULL OR goal IN ('build_muscle','get_stronger','general_fitness','build_habit')),
  status              VARCHAR(10) NOT NULL DEFAULT 'inactive' CHECK (status IN ('active','inactive','archived')),
  schedule_mode       VARCHAR(10) NOT NULL DEFAULT 'rotation' CHECK (schedule_mode IN ('rotation','fixed')),
  rotation_index      INTEGER NOT NULL DEFAULT 0 CHECK (rotation_index >= 0),
  block_weeks         SMALLINT NOT NULL DEFAULT 6 CHECK (block_weeks BETWEEN 4 AND 8),
  deload_every_weeks  SMALLINT CHECK (deload_every_weeks IS NULL OR deload_every_weeks BETWEEN 4 AND 8),
  started_on          DATE,                     -- set on activation (local date)
  today_override      JSONB,                    -- {"date":"YYYY-MM-DD","plan_day_id":"uuid"} (swap day)
  skipped_on          DATE,                     -- "Not today" (rotation does not advance)
  deload_week_of      DATE,                     -- Monday of an accepted deload_week proposal (§6.11 P1)
  origin_proposal_id  UUID,                     -- fitzy_training_proposals.id that created it
  version             INTEGER NOT NULL DEFAULT 1,   -- optimistic concurrency for PUT
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workout_plans_one_active ON workout_plans(user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_workout_plans_user ON workout_plans(user_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS plan_days (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id     UUID NOT NULL REFERENCES workout_plans(id) ON DELETE CASCADE,
  position    SMALLINT NOT NULL CHECK (position >= 0),
  name        VARCHAR(30) NOT NULL,
  weekday     SMALLINT CHECK (weekday IS NULL OR weekday BETWEEN 1 AND 7),   -- fixed mode only
  notes       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_plan_days_plan ON plan_days(plan_id, position);

CREATE TABLE IF NOT EXISTS plan_exercises (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_day_id                  UUID NOT NULL REFERENCES plan_days(id) ON DELETE CASCADE,
  exercise_id                  UUID NOT NULL REFERENCES exercises(id),
  position                     SMALLINT NOT NULL CHECK (position >= 0),
  superset_group               SMALLINT CHECK (superset_group IS NULL OR superset_group BETWEEN 1 AND 20),
  target_sets                  SMALLINT NOT NULL DEFAULT 3 CHECK (target_sets BETWEEN 1 AND 10),
  rep_min                      SMALLINT CHECK (rep_min IS NULL OR rep_min BETWEEN 1 AND 100),
  rep_max                      SMALLINT CHECK (rep_max IS NULL OR rep_max BETWEEN 1 AND 100),
  target_seconds               INTEGER CHECK (target_seconds IS NULL OR target_seconds BETWEEN 5 AND 3600),
  target_rir                   NUMERIC(3,1) NOT NULL DEFAULT 2 CHECK (target_rir BETWEEN 0 AND 5),
  rest_seconds                 INTEGER NOT NULL DEFAULT 90 CHECK (rest_seconds BETWEEN 0 AND 600),
  progression_rule             VARCHAR(10) NOT NULL DEFAULT 'double'
                                 CHECK (progression_rule IN ('double','linear','reps','duration','assisted','none')),
  is_main                      BOOLEAN NOT NULL DEFAULT false,
  set_type_defaults            JSONB,     -- {"last_set":"amrap"} | null
  notes                        TEXT,
  substituted_from_exercise_id UUID REFERENCES exercises(id),   -- template adaptation / "swap always"
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plan_exercises_rep_range_check CHECK (rep_min IS NULL OR rep_max IS NULL OR rep_max >= rep_min),
  CONSTRAINT plan_exercises_target_check CHECK (rep_min IS NOT NULL OR target_seconds IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_plan_exercises_day ON plan_exercises(plan_day_id, position);
CREATE INDEX IF NOT EXISTS idx_plan_exercises_exercise ON plan_exercises(exercise_id);

-- ---------- 4. exercise_logs: live session columns -------------------------
-- status: NOT NULL DEFAULT 'completed' is a constant default (no table rewrite on PG 11+);
-- every pre-142 row and every legacy write becomes 'completed'.
ALTER TABLE exercise_logs
  ADD COLUMN IF NOT EXISTS plan_id            UUID REFERENCES workout_plans(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS plan_day_id        UUID REFERENCES plan_days(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS status             VARCHAR(12) NOT NULL DEFAULT 'completed',
  ADD COLUMN IF NOT EXISTS session_mode       VARCHAR(10),
  ADD COLUMN IF NOT EXISTS perceived_effort   SMALLINT,
  ADD COLUMN IF NOT EXISTS summary            JSONB,
  ADD COLUMN IF NOT EXISTS client_session_id  UUID,
  ADD COLUMN IF NOT EXISTS ended_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_activity_at   TIMESTAMPTZ;
ALTER TABLE exercise_logs DROP CONSTRAINT IF EXISTS exercise_logs_status_check;
ALTER TABLE exercise_logs ADD CONSTRAINT exercise_logs_status_check CHECK (status IN ('in_progress','completed','abandoned')) NOT VALID;
ALTER TABLE exercise_logs VALIDATE CONSTRAINT exercise_logs_status_check;
ALTER TABLE exercise_logs DROP CONSTRAINT IF EXISTS exercise_logs_session_mode_check;
ALTER TABLE exercise_logs ADD CONSTRAINT exercise_logs_session_mode_check CHECK (session_mode IS NULL OR session_mode IN ('plan','freestyle','repeat')) NOT VALID;
ALTER TABLE exercise_logs VALIDATE CONSTRAINT exercise_logs_session_mode_check;
ALTER TABLE exercise_logs DROP CONSTRAINT IF EXISTS exercise_logs_perceived_effort_check;
ALTER TABLE exercise_logs ADD CONSTRAINT exercise_logs_perceived_effort_check CHECK (perceived_effort IS NULL OR perceived_effort BETWEEN 1 AND 5) NOT VALID;
ALTER TABLE exercise_logs VALIDATE CONSTRAINT exercise_logs_perceived_effort_check;
CREATE UNIQUE INDEX IF NOT EXISTS idx_exercise_logs_client_session ON exercise_logs(user_id, client_session_id) WHERE client_session_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_exercise_logs_one_in_progress ON exercise_logs(user_id) WHERE status = 'in_progress' AND is_deleted = false;
CREATE INDEX IF NOT EXISTS idx_exercise_logs_stale_sessions ON exercise_logs(last_activity_at) WHERE status = 'in_progress';
CREATE INDEX IF NOT EXISTS idx_exercise_logs_plan_day ON exercise_logs(user_id, plan_day_id, exercise_date DESC) WHERE plan_day_id IS NOT NULL;

-- ---------- 5. workout_exercises + exercise_sets: live columns -------------
ALTER TABLE workout_exercises
  ADD COLUMN IF NOT EXISTS plan_exercise_id          UUID REFERENCES plan_exercises(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS effort                    VARCHAR(6),
  ADD COLUMN IF NOT EXISTS swapped_from_exercise_id  UUID REFERENCES exercises(id),
  ADD COLUMN IF NOT EXISTS ended_reason              VARCHAR(10),
  ADD COLUMN IF NOT EXISTS updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE workout_exercises DROP CONSTRAINT IF EXISTS workout_exercises_effort_check;
ALTER TABLE workout_exercises ADD CONSTRAINT workout_exercises_effort_check CHECK (effort IS NULL OR effort IN ('easy','solid','max'));
ALTER TABLE workout_exercises DROP CONSTRAINT IF EXISTS workout_exercises_ended_reason_check;
ALTER TABLE workout_exercises ADD CONSTRAINT workout_exercises_ended_reason_check CHECK (ended_reason IS NULL OR ended_reason IN ('pain','skipped'));
CREATE INDEX IF NOT EXISTS idx_workout_exercises_plan_exercise ON workout_exercises(plan_exercise_id) WHERE plan_exercise_id IS NOT NULL;

ALTER TABLE exercise_sets
  ADD COLUMN IF NOT EXISTS target_reps       INTEGER CHECK (target_reps IS NULL OR target_reps BETWEEN 0 AND 1000),
  ADD COLUMN IF NOT EXISTS target_weight_kg  NUMERIC(7,2) CHECK (target_weight_kg IS NULL OR target_weight_kg BETWEEN 0 AND 2000),
  ADD COLUMN IF NOT EXISTS target_rir        NUMERIC(3,1) CHECK (target_rir IS NULL OR target_rir BETWEEN 0 AND 5),
  ADD COLUMN IF NOT EXISTS target_seconds    INTEGER CHECK (target_seconds IS NULL OR target_seconds >= 0),
  ADD COLUMN IF NOT EXISTS completed_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pain_flag         BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- ---------- 6. personal_records --------------------------------------------
CREATE TABLE IF NOT EXISTS personal_records (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  exercise_id      UUID NOT NULL REFERENCES exercises(id),
  kind             VARCHAR(16) NOT NULL CHECK (kind IN ('e1rm','weight','reps_at_weight','volume','duration')),
  value            NUMERIC(10,2) NOT NULL,      -- kg | kg | reps | kg | seconds
  weight_kg        NUMERIC(7,2),                -- the load of the record set (reps_at_weight: the bucket load)
  reps             INTEGER,
  previous_value   NUMERIC(10,2),               -- null = first record (baseline, not celebrated)
  set_id           UUID REFERENCES exercise_sets(id) ON DELETE SET NULL,
  exercise_log_id  UUID NOT NULL REFERENCES exercise_logs(id) ON DELETE CASCADE,
  achieved_at      TIMESTAMPTZ NOT NULL,
  is_backfill      BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT personal_records_unique_per_log UNIQUE (exercise_log_id, exercise_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_personal_records_user_ex ON personal_records(user_id, exercise_id, kind, achieved_at DESC);
CREATE INDEX IF NOT EXISTS idx_personal_records_user_time ON personal_records(user_id, achieved_at DESC);

-- ---------- 7. exercise_progress (engine state) ----------------------------
CREATE TABLE IF NOT EXISTS exercise_progress (
  user_id                   UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  exercise_id               UUID NOT NULL REFERENCES exercises(id),
  rep_scheme                VARCHAR(16) NOT NULL,   -- §6.1: '8-12' | '5-5' | 'dur' | 'reps:8-15'
  mode                      VARCHAR(10) NOT NULL CHECK (mode IN ('double','linear','reps','duration','assisted','none')),
  calibrated                BOOLEAN NOT NULL DEFAULT false,
  working_weight_kg         NUMERIC(7,2),
  e1rm_kg                   NUMERIC(7,2),
  rep_min                   SMALLINT,
  rep_max                   SMALLINT,
  next_target_reps          SMALLINT,
  next_target_seconds       INTEGER,
  best_total_reps_at_weight INTEGER,
  stall_count               SMALLINT NOT NULL DEFAULT 0,
  linear_miss_count         SMALLINT NOT NULL DEFAULT 0,
  top_of_range_streak       SMALLINT NOT NULL DEFAULT 0,  -- reps/duration modes: sessions at the top
  increment_kg_override     NUMERIC(5,2) CHECK (increment_kg_override IS NULL OR increment_kg_override > 0),
  last_evaluated_log_id     UUID,
  last_performed_at         TIMESTAMPTZ,
  last_deload_at            DATE,
  last_decision             JSONB,     -- {"reason":"increase","from_kg":60,"to_kg":62.5,"before":{…state…},"log_id":"…"}
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, exercise_id, rep_scheme)
);

-- ---------- 8. fitzy_training_proposals ------------------------------------
CREATE TABLE IF NOT EXISTS fitzy_training_proposals (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  plan_id        UUID REFERENCES workout_plans(id) ON DELETE CASCADE,   -- null for new_plan
  kind           VARCHAR(20) NOT NULL CHECK (kind IN ('new_plan','deload_week','swap_exercise','add_sets','add_exercise',
                   'remove_exercise','reduce_days','new_block','harder_variation','plan_edit')),
  source         VARCHAR(14) NOT NULL CHECK (source IN ('engine','weekly_recap','fitzy_plan','fitzy_chat')),
  title          VARCHAR(80) NOT NULL,
  rationale      VARCHAR(280),
  diff           JSONB NOT NULL,          -- §8.6 op list (or {"plan": PlanDraft} for new_plan)
  status         VARCHAR(12) NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','accepted','declined','expired','superseded','failed')),
  week_of        DATE,                    -- Monday of the recap week (weekly proposals)
  supersedes_id  UUID REFERENCES fitzy_training_proposals(id) ON DELETE SET NULL,
  model          VARCHAR(80),
  validation     JSONB,                   -- {"attempts":2,"errors":[…],"fallback_template":"full_body_3x"|null}
  expires_at     TIMESTAMPTZ,
  decided_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_fitzy_training_proposals_user ON fitzy_training_proposals(user_id, status, created_at DESC);
-- Cron expiry sweep (§3.14): pending proposals past expires_at.
CREATE INDEX IF NOT EXISTS idx_fitzy_training_proposals_expiry ON fitzy_training_proposals(expires_at) WHERE status = 'pending';

-- ---------- 9. workout_weekly_recaps (cache) --------------------------------
CREATE TABLE IF NOT EXISTS workout_weekly_recaps (
  user_id      UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  week_of      DATE NOT NULL,
  payload      JSONB NOT NULL,          -- §3.10 response body (without proposals)
  fitzy_note   TEXT,
  note_source  VARCHAR(10) CHECK (note_source IS NULL OR note_source IN ('fitzy','template')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, week_of)
);

-- ---------- 10. updated_at triggers (existing function) --------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_training_profiles_updated_at') THEN
    CREATE TRIGGER update_training_profiles_updated_at BEFORE UPDATE ON training_profiles FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_workout_plans_updated_at') THEN
    CREATE TRIGGER update_workout_plans_updated_at BEFORE UPDATE ON workout_plans FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_plan_days_updated_at') THEN
    CREATE TRIGGER update_plan_days_updated_at BEFORE UPDATE ON plan_days FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_plan_exercises_updated_at') THEN
    CREATE TRIGGER update_plan_exercises_updated_at BEFORE UPDATE ON plan_exercises FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_workout_exercises_updated_at') THEN
    CREATE TRIGGER update_workout_exercises_updated_at BEFORE UPDATE ON workout_exercises FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_exercise_sets_updated_at') THEN
    CREATE TRIGGER update_exercise_sets_updated_at BEFORE UPDATE ON exercise_sets FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_exercise_progress_updated_at') THEN
    CREATE TRIGGER update_exercise_progress_updated_at BEFORE UPDATE ON exercise_progress FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_fitzy_training_proposals_updated_at') THEN
    CREATE TRIGGER update_fitzy_training_proposals_updated_at BEFORE UPDATE ON fitzy_training_proposals FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_workout_weekly_recaps_updated_at') THEN
    CREATE TRIGGER update_workout_weekly_recaps_updated_at BEFORE UPDATE ON workout_weekly_recaps FOR EACH ROW EXECUTE FUNCTION update_updated_at(); END IF;
END $$;

-- ---------- 11. RLS (owner-only backstop; TS service layer is the real gate) --
ALTER TABLE training_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE workout_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_exercises ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE exercise_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE fitzy_training_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE workout_weekly_recaps ENABLE ROW LEVEL SECURITY;

-- Every table: owner may READ only. All writes go through the API (service role), which enforces
-- plan limits / Pro gates, validation and server-owned fields (version, source, origin_proposal_id,
-- deload_week_of, today_override, exercise visibility). Direct PostgREST writes would bypass them.
DROP POLICY IF EXISTS "training_profiles_owner_all" ON training_profiles;
DROP POLICY IF EXISTS "training_profiles_owner_select" ON training_profiles;
CREATE POLICY "training_profiles_owner_select" ON training_profiles FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "workout_plans_owner_all" ON workout_plans;
DROP POLICY IF EXISTS "workout_plans_owner_select" ON workout_plans;
CREATE POLICY "workout_plans_owner_select" ON workout_plans FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "plan_days_owner_all" ON plan_days;
DROP POLICY IF EXISTS "plan_days_owner_select" ON plan_days;
CREATE POLICY "plan_days_owner_select" ON plan_days FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM workout_plans p WHERE p.id = plan_days.plan_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS "plan_exercises_owner_all" ON plan_exercises;
DROP POLICY IF EXISTS "plan_exercises_owner_select" ON plan_exercises;
CREATE POLICY "plan_exercises_owner_select" ON plan_exercises FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM plan_days d JOIN workout_plans p ON p.id = d.plan_id
                 WHERE d.id = plan_exercises.plan_day_id AND p.user_id = auth.uid()));
DROP POLICY IF EXISTS "personal_records_owner_select" ON personal_records;
CREATE POLICY "personal_records_owner_select" ON personal_records FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "exercise_progress_owner_select" ON exercise_progress;
CREATE POLICY "exercise_progress_owner_select" ON exercise_progress FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "fitzy_training_proposals_owner_select" ON fitzy_training_proposals;
CREATE POLICY "fitzy_training_proposals_owner_select" ON fitzy_training_proposals FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "workout_weekly_recaps_owner_select" ON workout_weekly_recaps;
CREATE POLICY "workout_weekly_recaps_owner_select" ON workout_weekly_recaps FOR SELECT TO authenticated USING (user_id = auth.uid());
-- Service role.
DROP POLICY IF EXISTS "Service role full access on training_profiles" ON training_profiles;
CREATE POLICY "Service role full access on training_profiles" ON training_profiles FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role full access on workout_plans" ON workout_plans;
CREATE POLICY "Service role full access on workout_plans" ON workout_plans FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role full access on plan_days" ON plan_days;
CREATE POLICY "Service role full access on plan_days" ON plan_days FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role full access on plan_exercises" ON plan_exercises;
CREATE POLICY "Service role full access on plan_exercises" ON plan_exercises FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role full access on personal_records" ON personal_records;
CREATE POLICY "Service role full access on personal_records" ON personal_records FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role full access on exercise_progress" ON exercise_progress;
CREATE POLICY "Service role full access on exercise_progress" ON exercise_progress FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role full access on fitzy_training_proposals" ON fitzy_training_proposals;
CREATE POLICY "Service role full access on fitzy_training_proposals" ON fitzy_training_proposals FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Service role full access on workout_weekly_recaps" ON workout_weekly_recaps;
CREATE POLICY "Service role full access on workout_weekly_recaps" ON workout_weekly_recaps FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Grants. Supabase's default privileges give anon + authenticated ALL on new public tables;
-- revoke first so anon has nothing and authenticated can only read (spec §17 deviations
-- 2026-12-07 and 2026-12-08: writes are API-only; no TRUNCATE / REFERENCES / TRIGGER for anyone).
REVOKE ALL ON training_profiles, workout_plans, plan_days, plan_exercises, personal_records, exercise_progress,
  fitzy_training_proposals, workout_weekly_recaps FROM anon, authenticated, service_role;
GRANT SELECT ON training_profiles, workout_plans, plan_days, plan_exercises, personal_records, exercise_progress,
  fitzy_training_proposals, workout_weekly_recaps TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON training_profiles, workout_plans, plan_days, plan_exercises, personal_records,
  exercise_progress, fitzy_training_proposals, workout_weekly_recaps TO service_role;

-- exercise_logs.plan_id / plan_day_id are server-written links (FK checks ignore RLS, so a user
-- could otherwise point them at another user's plan). Column-level: authenticated keeps UPDATE on
-- every pre-142 column only.
DO $$
DECLARE cols text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'exercise_logs'
     AND column_name NOT IN ('plan_id','plan_day_id','status','session_mode','perceived_effort','summary',
                             'client_session_id','ended_at','last_activity_at');
  EXECUTE 'REVOKE UPDATE ON exercise_logs FROM authenticated';
  EXECUTE format('GRANT UPDATE (%s) ON exercise_logs TO authenticated', cols);
END $$;

-- ---------- 12. Pro feature gates (server-driven; §10.1) --------------------
INSERT INTO feature_gates (feature_key, required_tier) VALUES
  ('workouts_ai_plans', 'premium'),
  ('workouts_unlimited_plans', 'premium'),
  ('workouts_progression', 'premium'),
  ('workouts_analytics', 'premium')
ON CONFLICT (feature_key) DO NOTHING;

RESET lock_timeout;

COMMENT ON COLUMN exercise_logs.status IS 'in_progress | completed | abandoned. Every pre-142 row and every legacy write is completed. Readers of finished workouts MUST filter status = completed (docs/WORKOUTS_SPEC.md §3.12).';
COMMENT ON COLUMN exercise_logs.client_session_id IS 'Client-generated live-session id; idempotency key for offline sync (unique per user).';
COMMENT ON COLUMN exercises.media IS 'Licensed exercise media, relative paths (docs/WORKOUTS_SPEC.md §1.4). NULL = no licensed media; clients render the muscle map. Never ExerciseDB/GymVisual/MuscleWiki/free-exercise-db assets.';
COMMENT ON TABLE training_profiles IS 'One per user (docs/WORKOUTS_SPEC.md §2). parq is health data: owner-only, never sent to analytics.';
COMMENT ON TABLE personal_records IS 'PR events (a new row each time a record is beaten). Current record = newest row per (user, exercise, kind). Owner-only.';
COMMENT ON TABLE exercise_progress IS 'Deterministic progression engine state per (user, exercise, rep scheme). Server-written only.';
COMMENT ON TABLE fitzy_training_proposals IS 'Plan proposals (engine, weekly recap, Fitzy). Ops/numbers are server-built; the LLM never supplies numbers (docs/WORKOUTS_SPEC.md §8).';

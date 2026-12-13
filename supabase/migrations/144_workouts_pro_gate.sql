-- ============================================================================
-- 144: Workouts 1.2.0 Pro gate — `workouts_training` feature gate, the one-time
-- "trial ended" sheet state, and the gate counter for the product-fit scorecard.
-- docs/WORKOUTS_SPEC.md §10 (WORKOUTS_PRO_GATE_CONTRACT §2, §2b).
-- ADDITIVE + IDEMPOTENT. No functions, no triggers.
--
-- NOT APPLIED. Apply ALONE, with owner approval, after the 1.2.0 backend is live
-- (never `db push --include-all`: the prod history is fragile):
--   npx -y supabase@latest db query --linked -f supabase/migrations/144_workouts_pro_gate.sql
--   then insert the supabase_migrations.schema_migrations history row, refresh the DB contract
--   snapshot (node scripts/db-contract/refresh-snapshot.mjs) and drop the 144 entries from
--   PENDING_RELATIONS in apps/web/__tests__/unit/db-contract.test.ts.
--
-- Rollout: the backend treats a MISSING feature_gates row as open (EntitlementService fails
-- open), so the gate goes live the moment section 1 runs. To reopen Workouts for everyone without
-- a release: UPDATE feature_gates SET required_tier = 'free' WHERE feature_key = 'workouts_training';
-- Sections 2–3 are optional for the gate itself: the app code is fail-soft without them (the
-- sheet reads as "seen" when the gate is open and "not seen" otherwise; gate events are dropped).
-- ============================================================================

SET lock_timeout = '5s';

-- ---------- 1. The gate -----------------------------------------------------
INSERT INTO feature_gates (feature_key, required_tier) VALUES
  ('workouts_training', 'premium')
ON CONFLICT (feature_key) DO NOTHING;

-- ---------- 2. One-time "trial ended" sheet ---------------------------------
-- One row per user; `ended_sheet_seen_at` ≥ workouts_access.ended_at ⇒ the sheet for that end was
-- seen (POST /api/mobile/workouts/access/ended-sheet-seen). A later trial/pass end re-arms it.
CREATE TABLE IF NOT EXISTS public.workout_access_state (
  user_id             UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  ended_sheet_seen_at TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------- 3. Gate counter (scorecard §2b "Gate") ---------------------------
-- One row per 403 PREMIUM_REQUIRED from the `workouts_training` gate. Written after the response,
-- best-effort; read only by GET /api/admin/workouts/metrics. Small (one row per blocked tap); no retention job yet.
CREATE TABLE IF NOT EXISTS public.workout_gate_events (
  id           BIGSERIAL PRIMARY KEY,
  user_id      UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  paywall_trigger TEXT NOT NULL CHECK (paywall_trigger IN ('workout_start', 'workout_plan_save')),
  -- session_start | session_finish_offline | plan_create | plan_edit | plan_activate | plan_reorder |
  -- plan_exercise_edit | template_instantiate | today_skip | today_swap | proposal_accept
  action       TEXT NOT NULL,
  access_state TEXT,
  platform     TEXT,
  app_version  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS workout_gate_events_created_idx ON public.workout_gate_events (created_at);
CREATE INDEX IF NOT EXISTS workout_gate_events_user_created_idx ON public.workout_gate_events (user_id, created_at DESC);

-- ---------- 4. Access: service role only (clients go through the API) -------
ALTER TABLE public.workout_access_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workout_gate_events  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.workout_access_state FROM anon, authenticated;
REVOKE ALL ON public.workout_gate_events  FROM anon, authenticated;

COMMENT ON TABLE public.workout_access_state IS
  'Workouts 1.2.0: per-user one-time "trial ended" sheet acknowledgement (docs/WORKOUTS_SPEC.md §10.4).';
COMMENT ON TABLE public.workout_gate_events IS
  'Workouts 1.2.0: every workouts_training 403 (trigger, action, access state) for the product-fit scorecard (docs/WORKOUTS_SPEC.md §10.8).';

RESET lock_timeout;

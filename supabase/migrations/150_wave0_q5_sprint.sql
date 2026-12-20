-- Migration 150: Wave 0 Q5 Conversion & Survival Sprint
-- Plain DDL only (no stored procedures or business-logic triggers; see CLAUDE.md).
-- Adds:
--   1. public.user_commitments      (21-day Blueprint commitments)
--   2. public.quick_save_logs       (5-Minute Save micro-actions)
--   3. idx_fitcircles_starter_squad (partial index for auto-matched starter squads)

CREATE TABLE IF NOT EXISTS public.user_commitments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  commitment_key TEXT NOT NULL,
  goal TEXT NOT NULL,
  template_key TEXT,
  equipment TEXT,
  days_per_week SMALLINT NOT NULL DEFAULT 3 CHECK (days_per_week BETWEEN 1 AND 7),
  duration_days SMALLINT NOT NULL DEFAULT 21 CHECK (duration_days BETWEEN 7 AND 90),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'abandoned')),
  committed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, commitment_key)
);

CREATE INDEX IF NOT EXISTS idx_user_commitments_user_status
  ON public.user_commitments (user_id, status);

ALTER TABLE public.user_commitments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_commitments_own ON public.user_commitments;
CREATE POLICY user_commitments_own ON public.user_commitments
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.quick_save_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  local_date DATE NOT NULL,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('express_move', 'walk_10', 'meal_snap', 'quick_checkin')),
  source TEXT NOT NULL DEFAULT 'home_feed' CHECK (source IN ('home_feed', 'push_dmt', 'web_dashboard')),
  streak_claimed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, local_date, action_kind)
);

CREATE INDEX IF NOT EXISTS idx_quick_save_logs_user_date
  ON public.quick_save_logs (user_id, local_date DESC);

ALTER TABLE public.quick_save_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS quick_save_logs_own ON public.quick_save_logs;
CREATE POLICY quick_save_logs_own ON public.quick_save_logs
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE INDEX IF NOT EXISTS idx_fitcircles_starter_squad
  ON public.fitcircles ((metadata->>'squad_cohort_key'), (metadata->>'squad_track'))
  WHERE is_official = true AND (metadata->>'is_starter_squad') = 'true';

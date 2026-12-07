-- 140: Rewarded Pro (docs/REWARDED_PRO_SPEC.md §5). Table, indexes, RLS only.
-- No stored procedures, functions or triggers. All logic lives in the TypeScript services
-- (lib/services/rewarded-pro-service.ts, lib/rewards/*).
--
-- Apply ALONE (never `db push --include-all`), with founder approval:
--   npx -y supabase@latest db query --linked -f supabase/migrations/140_reward_claims.sql
--   then insert the supabase_migrations.schema_migrations history row, refresh the DB contract
--   snapshot (node scripts/db-contract/refresh-snapshot.mjs) and drop 'reward_claims' from
--   PENDING_RELATIONS in apps/web/__tests__/unit/db-contract.test.ts.
--
-- Until it is applied the code degrades safely: every rewarded offer reports
-- available:false (reason 'disabled'), claims answer 409 REWARD_UNAVAILABLE, and nothing
-- else (home feed, entitlements, Fitzy, wrap-ups) changes.

-- One row per rewarded-video claim (pro_pass | fitzy_messages | streak_shield) and per
-- circle-round winner grant (winner_pro, no ad). Granted rows are the source of truth for
-- rewarded Pro time (reward->>'expiresAt'), today's Fitzy bonus (reward->>'count') and the caps.
create table if not exists public.reward_claims (
  id                   uuid primary key,
  user_id              uuid not null references public.profiles(id) on delete cascade,
  offer                text not null check (offer in ('pro_pass', 'fitzy_messages', 'streak_shield', 'winner_pro')),
  -- onboarding_paywall | feed_card | fitzy_limit | paywall | pro_pass_chip | circle_round
  placement            text,
  status               text not null default 'pending'
                       check (status in ('pending', 'pending_verification', 'granted', 'rejected', 'expired')),
  -- What the claim grants: {type, hours | count | days, expiresAt (granted Pro time), reason (rejected)}.
  reward               jsonb not null default '{}'::jsonb,
  -- The user's local calendar day when the claim was created (daily caps).
  local_day            date not null,
  ad_network           text,
  ad_unit_id           text,
  -- AdMob server-side verification (GET /api/ads/admob-ssv). One transaction = one claim.
  ssv_transaction_id   text unique,
  ssv_verified_at      timestamptz,
  client_completed_at  timestamptz,
  granted_at           timestamptz,
  -- Pending claims expire 30 minutes after creation (null for winner grants).
  expires_at           timestamptz,
  -- Idempotency for server-issued grants (winner_pro: winner:<circle>:<round>:<user>).
  dedupe_key           text unique,
  created_at           timestamptz not null default now()
);

-- Daily caps / today's Fitzy bonus.
create index if not exists reward_claims_user_day_idx
  on public.reward_claims (user_id, local_day);
-- Weekly shield cap, active Pro time, history.
create index if not exists reward_claims_user_offer_created_idx
  on public.reward_claims (user_id, offer, created_at);
-- "Pass ends in 3 hours" push and the expiry sweep look up granted Pro time per user.
create index if not exists reward_claims_granted_pro_idx
  on public.reward_claims (user_id, granted_at)
  where status = 'granted' and offer in ('pro_pass', 'winner_pro');

-- Service role only: no client reads or writes.
alter table public.reward_claims enable row level security;
revoke all on public.reward_claims from anon, authenticated;

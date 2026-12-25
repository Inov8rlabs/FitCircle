-- 153_conversion_offers.sql
-- Conversion sprint: the comeback offer for people whose trial ended without a subscription
-- (docs/CONVERSION_SPRINT_SPEC.md §4, §9.1).
-- Code: apps/web/app/lib/conversion/comeback-state.ts (read-only leaf: open offer + lockout),
-- apps/web/app/lib/conversion/offers/ (the offers service), apps/web/app/api/mobile/offers/,
-- apps/web/app/api/cron/trial-comeback, apps/web/app/api/cron/trial-recap.
--
--   1. conversion_offers        One row per (person, kind, ended trial). anchor_at is the trial end
--                               the offer belongs to. Lifecycle (status): ready -> open -> redeemed
--                               | expired, or void. opened_at / expires_at are stamped once, at the
--                               first view, and never extended. deadline_shown_at is stamped when
--                               the offer was opened with the "available until" sentence; it decides
--                               the 90-day lockout floor and keeps the offer reachable when the
--                               switches are turned off. lockout_until: while it is in the future
--                               the exit-save price is not offered to that person. facts holds
--                               counts and plan labels only (planName, weekNumber, nextDayName,
--                               mealsLogged, workoutsCompleted), frozen when the row is created.
--   2. conversion_offer_events  Append-only: opened / viewed / claimed / dismissed / unavailable,
--                               per device. A device failure never changes the offer row.
--   3. promos                   Two system promo rows (trial_recap, trial_comeback). The promos are
--                               defined in code; the rows only anchor promo_user_state.promo_key
--                               (foreign key), so a recap impression or dismissal can be stored.
--
-- Schema and seed rows only: tables, constraints, indexes. No functions, no triggers, no database
-- cron. updated_at is written by the TypeScript service. RLS is on with no policies: only the
-- service role (API routes, after authentication) reads or writes these tables.
-- Idempotent (create ... if not exists, on conflict do nothing).
--
-- Apply ALONE (never `db push --include-all`), and BEFORE the backend deploy that uses it:
--   npx -y supabase@latest db query --linked -f supabase/migrations/153_conversion_offers.sql
--   then insert '153' into supabase_migrations.schema_migrations,
--   then refresh the DB contract snapshot (node scripts/db-contract/refresh-snapshot.mjs)
--   and drop conversion_offers / conversion_offer_events from PENDING_RELATIONS in
--   apps/web/__tests__/unit/db-contract.test.ts.
-- It needs migration 110 (promos). Migration 154 needs this one (foreign key): apply 153 first.
-- Until it is applied the app fails soft: a missing table reads as "no offer, no lockout" (logged
-- once per instance) and nothing else changes. The seed rows are the reason to apply it before the
-- deploy: without them a trial_recap card event fails its promo_user_state foreign key.

create table if not exists public.conversion_offers (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.profiles(id) on delete cascade,
  kind            text not null check (kind in ('trial_comeback')),
  anchor_at       timestamptz not null,
  variant         text not null check (variant in ('saved_plan','trial_activity','generic')),
  status          text not null default 'ready' check (status in ('ready','open','redeemed','expired','void')),
  created_via     text not null check (created_via in ('cron','fetch','admin')),
  open_by         timestamptz not null,
  window_hours    integer not null check (window_hours between 24 and 168),
  opened_at       timestamptz,
  opened_surface  text,
  opened_platform text check (opened_platform in ('ios','android','web')),
  deadline_shown_at timestamptz,
  expires_at      timestamptz,
  claimed_at      timestamptz,
  claimed_platform text check (claimed_platform in ('ios','android','web')),
  redeemed_at     timestamptz,
  redeemed_event_id text,
  redeemed_match  text check (redeemed_match in ('offering','claim_only','web_session')),
  lockout_until   timestamptz,
  void_reason     text,
  push_sent_at    timestamptz,
  facts           jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, kind, anchor_at)
);
create index if not exists conversion_offers_user_status_idx on public.conversion_offers (user_id, status);
create index if not exists conversion_offers_status_open_by_idx on public.conversion_offers (status, open_by);
alter table public.conversion_offers enable row level security;

create table if not exists public.conversion_offer_events (
  id          bigint generated always as identity primary key,
  offer_id    uuid not null references public.conversion_offers(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  event       text not null check (event in ('opened','viewed','claimed','dismissed','unavailable')),
  platform    text check (platform in ('ios','android','web')),
  app_version text,
  surface     text,
  reason      text,
  created_at  timestamptz not null default now()
);
create index if not exists conversion_offer_events_offer_idx on public.conversion_offer_events (offer_id, created_at);
create index if not exists conversion_offer_events_user_platform_idx on public.conversion_offer_events (user_id, platform, event, created_at);
alter table public.conversion_offer_events enable row level security;

-- System promo rows (same shape as the four of migration 110). 'live' is the only status the
-- promos CHECK allows for a served promo; copy, audience and caps live in code.
insert into public.promos (key, name, system, status, priority) values
  ('trial_recap',    'System: trial recap',          true, 'live', 0),
  ('trial_comeback', 'System: trial comeback offer', true, 'live', 0)
on conflict (key) do nothing;

-- 154_web_checkout_sessions.sql
-- Conversion sprint: a ledger of the Stripe Checkout sessions the web creates
-- (docs/CONVERSION_SPRINT_SPEC.md §5.6, §9.2).
-- Code: apps/web/app/lib/billing/checkout-ledger.ts, apps/web/app/api/billing/checkout,
-- apps/web/app/api/webhooks/stripe (a follower step), apps/web/app/lib/conversion/offers/
-- (web redemption).
--
--   web_checkout_sessions   One row per Checkout session, written when the session is created:
--                           what was quoted (price_id, currency, unit_amount, quoted_first_amount,
--                           trial_days), the exact disclosure shown (disclosure_version,
--                           disclosure_text), whether promotion codes were allowed, and the Terms
--                           consent asked for (terms_consent_required, terms_consent_text: the
--                           acceptance message sent to Stripe). The webhook fills the outcome:
--                           status, stripe_subscription_id, trial_ends_at, first_charge_at,
--                           first_amount, completed_at and terms_consent_accepted (from the
--                           completed session; null = the checkbox was not required).
--                           It holds no card data and no health data.
--
-- The row outlives the account: user_id is nullable with ON DELETE SET NULL (the pattern
-- subscription_events follows), because the day an account is deleted is the day a billing dispute
-- is most likely. stripe_session_id and stripe_subscription_id still tie the row to Stripe's
-- record. offer_id is set null when its conversion_offers row goes. Retention: the longer of three
-- years, or one year after the subscription ends. No cleanup job deletes these rows.
--
-- Schema only: one table, constraints, one index. No functions, no triggers, no database cron.
-- RLS is on with no policies: only the service role reads or writes it. Idempotent.
--
-- Apply ALONE (never `db push --include-all`), AFTER 153 (foreign key to conversion_offers) and
-- BEFORE the backend deploy that uses it:
--   npx -y supabase@latest db query --linked -f supabase/migrations/154_web_checkout_sessions.sql
--   then insert '154' into supabase_migrations.schema_migrations,
--   then refresh the DB contract snapshot (node scripts/db-contract/refresh-snapshot.mjs)
--   and drop web_checkout_sessions from PENDING_RELATIONS in
--   apps/web/__tests__/unit/db-contract.test.ts.
-- Until it is applied the app fails soft: the ledger write is a follower step of checkout and of
-- the webhook, logged and skipped; it never fails a purchase.

create table if not exists public.web_checkout_sessions (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid references public.profiles(id) on delete set null,
  stripe_session_id    text not null unique,
  flow                 text not null check (flow in ('upgrade','funnel','comeback','keep_pro')),
  plan                 text not null check (plan in ('monthly','annual','annual_save','lifetime')),
  offer_id             uuid references public.conversion_offers(id) on delete set null,
  price_id             text not null,
  currency             text not null,
  unit_amount          integer not null,
  quoted_first_amount  integer not null,
  annual_amount_at_checkout integer,
  trial_days           integer not null default 0,
  disclosure_version   text not null,
  disclosure_text      text not null,
  promotion_codes_allowed boolean not null default false,
  terms_consent_required boolean not null default false,
  terms_consent_text   text,
  terms_consent_accepted boolean,
  status               text not null default 'created' check (status in ('created','completed','expired')),
  stripe_subscription_id text,
  trial_ends_at        timestamptz,
  first_charge_at      timestamptz,
  first_amount         integer,
  completed_at         timestamptz,
  created_at           timestamptz not null default now()
);
create index if not exists web_checkout_sessions_user_idx on public.web_checkout_sessions (user_id, created_at desc);
alter table public.web_checkout_sessions enable row level security;

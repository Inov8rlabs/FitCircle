-- 151_meta_capi_sends.sql
-- Server-side Meta Conversions API (CAPI) for App Events (StartTrial, Subscribe, Purchase)
-- + Meta anonymous install id on user_attribution for ATT/consent-permitted users.
--
--   1. user_attribution.fb_anon_id  Meta FBSDK anonymous install id (captured ONLY when
--                                   Meta SDK is active: ATT authorized + non-UK on iOS,
--                                   UMP non-GDPR + non-UK on Android).
--   2. meta_conversion_sends        Exactly-once idempotency log per subscription_events.id
--                                   for Meta Graph API CAPI sends (deduplicated with on-device
--                                   FBSDK via event_id = transaction_id).
--
-- Schema only: no functions, no triggers. Service-role only (RLS on, no policies).

alter table public.user_attribution add column if not exists fb_anon_id text;
create index if not exists user_attribution_fb_anon_id_idx
  on public.user_attribution (fb_anon_id)
  where fb_anon_id is not null;

create table if not exists public.meta_conversion_sends (
  subscription_event_id text primary key references public.subscription_events(id) on delete cascade,
  user_id               uuid references public.profiles(id) on delete set null,
  -- Meta standard event name: StartTrial | Subscribe | Purchase
  event_name            text not null,
  event_id              text,
  event_at              timestamptz,
  status                text not null check (status in ('sending', 'sent', 'failed', 'skipped')),
  -- skipped: no_fb_anon_id | test_user | uk_excluded | outside_window | no_user | sandbox | not_a_conversion
  skip_reason           text,
  attempts              integer not null default 1,
  value                 numeric(14, 2),
  currency              text,
  http_status           integer,
  error                 text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  sent_at               timestamptz
);

create index if not exists meta_conversion_sends_status_idx on public.meta_conversion_sends (status, updated_at);
create index if not exists meta_conversion_sends_user_idx on public.meta_conversion_sends (user_id);

alter table public.meta_conversion_sends enable row level security;
-- Intentionally no policies: service role only.

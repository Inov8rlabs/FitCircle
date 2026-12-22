-- 152_meta_capi_hardening.sql
-- Meta Conversions API (server-side StartTrial / Subscribe): consent state and a retry outbox.
-- Code: apps/web/app/lib/ads/meta/conversions.ts, services/meta-conversion-service.ts,
-- services/attribution-service.ts, api/cron/ads/meta-conversions.
--
--   1. user_attribution.meta_*   What the person's device last said about Meta tracking
--                                (POST /api/mobile/attribution `metaTracking`). The latest
--                                report replaces the previous one. fb_anon_id (migration 151)
--                                is now kept only while both values are 'enabled' and is
--                                cleared by any other report.
--   2. meta_conversion_sends     becomes an outbox: one row per RevenueCat event, created
--                                'pending', leased while a request to Meta is in flight
--                                ('sending' + locked_until), retried with backoff
--                                (next_attempt_at), and ended as sent / failed / skipped /
--                                expired. (event_name, event_id) is Meta's deduplication key,
--                                so it is unique: one store transaction delivered under two
--                                RevenueCat event ids is sent once.
--
-- Schema only: columns, constraints, indexes. No functions, no triggers, no data changes.
--
-- Apply ALONE (never `db push --include-all`):
--   npx -y supabase@latest db query --linked -f supabase/migrations/152_meta_capi_hardening.sql
--   then insert '152' into supabase_migrations.schema_migrations,
--   then refresh the DB contract snapshot (node scripts/db-contract/refresh-snapshot.mjs)
--   and drop the 152 entries from PENDING_COLUMNS in apps/web/__tests__/unit/db-contract.test.ts.
-- Until it is applied the app fails soft: no Meta tracking state is stored and no
-- conversion is queued or sent (logged once per instance per 10 min).
-- The unique index needs meta_conversion_sends to hold no duplicate (event_name, event_id);
-- the table was empty when this was written (the integration had never been switched on).

-- 1. Device-reported Meta tracking state ------------------------------------------------

alter table public.user_attribution
  add column if not exists meta_advertiser_tracking text,
  add column if not exists meta_application_tracking text,
  add column if not exists meta_install_platform text,
  add column if not exists meta_os_version text,
  add column if not exists meta_app_version text,
  add column if not exists meta_app_build text,
  add column if not exists meta_event_ids_since timestamptz,
  add column if not exists meta_reported_at timestamptz,
  add column if not exists meta_consent_floor timestamptz;

alter table public.user_attribution
  drop constraint if exists user_attribution_meta_advertiser_tracking_check;
alter table public.user_attribution
  add constraint user_attribution_meta_advertiser_tracking_check
  check (meta_advertiser_tracking is null or meta_advertiser_tracking in ('enabled', 'disabled', 'undetermined'));

alter table public.user_attribution
  drop constraint if exists user_attribution_meta_application_tracking_check;
alter table public.user_attribution
  add constraint user_attribution_meta_application_tracking_check
  check (meta_application_tracking is null or meta_application_tracking in ('enabled', 'disabled', 'undetermined'));

alter table public.user_attribution
  drop constraint if exists user_attribution_meta_install_platform_check;
alter table public.user_attribution
  add constraint user_attribution_meta_install_platform_check
  check (meta_install_platform is null or meta_install_platform in ('ios', 'android'));

comment on column public.user_attribution.fb_anon_id is
  'Meta SDK anonymous install id of the latest reporting install. Held only while meta_advertiser_tracking and meta_application_tracking are both enabled; cleared otherwise.';
comment on column public.user_attribution.meta_advertiser_tracking is
  'Device ad-tracking permission (iOS ATT; Android advertising id not limited): enabled | disabled | undetermined. Sent to Meta as app_data.advertiser_tracking_enabled.';
comment on column public.user_attribution.meta_application_tracking is
  'App-level decision (in-app opt-out, UK, GDPR region, test account, do_not_sell): enabled | disabled | undetermined. Sent to Meta as app_data.application_tracking_enabled.';
comment on column public.user_attribution.meta_install_platform is
  'Platform of the install that sent the latest Meta tracking report (fb_anon_id belongs to it).';
comment on column public.user_attribution.meta_os_version is
  'OS version of that install (Meta extinfo[4], required for app events).';
comment on column public.user_attribution.meta_event_ids_since is
  'Since when that install attaches event_id = store transaction id to its own Meta events (X-Client-Features meta_event_id@1). Null: it does not.';
comment on column public.user_attribution.meta_reported_at is
  'When the latest report carrying metaTracking arrived. A report older than 30 days no longer allows sending.';
comment on column public.user_attribution.meta_consent_floor is
  'End of the latest refusal. Conversions that happened before it are never sent.';

-- 2. Outbox ------------------------------------------------------------------------------

alter table public.meta_conversion_sends
  add column if not exists next_attempt_at timestamptz,
  add column if not exists locked_until timestamptz,
  add column if not exists first_attempt_at timestamptz;

alter table public.meta_conversion_sends alter column attempts set default 0;

alter table public.meta_conversion_sends
  drop constraint if exists meta_conversion_sends_status_check;
alter table public.meta_conversion_sends
  add constraint meta_conversion_sends_status_check
  check (status in ('pending', 'sending', 'sent', 'failed', 'skipped', 'expired'));

create unique index if not exists meta_conversion_sends_event_key_idx
  on public.meta_conversion_sends (event_name, event_id);
create index if not exists meta_conversion_sends_due_idx
  on public.meta_conversion_sends (next_attempt_at)
  where status = 'pending';
create index if not exists meta_conversion_sends_lease_idx
  on public.meta_conversion_sends (locked_until)
  where status = 'sending';

comment on column public.meta_conversion_sends.status is
  'pending (to send, or waiting: see skip_reason) | sending (a request is in flight until locked_until) | sent | failed | skipped | expired.';
comment on column public.meta_conversion_sends.skip_reason is
  'Why the row is not sent. pending: what it waits for (no_tracking_signal, tracking_undetermined, no_fb_anon_id, stale_tracking_signal, platform_mismatch, no_os_version). skipped: no_user, test_user, uk_excluded, do_not_sell, tracking_denied, before_consent, bad_event_time, not_a_conversion, device_reports, legacy_device. expired: event_too_old, dedup_window_passed. failed: rejected, max_attempts, unconfirmed_attempt.';
comment on column public.meta_conversion_sends.attempts is
  'Requests made to Meta for this conversion (at most 8).';
comment on column public.meta_conversion_sends.next_attempt_at is
  'pending rows: when the cron looks at the row again (retry backoff, or the next check of a waiting row).';
comment on column public.meta_conversion_sends.locked_until is
  'sending rows: end of the lease. Past it the attempt is treated as crashed and the row is reclaimed.';
comment on column public.meta_conversion_sends.first_attempt_at is
  'First request Meta did not confirm (timeout, 5xx, crash). Retries stop 47 h after it: Meta only drops a repeated event_id within 48 h.';

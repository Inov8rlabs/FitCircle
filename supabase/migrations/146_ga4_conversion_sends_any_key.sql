-- 146_ga4_conversion_sends_any_key.sql
-- GA4 server events that are not RevenueCat events (docs/GA4_SERVER_CONVERSIONS.md).
--
--   ga4_conversion_sends  also records the once-per-user `tutorial_complete`
--                         (onboarding completed) send, keyed 'onboarding:<profile uuid>'
--                         in the existing primary-key column. That key is not a
--                         subscription_events.id, so the column's foreign key to
--                         subscription_events is dropped. Nothing else changes: the
--                         column keeps its name and stays the primary key (the
--                         exactly-once claim), and subscription rows keep their
--                         subscription_events.id keys.
--
--   Side effect: deleting a subscription_events row no longer deletes its send row.
--   subscription_events are kept as financial records (account deletion only sets
--   their user_id to null), so in practice nothing changes. user_id keeps its FK to
--   profiles (on delete set null).
--
-- Schema only: no functions, no triggers.
--
-- Apply ALONE (never `db push --include-all`):
--   npx -y supabase@latest db query --linked -f supabase/migrations/146_ga4_conversion_sends_any_key.sql
--   then insert '146' into supabase_migrations.schema_migrations,
--   then refresh the DB contract snapshot (node scripts/db-contract/refresh-snapshot.mjs).
-- Until it is applied the app fails soft: the `onboarding:<id>` claim fails the FK
-- (23503), so no `tutorial_complete` is sent (logged once per instance per 10 min);
-- subscription conversions are unaffected.

alter table public.ga4_conversion_sends
  drop constraint if exists ga4_conversion_sends_subscription_event_id_fkey;

comment on column public.ga4_conversion_sends.subscription_event_id is
  'Send key: a subscription_events.id, or onboarding:<profile uuid> for the tutorial_complete event.';

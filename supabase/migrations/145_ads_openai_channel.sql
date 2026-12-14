-- ============================================================================
-- 145: Ads Console — ChatGPT ads (OpenAI Ads API) channel 'openai_ads'
-- (docs/ADS_CONSOLE_SPEC.md §2.2).
--
-- Widens the channel CHECK constraints from 108 / 117 so the read-only ChatGPT
-- ads connector (apps/web/app/lib/ads/connectors/openai-ads.ts) can store its
-- entities, CAD delivery and pixel conversions. No new tables or columns:
-- ad_metrics_daily.currency already holds the network currency ('CAD'), and
-- reports convert it to USD in TypeScript (lib/ads/fx.ts, ADS_FX_CAD_USD).
--
-- user_attribution allows 'openai_ads' too so the column means the same thing as
-- AttributionChannel in lib/ads/types.ts, but nothing writes it yet: ChatGPT ads
-- have no install attribution.
--
-- Constraint names are Postgres's defaults for the inline column checks in 108 /
-- 117 (<table>_channel_check). Drop + re-add is idempotent; one transaction so a
-- failure leaves the old constraints in place. Tables + constraints only: no
-- functions, no triggers.
--
-- NOT APPLIED. Apply ALONE, with owner approval, BEFORE OPENAI_ADS_API_KEY is set
-- in Vercel (until then the first sync fails on the check):
--   npx -y supabase@latest db query --linked -f supabase/migrations/145_ads_openai_channel.sql
--   then insert the supabase_migrations.schema_migrations history row. The DB contract
--   snapshot has no CHECK constraints and no column changes here, so it needs no refresh.
-- Verify the names first (expect exactly these three rows):
--   select conrelid::regclass, conname, pg_get_constraintdef(oid) from pg_constraint
--   where contype = 'c' and conrelid::regclass::text in ('ad_entities', 'ad_metrics_daily',
--     'ad_conversions_daily', 'user_attribution', 'ad_sync_runs', 'ad_change_log')
--     and pg_get_constraintdef(oid) like '%channel%';
-- ============================================================================

begin;

alter table public.ad_entities drop constraint if exists ad_entities_channel_check;
alter table public.ad_entities
  add constraint ad_entities_channel_check check (channel in ('apple_ads', 'meta', 'google_ads', 'openai_ads'));

alter table public.ad_conversions_daily drop constraint if exists ad_conversions_daily_channel_check;
alter table public.ad_conversions_daily
  add constraint ad_conversions_daily_channel_check check (channel in ('apple_ads', 'meta', 'google_ads', 'openai_ads'));

alter table public.user_attribution drop constraint if exists user_attribution_channel_check;
alter table public.user_attribution
  add constraint user_attribution_channel_check check (channel in ('apple_ads', 'meta', 'google_ads', 'openai_ads', 'organic', 'unknown'));

commit;

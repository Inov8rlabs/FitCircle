-- 147: ad_metrics_daily.spend_reported — whether `spend` is a value the ad network reported.
--
--   true   reported: the network returned a spend value for the row (a zero is a real zero).
--   false  not reported yet: the network returned delivery (impressions, clicks) for the day
--          but no spend. ChatGPT ads report spend hours after delivery; `spend` holds 0 until a
--          later sync (the hourly sync re-reads the last 7 days) writes the reported value.
--   null   unknown: every row written before this migration, and rows written by code that
--          predates it. No backfill: nothing authoritative says those zeros were reported.
--          Readers treat a null ChatGPT-ads zero as unconfirmed (lib/ads/spend-status.ts).
--
-- Additive, nullable, no default, no data change:
--   - migrate before deploy (the normal order): old code never names the column, so it keeps
--     working; its inserts leave null (unknown), its updates leave the flag as it was;
--   - deploy before migrate: the new writer and reader fall back to the old column list when
--     the column is missing (sync-service.upsertMetrics, report-service.loadStoredMetrics), so
--     syncs and reports keep working and every ChatGPT-ads zero reads as unconfirmed.
-- After applying: refresh the schema snapshot (scripts/db-contract/refresh-snapshot.mjs).

alter table public.ad_metrics_daily add column if not exists spend_reported boolean;

comment on column public.ad_metrics_daily.spend_reported is
  'true: spend is a network-reported value (zero included); false: delivery reported, spend not yet (stored as 0); null: unknown (written before migration 147). See lib/ads/spend-status.ts.';

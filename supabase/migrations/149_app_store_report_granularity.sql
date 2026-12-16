-- 149: Apple campaign reports, weekly granularity (docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10).
--
-- App Store Connect publishes the Detailed reports as DAILY, WEEKLY and MONTHLY instances. A weekly
-- instance covers Monday to Sunday and its Date column is the Monday (Apple: "For weekly and monthly
-- report instances, the Date column represents the first day of the week and month"). Apple applies
-- the same privacy thresholds to every granularity, so a weekly row aggregates more people and is
-- hidden less often.
--
-- Daily and weekly snapshots are kept apart. A weekly pointer for a Monday never replaces the daily
-- pointer for that Monday, and readers never add the two together. Monthly is not imported.
--
-- Both tables were empty in production when this was written (no import has run). Existing rows,
-- if any, are daily: the column defaults to 'DAILY'.
-- No functions, triggers or procedures. Server-only tables: grants are unchanged from 148.

alter table public.app_store_report_days
  add column if not exists granularity text not null default 'DAILY';
alter table public.app_store_report_days
  drop constraint if exists app_store_report_days_granularity_check;
alter table public.app_store_report_days
  add constraint app_store_report_days_granularity_check check (granularity in ('DAILY', 'WEEKLY'));

-- One published pointer per report, granularity and Date (was: per report and Date).
alter table public.app_store_report_days drop constraint if exists app_store_report_days_pkey;
alter table public.app_store_report_days add constraint app_store_report_days_pkey primary key (report, granularity, date);

drop index if exists public.app_store_report_days_processing;
create index if not exists app_store_report_days_processing
  on public.app_store_report_days (report, granularity, processing_date desc);

-- Staged counts carry their instance's granularity. Instance ids are unique across granularities,
-- so the key (report, metric, date, campaign, instance_id) is unchanged.
alter table public.app_store_campaign_daily
  add column if not exists granularity text not null default 'DAILY';
alter table public.app_store_campaign_daily
  drop constraint if exists app_store_campaign_daily_granularity_check;
alter table public.app_store_campaign_daily
  add constraint app_store_campaign_daily_granularity_check check (granularity in ('DAILY', 'WEEKLY'));

comment on table public.app_store_campaign_daily is
  'Apple App Store Connect detailed campaign reports, summed visible rows per date and campaign token (daily rows, and weekly rows dated the Monday). Noised; rows under 5 users are suppressed by Apple; a missing row is unknown, not zero. Never add weekly to daily.';

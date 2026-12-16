-- 148: App Store Connect campaign reports (Analytics Reports API, detailed), aggregate per App
-- Store campaign link token. docs/CHATGPT_ADS_IOS_MEASUREMENT.md §10.
--
-- Tables and constraints only: no functions, no triggers. Service role only (RLS on, no policies).
-- Rows are Apple's aggregates per (date, campaign token bucket). Nothing here is per person.
-- A (report, date, campaign) with no row is UNKNOWN (Apple may have suppressed rows), never zero.
-- Nothing is deleted by the import: superseded snapshots are kept.

-- One import at a time, with a fencing token. Taken by INSERT fence 1 (fails on conflict) or by
-- compare-and-swap of an expired lease: UPDATE ... SET fence = old + 1 WHERE fence = old AND
-- expires_at < now. Never deleted, so fences only grow. Release expires the caller's own lease.
create table if not exists public.app_store_import_lock (
  name       text        primary key,
  holder     text        not null,
  expires_at timestamptz not null,
  fence      bigint      not null check (fence > 0),
  unique (name, fence)
);

-- The PUBLISHED snapshot: which imported instance each report Date is read from.
-- (lock_name, fence) must reference the CURRENT lock row: PostgreSQL checks the foreign key inside
-- every INSERT/UPDATE that sets it, so a writer whose fence was superseded by a takeover fails with
-- 23503, atomically with its publish. ON UPDATE CASCADE moves every pointer to the new fence when a
-- takeover commits (it waits for an in-flight publish holding the key-share lock).
-- Publishing is UPDATE ... WHERE processing_date < new, so a Date only moves forward.
-- conflict = two instances with the same processingDate disagree for this Date (shown unverified).
create table if not exists public.app_store_report_days (
  report          text        not null check (report in ('subscription_event', 'app_download')),
  date            date        not null,
  processing_date date        not null,
  instance_id     text        not null,
  imported_at     timestamptz not null default now(),
  conflict        boolean     not null default false,
  lock_name       text        not null default 'campaign_reports',
  fence           bigint      not null,
  primary key (report, date),
  foreign key (lock_name, fence) references public.app_store_import_lock (name, fence)
    on update cascade on delete restrict
);
create index if not exists app_store_report_days_processing
  on public.app_store_report_days (report, processing_date desc);
create index if not exists app_store_report_days_fence
  on public.app_store_report_days (lock_name, fence);

-- Staged summed visible counts per instance, Date and campaign bucket (a known token, '(none)' or
-- '(other)'). Immutable once staged (INSERT ... ON CONFLICT DO NOTHING, verified by read-back).
-- Only rows whose instance_id is the Date's published instance are read.
create table if not exists public.app_store_campaign_daily (
  report          text        not null check (report in ('subscription_event', 'app_download')),
  metric          text        not null check (metric in ('free_trial_starts', 'first_time_downloads')),
  date            date        not null,
  campaign        text        not null,
  instance_id     text        not null,
  value           integer     not null check (value >= 0),
  processing_date date        not null,
  synced_at       timestamptz not null default now(),
  primary key (report, metric, date, campaign, instance_id)
);

alter table public.app_store_import_lock    enable row level security;
alter table public.app_store_report_days    enable row level security;
alter table public.app_store_campaign_daily enable row level security;

-- Server-only tables (same pattern as 133/134/140): no client role access, service role explicit.
revoke all on public.app_store_import_lock    from anon, authenticated;
revoke all on public.app_store_report_days    from anon, authenticated;
revoke all on public.app_store_campaign_daily from anon, authenticated;
grant select, insert, update, delete on public.app_store_import_lock    to service_role;
grant select, insert, update, delete on public.app_store_report_days    to service_role;
grant select, insert, update, delete on public.app_store_campaign_daily to service_role;

comment on table public.app_store_campaign_daily is
  'Apple App Store Connect detailed campaign reports, summed visible rows per date and campaign token. Noised; rows under 5 users are suppressed by Apple; a missing row is unknown, not zero.';

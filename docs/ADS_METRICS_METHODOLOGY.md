# Ads Console — Metrics Methodology

Source of truth for every number the Ads Console shows (`GET /api/admin/ads/*`, admin app → Ads).
Code: `apps/web/app/lib/ads/metrics.ts` (revenue + per-user outcomes + ratios), `report.ts` (slicing, totals,
time series), `services/report-service.ts` (loading), `data-health.ts`, `definitions.ts` (tooltip one-liners —
keep in sync with this file). Golden test with hand arithmetic: `apps/web/app/api/admin/ads/__tests__/golden.test.ts`.

Last verified against: RevenueCat webhook docs (event types and fields; taxes and commissions) and Apple Ads
Campaign Management API v5 (`SpendRow`, `ReportingRequest`) on 2026-10-24.

---

## 1. Two kinds of numbers, joined on a cohort

| | Delivery (network-reported) | Outcomes (our data) |
|---|---|---|
| Metrics | spend, impressions, taps, installs | users, activated, trials, payers, revenue |
| Source | `ad_metrics_daily` (synced from Apple Ads / Meta) | `profiles`, `user_attribution`, `food_log_entries`, `daily_tracking`, `subscription_events` |
| Dated by | **report day** of the delivery (network's time zone) | the user's **sign-up day** (`profiles.created_at` in the report time zone) |

A range `start … end` therefore means: *spend delivered on those days* vs *outcomes of users who signed up on those
days*. Revenue of those users is followed forward in time (D7, D30, to date), not limited to the range.

**Report time zone**: `ADS_REPORT_TIMEZONE`, default `America/New_York`. Apple reports in the org time zone
(`timeZone: ORTZ`); the two must match or day boundaries differ — `GET /api/admin/ads/verify` checks this live.
Meta reports in the ad account time zone.

**Cohort loading**: profiles are read with `created_at` in `[start 00:00Z − 14 h, end+1 00:00Z + 14 h)` (covers every
zone from UTC−12 to UTC+14) and then kept only when their local date in the report time zone is within
`start … end` inclusive. A user who signs up at 23:59:59 local on `end` is in; 00:00:00 the next day is out.

## 2. Delivery metrics

| Key | Formula | Notes |
|---|---|---|
| `spend` | Σ `spend` of **campaign-level** rows with `date` in range | Apple `localSpend` (org currency), Meta `spend`, ChatGPT ads `spend` (CAD, converted to USD on read — §11). Summed in integer cents. Non-USD spend with no FX rate sets `mixedCurrency` and dataHealth → red. |
| `impressions` | Σ `impressions` | |
| `taps` | Σ `taps` | Apple taps; Meta `clicks` (all clicks, not only link clicks); ChatGPT ads `clicks`. |
| `installs` | Σ `installs` | Apple **`totalInstalls`** = tap-through + view-through, new downloads + redownloads (Apple defines `totalAvgCPI` on this). `tapInstalls` (30-day tap window) would be lower. Meta: `mobile_app_install` action. ChatGPT ads: always 0 (the network reports no installs). |

Breakdowns below campaign level (ad group, keyword, ad) use that level's own rows. Delivery the network reports on no
child entity — Apple **Search Match** has no keyword; Meta has no keywords — goes to the channel's
"unattributed …" row as `campaign − Σ children` (per field, clamped at 0), so **every breakdown adds up to the
totals**. A negative gap (children > campaign) is a data error and shows up in dataHealth.

## 3. Outcome metrics (per user, then summed)

Excluded from every count: internal / review / test-lab / QA / Play pre-launch tester sign-ups and Apple's mock
AdServices payload (`lib/ads/test-users.ts`; `?includeTest=1` counts them; the overview reports how many were left
out by reason). Users are attributed by `user_attribution` (first touch wins); a mock (`is_test`) attribution counts
as no attribution.

| Key | Definition |
|---|---|
| `users` | Cohort users attributed to the slice. **Totals and the time series count only paid-channel users** (apple_ads, meta, google_ads); organic / unknown keep their own rows in the by-channel table. |
| `activated` | First activity in `[signup − 1 min, signup + 7 × 24 h)`. Activity = a `food_log_entries` row **not** imported from Apple Health / Health Connect (`input_method ≠ 'imported'`), or a `daily_tracking` row **not** created by a step auto-sync (`steps_source ∉ {healthkit, google_fit}`). Uses row `created_at`. |
| `trials` | User has a PRODUCTION `INITIAL_PURCHASE` with `period_type = TRIAL` (not a Family Sharing copy). |
| `payers` | User has ≥ 1 paid charge (§4: a charge with price > 0 or an unknown price) and more paid charges than net refunds (refunds − refund reversals). A fully refunded buyer is not a payer. To date, no window. |
| `revenueD7` | Σ net revenue of the user's events with `event_timestamp − signup < 7 × 24 h`. |
| `revenueD30` | Same, `< 30 × 24 h`. |
| `revenueToDate` | Σ net revenue of all the user's events so far. |

Windows are half-open (`<`), identical for activation and revenue. Event time = `subscription_events.event_timestamp`
(RevenueCat `event_timestamp_ms`; retries keep it). A refund is dated when it happened, so a refund on day 10 reduces
D30 and to-date but not D7.

**Incomplete flags**: with `age = today − end` (days), `activated` and `d7` are incomplete while `age < 8`, `d30` while
`age < 31` (the last cohort day's latest sign-up needs the full window). The UI greys these.

## 4. Revenue rules (one event → net USD)

Only `subscription_events` rows with `environment = 'PRODUCTION'` are loaded or counted. Per event
(`classifyEvent` in `metrics.ts`):

1. **Kind**
   - *charge*: `INITIAL_PURCHASE`, `RENEWAL` (includes trial conversions — RevenueCat sends them as `RENEWAL`),
     `NON_RENEWING_PURCHASE` (lifetime).
   - *refund*: `CANCELLATION` with a negative `price` (RevenueCat: price is negative for refunds) or
     `cancel_reason = CUSTOMER_SUPPORT`. Amount = |price|.
   - *refund reversal*: `REFUND_REVERSED` (App Store only) — adds the amount back.
   - everything else (`PRODUCT_CHANGE`, `UNCANCELLATION`, `EXPIRATION`, `BILLING_ISSUE`, `TRANSFER`,
     `SUBSCRIPTION_EXTENDED`, `TEMPORARY_ENTITLEMENT_GRANT`, `TEST`, …) = $0. A product change's money arrives as its
     own `RENEWAL` / `INITIAL_PURCHASE`; counting `PRODUCT_CHANGE` too would double it.
2. **Zero-value cases**: `period_type = TRIAL` charges (even if a price is present), `is_family_share = true`
   (the organiser's purchase is the paid one), `store = PROMOTIONAL`, and Stripe-native webhook rows
   (ids `stripe:*` — RevenueCat reports the same web purchases/refunds as `store = STRIPE`).
3. **Gross USD** = `price` (RevenueCat's USD-converted, tax-inclusive price). If `price` is null and `currency = USD`,
   `price_in_purchased_currency`. Otherwise the amount is unknown → $0 and counted in dataHealth (`missingPrice`).
4. **Take-home rate** = `1 − tax_percentage − commission_percentage` (RevenueCat's proceeds formula; both are fractions
   of the gross price; App Store tax is deducted before commission, matching Apple). If those are absent, the
   deprecated `takehome_percentage`. If that is absent too, a store fallback — 0.85 (App Store Small Business /
   Play subscriptions) or 0.97 (Stripe) — which **ignores tax** and is counted in dataHealth (`fallbackRateUsed`).
5. **Net** = round(gross × rate, cents); refunds negative.
6. **Each money movement counts once**: duplicates by event id, or by `(kind, store, transaction_id)` across event
   ids and across users (re-deliveries, restores, transfers), are dropped keeping the earliest. Purchase and refund of
   one transaction share `transaction_id`, hence the kind in the key.

Examples (golden test): $9.99 monthly at 15 % commission → $8.49; $29.99 annual with 20 % tax + 15 % commission →
$19.49; $179.99 lifetime with takehome 0.85 → $152.99.

## 5. Ratios

Every ratio is `null` (shown "—") when its denominator is 0; never NaN/Infinity.

| Key | Formula |
|---|---|
| `cpt` | spend ÷ taps |
| `ttr` | taps ÷ impressions |
| `cpi` | spend ÷ installs |
| `costPerUser` | spend ÷ users |
| `costPerActivated` | spend ÷ activated |
| `costPerPayer` (CAC) | spend ÷ payers |
| `costPerTrial` | spend ÷ trials |
| `conversionRate` | installs ÷ taps |
| `roasD7` / `roasD30` / `roasToDate` | revenueD7 / revenueD30 / revenueToDate ÷ spend |
| `installToUser` | users ÷ installs |
| `userToActivated` | activated ÷ users |
| `userToPayer` | payers ÷ users |
| `attributionCoverage` | users ÷ `networkSignUps` when the network reports sign-ups, else users ÷ installs (`attributionCoverageBasis` says which; totals sum each channel's own denominator → `mixed`) |

**Network conversions** (`networkSignUps`, `networkTrials`): what the ad network itself counts, from
`ad_conversions_daily` (migration 117; Google Ads `segments.conversion_action*` by campaign and day, synced hourly with
delivery). Google Ads uses `metrics.all_conversions` of actions bucketed `sign_up` / `trial` (imported GA4 `sign_up`,
`trial_start`; GA4-imported actions are usually secondary goals, so they never reach `metrics.conversions`). Google
matches these through the advertising id (incl. view-through), so they are an upper bound for what we can attribute
per user. `null` = the network has no such conversion action (Apple, Meta, Google until the GA4 event is imported),
and below campaign level (stored per campaign only).

Rows for organic / unknown have spend 0, so their cost ratios are 0 or null — they are outcome-only rows.
Time series: spend and installs by report day; users, activated, payers and revenue (to date) by sign-up day;
`cumulativeRoas` = running Σ revenue ÷ running Σ spend. Σ points = totals (enforced by invariant tests).

## 6. Known limitations

- **Unconfirmed spend (ChatGPT ads, migration 147).** OpenAI reports delivery before spend. A day whose spend is not reported yet, or a ChatGPT 0 stored before 147, is *unconfirmed*: every total that includes it is a lower bound (shown "≥ $X", flag `spendIncomplete`). Every spend-based ratio is null: cost per tap, install, sign-up, activated, trial and payer, CAC, ROAS, and the cumulative daily ROAS from that day on. A ChatGPT slice with **no row at all** in range is `spendUnverified` (shown "Unverified", never $0.00). A missing campaign-day *inside* a range with other rows cannot be detected: the API gives no completeness marker. Data health "Spend completeness" stays *warn* while ChatGPT ads are configured. Rules: `lib/ads/spend-status.ts`.

- **Cash basis.** Revenue is counted when charged. An annual plan ($29.99) counts in full at purchase; a lifetime
  purchase ($179.99) counts once. There is no deferral, no MRR normalisation and **no LTV projection** yet — "to date"
  ROAS understates long-run value for monthly plans and front-loads annual/lifetime.
- **Attribution coverage.** Until iOS server-side attribution reporting (AdServices token → `POST /api/mobile/attribution`)
  ships in the next app release, Apple Ads users are attributed only by RevenueCat's Apple Search Ads fallback, which
  creates an attribution row when the user purchases or starts a trial. Apple Ads sign-ups who never start a trial
  appear as *Unknown*: Apple users / activated are understated, cost per user overstated, user→payer overstated.
  Payers and revenue are mostly captured. dataHealth reports coverage (`attributedPaidUsers ÷ paidInstalls`).
- **Google Ads coverage.** Google App-campaign installs from Play search / YouTube / Discover / view-through mostly reach
  the app with an organic Play referrer (`google-play` / `organic`, no click id), so the install referrer can attribute only
  click-throughs with a gclid/gbraid. Google matches the rest by advertising id inside Firebase / GA4. Until the GA4
  attribution sync runs (docs/ADS_ATTRIBUTION_GA4.md) those users count as *Organic*; compare Google Ads users with
  `networkSignUps` / installs (`attributionCoverage`). Users the GA4 sync upgrades have source `google_ads_ga4`.
- **Installs ≠ sign-ups.** Network installs include redownloads and view-through installs and are dated by install;
  users are dated by sign-up. `installToUser` is not a funnel conversion in the strict sense.
- **Network restatement.** Apple and Meta restate recent days; the sync re-pulls the last 3 days each run. Older diffs
  need a backfill (`/api/cron/ads/sync?start&end`); `/verify` says which.
- **Refunds of earlier periods.** RevenueCat fires `CANCELLATION` only for the latest period's refund; refunds of older
  periods are invisible to webhooks and are not subtracted. App Store upgrade proration credits are not reported either.
- **Tax fallback.** Events without tax/commission data use a store rate on the tax-inclusive price (overstates net
  where VAT applies). Counted in dataHealth.
- **Currencies.** Non-USD spend (ChatGPT ads, CAD) is converted to USD at one flat rate per currency (§11), not the
  day's rate; with no rate it is summed as reported and dataHealth goes red. Revenue is USD.
- **ChatGPT ads have no iPhone attribution.** The ad opens our landing page, then the App Store; the App Store passes
  nothing to the app, so iPhone sign-ups from ChatGPT ads are Organic / unknown. Only an Android install through the
  landing page's Play link (`utm_source=chatgpt` in the install referrer) is attributed to `openai_ads`; the live
  campaigns target iPhone only, so in practice its users / payers / revenue are 0 and its CAC / ROAS are empty. Real for
  the channel: delivery, network conversions (pixel `lead_created` = App Store taps, kind `other`, consented visitors
  only, and only for campaigns with the conversion attached) and the funnel's upper bound (§12). App Store taps are not
  installs.
- **Purchases without a user.** RevenueCat events whose `app_user_id` is not a FitCircle profile (anonymous purchases)
  have `user_id = null` and are not attributed to any cohort.
- **Activation proxy.** Uses row creation time; a manual weight entered on a day whose row was created by a step
  auto-sync is not seen as activation (under-count). The onboarding first check-in counts as activation.

## 7. Data health (`overview.dataHealth`, computed on read)

| Check | Green | Amber | Red |
|---|---|---|---|
| Sync freshness (per configured channel, latest `ad_sync_runs.ok = true`) | ≤ 2 h old | > 2 h, or the latest run failed | never succeeded, or > 26 h |
| Spend reconciliation (campaign spend = Σ ad-group spend per campaign/day, ±$0.01) | all match | some mismatch | > $1 and > 1 % of spend unreconciled |
| Keyword coverage (Apple Σ keyword ÷ campaign spend) | informational — the remainder is Search Match; keyword rows are never compared for equality | | |
| Attribution coverage (attributed paid users ÷ paid installs; per channel ÷ network sign-ups, else installs — `byChannel`) | ≥ 50 % overall and per channel | < 50 % overall or for any channel (with the explanation above) | |
| Revenue data (cohort's PRODUCTION revenue events) | no fallbacks | events with no USD price or with the store-fallback rate | |
| Currency | all USD, or non-USD converted with an `ADS_FX_<CUR>_USD` rate | non-USD converted with the built-in fallback rate | any non-USD spend with no rate (summed as-is) |

Also reported: events lacking `takehome_percentage` (informational — tax/commission used instead), duplicates
dropped, Family Sharing copies excluded.

**Live verification**: `GET /api/admin/ads/verify?start&end&channel=apple_ads` requests Apple's campaign report for the
range without granularity (`returnRowTotals` + `returnGrandTotals`, `timeZone: ORTZ`) and compares spend
(±$0.01), impressions, taps and installs (`totalInstalls`, exact) with Σ stored campaign-level rows, per field and
per campaign, plus the org time zone (`GET /acls`) vs `ADS_REPORT_TIMEZONE`. Read-only.
`channel=openai_ads` does the same against ChatGPT ads account insights (`time_granularity=none`), comparing in the
account currency (CAD, as stored, before §11 conversion); the account time zone is America/Toronto.

## 8. Virality (`GET /api/admin/ads/virality`, admin app → Ads → Virality)

Do new users bring in other people? Code: `lib/ads/virality.ts` (pure rules), `services/virality-service.ts`
(loading), `definitions.ts` (`VIRALITY_DEFINITIONS`). Tests: `lib/ads/__tests__/virality.test.ts`,
`api/admin/ads/__tests__/virality.test.ts`.

**Cohort.** The same sign-up cohort as §1/§3 (`AdsReportService.reportCohort`): same range, report time zone,
attribution and test-user exclusion. Unlike the overview's paid-only totals, the virality **totals count every
sign-up** (organic and unknown too). Rows use the overview's breakdowns (channel, platform, campaign, ad group,
keyword, ad), with the same keys and labels, and add up to the totals.

**Window.** Every metric uses `[sign-up − 1 min, sign-up + 7 × 24 h)`, the activation window. A range is
**maturing** while `today − end < 8` days (same rule as D7 ROAS). Each sign-up day in `days[]` has its own flag. A
maturing number can still grow.

**Test users on both sides.** The inviter must be in the cohort, so test users are already out. Every invitee,
circle joiner and co-member is classified with the same `classifyTestUser` rules (profile email / `is_admin` /
mock attribution). A test account, or an id with no profile (deleted), never counts. `?includeTest=1` counts test
users on both sides.

**Public circles never count.** These are circles with `visibility = public`, plus the demo circle `dc69b1b5…`
by id. Joining one is not a social connection. Circles with status `cancelled` / `draft`, and circles that could
not be loaded, never count either.

| Key | Definition |
|---|---|
| `invited` | User invited within the window by **any DB-visible route**: (a) sent a `referral_invites` row (`status ≠ failed`, by `sent_at`), (b) a referral with `inviter_id` = user, status `pending`/`qualified`, real invitee, `attributed_at` in the window, (c) someone else joined a non-public circle with `fitcircle_members.invited_by` = user (creator self-rows excluded), real joiner, `joined_at` in the window. `invitedBy` counts users per route. |
| `invitesSent` / `inviters` / `invitesPerInviter` | (a)-route invites in the window ÷ users who sent ≥ 1. Failed deliveries are reported separately (`invitesFailed`). |
| `inviteJoinRate` | Of `invitesSent`, those with status `joined`/`qualified` whose `referral_id` resolves to a valid referral with a real invitee (to date) ÷ `invitesSent`. |
| `friendsBroughtIn` | Distinct **new** real users brought in within the inviter's window: a valid referral of a cohort inviter, or a join into a cohort user's non-public circle with `invited_by` = them. "New" means the friend's profile was created after the inviter signed up. Each friend is credited once across the whole cohort: the referral inviter first, otherwise the earliest circle inviter. So slices add up. |
| `kFactor` | `friendsBroughtIn ÷ users` (window: 7 days). `kFactorToDate` / `friendsToDate`: same with no upper bound. |
| `sociallyActivated` (headline) | User was in a non-public circle **at the same time** as ≥ 1 other real member, at some point inside the window. Membership interval = `[joined_at, ∞)` while `active`/`completed`; `[joined_at, dropped_at or disqualified_at)` otherwise. A `pending` row, or an ended row with no end date, never overlaps. |
| `circles` | Circle state in the window, first match wins: `social` (= socially activated), `soloPrivate` (in a non-public circle with no other real member), `publicOnly`, `none`. |
| `blendedCac` | `spend ÷ (paidUsers + paidFriends)`. `paidUsers` = users of the slice attributed to an ad network; `paidFriends` = the friends those users brought in (7-day window). Null without spend. Shown beside `costPerPaidUser` = spend ÷ paidUsers. |

**Rejected on purpose:** referrals in `rejected` (device fraud), `revoked` or `review`; failed invites; public
circle joins; `referral_codes` (one is auto-created for every user, so it is not a sign of intent).

**What the database cannot see (share-sheet gap).** Shares from the iOS / Android share sheet and "copy link"
are only in Amplitude (`Referral Invite Sheet Opened`, `Invite Created`, `Invite Shared`, `Referral Invite
Shared`). Opens of `/i/<code>` and `/join/<code>` are not recorded server-side: the landing pages only read
(`ReferralService.preview`), and the store-button clicks go to client-side analytics. A shared link **is**
counted when it leads to a sign-up that claims the code (`referrals.source` = `universal_link`, `app_link`,
`play_referrer`, `paste`, `typed`, `web` or `circle_join`). So "invited" is a **lower bound**. The response
carries `coverage.counted`, `coverage.notCounted` and `coverage.sourceRows` (raw row counts before filters).

**Caveat on circle invites.** `POST /api/mobile/circles/join` sets `invited_by` to the **circle creator** for
every join by invite code, whoever shared the code. A member who shares their circle's code therefore credits
the creator, not themselves.

## 9. Ad revenue — AdMob (`GET /api/admin/ads/revenue`, admin app → Ads → Revenue)

### 9.1 Source
- `ad_revenue_daily` (migration 126): the AdMob Network Report (`admob.googleapis.com/v1/accounts/{pub}/networkReport:generate`)
  by `DATE × APP × PLATFORM × AD_UNIT × FORMAT × COUNTRY`, metrics `ESTIMATED_EARNINGS`, `AD_REQUESTS`,
  `MATCHED_REQUESTS`, `IMPRESSIONS`, `CLICKS`. Synced inside the hourly `/api/cron/ads/sync` (and "Sync now") for
  Pacific today−3 … today (first run: 90 days); each window is replaced, so restated rows are never doubled.
  Runs are logged in `ad_sync_runs` with `channel = 'admob'`.
- **Estimates.** The API only has *estimated* earnings; AdMob revises them for a few days and finalises the month after
  it closes (AdMob → Payments). Every surface labels them "estimated".
- **Pacific days.** The API accepts only `America/Los_Angeles` as the report time zone; spend / sign-ups use the console
  time zone (America/New_York), so daily ad revenue and spend are offset by 3 hours.
- Only additive counts are stored; every rate is derived from sums, so any grouping matches AdMob.

### 9.2 Metrics
| Key | Formula |
|---|---|
| `earnings` | Σ estimated earnings (USD) |
| `matchRate` (fill) | matched requests ÷ ad requests |
| `showRate` | impressions ÷ matched requests |
| `ctr` | clicks ÷ impressions |
| `ecpm` | earnings ÷ impressions × 1,000 |
| `avgDau` | distinct signed-in non-test users whose app loaded the Home feed (`home_feed_decisions`, Pacific day), mean over days with data |
| `arpdau` | Σ earnings ÷ Σ daily active users (days with a DAU measurement) |

DAU comes from `home_feed_decisions` (every 1.0.8+ app loads Home on launch; rows are kept 90 days). Ads run only on
Home, so this is the audience that can see them. Signed-out users are not counted.

### 9.3 Returns on ad spend
- **Per paid channel (cohort basis):** `roas = (subscription revenue to date + ad revenue to date) ÷ spend` for the
  channel's sign-up cohort. `roasSubscriptions` is the existing ROAS to date.
- **Ad revenue per channel is an estimate (allocation):** AdMob does not report revenue per user, so each day's
  platform ARPDAU is credited to every user active that day (Σ over the cohort, sign-up → today). Summed over all
  active users it equals the real earnings.
- **Blended (cash basis, all users):** (AdMob earnings + net subscription revenue booked on days in the range) ÷ paid spend on days in the range.
- Funnel costs per channel: cost per sign-up (`costPerUser`), per activated user, per trial, per payer; TTR and install
  conversion rate (installs ÷ taps) from the network.
- When AdMob is not connected, ad revenue is `null` ("—"), never 0.

### 9.4 Access (one time, owner)
The AdMob API needs OAuth user consent (no service accounts). `scripts/admob-oauth.mjs --client <client.json>` runs the
consent flow for scope `admob.readonly`, checks access with a 7-day read-only report, and pipes
`ADMOB_OAUTH_CLIENT_ID`, `ADMOB_OAUTH_CLIENT_SECRET`, `ADMOB_OAUTH_REFRESH_TOKEN` and `ADMOB_PUBLISHER_ID` into Vercel
as sensitive production env vars. The OAuth consent screen must be **In production** (a "Testing" app's refresh tokens
expire after 7 days; the sync then fails with `invalid_grant`).

### 9.5 Not used as a source
- **Amplitude** already receives per-impression paid values (Android `Analytics.adRevenue`, iOS `AdTelemetry.paid`),
  but iOS divides `GADAdValue.value` (already in currency units) by 1,000,000, so iOS ad revenue there is 10⁶× too small.
- **GA4 / BigQuery `ad_impression`** (Firebase logs it with `value` when the AdMob app is linked to Firebase) would need
  no new auth (the `google-ads-reporting` service account already reads the export), but the export only starts on
  2026-11-01, carries no ad requests / match rate, and depends on the AdMob ↔ Firebase app link. A fallback, not the source.

## 10. Keyword funnel (`GET /api/admin/ads/keywords`, admin app → Ads → Keywords)

Per keyword (Apple Ads) or ad group (Apple Ads, Google Ads): spend → taps → installs → sign-ups →
reached paywall → trials → payers → net revenue, plus cost per sign-up / trial / payer. Built with the
overview's own slicing (`report.ts buildRows` / `buildTotals` with a channel filter), so every number
uses §2–§5 unchanged; `lib/ads/keyword-funnel.ts` only adds:

- **Reached paywall** — sign-ups with `profiles.onboarding_paywall_at` set (first onboarding paywall view,
  any time so far). Clients older than the trial-first onboarding never record it, so it is a lower bound.
- **Unattributed row** — delivery the network reports on no keyword / ad group (Apple Search Match:
  campaign spend − keyword spend, clamped at 0) plus the channel's sign-ups whose attribution has no
  keyword / ad group id (Search Match taps, no-consent installs, Google campaign-only / GA4-matched users).
  Rows therefore add up to the channel's campaign-level total, which equals the overview by campaign;
  `reconciliation` checks every field and shows any gap.
- **Known gap** — Google Ads ad-group rows can't select the app-install column, so ad-group installs are
  conversions and do not add up to the campaign's app installs (reported with a note, not hidden).
- **Unknown ids** — attribution ids that match no synced keyword / ad group and have no delivery (e.g.
  Google install-referrer ad group ids that are not the account's ad groups) stay as `#id` rows with
  `unknownEntity: true`; their sign-ups cannot be paired with spend.
- **Too few to judge** — rows with < 10 attributed sign-ups (`lowSample`). Flags: `no_signups` (≥ $1 spend,
  no attributed sign-up), `no_trials` (sign-ups, no trial). Read a flag together with `lowSample`.

Keyword-level delivery comes from the Apple keyword report (`ad_metrics_daily` level `keyword`, already
synced); Google Ads attribution carries no keyword, so Google is ad group only.

## 11. Currency (`lib/ads/fx.ts`)

- **Stored native.** `ad_metrics_daily.spend` is what the network reported, in `ad_metrics_daily.currency`
  (Apple / Meta / Google: USD; ChatGPT ads: CAD). Budgets and bids in `ad_entities` are in `bid_currency`. The
  stored rows stay comparable with the network's own UI and `/verify`.
- **Converted once, on read.** `AdsReportService.loadMetrics` is the only reader every report uses (overview,
  campaigns, timeseries, keywords, virality, ad revenue, email, PMF scorecard, finance P&L). It returns non-USD rows
  with `spend` in USD (`currency = 'USD'`) and the original kept in `native_spend` / `native_currency` / `fx_rate`. No
  total, CAC or ROAS ever adds CAD to USD.
- **Rate.** One flat rate per currency: `ADS_FX_<CUR>_USD` (USD per unit, valid in (0.01, 100); e.g.
  `ADS_FX_CAD_USD=0.72`), else a built-in fallback (CAD 0.72) that data health flags amber. No daily rates: at our
  spend the error is cents. A currency with neither stays unconverted → `mixedCurrency`, data health red.
- **Breakdowns still add up.** Per-row rounding would let ad groups drift from their campaign by a cent. When a
  campaign-day's children add up to the campaign in CAD, the campaign's USD cents are split across them by largest
  remainder, so parent = Σ children holds in USD too. Spend reconciliation (§7) compares in the native currency.
- **Email.** Daily budgets are converted to USD like spend; a data note names the rate used.
- **Live verification** compares native amounts (the network reports in its own currency).


## 12. Channel funnel (`GET /api/admin/ads/funnel`, admin app → Ads → Funnel)

One path per channel: **impressions → clicks → installs → sign-ups → activated → trial started → subscribed**,
plus core events of the sign-up cohort, spend and cost per stage, and the same stages for every channel side by side.
`lib/ads/funnel.ts` (pure) builds it from the overview's own slicing (`report.ts buildRows('channel')` /
`buildTotals`, `metrics.ts computeMetrics` / `userOutcome`), so every count equals the overview: a paid channel's
funnel = its overview row, All's delivery = the overview tiles (route test `funnel.test.ts` asserts both).

**Two kinds of stages, never silently mixed:**

| Stage | Kind | Definition |
|---|---|---|
| Impressions | network | §2 `impressions`, campaign level, report days in `[start, end]`. |
| Clicks / taps | network | §2 `taps` (Apple taps, Google / Meta / ChatGPT clicks). |
| Installs | network | §2 `installs`: Apple `totalInstalls`, Google Ads app-install conversions (`biddable_app_install_conversions`), Meta `mobile_app_install`. **ChatGPT ads: not available** — the ad opens the App Store and the network reports no installs; App Store Connect campaign installs (`ct=chatgpt_*`) are future work. |
| Sign-ups | cohort | §3 `users`: profiles created in `[start, end]` (report time zone) whose attribution names the channel; test accounts excluded. |
| Activated | cohort | §3 `activated` (food log or manual check-in within 7 × 24 h of sign-up). |
| Trial started | cohort | §3 `trials` (PRODUCTION `INITIAL_PURCHASE`, `period_type = TRIAL`), to date. |
| Subscribed | cohort | §3 `payers` (≥ 1 paid PRODUCTION charge net of refunds), to date. |

Network stages are **delivery in the range**; cohort stages are **users who signed up in the range, followed to
date** (activation and core events within 7 × 24 h; trials and payers to date). A range therefore pairs "what we
bought on those days" with "what the people who signed up on those days did since".

**Channel filter** (`channel`):

- `apple_ads`, `google_ads`, `meta`, `openai_ads` — the channel's campaigns and its attributed sign-ups (= the
  overview row). A channel that is not connected and has no delivery shows its network stages as not available.
  Meta is offered by the UI only when connected or it has delivery / attributed users (`channels`).
- `openai_ads` (ChatGPT ads) — impressions, clicks and spend. iPhone sign-ups are never attributed to it (§6), so with
  no attributed user, sign-ups and every later stage are **not available** (not 0); those users count under Organic /
  unknown. Each cohort stage then carries **`atMost`**, an upper bound: attributed `openai_ads` users plus every Organic /
  unknown sign-up (incl. no attribution row) whose attribution platform is one the delivering campaigns target (entity
  platform; `all` = iOS + Android), or `web`, or unknown, and who signed up on or after the first day in the range with
  ChatGPT delivery (impressions or clicks > 0), measured with the same metrics.ts rules. It also holds ordinary organic
  sign-ups, so it is a ceiling, not an estimate, and never a per-campaign number. Network stages and other channels:
  `atMost = null`. With the platform filter, the pool is the slice's users (so `android` with iPhone-only campaigns has
  no delivery and no bound, and `ios` leaves out sign-ups with no attribution row): the bound is complete only under
  All platforms.
  What `atMost = 0` does and does not say. It says no sign-up in the range, from the first delivery day, that no paid
  channel claims went on to that stage *to date*. It holds only if: (1) the people in question signed up inside the
  range (a click today and a sign-up after the range end is not in it; re-read later); (2) their trial / purchase is
  linked to their account (RevenueCat `app_user_id` = our user id, which the apps set at sign-in; a purchase made
  before sign-in under `$RCAnonymousID` is stored with `user_id = null` and is in no cohort); (3) RevenueCat delivered
  the event (webhook health); (4) they did not already have an account (re-engaged users are not new sign-ups); (5) no
  other paid channel claims them (e.g. a stale Apple Ads tap within Apple's window). Nothing in the console checks (2)–(4)
  for one channel. The separate, all-source panel `storeTrialStarts` (`lib/ads/store-trials.ts`; definition below) shows
  every store trial RevenueCat reported in the range, linked or not, from every source: if it has trials the cohort does
  not, look there, but it can never say which channel they came from. (3) needs RevenueCat's webhook delivery log.
- **All-source store trial starts** (`storeTrialStarts`, every channel, beside the funnel, never inside it): distinct
  PRODUCTION `INITIAL_PURCHASE` with `period_type = TRIAL` (no Family Sharing copies, no promotional grants; the cohort's
  rule), for the platform's store(s) (`ios` = App Store, `android` = Play, `all` = every store), placed by the store's
  event time (`event_timestamp`, else the payload's ms) on its calendar date in the report time zone; a row with no event
  time is listed as undated, not counted. One store transaction (`store` + `original_transaction_id`, else
  `transaction_id`, else event id) counts once, whichever event id or user it arrived under. Purchases not linked to an
  account (`user_id` null or `app_user_id` `$RCAnonymousID…`) are counted and shown separately. Status: `unknown`
  (count `null`, never 0) when the rows or the freshness check fail to load or no RevenueCat event was ever received;
  otherwise `observed`, which is a floor: undelivered events are missing, so it is never a total or an upper bound, and
  `0` observed does not mean none started. Flags: `possiblyStale` when no RevenueCat event of any kind arrived for 48 h
  (nothing happened, or delivery is failing: check the webhook delivery log), `partialDay` when the range includes today.
  It is not a ChatGPT or any channel's conversion count.
- `organic` — sign-ups whose attribution is `organic` or `unknown` (incl. no attribution row and a mock `is_test`
  attribution). No network stages, no spend.
- `all` (default) — network stages = the sum over paid channels (the overview tiles); cohort stages = **every**
  sign-up, including organic and unknown. Impressions / clicks / installs exist only for paid channels.

**Platform filter** (`platform` = `all | ios | android`): delivery by the campaign's targeting (`ad_entities.platform`,
else the channel default), users by `user_attribution.platform` — the overview's platform breakdown. Sign-ups without
an attribution row only count under All platforms; spend on campaigns targeting every platform (`all`) is left out
of iOS / Android and named in `notes`.

**Step rates.** `fromPrevious` = count ÷ previous stage (null when either is missing or 0). Clicks ÷ impressions =
TTR; installs ÷ clicks uses only the clicks of networks that report installs (All leaves ChatGPT clicks out); sign-ups
÷ installs is attribution coverage, not a strict conversion (§6 "Installs ≠ sign-ups"), and is **null for All**
(installs are paid-only, sign-ups include organic). Stages are counted on their own, **not nested**: a user can start
a trial before logging anything (trial-first onboarding), and a payer may have bought without a trial, so a step can
exceed 100% (the stage then carries a `note`). `fromSignUps` = count ÷ sign-ups (cohort stages).

**Small samples.** Each rate whose denominator is below `MIN_SIGNUPS_TO_JUDGE` (10, as Keywords) is flagged
(`lowSample.fromPrevious` / `lowSample.fromSignUps`; core events by sign-ups) and greyed out in the UI. `incomplete`
marks Activated and core events while the last cohort day's 7-day window is open (§3 incomplete flags).

**Core events** (share of sign-ups, each within `[signup − 1 min, signup + 7 × 24 h)`, existing data only):

| Key | Definition |
|---|---|
| `loggedMeal` | `food_log_entries` with `entry_type = food`, confirmed, not a Health import (water / supplement logs count toward Activated but not here). |
| `checkedIn` | `daily_tracking` row not created by a step auto-sync. Meal + check-in are the two parts of Activated. |
| `loggedWorkout` | `exercise_logs` with `source = manual`, `status = completed` (live / abandoned sessions excluded), not deleted. Health imports (`healthkit`, incl. Health Connect) never count. |
| `joinedCircle` | In a non-public, live circle (created or joined) in the window — §8 circle state `social` or `soloPrivate`. |
| `circleWithFriend` | §8 `sociallyActivated`. |
| `invitedFriend` | §8 `invited` (email/SMS invite sent, referral join, or someone joined their non-public circle). |

A source that cannot be read (e.g. the circles tables) makes that event not available; the funnel itself still loads.

**Cost.** `spend` (USD, §11) ÷ sign-ups / trials / subscribers. A paid channel uses the overview row's
`costPerUser` / `costPerTrial` / `costPerPayer`. All is **blended** (all spend ÷ every sign-up incl. organic) and also
returns `paidAttributed` = the overview tiles (spend ÷ paid-attributed users). Organic has no spend; ChatGPT ads have
spend but no attributed users, so no cost per stage.

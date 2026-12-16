# ChatGPT ads on iPhone: what we can measure, and what we can't

Status: 2026-12-15, updated 2026-12-16 (Photo alias §2, spend completeness §8, Apple campaign-report import built but not enabled §10). Applies to the two live ChatGPT campaigns ("New Year - friends & streaks", "Photo food log").
In Ads Manager both target **iOS app and iOS web only**. Android changes, such as Play-referrer attribution to
`openai_ads`, do not affect these campaigns.

## 1. The path, step by step

| Step | Where it is recorded | What it can say | What it cannot say |
|---|---|---|---|
| Impression, click | OpenAI reporting API → Ads Console (`openai_ads`, hourly sync) | Counts per campaign / ad group / ad, as OpenAI reports them | Who clicked |
| Landing visit | Our page (`/new-year`, `/photo-food-log`) | **Tagged landing visit**: the URL has exactly `utm_source=chatgpt`, `utm_medium=cpc` and `utm_campaign=<the page's token>` (or, for Photo, the live ad's value `chatgpt_foodlog`, recorded as the canonical token) | That it was an ad click: links get shared, pages get reloaded and bookmarked. Visits are not de-duplicated into people. Keep Ads Manager's click count separate. |
| App Store tap | Vercel Web Analytics `Store Tap`: cookie-free, every visitor, `{campaign, store, placement}`; it adds `tagged` only with analytics consent. Amplitude `Ad Landing Store Clicked` (analytics consent). OpenAI pixel `contents_viewed` (marketing consent) | Taps per page (campaign token), placement and store; for consented taps, whether the visit was tagged | Whether the App Store page then led to a download; that a tagged tap came from an ad click |
| Download | App Store Connect only, as campaign totals (§3) | First-time downloads per `ct` token, once Apple's thresholds are met | Anything per person. The App Store passes nothing to the app: no UTM, no `ct`, no click id. |
| Sign-up | Our database. iOS attribution comes only from Apple AdServices. | That a sign-up happened | That it came from ChatGPT. AdServices only knows Apple Ads, so these sign-ups appear as Organic / unknown. |
| Trial start | RevenueCat webhook → `subscription_events` | Every store trial, linked to the account when bought after sign-in (§5) | Which channel or campaign it came from |

So on iPhone, nothing links a ChatGPT click to an install, sign-up or trial for one person. UTMs never survive the
App Store. The only campaign-level figures past the landing page are Apple's aggregate campaign metrics.

## 2. What the landing page does (this change)

**The campaign link is attribution, so it is consent-gated.** The App Store link with `pt` + `ct`, and the Play link with `utm_source=chatgpt`, are used only when both hold:
1. the visit is **ChatGPT-tagged**: exact source, medium and campaign as above, after trimming spaces; the first value counts;
2. **analytics consent is granted right now**: the page's analytics state *and* the stored consent cookie both say so.

| Situation | App Store / Play links | Smart App Banner | QR code (desktop) |
|---|---|---|---|
| Server render, JavaScript off, a tap before the page's script has run | untagged | default `app-id=6811432467` | untagged |
| Tagged visit, no choice yet / rejected / withdrawn | untagged | default | untagged |
| Tagged visit **with analytics consent** | campaign link `https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=<token>&mt=8`, Play `utm_source=chatgpt` | default (never tagged) | untagged |
| Untagged visit (any consent) | untagged | default | untagged |

- **Untagged** means the plain link `https://apps.apple.com/app/id6811432467`. Untagged visits include:
  - the page path alone;
  - missing, malformed or partial UTMs;
  - another source or medium;
  - the other ad's campaign;
  - different capitals;
  - near-misses of the Photo alias (`Chatgpt_foodlog`, `chatgpt_foodlog2`, `chatgpt_food`, encoded separators);
  - identifier-like values.

  So **untagged** traffic never gets a campaign token: organic visits, the bare page path, and other sources.
- **Tagged is not the same as "from the ad".** A tagged link that is shared, bookmarked, reloaded or opened again carries the same UTMs. With analytics consent, it gets the same campaign link. So a token in Apple's figures means "a download or trial Apple credited to a tap on a link with that token". It does not mean "an install caused by a ChatGPT ad click".
- **How the switch works:** the server always renders untagged links, and the banner meta is static. On the client, `LandingStoreLink` swaps in the campaign link when consent is granted (on arrival, or the moment the banner's Accept is chosen). It swaps back the moment consent is withdrawn on the page.
- **Re-checks:** consent is re-read when the tab is focused, shown again or restored from the back/forward cache. It is also re-read before the browser reads the href on: click / tap, Enter, middle-click, context menu, pointer down, focus and drag.
  - **Tested** for a withdrawal made in another tab that this page never heard about:
    - in headless Chrome (local, network blocked): tap, focus + Enter, middle-click (new tab), right-click, return to tab, reload, back/forward;
    - in jsdom: pointer down, focus, drag.
  - **Not tested:** iOS Safari's long-press preview and "Copy link", and ChatGPT's in-app browser. Both rely on the same href correction, which happens at pointer down.
- **Why the banner and QR code are never tagged:** Safari reads the Smart App Banner once, at load, from server markup, so it can't follow a later consent choice. The QR code is server-rendered.
- **Tokens:** `chatgpt_newyear`, and `chatgpt_photofoodlog` (generated in App Store Connect on Dec 15). Photo links from Dec 14 until 763afd33 used `ct=chatgpt_foodlog`, so read both tokens for Photo.
- **Photo alias (2026-12-16, local, not deployed):**
  - **The mismatch:** the synced Photo template sends `utm_campaign=chatgpt_foodlog` (campaign and ad-group level; see CHATGPT_PHOTO_AD_TRACKING_CHANGE.md), while the deployed page expects `chatgpt_photofoodlog`. A Photo visit that arrives with `chatgpt_foodlog` is therefore treated as untagged: no campaign link, no tagged events.
  - **Not observed:** real clicks' query strings. How many Photo visits arrived that way is not known.
  - **The alias:** accepts exactly `chatgpt_foodlog` as Photo, still with the exact source and medium, and records and links it as `chatgpt_photofoodlog`.
  - **Until it deploys:** Photo downloads from such visits carry no `ct`, so Photo's "Not Enough Data" or zero in App Store Connect says little about Photo's performance.
- **What analytics records about the URL:** only fixed categories:
  - `utm_source_class`: `chatgpt` | `other` | `none`
  - `utm_medium_class`: `cpc` | `other` | `none`
  - `utm_campaign_class`: one of our tokens | `other` | `none`
  - `chatgpt_tagged`: true / false

  Sanitizing characters would not remove an email address or a user id, so unknown values are bucketed instead.
- **What was verified, and where.** Every check was local, with requests intercepted, using identifier-like test values (an email, a fake `oppref`, a `gclid`, a `utm_content`):
  - Amplitude Browser SDK 2.25.4: every outbound payload, plus its cookies and storage (cases below).
  - What our page hands to Vercel Web Analytics (`window.vaq`, before Vercel's own script): `Store Tap`, `Ad Landing View`, page views.

  In both, no raw query value appeared: no `utm_content`, `utm_term`, `oppref`, click id or URL query.
- **Server-rendered HTML** (checked locally, and in production on Dec 15 against the deployment of `763afd33`):
  - **No campaign or provider token:** plain store links, the default Smart App Banner, and a QR code that encodes the plain link.
  - **It does repeat the raw query.**
    - **Where:** when the URL has a query string, the HTML sent back to that visitor contains it inside Next.js's embedded router data. The landing pages read the query on the server to decide tagging; `/terms`, which doesn't, showed no copy.
    - **Observed:** on `/photo-food-log` with four test parameters, including `utm_content=probe-abc123`, all four appeared.
    - **Inferred, not tested:** Next.js copies the page's search parameters as a whole, so other parameters (a click id, an email) would appear the same way.
    - **Missed earlier:** the local check looked only for tokens, not raw query values.
  - **Caching observed:** the response carried `Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate` and `x-vercel-cache: MISS`.
    - **Not established:** where else the values could end up, such as scripts running on the page, proxies, or request logs.
  - **Code:** unchanged; the page still reads the query on the server.
- **Not verified:**
  - Vercel's hosted script (see limits);
  - what the OpenAI pixel sends with marketing consent. It was intercepted unread; it sends the click id by design.
- **Vercel Web Analytics counts** (cookie-free, no identifier, no query value):
  - `Store Tap`: **every visitor, no consent needed**, exactly as before this change: `{campaign, store, placement}`. `campaign` is the page's own token, which the page path already implies.
    - **With analytics consent only,** it also carries `tagged`: whether the visit's UTMs matched. That is a tagged *visit*, not a verified ad click.
    - A tap before the page's script runs is not counted.
  - `Ad Landing View {campaign, tagged}`: **analytics consent only**, once per page view. It is sent when consent is granted on arrival or later, and never after denial or withdrawal. It is re-checked at the moment of sending, so a withdrawal while it waits for Vercel's script cancels it.
- **Consent:**
  - Amplitude events only with analytics consent. Before consent, events are dropped, not queued.
  - `oppref` (7-day first-party cookie) and the OpenAI pixel only with marketing consent. The pixel sends the click id to OpenAI by design; that is the consented ad-measurement path.

### Automatic SDK collection on landing-derived page loads

The SDKs collect things on their own:
- Amplitude page views carry `[Amplitude] Page Location`, the full URL with its query.
- Amplitude attribution sends every UTM, click id and the referrer as user properties, and stores the last campaign in its cookie.
- Vercel records the page URL.

A **landing-derived** page load is a landing page, or any page later in the same tab: a `sessionStorage` flag holding no identifier, which ends with the tab. On those loads (`lib/analytics/landing-privacy.ts`):
- Amplitude attribution and Session Replay are off;
- a final filter on every Amplitude event:
  - cuts page URLs to origin and path;
  - removes every URL-derived key (`utm_*`, `referrer`, `referring_domain`, click ids, `oppref` and their `initial_*` forms) from event and user properties;
  - drops an `$identify` that is left empty;
- Vercel gets the URL without query or hash (`beforeSend`).

Other traffic is unchanged: a newsletter visit in a fresh tab still records its campaign.

**Verified** with the real Amplitude Browser SDK 2.25.4, with `fetch` intercepted so nothing leaves the test (`app/lib/analytics/__tests__/landing-privacy.sdk-*.test.ts`). Each payload and the SDK's cookies and storage were checked in each case:
- opt-in on arrival;
- consent given later on the landing page;
- opt-in after leaving the landing page while the browser still reports the ChatGPT referrer;
- a reload in the same tab;
- an identify call afterwards;
- the SDK started on another page and an in-app move to the landing page;
- opt-out: the SDK is never loaded, nothing is sent or stored;
- organic traffic unchanged.

**Coverage tradeoff of gating the campaign link (deliberate):**
- **Who counts:** our page puts a campaign token on the link only for a tagged visit with analytics consent at the tap. A tap without consent (or on an untagged visit) sends no token itself.
  - Apple may still credit the download to a campaign: an earlier eligible tagged link used within 24 hours, or another campaign's link. Under Apple's most-recent-link rule, whichever link Apple counts as most recent gets the credit.
  - So some downloads after unconsented taps are probably missing from the ChatGPT token's figures. Not all of them, and we can't tell how many.
- **Consent rate not observed:** the consent rate on these pages is not observed without consent. So how many downloads after ChatGPT ad clicks Apple *could* credit to a token is **unknown**. Gating makes Apple's 5-download threshold harder to reach, so expect "Not Enough Data" for longer.
- **Banner and QR:** Safari's Smart App Banner and the desktop QR code carry no campaign token, so they add no campaign credit of their own. A download through them could still be credited to a token if, under Apple's rules, the same person used a tagged link within the previous 24 hours.
- **Fast taps:** a tap before the page's script runs (slow network) uses the untagged link even with consent.
- **No way to compare:** Store Tap counts taps per page. Its `tagged` exists only for consented taps. Apple's campaign figures are what Apple credits to a token under its own rules (first-time downloads only, 24-hour window, most recent link wins, thresholds). They are not a subset of Store Tap you can reconcile, and they are not proof of ad-origin installs. Don't divide one by the other.

**Limits that remain:**
- **Withdrawal on the landing page itself:** the banner hides once a choice is stored, so a visitor on a landing page can't withdraw there. Withdrawal happens in Settings → Privacy or by clearing cookies. The page honours it on return, on reload and on the next use of a link (verified with a cookie flipped in another tab).
- **Vercel's hosted script** could not be verified locally (dev builds load a debug script that sends nothing). `beforeSend` controls the URL only. Vercel also records the referring *site* (the browser sends `https://chatgpt.com/`, origin only, under the default referrer policy), which `beforeSend` cannot remove. That is the existing cookie-free Vercel behaviour across the site.
- **Organic attribution dropped:** if an Amplitude session rolls over in a tab after it visited a landing page, the start-of-session campaign event (the campaign of the page where the SDK started, never landing-page values, since attribution reads the URL only at start) is dropped with the rest. Small loss of organic attribution, by design.
- **Pages opened in a new tab** from the landing page are not marked. They carry no landing query; their referrer is fitcircle.ai.
- **Cookies from before this change:** a visitor who consented on a landing page *before* it ships may already have the campaign in Amplitude's cookie (`AMP_MKTG_*`). The filter keeps it out of every event from a landing-derived load. A later fresh tab with Amplitude started could still send it once as an `initial_*` property. It is not deleted retroactively.

## 3. App Store Connect campaign metrics (the only campaign-level downloads and trials on iPhone)

**UI path:** App Store Connect → Apps → FitCircle → Analytics →
- **Acquisition → Campaigns** for downloads and sessions per campaign token;
- **Subscriptions → Metrics → Offer Starts → Free Trial Starts → Add Filter → Campaign** for trials per token.

How Apple counts (Apple's campaign help):
- **Aggregate only, no people.**
- **Download window:** a first-time download counts toward a campaign if it happens within 24 hours of the link being used. Re-downloads by the same Apple ID don't count.
- **Most recent link wins:** if several links were used within that time, the most recent gets credit for later sales.
- **Thresholds:**
  - A campaign appears only after **5 first-time downloads**.
  - A metric shows only with at least **5 events**.

  Below that Apple shows **"Not Enough Data"**, which is not zero.
- **Data lag:** Apple's figures arrive with a delay of about a day. The Analytics Reports API's daily data is complete about 2 days after the date.

What a token's figures mean: downloads and trials Apple credited to a tap on a link carrying that token. On our pages, a link carries the token only for a tagged visit with analytics consent (§2). A tagged link can be shared or revisited, so these figures are evidence about the tagged link, not proof that each install came from a ChatGPT ad click.

What we have seen:
- "Not Enough Data" for Free Trial Starts filtered by Campaign, Sep 15–Dec 13.
- "Not Enough Data" and a dash for **unfiltered** Free Trial Starts, Dec 7–13.

So Apple alone cannot show that any period had zero trials, with or without a campaign filter. At current volume a ChatGPT token may stay below the threshold for its whole flight.

## 4. Reading the funnel's ChatGPT "at most" figure

The upper bound (ADS_METRICS_METHODOLOGY.md §12) is a ceiling on sign-ups and trials that *could* be ChatGPT's.
It is not an estimate, never per campaign, and complete only under All platforms. `0` there does not prove
"no ChatGPT trials". The figure leaves out:
- sign-ups after the range ends;
- people who already had an account;
- purchases not linked to an account (bought before sign-in);
- people another paid channel claims;
- anything RevenueCat has not delivered.

## 5. All-source App Store trial starts (Ads → Funnel, separate panel)

`storeTrialStarts` (`lib/ads/store-trials.ts`) counts every free trial RevenueCat reported for the platform's store(s) in the range, from **every source**: organic, every ad channel, links and invites. It is **not a ChatGPT conversion count**.

**Definition:** production `INITIAL_PURCHASE` with a trial period. Family Sharing copies and promotional grants are left out (the same rule as the sign-up cohort).

**How events are counted:**
- **Dating:** placed by the store's event time, on its calendar date in the report time zone. A trial delivered two days late still belongs to the day it started.
- **Undated events:** listed, not counted.
- **One transaction, one trial:** a store transaction counts once, however many times it is delivered.
- **Accounts:** trials not linked to an account are counted and shown separately.

**How to read it:**
- **Unknown, never 0:** if the data can't be loaded, or RevenueCat has never delivered anything, the count is shown as unknown.
- **A floor:** otherwise the count is *observed*. Events RevenueCat hasn't delivered are missing, so it is never a total or an upper bound, and "0 observed" does not mean none.
- **Flags:**
  - *possibly stale*: no RevenueCat event of any kind for 48 h, so either nothing happened or delivery is failing;
  - *partial day*: the range includes today.

On Dec 15 the last RevenueCat event of any kind arrived Dec 13 17:45 ET.

## 6. End-to-end check of a test trial (after deploy)

A ChatGPT ad click can't be simulated. These steps check every link we control.

1. **Links:**
   - On an iPhone in a private Safari tab (no stored choice), open `https://fitcircle.ai/new-year?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear`.
     - **Before choosing:** long-press the App Store button. The link must be `https://apps.apple.com/app/id6811432467` (untagged).
     - **After Accept** in the cookie banner: it must be `…/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_newyear&mt=8`.
     - **After Reject** (new private tab): it must stay untagged.
   - The Smart App Banner never carries `pt`/`ct`, in any of these.
   - Open `https://fitcircle.ai/new-year` with no query and accept. Its links must stay `https://apps.apple.com/app/id6811432467`.
   - Do the same for `/photo-food-log` with `utm_campaign=chatgpt_foodlog` (the live ad's value, via the alias) and with `chatgpt_photofoodlog`: both must link `ct=chatgpt_photofoodlog` after Accept.
2. **Counts:** Vercel Web Analytics → Events:
   - `Store Tap` for every tap, with `campaign`, `store` and `placement`;
   - `tagged=true` / `false` only on taps made with analytics consent;
   - `Ad Landing View` only for visits with analytics consent.
   - With analytics accepted, Amplitude shows `Ad Landing Viewed` and `Ad Landing Store Clicked` with `chatgpt_tagged`, and the four category properties only.
3. **Install and trial:** with analytics accepted (otherwise Apple can't credit the campaign), tap through, install, sign up and start the free trial.
   - **Sandbox doesn't count:** TestFlight and sandbox purchases are `SANDBOX` in RevenueCat and are excluded from every production count and from Apple's campaign metrics.
   - **A production check needs a real App Store free-trial start:** an Apple ID that never had FitCircle (so it is a first-time download), with the trial cancelled in Settings before it renews. That's a real subscription start, so it's yours to decide and do.
4. **Verify:**
   - RevenueCat's customer page shows a production trial `INITIAL_PURCHASE`;
   - `subscription_events` has the row;
   - Ads → Funnel → iOS: "All-source App Store trial starts" rises by one.

   The sign-up appears as Organic / unknown. That's expected, not a bug.
5. **Apple's campaign view:** one test download won't appear there; it's below the 5-download threshold.

## 7. External setup still needed (not done, needs approval)

- **Photo tracking parameters: no Ads Manager change needed.** The ads already send `chatgpt_foodlog`; the landing-page alias (local, needs deploy approval) accepts it. Optional later cleanup in `CHATGPT_PHOTO_AD_TRACKING_CHANGE.md`.
- **A conversion event on the campaigns:** neither campaign had one attached on Dec 15. The pixel's `contents_viewed` on App Store taps is the available signal; attaching it is an Ads Manager change.
- **App Store Connect Analytics Reports API keys** to import campaign downloads and trials per token (aggregate, still thresholded): an Admin key once to turn on the reports, then a Sales and Reports key.
- **RevenueCat webhook delivery log:** check it, because no event of any kind has arrived since Dec 13 17:45 ET.

## 8. Spend completeness in the Ads Console (local, not deployed; needs migration 147)

OpenAI reports impressions and clicks within minutes, and spend later. A reported `null` means unavailable, not zero, and recent days can still change (OpenAI reporting docs, "Data Freshness & Retention").

**The bug.** The connector stored a missing spend as `0`. A preliminary day then read as "$0 spent", and inflated every cost-per figure and ROAS. Dec 16 at 09:20 ET: our sync had New Year 3,139 impressions / 17 clicks and Photo 2,742 / 19, both with spend 0.00. Ads Manager later showed CA$39.37 and CA$58.41 for that day.

**What changes:**
- **Migration 147** adds `ad_metrics_daily.spend_reported` (nullable, no default):
  - `true`: network-reported, a genuine $0 included;
  - `false`: delivery reported, spend not yet (stored as 0);
  - `null`: unknown (rows written before 147). A legacy ChatGPT ads zero is therefore unconfirmed, never a reported zero. A legacy non-zero amount is reported. Apple and Google legacy rows keep their old meaning.
- **Lower bounds.** Every place that adds spend carries the flag: Overview tiles and breakdowns, campaign detail, keywords, daily chart, funnel cost and compare, P&L (days, channel returns, paid and blended), virality CAC, the email report. Affected spend shows as **"≥ $X"**. Every ratio built on it shows **"—"**: cost per tap, install, sign-up, activated, trial and subscriber, CAC, and ROAS (including the cumulative daily ROAS from the first affected day on). A note lists the dated days. No profit or margin figure exists in the console or email.
- **No row at all** (ChatGPT ads only): a campaign-day OpenAI never returned is indistinguishable from no delivery. A ChatGPT slice with no row in range shows **"Unverified"**, not $0.00, with ratios hidden:
  - Overview and breakdown rows (channel or entity);
  - campaign detail "Today's spend";
  - the funnel's ChatGPT cost tile;
  - the email's per-campaign windows.

  The email's no-spend alert for such a campaign says no rows were reported and delivery and spend are unverified. It never says "spent $0".
- **The blind spot that remains.** In totals that mix channels, or a ChatGPT range where some days have rows and some don't, the missing days cannot be detected or flagged (the API gives no "complete through" marker). The funnel notes, Data health ("Spend completeness", kept at *warn* whenever ChatGPT ads are configured or have rows) and email notes say so. That caveat is kept separate from the dated "not reported yet" note.
- **Not affected:** Apple Ads and Google Ads spend (`spend_reported` written `true`, and legacy rows read as reported), and anything that doesn't use spend.

**Rollout order:**
1. **Migrate first.** Old code never names the column.
2. **Deploy.** If deployed before the migration: the sync retries without the column and the console reads without it, so ChatGPT zeros show as unconfirmed until the migration is applied. Any other error still fails the sync.
3. **Refresh the DB contract snapshot** after applying 147.
4. **The next sync** (it re-reads the last 7 days) rewrites recent ChatGPT rows with an authoritative flag. Older ChatGPT zeros stay "unconfirmed" by design.
5. **Rollback caveat.** Pre-147 code writing new amounts can leave a stale `false` beside them. A non-zero amount always reads as reported, and the next current-code sync rewrites both.

**Reconciliation (Dec 14–16, CAD → USD at 0.72):**
- Dec 14–15 matched Ads Manager exactly: CA$245.65 = $176.87.
- Dec 16 preliminary figures differed between reads, both in Ads Manager and against our sync. OpenAI documents that recent values change. I did not call that a sync defect.
- **Budget:** the campaigns' daily limit reads CA$31.25 (API `daily_spend_limit_micros` 31,250,000), while daily spend reached about CA$70. OpenAI's docs say nothing about overdelivery. Unexplained; no setting changed.

## 9. Linking a ChatGPT click to a trial on iPhone: what exists, and the options

**What the shipped iOS app has** (read from `FitCircle-iOS` origin/main, 2026-12-16):
- **SDKs:** Amplitude, Facebook (Meta), Firebase, Sentry, Google Sign-In, Google Mobile Ads + UMP, RevenueCat, Supabase and PostHog. **No mobile measurement partner**: none of Adjust, Airbridge, AppsFlyer, Branch, Kochava, Singular or Tenjin. `docs/REFERRALS_SPEC.md` records a past decision not to use Branch or AppsFlyer.
- **Attribution code:**
  - Apple AdServices (`AppleSearchAdsAttribution`): Apple Ads only.
  - Meta (Facebook SDK).
  - Firebase conversions.
  - SKAdNetwork conversion values (`SKANConversionProvider`): these only reach ad networks that sign their impressions for SKAdNetwork or AdAttributionKit. Whether OpenAI does is not known; nothing found says so.
  - `AttributionReporter` posts the resolved source to `/api/mobile/attribution`. Nothing in it can identify ChatGPT.
- **Deferred link pattern:** for circle invites only. `InvitePasteboard`: the web page copies an invite link, and the app checks once per install with `detectPatterns`. iOS then shows "Allow Paste".
- **Universal links:** `fitcircle.ai` serves `/i/*`, `/join/*`, `/c/*` and `/open*`. These only open an **installed** app; they don't survive an install.

**So today the chain is:** ChatGPT click → landing visit (tagged, consented) → App Store (`ct` token only with consent) → install → app.
- At install, nothing passes from the App Store to the app.
- The only campaign figures past the landing page are Apple's aggregate, thresholded `ct` metrics (§3), including Free Trial Starts filtered by Campaign.
- RevenueCat trials (§5) are all-source.
- **No method in place links one person's click to their trial.** Unknown-source trials must not be read as ChatGPT.

**Options to link trials, without fingerprinting and within the current consent model:**

| Option | What it would link | Prerequisites | Privacy / consent | Limits | Cost |
|---|---|---|---|---|---|
| **A. App Store Connect Analytics Reports API import** (recommended next; built locally, not enabled: §10) | Downloads, sessions and trial starts **per `ct` token**, aggregate | You create an Admin key once (to request reports), then a Sales and Reports key; then an import job and console card (code) | Aggregate only; nothing per person | Apple's thresholds (≥ 5 per metric), 24 h / most-recent-link rules, UTC days, 1–2 day lag; only covers consented tagged taps | Free |
| **B. Mobile measurement partner** (one OpenAI supports) | Click → install → in-app events, **per person only when matched deterministically** | Partner contract and SDK in the iOS app (an app release); partner click links in the ChatGPT ads (Ads Manager change); event sharing to OpenAI; privacy policy, App Privacy label and consent updates | On iOS without ATT consent there's no IDFA. Deterministic matching then needs the partner's own link-to-app hand-off. The partners' probabilistic or "modelled" matching **must be off**; it counts as fingerprinting. | With matching off, most iOS installs stay unmatched; coverage unknown until tested. ChatGPT clicks would need to go through the partner's redirect, not our consent-gated landing page, or the landing page would need a consent-gated hand-off | Partner pricing not checked; usually paid by attributed conversions |
| **C. Consent-gated deferred link (first-party)**, using the invite pattern | Per person, only for those who consented on the landing page **and** tap "Allow Paste" | Landing page copies a short campaign link only after analytics consent; app reads it once (like `InvitePasteboard`) and reports `channel=openai_ads, campaign=<token>` to `/api/mobile/attribution`; iOS app release; privacy policy update | Opt-in twice (cookie consent + iOS paste prompt); no device signals | Low coverage (people decline paste, switch devices, copy something else); shared links are credited too; Apple review of the use | Engineering only |
| **D. Web-first sign-up on the landing page** | Per person: the account is created on the web with the tagged visit, then signs in in the app | Email / Sign in with Apple on the landing page; account linking (exists); funnel change | First-party, consented, disclosed | Adds a step before the App Store; changes the funnel being measured | Engineering only |
| **E. ChatGPT-only offer (custom product page or offer code)** | Trials that redeem that offer, per person | App Store Connect custom product page or subscription offer codes; RevenueCat records the offer | No tracking at all | Only people who use the offer; changes the offer | Store setup only |

**Not on the table:** fingerprinting, IP and device matching, reading the pasteboard without the system prompt, and treating unknown-source trials as ChatGPT.

**Recommendation:** A now. It is aggregate but free and needs no app change. Then C or E if per-person linking is needed at this spend level. B only if ChatGPT spend grows enough to justify a partner, and only with probabilistic matching off.

## 10. App Store Connect campaign-report import (deployed, NOT scheduled, never run; migration 148 applied 2026-12-16; weekly reports: migration 149, not yet applied)

**What it adds:** Apple's own aggregate first-time downloads and free trial starts per App Store campaign link token (`chatgpt_newyear`, `chatgpt_photofoodlog`, and the older `chatgpt_foodlog`), imported daily from the Analytics Reports API and shown in the Ads funnel response as `appStoreCampaigns`. It is a separate source from the RevenueCat all-source trial panel (§5): nothing is merged, deduplicated across sources, joined to users or sign-ups, or divided by spend.

**Confirmed from Apple's documentation (developer.apple.com, Analytics Reports):**

- "App Store Subscription Event" has `Event Date`, `App Apple Identifier`, `Event Sub Type` (value `Free Trial Starts`, grouping Offer Starts) and `Counts`. The `Campaign` column exists only in the **Detailed** report. Apple calls the data complete within 3 days.
- "App Store Downloads" has `Date`, `Download Type` (`First-time Download`), `Campaign` (Detailed only, from Nov 19, 2024) and `Counts`. Complete within 2 days.
- Detailed reports are noised: ±2 for 68.2% of values, ±4 for 95%, ±6 for 99.7%. Rows from fewer than 5 users or devices are **omitted, per row**. Apple gives no bound per token or per day, so a token with no row is labelled "Not reported / unknown; may be suppressed", never 0 and never "fewer than 5". Visible sums are labelled "≈ N visible … more may be suppressed".
- A later `processingDate` instance overwrites earlier ones for a Date. Apple says not to merge a Date across instances. Corrections can arrive after the completeness window. Instances are kept for 35 days.
- **Granularity:** each instance is DAILY, WEEKLY or MONTHLY. Weekly (Detailed reports only) is published every Friday for the previous Monday to Sunday, is complete when published, and its `Date` column is the Monday. Monthly arrives on the 5th of the next month. Apple applies the same privacy measures to every granularity, so a weekly row aggregates more people and is hidden less often.
- **Not documented:** whether two instances can share a `processingDate`, and the time zone of `Date`. The import treats two same-`processingDate` instances that disagree for a Date as a conflict, shown as not available. It does not label the time zone.
- Attribution rules (App Store Connect help): a first-time download counts for a campaign link used within the previous 24 hours. If several links were used, the most recent one gets the credit. A shared or repeated tagged visit can earn the same credit, so these counts are not proof that a ChatGPT ad click led to the install or trial. The same counts are visible in App Store Connect → Apps → FitCircle → Analytics → Subscriptions → Metrics → Offer Starts → Free Trial Starts → Add Filter → Campaign, where "Not Enough Data" means not reported, not zero.

**Weekly reports (migration 149):** at ChatGPT's current volume most daily rows are likely to stay under Apple's 5-user threshold, so the import also reads the WEEKLY instances.

- Daily and weekly are **separate snapshots**: the pointer key is `(report, granularity, Date)`, so a weekly pointer for a Monday never replaces that Monday's daily pointer (or the reverse), and readers never add the two. Staged rows carry their granularity.
- A weekly file whose `Date` is not a Monday is rejected whole (Apple says it is the week's first day).
- Lookback: daily instances from the last 10 days, weekly from the last 21 days (three Fridays), so a missed run or two loses nothing.
- The funnel shows a separate weekly value per token over the whole weeks that overlap the selected dates. The span is shown because it can start before or end after them. Each week is imported, not available (no file yet, or the week hasn't ended) or conflicting. The same rules apply as daily: a week whose file has no row for a token is "not reported / unknown", never 0. Weekly files are complete when published, so nothing is preliminary.
- Monthly is not imported.
- **Deploy order:** apply 149 first, then deploy the code, with no import in between. After 149, the previously deployed code's import fails safely (`ON CONFLICT (report, date)` no longer matches a key, so nothing is written). Its read path keeps working, because existing rows default to `DAILY`.

**How the import stays consistent (no stored procedures; tables and constraints only):**

- An instance is used whole: all segments downloaded, size, MD5 and gzip checked, every row parsed. A missing `Campaign` column (Standard report), a bad count or a bad date aborts that instance.
- **Stage, then publish.** Count rows carry their instance id. A per-Date pointer (`app_store_report_days`) chooses the published instance, and readers count only that instance's rows. Publishing a Date is one row change, so a reader never mixes two instances. A failed or interrupted import leaves the previous snapshot in place.
- **Staging is immutable:** insert-only (`ON CONFLICT DO NOTHING`), then a read-back that must equal the parsed instance exactly. Otherwise nothing is published.
- **Nothing is deleted.** Superseded snapshots are kept (a few rows per day), so a reader holding the previous pointer always finds its rows.
- **Freshness:** a pointer only moves to a strictly newer `processingDate` (`UPDATE … WHERE processing_date < P`).
- **Fencing:** one lease row (`app_store_import_lock`) with a fence number that every takeover increases. Each pointer row has a composite foreign key `(lock_name, fence)` → the lock's `(name, fence)` with `ON UPDATE CASCADE`. PostgreSQL checks that key inside the publishing statement itself. After a takeover, a paused older run's insert or update of **any** Date, including Dates the new run never touched, fails with 23503. A takeover waits for a publish that is in flight.

**Tested (locally, `app/lib/ads/__tests__/app-store-campaigns.test.ts`, 40 tests, 6 of them for weekly reports; `app/api/admin/ads/__tests__/app-store-campaigns-route.test.ts`, 9 tests):** parsing and fail-closed cases; visible versus suppressed tokens; unpublished rows ignored; conflicts shown as not available; the connector against mocked App Store Connect responses (GET only, no auth sent to segment URLs, paging, stopped requests, refused key, checksum/size/gzip failures, foreign `next` links); revisions; older-after-newer; immutable staging; stage and publish failures with retry; same-`processingDate` conflict and its resolution; a concurrent first insert; lease takeover and release; cascade; paused stale writers on the update and insert paths, including a Date the new holder never touched; a reader interleaved with a publish; sync with a stub client; the admin availability check (GET listings only: no segment download, no database write, no lock); the database-only import status; and the admin route's auth, actor rule and validation, with `fetch` failing the test if called and a guard that the import is not in `vercel.json`. Removing the foreign-key model from the fake makes the three fencing tests fail.

**Not verified (rollout blockers):**

1. ~~Real PostgreSQL semantics.~~ **Done 2026-12-16** on a throwaway local container of Supabase's PostgreSQL 17.6 image (production runs 17.6), as `service_role`, with the SQL each supabase-js call produces written out by hand (PostgREST itself was not run): 41 checks passed. They cover the migration applied twice; no `anon`/`authenticated` access; the lease insert, CAS takeover and release; two takeovers racing for one fence; immutable, idempotent staging; fresh, newer, older and same-`processingDate` publishes and the conflict flag; a concurrent first insert; cascade on takeover; a stale holder's insert, update and conflict mark failing with 23503 on touched and untouched Dates; a takeover waiting for an in-flight write (lock wait); and a reader keeping its rows across a revision. With the foreign key removed, the 9 fencing checks fail. The harness was not committed.
   Migration 149, same container image (2026-12-16): 31 checks passed. They cover 149 on top of 148 with existing rows (which become `DAILY`); applied twice; the new primary key `(report, granularity, date)` and index; the fence foreign key, grants, and no functions or triggers unchanged; daily and weekly pointers for the same Monday coexisting, each guarded update touching only its own granularity; the `MONTHLY` value rejected; the old `ON CONFLICT (report, date)` now failing (42P10); fencing and cascade for weekly pointers; a concurrent weekly first insert; and the reader's Monday lower bound. In the unit tests, six deliberate breakages (granularity dropped from the update or the conflict key, the Monday check removed, the daily view reading weekly pointers, the weekly lookback, unpublished weekly rows) each make tests fail.
2. **A real Apple report.** The column names come from Apple's documentation. No real instance has been downloaded, because that needs credentials. The first real file has to be checked before the counts are trusted.
3. ~~Credentials and request.~~ **Done 2026-12-16 by the owner:** ONGOING request created (stoppedDueToInactivity false), the bootstrap Admin key revoked, and the Sales and Reports key, key ID and issuer ID stored as encrypted Production variables in `fit-circle-web`. For reference (owner, App Store Connect → Users and Access → Integrations → Team Keys). An **Admin** key is needed once, to create an ONGOING analytics report request; it can be revoked afterwards. A **Sales and Reports** key goes in `ASC_ANALYTICS_KEY_ID` / `ASC_ANALYTICS_PRIVATE_KEY` (and `ASC_ANALYTICS_ISSUER_ID` if it differs from `ASC_ISSUER_ID`), optionally with `ASC_ANALYTICS_REQUEST_ID`. The existing App Manager key cannot read these reports. Apple delivers the first instance 1–2 days after the request.
4. ~~Admin Tools panel.~~ Admin Tools → Ads → Funnel → **Apple campaign links** renders `appStoreCampaigns` (iOS and All platforms) and the import status. It is labelled as Apple's aggregate per link token, separate from the RevenueCat panel, with the caveats above.

**Not scheduled:** the cron route exists but is **not** in `vercel.json` (a test enforces this on `main`), so nothing downloads from Apple until someone starts it. With the key set, the funnel reads the (empty) tables and shows `appStoreCampaigns` as `not_imported`; without the key it is `not_configured` and reads nothing. The funnel and the panel's status never call Apple.

**Admin route** (`/api/admin/ads/app-store-campaigns`, ads-admin gate):

| Call | Calls Apple? | Writes? |
|---|---|---|
| `GET` | No: database only (newest imported instance per report, published and conflict days, lease) | No |
| `POST {action:'check'}` | Yes: signed GET requests listing the ONGOING request, the Detailed reports and their daily and weekly instances (no segment download) | No (no lock either) |
| `POST {action:'import'}` | Yes: the same import as the cron route (downloads new instances, stages, publishes under the lease) | Yes; needs the admin actor |

The panel loads `GET` only. "Check Apple" and "Import now" run only when an admin clicks them.

**User-run handoff 1: the first import** (Apple's first daily instance is due about Dec 17–18; do it by about Dec 26 so the 10-day lookback still covers it). Weekly instances arrive on Fridays. If Apple keeps to its schedule, the first one that can include the ChatGPT links (week of Dec 14–20) is due Friday Dec 25; an import any day in the following three weeks picks it up.

1. Admin Tools → FitCircle → Ads → Funnel, Platform iOS or All → **Apple campaign links** → **Check Apple**. This sends signed GET requests to App Store Connect with the Sales and Reports key and changes nothing. Go on when both Detailed reports show "listed" and at least one daily instance. "Not listed yet" is normal for the first 1–2 days. `forbidden` means the key cannot read reports; `no_ongoing_request` means the request is missing or stopped.
2. Click **Import now** (a confirmation explains what it does). The result shows instances imported, dates published, and any per-instance error. A parse error (for example no `Campaign` column) aborts that instance and publishes nothing for it.
3. Tell Claude it ran. Claude checks read-only: row counts and dates in the three tables, the panel's labels, and the runtime logs, before anyone trusts the counts.

Without Admin Tools, the same import can be started with the cron route: `curl -sS -H "Authorization: Bearer <CRON_SECRET>" https://www.fitcircle.ai/api/cron/ads/app-store-campaigns`. The owner supplies `CRON_SECRET` from Vercel and does not paste it into chat.

**User-run handoff 2: the daily schedule** (only after handoff 1 produced sane rows). A prepared commit adds `{"path": "/api/cron/ads/app-store-campaigns", "schedule": "40 7 * * *"}` (once daily at 07:40 UTC; :40 avoids the hourly ads sync at :20; the 10-day lookback picks up instances Apple publishes later in the day) to `apps/web/vercel.json` and flips the guard test to expect it. It is not pushed. Pushing it to `main` deploys it, and Vercel then runs the import on schedule with the stored key. Each run with nothing new makes only the GET listing calls. **Rollback:** revert that commit, or unset `ASC_ANALYTICS_KEY_ID` (the route and panel then report `not_configured`).

**Rollout order (each step needs approval):** ~~test on a disposable database → apply migration 148 → refresh the DB contract snapshot (the contract test now also resolves table-name constants such as the importer's) → owner creates the keys and the ONGOING request → set the env vars → deploy → Admin Tools panel~~ → weekly: ~~test 149 on a disposable database~~ → apply 149 → refresh the snapshot → deploy the backend → deploy the Admin Tools weekly column (no import in between) → owner runs handoff 1 and Claude checks the first file → owner (or Claude, when asked) pushes the schedule commit (handoff 2). **Rollback:** remove the cron entry or unset the key; the funnel goes back to `not_configured`. The tables can stay, or be dropped by a later migration.

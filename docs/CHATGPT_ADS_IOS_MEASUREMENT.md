# ChatGPT ads on iPhone: what we can measure, and what we can't

Status: 2026-12-15. Applies to the two live ChatGPT campaigns ("New Year - friends & streaks", "Photo food log").
In Ads Manager both target **iOS app and iOS web only**. Android changes, such as Play-referrer attribution to
`openai_ads`, do not affect these campaigns.

## 1. The path, step by step

| Step | Where it is recorded | What it can say | What it cannot say |
|---|---|---|---|
| Impression, click | OpenAI reporting API → Ads Console (`openai_ads`, hourly sync) | Counts per campaign / ad group / ad, as OpenAI reports them | Who clicked |
| Landing visit | Our page (`/new-year`, `/photo-food-log`) | **Tagged landing visit**: the URL has exactly `utm_source=chatgpt`, `utm_medium=cpc` and `utm_campaign=<the page's token>` | That it was an ad click: links get shared, pages get reloaded and bookmarked. Visits are not de-duplicated into people. Keep Ads Manager's click count separate. |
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
  - the old Photo token;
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
- **Tokens:** `chatgpt_newyear`, and `chatgpt_photofoodlog` (generated in App Store Connect on Dec 15). Photo links from Dec 14 until this deploys used `ct=chatgpt_foodlog`, so read both tokens for Photo.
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
   - Do the same for `/photo-food-log` with `utm_campaign=chatgpt_photofoodlog`.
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

- **Photo ad tracking parameters** (separate doc: `CHATGPT_PHOTO_AD_TRACKING_CHANGE.md`). Until they're added, Photo clicks arrive untagged and get the plain App Store link after this deploys.
- **A conversion event on the campaigns:** neither campaign had one attached on Dec 15. The pixel's `contents_viewed` on App Store taps is the available signal; attaching it is an Ads Manager change.
- **App Store Connect Analytics Reports API keys** to import campaign downloads and trials per token (aggregate, still thresholded): an Admin key once to turn on the reports, then a Sales and Reports key.
- **RevenueCat webhook delivery log:** check it, because no event of any kind has arrived since Dec 13 17:45 ET.

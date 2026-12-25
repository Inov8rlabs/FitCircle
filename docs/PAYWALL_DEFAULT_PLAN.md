# Paywall default plan: set from Admin Tools

The plan a paywall pre-selects, and the plan that carries the "Most popular" badge, come from remote config. That way Admin Tools → Remote config can change them without an app release. Both default to **annual**.

Ships in **iOS 1.1.4 (build 98+)** and **Android 1.1.4 (versionCode 61)**. Older apps keep their built-in monthly default.

## 1. Remote config keys (`app/lib/remote-config/registry.ts`)

| Key | Type | Options | Code default | Meaning |
|---|---|---|---|---|
| `paywall_default_plan` | enum | `annual`, `monthly` | `annual` | Plan pre-selected when a paywall opens |
| `paywall_badge_plan` | enum | `annual`, `monthly`, `none` | `annual` | Plan whose row shows the "Most popular" badge (`none` = no badge) |
| `paywall_trial_timeline` | enum | `on`, `off` | `on` | 1.1.5+: show the trial timeline under the plan cards on every paywall placement when the selected plan has a confirmed trial (docs/ENGAGEMENT_115_SPEC.md §14.1). Served as the boolean `trialTimeline`. |

All three keys resolve through `RemoteConfigService.enumValue(key, ctx)` (the enum accessor of the same resolver as every other key), so admin defaults and rules work as usual (platform, app version, country, experiment, user). The ctx takes `platform` / `appVersion` / `country` from the request headers (`X-App-Platform`, `X-App-Version`, `x-vercel-ip-country`), as the other mobile routes do. They are listed in `CLIENT_VISIBLE_KEYS`, the only keys a client endpoint may serve. No migration: values are stored as JSON strings in the existing `remote_config_defaults.value` / `remote_config_rules.value` jsonb columns, and invalid stored values fall through to the next source (rule → admin default → code default).

## 2. Endpoint

`GET /api/mobile/paywall/config` (`apps/web/app/api/mobile/paywall/config/route.ts`). Mobile auth is optional: it works signed out, because the onboarding paywall can appear before sign-up completes. It uses `verifyMobileAuth` (Bearer token, or web session cookie); no token, an invalid token, or an auth error all resolve with an anonymous ctx (`userId: null`). Middleware doesn't gate `/api/*`, so the route is reachable signed out. Response `cache-control: no-store`.

```json
{ "success": true, "data": { "defaultPlan": "annual", "badgePlan": "annual", "trialTimeline": true }, "error": null, "meta": { "requestTime": 12 } }
```

- `trialTimeline` (boolean, **added for 1.1.5**, additive: older apps ignore it) is `paywall_trial_timeline == "on"`. It resolves exactly like the plan keys (signed out included). Clients cache it in `paywall_config_v1` next to the plans; when the config was never fetched, the fallback is `true`. The trial timeline still only renders for a CONFIRMED free trial on the selected plan (`intro_eligibility` eligible / server_promoted) and is hidden otherwise. On the onboarding paywall, the `onboarding_paywall` arm payload `trial_timeline` (when present, true or false) wins over this switch.

- `meta` carries `requestTime`, plus `degraded: true` when the code defaults were served because of an error. Clients should ignore `meta`.
- **Optional fields.** `data` always has the three fields above. Everything else is added only when it applies and is otherwise **omitted** (never `null`, never an empty object): `offeringId` and `commitment` (Wave 0, only while `wave0_q5_enabled` is on), `rewardedOption` and `skipAllowed` (only for `X-Client-Features: rewarded@1`, docs/REWARDED_PRO_SPEC.md §3.7), and `anchorMode` and `exitSave` (only for `X-Client-Features: paywall_exit_save@1`, §6 below). A client that does not declare a capability never receives that capability's fields.
- **Signed out**, admin defaults and request-only rule conditions apply (`platforms`, `appVersionGte/Lt`, `countries`). User-scoped conditions never match: `userIds`, `percent`, `channels`, signup dates and `experiment`. (`excludeUserIds` excludes nobody.) No per-user rows are read. To target one experiment arm, the user must be signed in; the onboarding paywall can still use the arm's own rule (step 3.2.2 below).

- Values are exactly the registry options. Clients must treat any unknown value as the fallback (`annual`).
- The route never fails because of config: on any internal error it returns the code defaults with 200.

## 3. Client behaviour (iOS and Android identical)

1. **Prefetch.** Fetch the config at app launch and on sign-in, without blocking, and cache it on the device (UserDefaults or DataStore, key `paywall_config_v1`, holding `{defaultPlan, badgePlan, fetchedAt}`; 1.1.5+ also `trialTimeline`).
2. **On paywall open,** pre-select in this order:
   1. an explicit request plan: deep-link `plan=` / caller preselect;
   2. the experiment arm's own rule, i.e. variantB `annualOnly`;
   3. the cached `defaultPlan`;
   4. the built-in fallback, `annual`.
3. **Refresh while open.** The paywall also re-fetches the config with a short timeout (~1.5 s). If the fresh value arrives **before the user has touched a plan**, apply it; otherwise ignore it. The paywall never waits for config to render.
4. **Unavailable plan.** If the chosen plan isn't in the offering, fall back to the other plan, then to the first available.
5. **Badge.** Show "Most popular" on the `badgePlan` row only if that plan exists in the offering; `none` hides it. Style it as a small pill on the row's top edge, in the existing accent colour, and keep it visible in dark mode.
6. **Annual price.** Show the per-month equivalent on the annual row, e.g. "$2.50/mo" with "$29.99/yr" under it. Use the store's price locale; the per-month figure is the annual price ÷ 12, rounded down to the cent, never rounded up.
7. **Trial copy.** The trial copy stays store-driven, now 7 days. The CTA and the terms line must name the *selected* plan's real post-trial price and period ("7 days free, then $29.99/year").
8. **Every paywall** gets this: the onboarding paywall (all arms), standard and contextual paywalls, and the Locked screen.

## 3a. The paywall says exactly what the store sheet will say

The paywall must never promise anything the App Store or Google Play sheet doesn't repeat.

- **Prices:** billed amounts use the store's own formatted price string. The per-month equivalent is the only computed figure, and it's always secondary to the billed amount ("$29.99/year", then "$2.50/mo" smaller beneath it).
- **Trial wording** follows the store offer's period, in the same unit the sheet uses: iOS "1 week free", Play "7-day free trial".
- **Charges:** show "Due today $0", then "Then $29.99/year starting <date>". The date is today plus the offer period, in the user's calendar, medium date style. The post-trial price has the same prominence as the trial.
- **No eligibility, no trial copy.** If the user isn't eligible (iOS: RevenueCat says ineligible, or unknown and not promoted by the server; Play: no free phase), no paywall copy mentions "free" or a trial. The CTA is "Subscribe", and the price is due today.
- **Reminders:** promise a reminder before the trial ends only if one is actually sent.
- **Tests:** string tests pin these cases on both platforms: eligible annual, eligible monthly, ineligible or unknown, and non-USD locales.

## 4. Analytics

Add `default_plan` (`annual`|`monthly`) and `default_plan_source` (`request`|`experiment`|`remote`|`cached`|`fallback`) to **Paywall Viewed** in `analytics/tracking-plan.json`, bump the plan version, and regenerate the clients with the existing codegen. `plan` keeps meaning the currently selected plan.

Done in tracking plan **v34** (new enums `default_plan` and `default_plan_source`; both properties are optional). `default_plan` is the plan actually pre-selected, after the unavailable-plan fallback (§3.4). `default_plan_source` is the step of §3.2 that supplied it. The same v34 bump adds `intro_eligibility` (`eligible`|`ineligible`|`unknown`|`server_promoted`) and `trial_days_offered` (int, optional) to Paywall Viewed, Paywall Plan Selected, Purchase Started / Completed / Cancelled / Failed and Checkout Exit Reason. On those events `trial_eligible` now means the selected or bought plan starts with a free trial the store will honor. Regenerate in each client repo from FitCircleBE:

```sh
node analytics/codegen.mjs --only ios       # → ../FitCircle-iOS/FitCircle/Core/Analytics/AnalyticsEvents.generated.swift
node analytics/codegen.mjs --only android   # → ../Fitcircle-Android/FitCircle/app/src/main/java/com/fitcircle/app/core/analytics/AnalyticsEvents.generated.kt
```

Use `IOS_REPO=<path>` or `ANDROID_REPO=<path>` for a worktree. Generated API: Swift `AnalyticsEvents.paywallViewed(..., defaultPlan: DefaultPlan?, defaultPlanSource: DefaultPlanSource?)`, Kotlin `paywallViewed(..., defaultPlan: DefaultPlan?, defaultPlanSource: DefaultPlanSource?)`.

## 5. Compatibility

- Old apps never call the endpoint and keep monthly.
- If the backend isn't deployed yet, new apps use annual.
- Admin Tools needs no code if the Limits page lists registry keys generically, including enum keys. If it doesn't, add enum support there.
  - **Status (2026-11-13):** the Limits page (`inov8r-admin`, `components/modules/limits/`) lists every registry key from `GET /api/admin/remote-config`, but it can only edit `int` keys. Enum keys show as read-only: "Add rule" is disabled, and the default editor's number parser rejects `annual`. Until enum editing ships there, set these keys through the admin API, which already validates enum values: `PUT /api/admin/remote-config/{key}/default {"value":"monthly"}` and `POST /api/admin/remote-config/{key}/rules`.

## 6. Tiered annual pricing and the exit-save offer (apps 1.2.2 and later)

Two additions to the same endpoint, both off by default and both served **only** to callers that declare the capability token `paywall_exit_save@1`:

- **Tiered primary offering.** `paywall_offering_id` can name an offering whose annual plan is the higher-priced annual (`q5_annual_3999_7d`, `q5_annual_3999_3d`). With it the server sends `anchorMode`, which tells the paywall which struck-through comparison to draw next to the annual price.
- **Exit-save offer.** When a person leaves a paywall without buying, the app may offer the annual plan of a second offering (`q5_exit_save_2999`, `q5_exit_save_2999_notrial`) at a lower price. The server sends `exitSave` with the offering to load and the rules for showing it.

The server names **offerings**, never store products and never prices. Every price, struck figure, percent, per-month figure and trial length a person sees is computed by the client from the live store products of those offerings (on the web, from the live Stripe Prices that Checkout charges).

With every key at its default the response is exactly what it was before this section existed, for every caller.

### 6.1 Remote config keys

| Key | Type | Options or range | Code default | Meaning |
|---|---|---|---|---|
| `paywall_offering_id` (changed) | enum | `default`, `q5_trial_14d`, `q5_trial_7d`, `q5_annual_3999_7d`, `q5_annual_3999_3d` | `default` | RevenueCat offering the paywall loads. The two `q5_annual_3999_*` ids are the tiered offerings; they are served only to capable callers (rule S2). |
| `paywall_anchor_mode` | enum | `monthly_12x`, `reference_annual`, `none` | `monthly_12x` | The struck-through comparison on the annual plan. Sent only together with a tiered offering. `monthly_12x` = 12 x the monthly price, labelled as paying monthly. `reference_annual` = the offering's `reference_annual` package (do not use until that product is really sold). `none` = no struck figure; the apps keep their "Save N%" badge, the web drops its "Save N%" chip too (§6.7). |
| `paywall_exit_save_enabled` | enum | `on`, `off` | `off` | Kill switch for the exit-save offer (apps and web `/upgrade`). `off` = never served. Independent of `wave0_q5_enabled`. |
| `paywall_exit_save_offering_id` | enum | `none`, `q5_exit_save_2999`, `q5_exit_save_2999_notrial` | `none` | Offering sold by the exit-save offer. `none` = no offer. `q5_exit_save_2999_notrial` = the price-only variant: no free trial in the apps (its store product has none) and none on the web (§6.7). |
| `paywall_exit_save_placements` | enum | `onboarding_only`, `onboarding_and_gates`, `all_closable` | `onboarding_and_gates` | Which paywalls may show the offer in the apps. Not applied on the web. |
| `paywall_exit_save_on_cancel` | enum | `on`, `off` | `on` | `on` = cancelling the store payment sheet (or returning from a cancelled web checkout of the annual plan) may show the offer. Served as the boolean `exitSave.triggerOnCancel`. |
| `paywall_exit_save_cooldown_days` | int | 1 to 90 | `30` | Minimum days between two showings to the same person on the same device or browser. Served as `exitSave.cooldownDays`. |

The five new enum keys are in `CLIENT_VISIBLE_KEYS`. `paywall_exit_save_cooldown_days` is an int, so it is not in that list (the list is enum-only); the route serves it by name, like `onboarding_paywall_skip_allowed` and `rewarded_pro_pass_hours`. All seven resolve through the normal resolver, so rules by platform, app version, country and user work. An invalid stored value falls back to the next source, as for every key.

`trial_sync_excluded_products` was added in the same change but belongs to trial sync: docs/TRIAL_SYNC.md §3.4.

**How fast a change takes effect.** Remote config is cached per server instance: fresh for 30 seconds, and between 30 seconds and 10 minutes an instance answers its next request from the copy it holds while it reloads in the background. So a flipped key (the kill switch `paywall_exit_save_enabled` included) usually applies within about 30 seconds, but an instance that has been idle can answer **one more request** from a copy up to 10 minutes old. The exception is the request that takes money: `POST /api/billing/checkout` for the exit-save plan reloads remote config first whenever its copy is older than 30 seconds, and refuses (403) when it cannot (§6.7). On a device, `exitSave` is never persisted (§6.5): an app whose refresh fails shows no exit offer at all.

### 6.2 What the server decides

One pure function, `decidePaywallPricing` in `apps/web/app/lib/paywall/exit-save.ts`, used by this route and (through `resolvePaywallPricing`, platform `web`) by the web offer route and the web checkout gate, so the three can never disagree.

- **S1 capability.** `capable` = the request's `X-Client-Features` contains the exact token `paywall_exit_save@1`. The six new keys are read only for a capable caller.
- **S2 offering.** Wave 0 master off: no `offeringId`. Otherwise the first usable value of: the user's `onboarding_paywall` arm payload `offering_id` (a string, trimmed, not empty, not `default`), then `paywall_offering_id` (not `default`). **A tiered id is not usable for a caller that is not capable: it is skipped at every level**, as if the tiered ids did not exist: in the arm payload, and inside remote config too, where a rule or an admin default holding a tiered id is passed over and the next matching rule, then the admin default, then the code default applies (`readPrimaryOfferingId`; the resolver's `accept` filter). So that caller gets the next legacy value that still applies to it, or no `offeringId` at all (RevenueCat's current offering). A legacy value that was **overwritten** by a tiered one no longer exists and cannot be served to anyone (§6.6). For every legacy id, and for a capable caller, the result is what the route served before.
- **S2a not an exit offering.** An id that is an option of `paywall_exit_save_offering_id` (`q5_exit_save_2999`, `q5_exit_save_2999_notrial`) is never served as the primary `offeringId`, to any caller: it is skipped with a `console.warn` and the next value applies. This guards against mixing up the two arm payload keys, which would sell the lower price to a whole arm, shipped apps included.
- **S2b web.** For platform `web` the arm payload `offering_id` is not applied: only remote config for platform `web` switches `/upgrade` to the tiered presentation (§6.7). The arm's `exit_save_offering_id` still applies on the web.
- **S3 anchor.** `anchorMode` is sent only to a capable caller and only when the `offeringId` of S2 is a tiered offering. Its value is the resolved `paywall_anchor_mode`.
- **S4 exit offer.** `exitSave` is sent only to a capable caller and only when `paywall_exit_save_enabled` is `on` and the effective offering is not `none`. The effective offering is the arm payload `exit_save_offering_id` when it is a valid option of `paywall_exit_save_offering_id`, otherwise the resolved `paywall_exit_save_offering_id` (§6.4).
- **S4a unreadable arm.** "The arm could not be read" is not "no arm": the arm may say `none`. When the read of the caller's assignment fails, or the caller has an assignment and the experiment cannot be read, or the request carried an `Authorization` header that could not be verified, `exitSave` is omitted for that request and the failure is logged. `offeringId` and `anchorMode` keep the fallback they always had (remote config), so shipped apps see no change. A signed-in caller with no assignment is not affected by an unreadable experiment row.
- **S5 independence.** The exit offer has its own kill switch and is **not** under `wave0_q5_enabled`, does not depend on the primary offering, and is not removed by the Rewarded Pro suppression for hard arms or by onboarding state. A hard arm still gets `exitSave`. This is safe only because of the client check in §6.5: the offer appears solely where it is really cheaper than the annual plan on screen.
- **S6 signed out.** A request with no `Authorization` header: remote config resolves anonymously as in §2 and there is no arm. `exitSave` may be served; clients never show the offer without a signed-in user. (A request whose credentials were sent but not verified is S4a, not this case.)
- **S7 degraded.** When the route answers from its error path (`meta.degraded: true`) it sends neither `anchorMode` nor `exitSave`, and never a tiered `offeringId`.

Fail closed: an unknown anchor mode, an unknown placements value or an unknown offering id means the field is omitted. An out-of-range cooldown is served as the code default.

### 6.3 Response fields

Capable caller, tiered primary on and exit offer on:

```json
{
  "success": true,
  "data": {
    "defaultPlan": "annual",
    "badgePlan": "annual",
    "trialTimeline": true,
    "offeringId": "q5_annual_3999_7d",
    "anchorMode": "monthly_12x",
    "exitSave": {
      "enabled": true,
      "offeringId": "q5_exit_save_2999",
      "placements": "onboarding_and_gates",
      "triggerOnCancel": true,
      "cooldownDays": 30
    }
  },
  "error": null,
  "meta": { "requestTime": 12 }
}
```

| Field | Type | Present when | Values |
|---|---|---|---|
| `anchorMode` | string | capable, and `offeringId` is a tiered offering | `monthly_12x`, `reference_annual`, `none` |
| `exitSave` | object | capable, `paywall_exit_save_enabled` is `on`, effective offering is not `none` | |
| `exitSave.enabled` | boolean | always inside the object | always `true` |
| `exitSave.offeringId` | string | always inside the object | `q5_exit_save_2999`, `q5_exit_save_2999_notrial` |
| `exitSave.placements` | string | always inside the object | `onboarding_only`, `onboarding_and_gates`, `all_closable` |
| `exitSave.triggerOnCancel` | boolean | always inside the object | `paywall_exit_save_on_cancel == "on"` |
| `exitSave.cooldownDays` | integer | always inside the object | 1 to 90 |

A field that does not apply is omitted. The server never sends `null`, never `"exitSave": { "enabled": false }` and never an empty string. `exitSave` can appear without `offeringId` and without `anchorMode` (exit offer on, primary not tiered or Wave 0 master off).

### 6.4 Experiment arm overrides

Two optional keys in an `onboarding_paywall` arm payload, read from the user's persisted assignment (signed-in callers only):

| Payload key | Effect |
|---|---|
| `offering_id` | As before: replaces `paywall_offering_id` for that arm (only while the Wave 0 master is on). A tiered id here follows S2: capable callers get it, others fall through to the remote value. An exit-save offering id here is ignored with a warning (S2a). Not applied on the web (S2b). |
| `exit_save_offering_id` | Replaces `paywall_exit_save_offering_id` for that arm. `none` removes the offer for the arm. It must be one of that key's options; anything else (a typo, an empty string, a non-string) is **ignored** and logged with `console.warn`, and the remote value stands. It cannot turn the offer on while `paywall_exit_save_enabled` is `off`. |

`scripts/onboarding-forced-trial-experiment.ts` keeps both keys when it normalises the hard arm (it resets only `layout`, `paywall` and `trial_timeline`).

**Reading the results of such an arm.** Assignment does not look at these two keys: an app below 1.2.2 (no token) is still bucketed into an arm that carries a tiered `offering_id` or an `exit_save_offering_id`, is reported in that arm, and is served the legacy offering and no exit offer. The arm's numbers then mix people who saw the new price or offer with people who saw neither. When a price or exit-offer test is read, restrict the analysis to app version 1.2.2 and later, or give the experiment the audience `minAppVersion` 1.2.2 (which keeps older apps out of the whole experiment, its other arms included). The payload is validated when it is served, not when the experiment is saved: the Admin Tools editor checks `exit_save_offering_id`, a direct API write does not.

### 6.5 What the apps must do with these fields

- **Kill switch.** No `exitSave` in the response means no exit offer. A client never builds one from a cache, a default or its own constants. `exitSave` is not persisted on the device.
- **Strict decode.** `exitSave` counts only when it is an object with `enabled` exactly `true`, a non-empty `offeringId` other than `none` / `default`, a known `placements`, a boolean `triggerOnCancel` and an integer `cooldownDays`. `anchorMode` counts only when it is one of the three strings. Anything else is "absent". Unknown extra fields are ignored.
- **Real prices only.** The offer is shown only when the exit plan and the annual plan on screen are in the same currency and the exit plan is cheaper by at least 5 percent (exact arithmetic). The anchor is drawn only when the offering that was actually loaded is the served `offeringId`. A struck 12 x monthly figure is labelled as the cost of paying monthly, never as a former price, and a per-month figure stays secondary to the billed annual amount (§3a).

### 6.6 Shipped apps (1.1.5 to 1.2.1)

They do not send `paywall_exit_save@1`, so they never receive `anchorMode`, `exitSave` or a tiered `offeringId`, whatever the new keys say. They receive the payload they received before, the same key set and the same bytes for `data`, **as long as the legacy value they were served is still stored**: `paywall_offering_id` was `default`, or the `q5_trial_*` rule or default that applied to them is still there (a tiered rule or default placed above it is skipped for them, S2). Their paywalls keep loading RevenueCat's current offering (or that legacy override), so they keep showing today's prices and no exit offer.

**The one way to change what they see: overwriting a live legacy value.** If `paywall_offering_id` is `q5_trial_7d` or `q5_trial_14d` today and that value is replaced by a tiered id, the old value is gone. Apps that honour `offeringId` (1.2.1; older ones load the current offering whatever is served) then get no override and fall back to RevenueCat's current offering, which may carry a different trial length. Prices stay real either way, but the change is unannounced.

**Flip recipe for the primary offering.**

1. Before the flip, look at the current default and rules of `paywall_offering_id` in Admin Tools.
2. Never replace a `q5_trial_*` default or rule that is live. Leave it where it is.
3. Add the tiered id as a **rule** above it, for platforms `ios` and `android`, preferably with minimum app version 1.2.2 (the version floor is belt and braces: without it the rule is still skipped for apps that lack the token).
4. The web needs its own rule for platform `web` (§6.7); a rule with an app-version floor never matches a browser.
5. To roll back, disable the rule. The legacy value underneath applies again at once.

Pinned by `apps/web/app/api/mobile/paywall/config/__tests__/shipped-client-compat.test.ts`, which replays the `X-Client-Features` strings the released 1.2.1 apps send (and a request with no such header) against defaults, against every new key switched on, against the recipe above (byte-identical `data` with the legacy override), against a tiered rule with no version floor (still byte-identical), and against the overwritten default (no `offeringId`: the hazard, pinned on purpose).

The gate is the token, not the app version: a 1.2.2 build that did not declare the token would get the old payload too.

### 6.7 Web

The web never calls this endpoint. `/upgrade` reads `GET /api/billing/offer`, which resolves the same keys with platform `web` through `resolvePaywallPricing` and takes every amount from the live Stripe Prices. Because the platform is `web`, remote config rules limited to `ios` / `android` do not switch the web on.

Differences from the apps, all deliberate:

- **Experiment arms.** The arm payload `offering_id` is not applied on the web (S2b), so a tiered arm of the mobile experiment never switches `/upgrade` to the tiered presentation; only a `paywall_offering_id` value that resolves for platform `web` does. The arm's `exit_save_offering_id` does apply: `none` removes the web offer for that person, and an unreadable arm removes it too (S4a).
- **No-trial exit offering.** When the effective exit offering is `q5_exit_save_2999_notrial`, the web sells its one exit-save Price (`STRIPE_PRICE_PRO_ANNUAL_SAVE`) with no free trial: `exitSave.trialDays` is `0` in the offer and Checkout carries no `trial_period_days`. With `q5_exit_save_2999` the trial is `min(web trial days, 3)` as before.
- **Anchor mode `none`.** The web shows its "Save N%" chip only next to the labelled "if paid monthly" comparison, so in mode `none` both are gone. The apps keep their badge in that mode.
- **Kill switch on the money path.** `GET /api/billing/offer` may answer from a copy of remote config up to 10 minutes old (§6.1). `POST /api/billing/checkout` with `plan: "annual_save"` never does: it reloads remote config when its copy is older than 30 seconds and answers `403 OFFER_UNAVAILABLE` when the reload fails, when the switch is off, when the person's arm cannot be read, or when their tier cannot be read.
- **Tier read.** A profile read that fails creates no Checkout Session for any plan (`annual_save`: 403; other plans: 500 `Could not start checkout`), so an outage cannot skip the "already subscribed" guard. A missing profile row still counts as the free tier for monthly, annual and lifetime, as before.
- **A claim that fails.** The showing is recorded when the modal opens, not when the claim succeeds. A claim that is refused, fails or gets no answer in time closes the modal, and the offer does not return on that browser before the cooldown has passed. So the message shown then is the server's own (for example `This offer is not available.` or `Prices were updated. Reload this page to continue.`) or, without one, `Could not start checkout for this offer.`; it never asks the person to try the offer again. The plan cards stay on the page and keep their own `please try again` toast, which is true for them.

### 6.8 What a web visitor can see change at deploy, before any key is flipped

With every key at its default the apps get the payload they got before (§6.6). The web is not byte-identical: these changes arrive with the deploy itself and no switch turns them off. Each one replaces a figure or a claim that was typed into the code with one that is read live, or removes it.

| Where | Change |
|---|---|
| `/upgrade` | Prices are read from Stripe (`GET /api/billing/offer`): the same amounts as before while the env vars name today's Prices. The annual per-month figure is rounded down (`$2.49/mo` at `$29.99`, was `$2.50/mo`). A line `Prices in USD.` sits under the cards. The cards appear once the offer has arrived (a short placeholder before that). If `NEXT_PUBLIC_LAUNCH_PROMO_ANNUAL` was set, its struck promo price is gone; while `STRIPE_COUPON_LAUNCH` is set, a person whose checkout carries no free trial reads `A launch discount is applied at checkout.` instead. When Stripe cannot be read: `Pricing is unavailable right now. Please try again in a moment.`, a `Try again` button and no checkout button. |
| Web checkout | The request must echo the amount, currency and trial days the page showed. A tab that was opened before the deploy gets `Prices were updated. Reload this page to continue.` on its first attempt. After a successful answer the button stays busy until the browser has left for Stripe. |
| `/upgrade/success` | `Checkout complete` replaces `Payment received` (a checkout that starts a free trial takes no payment). The emoji after `Welcome to Pro` is gone. |
| Landing page `/` | The annual and monthly figures are read from Stripe and followed by `Web prices in USD. App Store and Google Play show their own prices before you subscribe.` When Stripe cannot be read in time, no figure is shown: `Monthly and annual plans. The price is shown before you subscribe.` |
| Landing FAQ and its JSON-LD | The "Is FitCircle free?" answer takes its two figures from the same read and names them as web prices (no figure when unreadable). The fixed "try free for 7 days" claim is replaced by `New subscribers may get a free trial; its length is shown before you subscribe.` |
| Ad landing pages `/new-year`, `/photo-food-log`, `/workouts` | The footnote no longer promises Pro "free for 7 days"; it carries the same sentence as the FAQ. The trial length depends on the person and the store, so no fixed length is stated. |

Nothing else on the web changes at defaults: monthly stays pre-selected, no struck figure and no `Save N%` chip appear, and no exit offer is shown. Because `/upgrade`, the landing page and checkout now need a Stripe Price read that the previous build never made, the two owner checks around the deploy are in `docs/SUBSCRIPTION-LAUNCH-CHECKLIST.md` (Phase B): confirm the key and the Prices before the deploy, open `/upgrade` right after it, and roll back if it says pricing is unavailable.

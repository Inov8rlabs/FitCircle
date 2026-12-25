# Conversion sprint (free to paid): cross-platform contract

Status: design approved for build, 2026-12-24; revised the same day after five design reviews (compatibility, policy, code reality, buildability, completeness). Nothing here is implemented, committed, deployed or applied to production.
Ships in: backend + web (own deploy), iOS 1.2.2, Android 1.2.2 (versionCode 73), Admin Tools.
Builds on: `/Users/ani/Code/FitCircle/docs/TIERED_PRICING_EXIT_SAVE_SPEC.md` (the "pricing spec", approved) and its implementation addendum `/Users/ani/Code/FitCircle/docs/TIERED_PRICING_EXIT_SAVE_ADDENDUM.md` (the "pricing addendum"; where it and the pricing spec differ, the addendum wins; see section 19).
Binding rules: `/Users/ani/Code/FitCircle/AGENTS.md`, the backend `CLAUDE.md`, `docs/ENGAGEMENT_115_SPEC.md` section 13 (founder copy rules), `docs/DESIGN_LANGUAGE.md`.

Everything below is **additive**. No shipped field changes type, no envelope changes shape, no shipped enum value is removed. Clients 1.1.5 to 1.2.1 get byte-identical responses from every endpoint they call, with two listed exceptions: the copy corrections of section 8.6 (server strings), and the web billing changes of 5.6 and 5.8, which have their own switches (`web_billing_v2`, `web_billing_emails`). Section 16 lists everything that changes at deploy.

Paths are relative to `apps/web/app/` unless they start with `docs/`, `analytics/`, `supabase/`, `apps/`, or name another repo (iOS = `FitCircle-iOS-review/FitCircle/`, Android = `Fitcircle-Android-review/FitCircle/app/src/main/java/com/fitcircle/app/`, Admin Tools = `inov8r-admin-wave0/`).

## 0. Summary

### 0.1 Owner plan to section map

| Owner plan bullet | Where | Result |
|---|---|---|
| 1.1 Higher annual anchor | Pricing spec (not redesigned here) | $39.99 primary, 7-day trial |
| 1.2 Exit-intent downsell on paywall dismiss | Pricing spec | $29.99 exit-save, 3-day trial |
| 1.2 "or hits Day 8 post-trial" rescue offer | Section 4 | One server-stamped comeback offer per ended trial |
| 2 Web quiz, Blueprint reveal, Stripe trial checkout, "Your Pro plan is active" | Section 5 | `/start` funnel, default off |
| 2 (hand-off) A person who paid on the web arrives in the app | Sections 5.11 and 8.7 | 1.2.2 onboarding is prefilled from the web answers; web-billed accounts get truthful manage and cancel text |
| 3a Real aha before the paywall on onboarding step 6 (sample or snap, macro card, Fitzy note) | Section 6.1 | Result state inside step 6 for a photo, a description or the labelled example; the forced paywall does not move |
| 3b "Tell Fitzy what's changed" on the paywall | Section 6.2 | Server-keyed paywall highlight |
| 4a Day 5 value recap, card and push, 24 h before the renewal reminder | Section 7.1 | `trial_recap` promo card and push |
| 4b Turn on the trial-ended push; deep link lapsed trialists with a saved plan to a 48-hour offer showing their Week 2 plan | Sections 4 and 7.2 | `trial_comeback` push, card and offer paywall |
| 5a "3 of 5 free AI scans left" on camera and food log | Section 8.1 | Existing meter on more surfaces |
| 5b Scan hero with the macros of the meal | Section 8.2 | Real macros on the last free scan only; photo hero at the limit |
| 5b Fitzy hero | Section 8.2 | Quote hero and the new headline on the first-message gate and on the weekly-limit gate |
| 5b Workouts gate shows their Week 1 and a demo | Section 8.2 | The plan on the screen that fired the gate, else the saved plan, else the commitment's template preview |
| 5b Keep Pro banner in the pass's last 3 hours | Section 8.3 | Inline banner on four surfaces |

### 0.2 What in the owner's plan cannot ship as worded

| Plan wording | Why not | What ships |
|---|---|---|
| "$49.99/yr", "40% off your first year", "$29.99/yr" as text | Superseded by the pricing spec; no price or percent is ever a constant | Live store, RevenueCat and Stripe amounts; percent floored |
| "1-time" rescue offer | The pricing spec re-arms after its cooldown, and this layer offers the same price after a trial | The words "one-time", "last chance", "first year" are never shown |
| "48-hour" countdown | True only where the server can refuse the sale. On iOS the cheaper product stays reachable from Apple's Manage Subscriptions screen | The window is real on the server everywhere; the deadline sentence is shown only to a person for whom the server can refuse the price everywhere they can buy it (4.6), and never by default |
| "Show the macros of the meal they just snapped" at scan #5 | A refused scan never reaches a model, so no macros exist | Real macro card when the last free scan succeeds; photo-only hero at the refusal |
| "Unlock unlimited meal scans" | Founder rule: never "unlimited" for scans (Pro has a 100 a day ceiling) | "Scan every meal" |
| "1-tap Keep Pro, start 7-day free trial" button | A button that starts a purchase needs price and renewal terms beside it | Button "Keep Pro" opens the paywall with the plan pre-selected; the trial is mentioned only when the store confirms it |
| Comeback offer in a push | Apple 4.5.4: no promotional opt-in category exists | The push talks about the saved plan only; the offer appears in the app |
| Aha "before hitting variantE" by moving the paywall | Hard arms never open early on either app | The result appears inside step 6, and a "Your Day 1" row carries it to the paywall after step 10 |
| "Deterministic attribution, zero signal loss" for the web funnel | No Stripe purchase reaches Meta, GA4 or OpenAI today | The existing OpenAI registration conversion is kept (reported on a field-free page right after sign-up), and a consent-gated trial-start pixel call is built with its event name as configuration, unset by default. Nothing goes to Meta or GA4 (5.9, decision D7) |
| "Fitzy note" on the first meal | Fitzy does not comment on meals anywhere in the product (`docs/ENGAGEMENT_115_SPEC.md` section 3.5 defers it), so the one place it appeared would be the step before the paywall | The note is shown in the app's own voice, without Fitzy's name or avatar (6.1, decision D14) |
| "Your First 5 Days in FitCircle" | False for a member who starts a trial months after joining; and the day is not always 5 | "Your first {n} days of Pro", with `n` computed |
| "Open the app to start Day 1" | The 21 days start when the plan is saved on the web | "start Day 1" on the start date, "continue Day {n} of 21" afterwards (5.7) |
| A comeback push to every lapsed trialist | For a person with no saved plan the push has nothing to talk about but the offer | The push goes only to people with a saved plan; the others get the Home card and one auto-present (7.2, decision D2) |

### 0.3 New contract surface, whole sprint

| Kind | Items |
|---|---|
| Capability token | `conversion@1` (one token for every client-visible addition) |
| Tables | `conversion_offers`, `conversion_offer_events` (migration 153); `web_checkout_sessions` (migration 154) |
| Mobile endpoints | `GET /api/mobile/offers`, `POST /api/mobile/offers/{id}/open`, `POST /api/mobile/offers/{id}/claim`, `POST /api/mobile/offers/{id}/events` |
| Web endpoints | `GET /api/billing/checkout/status`; two additive body fields on `POST /api/billing/checkout`; one optional body field on `POST /api/auth/register` |
| Admin endpoints | `GET /api/admin/conversion/offers`, `GET /api/admin/conversion/offers/{userId}`, `POST /api/admin/conversion/offers/test-issue`, `GET /api/admin/conversion/readiness` |
| Additive response fields | `entitlements.clientConfig.conversion`, `entitlements.proPass.keepPro`, `paywall/config.highlights`, `allowance` and `mealNote` on food parse responses, `prefill` on the onboarding status response |
| Crons | `/api/cron/trial-recap`, `/api/cron/trial-comeback` |
| Push types | `trial_recap`, `trial_comeback` |
| Emails | `trial_started@1`, `plan_active@1`; the Stripe-billed trial reminder gains a price and is always emailed |
| Home feed | Two `promo@1` system promos (`trial_recap`, `trial_comeback`). **No new card type.** |
| Remote config | 24 keys (section 3.2) |
| Client corrections without a token | Manage and cancel text for web-billed accounts (8.7); scan copy (8.6) |
| Analytics | Tracking plan version 47 (section 10) |

## 1. Ground rules

### 1.1 Three locks

Nothing new is shown unless all three hold:

1. **Server switch.** `conversion_sprint_enabled` is on and the feature's own key is on.
2. **Capability.** The request carries `conversion@1` in `X-Client-Features`. Without it every response is the same as today.
3. **Live prices.** Any price, percent or trial length on screen comes from the store product, the RevenueCat package or the Stripe Price in front of the person at that moment. If the comparison is not true on that device (different currency, not at least 5% cheaper, offering missing), the offer is not shown.

When the server omits a gated field, clients show nothing in its place. They never synthesize a fallback (AGENTS.md section 3).

Outside the locks, on purpose:

- Corrections of statements that are untrue today: the scan copy (8.6) and the manage and cancel text for web-billed accounts (8.7). They need no switch and no token.
- The web billing changes to the existing `/upgrade` checkout and to billing emails (5.6, 5.8). They have their own keys, `web_billing_v2` and `web_billing_emails`.
- One promise that must be kept: an open offer whose deadline sentence was shown stays claimable until its date when the master is turned off (4.9).

### 1.2 Honesty rules (apply to every string in this spec)

- No price, percent or discount amount in any constant, remote-config value, push, email subject or Home card.
- The words "one-time", "last chance", "first year", "only today", "hurry", "limited" and "unlimited" (for scans) are not used.
- A deadline sentence is shown only when the server returned `deadlineCopy: true` and an `expiresAt` for that offer.
- Trial wording appears only when the store reports an eligible free phase on the package being sold (iOS: the plan's `freeTrial` is set; Android: a free phase in `product.defaultOption`; the same tests as pricing addendum 4.6), or on web when the offer payload (`GET /api/billing/offer`) has `trialDays > 0` for that plan.
- Counts shown to a person are counts of their own rows. A line whose count is zero is dropped. No statement about other people's behaviour.
- A rank is shown only from the live board, in a Circle with at least 3 real recently active members and more ranked members than the position claimed.
- "Circle", never "Squad". No emoji in any system UI string or icon.

### 1.3 Privacy

- Analytics carry counts, booleans and product enums only. Never meal names, macros, photo data, Fitzy message text, height, weight, age, sex, injuries, or template adaptations.
- Every new surface that shows a meal, a Fitzy message, a workout plan or a number derived from body data is blocked from session replay and never reaches analytics: the step 6 `analyzing` and `result` states (thumbnail, meal name, macros, the Day 1 line, the note), the last-free-scan inline card, the macro hero, the message hero, the Workouts hero, the comeback hero and the "Your Day 1" row. iOS uses `.replayBlocked()` (`Core/Analytics/ReplayPrivacy.swift`; no file under `OnboardingV3` calls it today, and replay otherwise masks only text inputs). Android uses `replayBlock()` on the composable, because onboarding is not in `REPLAY_BLOCKED_ROUTE_PREFIXES` (`core/analytics/SessionReplay.kt`), and a test asserts it through the `ReplayBlockedKey` semantics marker.
- The web funnel keeps quiz answers in `sessionStorage`, never in a URL, a cookie, or a pixel call. No ad pixel loads on any page with a form field. Every link out of a page where the OpenAI pixel may run is a plain anchor (a full page load), never `next/link` or `router.push`, so the pixel never travels to a page with a form (`lib/ad-landing/signup-handoff.ts`, `components/ad-landing/AdLanding.tsx`).

## 2. Platform state this design relies on (checked in code on 2026-12-24)

| Fact | Evidence |
|---|---|
| Trial timestamps come from RevenueCat, never from `trial_days` | `lib/services/subscription-service.ts` `trialPatchFor` |
| A purchase by a lapsed trialist can arrive as `RENEWAL`, and a `RENEWAL` within 30 days of trial end stamps `trial_converted_at` | same file, `TRIAL_CONVERSION_WINDOW_MS` |
| `raw.presented_offering_id` is stored on subscription events and already read | `lib/trials/service.ts:452` |
| iOS re-resolves the package by product id before `Purchases.shared.purchase(package:)`, in `offerings.current` first and then in any offering. A product that sits in two offerings (the monthly product is in the current offering and in `q5_annual_3999_7d`) is recorded under the current one. Android buys the exact package it was handed | iOS `Core/Services/PurchasesClient.swift`, `purchase` closure (about line 188); Android `core/billing/BillingRepository.kt:343-347` |
| `accessStateOf(facts, now)` takes `{profile, passEnds, winnerEnds, grants}` and returns an object with `.state`. The latest ended period wins, so a rewarded pass or a grant after the trial yields `pass_ended` or `lapsed`, not `trial_ended`. Section 4.1 therefore defines "lapsed trialist" directly | `lib/workouts/access.ts:54-61, 102, 121-152` |
| The trial reminder goes at the latest 10:00 local that is at least 24 h before the end | `lib/trials/reminder.ts` `reminderSendAt` |
| `promos.status` allows `draft, scheduled, live, paused, ended, archived` | `supabase/migrations/110_promos_activation_journey.sql:33` |
| Promo text limits: eyebrow 28, title 44, body 120, button label 24, countdown label 20; countdown `endsAt` is a zone-less wall-clock string | `lib/promos/creative.ts` |
| `open_screen@1` has no Workouts screen; `paywall@1` takes `{placement, plan?, offering?}` | `lib/promos/actions.ts` |
| Remote config has only `int`, `enum`, `string_list`; it resolves for signed-out callers with `userId: null` | `lib/remote-config/registry.ts`, `service.ts:68` |
| `GET /api/mobile/entitlements` does not read `X-Client-Features` today | `api/mobile/entitlements/route.ts` |
| The DB contract test skips columns of tables in `PENDING_RELATIONS` | `apps/web/__tests__/unit/db-contract.test.ts:26` |
| Android shows "You're on FitCircle Pro" on a paywall opened during a rewarded pass | Android `features/paywall/PaywallViewModel.kt` |
| Android's trial teaser reads `offerings.current` only today; the pricing build points it at the offering the paywall will show (pricing addendum X24) | Android `core/billing/ProGate.kt:97-109` |
| Several server strings say "unlimited" about scans. The `pro_pass_ending` body a person receives is built in `rewarded-pro-service.ts:792`; the orchestrator line is only a fallback | `lib/rewards/eligibility.ts:98, 156`, `lib/services/rewarded-pro-service.ts:792`, `lib/services/notification-orchestrator.ts:843, 852`, `lib/pro-lifecycle/config.ts:154-196`, `lib/promos/system-promos.ts:171` |
| `processRevenueCatEvent` inserts the event row first, then returns `stale_event` before `mapEvent` and before the profile update when the event is not newer than `subscription_synced_at`. Both apps call `POST /api/mobile/subscriptions/sync` right after a purchase, which stamps that column, so the purchase webhook is usually stale | `lib/services/subscription-service.ts:208-260, 585-616`; iOS `PurchasesClient.swift:549`; Android `BillingRepository.kt:490` |
| `PRODUCT_CHANGE` and `UNCANCELLATION` never set the premium tier | same file, `mapEvent` |
| The Stripe webhook runs its whole case in one `try`; the catch deletes the idempotency row and answers 500 so Stripe retries. Its one critical job is the RevenueCat forward | `api/webhooks/stripe/route.ts:40, 79, 94-98` |
| The installed Stripe SDK is 22.4.0: `invoices.createPreview` exists, `invoices.retrieveUpcoming` does not | `node_modules/stripe` |
| `promo_user_state.promo_key` has a foreign key to `promos(key)`; `recordFeedEvents` upserts a whole batch in one call and throws on error | migration 110; `lib/services/promo-service.ts:241-264` |
| A push to a person whose devices all lack the required token is logged as `failed` (`no_delivery`) and its dedupe claim is released | `lib/services/push-service.ts:170`, `lib/services/notification-orchestrator.ts` |
| The web declares no conversion token today; its multipart calls send no platform and no time zone | `lib/api/nutrition-client.ts:433, 493`, `lib/api/workouts-client.ts:102`, `lib/api/wave0-client.ts:25`, `lib/home-feed/feed-layout.ts:118` |
| `isPublicPath` matches a route and every sub-path | `apps/web/middleware.ts:55-57` |
| `/login` reads `returnUrl`, not `next`; the sign-up confirmation link's destination is fixed to `/onboarding` on the server | `(auth)/login/page.tsx:44`, `api/auth/register/route.ts:170` |
| The OpenAI `registration_completed` pixel is mounted only on `/welcome/app` and consumes a one-shot note that expires after 2 hours | `welcome/app/page.tsx:35`, `lib/ad-landing/signup-handoff.ts` |
| Account deletion hard-deletes the profile row; `subscription_events` survive with `user_id` set to null | `lib/services/account-deletion-service.ts:376-381` |
| Free-scan modes are `unlimited, legacy, starter, daily, exhausted`; `starter` is never returned with 0 remaining | `lib/usage/allowance.ts:81-101` |
| Both apps tell every Pro account to manage or cancel in the store, Stripe-billed accounts included | iOS `Features/Paywall/ManageSubscriptionFeature.swift:113-116`; Android `features/paywall/PlanCopy.kt:172`, `ManageSubscriptionScreen.kt:150` |
| `profiles` has no activity-level column; a 21-day commitment keeps `goal`, `equipment`, `days_per_week`, `template_key`, `start_date` | schema snapshot (`user_commitments`) |
| Promo definitions see only `{ctx, journey, liveProFeatures}`; they need a `score` and `caps`; the feed keeps at most 2 promo-kind cards and 1 in the first four | `lib/promos/engine.ts:35-58`, `lib/home-feed/guardrails.ts` |

## 3. Shared contracts

### 3.1 Capability token

`conversion@1`, constant `CONVERSION_CLIENT_FEATURE` in new `lib/conversion/client-feature.ts`, checked with `hasClientFeature` (`lib/integrity/contract.ts`).

- iOS adds it to `AppClientHeaders.features` (`Core/Network/APISession.swift`), Android to `ClientInfoInterceptor.FEATURES`, both after `paywall_exit_save@1`.
- The web sends `conversion@1`, `X-App-Platform: web` and `x-client-timezone` on every `/api/mobile/*` call, multipart calls included, through one helper in new `lib/api/web-client-headers.ts`. It is used by `lib/api/nutrition-client.ts`, `lib/api/workouts-client.ts`, `lib/api/wave0-client.ts`, the home-feed fetch (`lib/home-feed/feed-layout.ts`) and the new `lib/api/offers-client.ts`. Sending the same platform and time zone on every call keeps the meter (entitlements) and the enforcement (parse routes) on the same inputs. The web never sends `paywall_exit_save@1` (pricing addendum 2.1 stays true). Because remote-config rules scoped to platform `web` start to match these calls, the owner looks for such rules in Admin Tools before the deploy (section 15, E5).
- **Offer capability, one rule, used by the four offers endpoints only:** `conversion@1` **and** (`paywall_exit_save@1` **or** platform `web`). An app declares both tokens. The web declares `conversion@1` with `X-App-Platform: web`; its exit-save support is the server-side one the pricing resolver already uses for the web (`capable: true` in `lib/billing/web-offer.ts`). The helper `offersCapable(request)` lives beside the constant in `lib/conversion/client-feature.ts`, and a route test pins the web call shape.

### 3.2 Remote-config keys

All in `lib/remote-config/registry.ts`. Master and pillar resolution lives in new `lib/conversion/flags.ts` (`ConversionFlags.resolve(ctx)`, same shape as `lib/wave0/flags.ts`; a read failure resolves to the code default). "Client" = also listed in `CLIENT_VISIBLE_KEYS` (enum keys only; int values are read by name in the service that serves them).

| Key | Type | Default | Options / range | Client | Meaning |
|---|---|---|---|---|---|
| `conversion_sprint_enabled` | enum | `on` | on, off | yes | Master. Off removes every app and web surface in this spec. Two things outlive it on purpose: the web billing changes (their own keys, below) and an open offer whose deadline sentence was shown (4.9) |
| `trial_comeback` | enum | `off` | off, on | yes | Section 4. Off stops new offers, cards and pushes; offers already open stay honoured until they expire |
| `trial_comeback_window_hours` | int | 48 | 24 to 168 | no | Length of the window, counted from the first view |
| `trial_comeback_open_days` | int | 14 | 1 to 30 | no | Days after trial end in which the offer can first be opened |
| `trial_comeback_lockout_days` | int | 30 | 0 to 365 | no | After an unredeemed expiry, days during which the exit-save price is not offered to that person. An offer whose deadline sentence was shown uses at least 90 |
| `trial_comeback_deadline_copy` | enum | `off` | off, on | no | On = the "available until" sentence may be shown. Set per platform with a rule. The service still withholds it unless every condition of 4.6 holds |
| `trial_comeback_auto_present` | enum | `on` | on, off | no | On = the offer opens by itself once, the first time the app is opened with an unopened offer |
| `trial_comeback_push` | enum | `saved_plan` | off, saved_plan | no | Who gets the `trial_comeback` push. A value that reaches people without a saved plan arrives with the promotional opt-in category (deferred X5) |
| `trial_comeback_prior_price` | enum | `any` | any, current_ladder | no | `any` = every lapsed trialist who meets 4.1. `current_ladder` = only trials that were sold under the current price ladder (4.1 rule 4, decision D5) |
| `trial_recap` | enum | `conversion_clients` | off, conversion_clients, all_clients | no | Who gets the recap card |
| `trial_recap_push` | enum | `on` | on, off | no | Recap push (devices with `conversion@1` only) |
| `first_meal_result` | enum | `on` | on, off | yes | Section 6.1 |
| `first_meal_result_wait_s` | int | 20 | 5 to 45 | no | Longest wait for the analysis inside onboarding |
| `onboarding_web_prefill` | enum | `on` | on, off | no | Section 5.11 |
| `paywall_fitzy_tile` | enum | `on` | on, off | yes | Section 6.2 |
| `paywall_trigger_heroes` | enum | `on` | on, off | yes | Section 8.2 |
| `scan_meter_surfaces` | enum | `all` | legacy, all | yes | Section 8.1 |
| `pass_keep_pro_hours` | int | 3 | 0 to 24 | no | Section 8.3. 0 = off |
| `web_funnel` | enum | `off` | off, on | yes | Section 5 |
| `web_funnel_trial_countries` | string_list | `["US"]` | up to 60 items, `^[A-Z]{2}$` | no | Countries where the funnel shows the paid step |
| `web_checkout_terms_consent` | enum | `off` | off, on | no | On = Checkout sessions require Stripe's Terms checkbox. Turn on only after the Terms URL is set in the Stripe Dashboard. While it is off the funnel shows no paid step (5.5) |
| `web_billing_v2` | enum | `on` | on, off | no | Section 5.6. Off = Checkout sessions are created exactly as the pricing build creates them: no new session parameters, no ledger row, the two new body fields refused, pass holders get 409 again |
| `web_billing_emails` | enum | `on` | on, off | no | Section 5.8. Off = no `trial_started@1` or `plan_active@1`, and the Stripe-billed trial reminder behaves as today |
| `conversion_manual_checks` | string_list | `[]` | ids from 12.4; item pattern `^[a-z0-9_]{2,60}(=[0-9]{1,3})?$`, at most 30 items; an id that 12.4 does not list is ignored | no | The owner's record of setup checks that cannot be read from code (12.4). It is edited in Admin Tools, so every change has an author and a time in the remote-config history. The Readiness view and the deadline rule of 4.6 read it |

Why these defaults: features that need store, RevenueCat or Stripe setup (`trial_comeback`, `web_funnel`, `web_checkout_terms_consent`, the deadline sentence) default to today's behaviour. The rest are on. Of those, everything an app shows reaches only clients that declare `conversion@1`; `web_billing_v2` and `web_billing_emails` change the web's existing `/upgrade` checkout at deploy and exist so that change can be undone in about 30 seconds without a deploy.

Tests that pin key lists and must be edited with the registry: `lib/remote-config/__tests__/registry.test.ts`, `api/admin/remote-config/__tests__/routes.test.ts` (two ordered lists).

### 3.3 `GET /api/mobile/entitlements` and `GET /api/entitlements`

The mobile route starts reading `X-Client-Features` and passes `{ conversion: boolean }` to `EntitlementService.getEntitlements`. The web route always passes `conversion: true`, and now also passes the browser time zone and platform `web` (today it passes neither). `POST /api/mobile/subscriptions/sync` returns the same payload, and both apps cache that response as their entitlements (iOS `PurchasesClient.swift:540`, Android `core/data/EntitlementsRepository.kt:64`); it reads the token and passes the same options, or a 1.2.2 app would lose `clientConfig.conversion` after every purchase and restore.

For callers with the token, and only while the master is on:

```json
{
  "clientConfig": {
    "mealSharePrompt": true,
    "conversion": {
      "scanMeterSurfaces": "all",
      "triggerHeroes": true,
      "firstMealResult": { "enabled": true, "waitSeconds": 20 },
      "trialComeback": false,
      "fitzyTile": true,
      "webFunnel": false
    }
  },
  "proPass": {
    "active": true,
    "expiresAt": "2026-12-25T02:10:00.000Z",
    "keepPro": { "showFrom": "2026-12-24T23:10:00.000Z", "serverTime": "2026-12-24T22:41:07.000Z" }
  }
}
```

- `clientConfig.conversion` is omitted when the token is absent. It is also omitted when the master is off, with one exception: a person who holds an `open`, unexpired offer whose deadline sentence was shown still gets the object, with `trialComeback: true` and every other field off, so the date they were shown stays true (4.9). Absent means every feature in this spec is off on that client.
- `trialComeback` is true when `trial_comeback` is on, or when the person holds an `open`, unexpired offer (the soft stop of 4.9). That read is `readComebackState(userId)` from the leaf module of 4.2, made only when the profile's `trial_ends_at` is in the past within `trial_comeback_open_days` plus the window; a missing table reads as no offer. `fitzyTile` is the result of `resolvePaywallHighlights` (3.4) for this person; the signed-in web reads it.
- `proPass.keepPro` is omitted unless: the pass is active, `pass_keep_pro_hours > 0`, and Pro comes from the rewarded pass only (`subscription_product_id === 'rewarded_pass'`, `lib/rewards/types.ts:47`).
- Test: `api/mobile/entitlements/__tests__/shipped-client-compat.test.ts` gets a real key-set assertion. Its `newFields` helper only checks the shape of four fixed fields and cannot see an extra key. Without the token, `Object.keys(data.clientConfig)` and `Object.keys(data.proPass)` equal today's pinned lists, on the entitlements route and on the sync route. With the token they gain exactly `conversion` and, for a pass holder, `keepPro`.

### 3.4 `GET /api/mobile/paywall/config` (pricing-team file, seam S2)

For callers with the token: `highlights` (string array, omitted when empty). Values in version 1: `fitzy_plan_update`. Unknown values are ignored by clients.

`fitzy_plan_update` is sent only when `paywall_fitzy_tile` is on, the master is on, `WORKOUTS_AI_ENABLED` is on, and the `workouts_ai_plans` gate is live. That keeps the claim true.

One helper decides it: `resolvePaywallHighlights(ctx)` in new `lib/conversion/highlights.ts` (landed by the foundation slice). It is used by this route, by entitlements (`clientConfig.conversion.fitzyTile`, for the signed-in web `/upgrade` page) and by the `/start/plan` server component (resolved with `userId: null` and platform `web`, the way `web_funnel` is resolved). The web never calls the mobile paywall config.

## 4. Change 1 (additive): the comeback offer

One mechanism covers both "Day 8 post-trial" and "48-hour offer for lapsed trialists who saved a plan": **one server-stamped offer per ended trial**, sold through the pricing spec's exit-save offering, its discount maths and its sheet content. No second price, product, coupon or offer system is introduced.

### 4.1 Who gets an offer

A row is created (by the cron or by the first fetch) when all hold:

1. Master on, `trial_comeback` on, and the pricing switches allow it for this person and platform: `resolvePaywallPricing({ userId, platform, appVersion, country, capable: true, ignoreComebackLockout: true })` (pricing addendum 9.2, with the one option of 4.2) returns a non-null `exitSave` **and** an `offeringId` for which `isTieredPrimaryOffering(...)` is true. The resolver decides `exitSave` independently of the primary offering (it is null while the Wave 0 master is off or `paywall_offering_id` is `default`), so without the second test an offer could exist with nothing to compare against. On web the conditions W6 of the pricing addendum must also hold. There is no bypass: `paywall_exit_save_enabled = off` still kills every discount.
2. Lapsed trialist, defined directly. `trial_ends_at` is in the past and within the last `trial_comeback_open_days`; `trial_converted_at` is null; and no store purchase event (a `subscription_events` row with store `APP_STORE`, `MAC_APP_STORE`, `PLAY_STORE` or `STRIPE` and type `INITIAL_PURCHASE`, `RENEWAL` or `NON_RENEWING_PURCHASE`) has an `event_timestamp` after `trial_ends_at`. `accessStateOf` is not used: it reports `pass_ended` or `lapsed` as soon as a rewarded pass or a grant follows the trial, and free users are offered the pass on Home.
3. Not Pro now from any source. A person on a rewarded pass gets the row at the first fetch after the pass ends, if rule 2 still holds.
4. Prior price, by `trial_comeback_prior_price`:
   - `any` (default): no further test. The saving on screen is the live exit-save price against the live standing annual price on that device. That is the comparison the approved pricing design already shows the same person when they dismiss a closable paywall (pricing addendum 4.1, rules E1 to E8, which have no prior-price exclusion), so excluding them here would remove the offer without protecting anyone from the claim.
   - `current_ladder`: the ended trial must have been sold under the current ladder. App Store or Play: the trial's `INITIAL_PURCHASE` event has a `raw.presented_offering_id` for which `isTieredPrimaryOffering(id)` is true, or which is one of the exit-save offering ids in the registry. Stripe: a `web_checkout_sessions` row exists for that trial, and its `plan` is `annual_save` or its `annual_amount_at_checkout` equals the live annual Price amount in the same currency. Unknown or missing: no offer (`unknown_trial_price`). The product id is never used: on Play the legacy, primary and exit-save annual plans share one subscription id. On iOS this mode needs seam S15, or monthly trials bought from the new paywall are recorded under the legacy offering and excluded.
   - Which mode is right is decision D5. Under `current_ladder` nobody is eligible until a trial that started on 1.2.2 after the price flip has run out.
5. Not a store-review or robot account (`lib/ads/test-users.ts`, `integrity_reviewer_emails`). Team and admin accounts stay eligible. A row issued by an admin (`created_via = 'admin'`, 12.3) is served to a review account, so a reviewer can reach the screen the review notes describe.
6. No row exists yet for `(user_id, 'trial_comeback', trial_ends_at)`. An offer is never re-armed.
7. The trial did not end on an unpaid first charge that the store may still collect: no `BILLING_ISSUE`, `CANCELLATION` with `cancel_reason` `BILLING_ERROR` or `EXPIRATION` with `expiration_reason` `BILLING_ERROR` from the trial's store after it started, unless a later `CANCELLATION` says `UNSUBSCRIBE` (`billing_retry`). A second subscription bought elsewhere could otherwise be charged beside the first. The check is repeated while a row is still `ready`; an `open` offer is honoured (4.9), and a row issued by an admin is exempt.

**Inputs outside a request.** The cron has no request context (`requestInfo()` returns null there). It resolves rule 1 with the platform of the ended trial's store (`APP_STORE` and `MAC_APP_STORE` to `ios`, `PLAY_STORE` to `android`, `STRIPE` to `web`), app version null and the profile's country. Whatever the cron decided, the values computed at fetch time from the calling request are authoritative for `offeringId`, `compareOfferingId` and `deadlineCopy`. If rule 1 fails at fetch time, the offer is not served on that platform.

### 4.2 Lifecycle

| Status | Meaning | Leaves when |
|---|---|---|
| `ready` | Row exists, clock not started. No deadline has been shown | First view, or `open_by` passes (then `expired`, no lockout) |
| `open` | First view stamped: `opened_at = now`, `expires_at = opened_at + window_hours`. Never extended, on any device | Redeemed, or `expires_at` passes |
| `redeemed` | A qualifying purchase followed a claim | Final |
| `expired` | Window passed unredeemed. If it was ever opened: `lockout_until = expires_at + lockout_days` (at least 90 days when the deadline sentence was shown, 4.6) | Final |
| `void` | The person became Pro another way, or an admin voided it | Final |

- The clock starts when the person first sees the offer, so everyone who sees it gets the full window.
- Expiry is computed on every read from `expires_at`; the cron also persists it. The lockout is computed the same way, so the price is withheld from the moment an opened offer ends, not from the moment `expired` is written.
- An offer claimed shortly before its end is held: `expired` is not written until 26 h after the claim (the 24 h claim period of 4.4 plus 2 h for a late webhook). Nothing is served and the price is withheld meanwhile, and a purchase in that time still redeems the row.
- **After an unredeemed expiry the same price does not come back during the lockout.** While `lockout_until > now`, `exitSave` is forced to `null` in the two places that decide it (seam S1): inside `resolvePaywallPricing` in the pricing team's `lib/paywall/exit-save.ts` (used by `GET /api/billing/offer` and by the checkout gate), and in `GET /api/mobile/paywall/config` right after its `decidePaywallPricing` call. So the paywall config omits `exitSave`, the web offer payload omits `exitSave`, and checkout refuses `annual_save` with `403 OFFER_UNAVAILABLE`. `decidePaywallPricing` stays pure and unchanged. Mechanism: the reader is a leaf module, `lib/conversion/comeback-state.ts` (`inComebackLockout(userId, now, lockoutDays)` and `readComebackState(userId, now, lockoutDays)`; the caller passes `trial_comeback_lockout_days`; it imports nothing from `lib/paywall` and nothing from `lib/conversion/offers`, so there is no import cycle; the foundation slice lands it), and `resolvePaywallPricing` gains one option, `ignoreComebackLockout`, which only the eligibility call of 4.1 sets. A second ended trial during a lockout is therefore still judged by rule 1 without the lockout, and is then refused by the lockout when the offer would be served. A failed lockout read falls back to the pricing behaviour and is logged.
- **Expiry is never written over a purchase.** Before the cron or a read writes `expired`, it runs the purchase reconcile of 4.4; a store purchase makes the row `redeemed` or `void` instead.
- A device failure never changes the offer. "Unavailable" reports are stored per device in `conversion_offer_events`.

### 4.3 Endpoints

All four: `requireMobileAuth` (Bearer or web session cookie), `Cache-Control: no-store`, standard envelope. Without offer capability (3.1) they answer `200` with `offers: []` or `404 OFFER_NOT_FOUND`. The web calls them through `lib/api/offers-client.ts`.

**`GET /api/mobile/offers[?peek=1]`**. Without `peek`, an eligible person with no row gets one created (`insert ... on conflict (user_id, kind, anchor_at) do nothing`, then select). `peek=1` never writes. A fetch by a person who is Pro now runs the reconcile of 4.4 on any live row and returns no offers.

```json
{ "success": true, "error": null,
  "data": {
    "serverNow": "2027-01-08T15:02:11.000Z",
    "offers": [{
      "id": "6f1c2a0e-3b7d-4c55-9d0a-2f6f8d1c4e11",
      "kind": "trial_comeback",
      "status": "ready",
      "variant": "saved_plan",
      "offeringId": "q5_exit_save_2999",
      "compareOfferingId": "q5_annual_3999_7d",
      "windowHours": 48,
      "openBy": "2027-01-21T14:00:00.000Z",
      "openedAt": null,
      "expiresAt": null,
      "deadlineCopy": false,
      "autoPresent": true,
      "hero": { "kind": "saved_plan", "planName": "Full Body 3x", "weekNumber": 2, "nextDayName": "Day B" }
    }]
  } }
```

- `offers` holds at most one item in version 1 and only `ready` or `open` offers that are still inside their window.
- `offeringId` and `compareOfferingId` come from the same resolver the paywall config uses. Clients treat them as opaque RevenueCat offering ids and never fall back to the current offering. Both are always present in a served offer (4.1 rule 1); a client that receives an offer without either treats it as unavailable (`offering_missing`). On web they are ignored.
- `variant` and `hero`: `saved_plan` (`planName`, `weekNumber`, `nextDayName`; from the same plan snapshot as `workouts_teaser@1` `plan_saved`), `trial_activity` (`mealsLogged`, `workoutsCompleted`; counts inside the trial dates, zero fields omitted, at least one non-zero; meals are confirmed entries only, read through `confirmedOnly(...)` from `lib/meal-drafts/config.ts` with deleted rows excluded, and workouts through `completedOnly(...)` and `withWorkoutSessionColumns(...)`), or `generic` (no `hero`).
- `autoPresent` is true only while `status` is `ready` and `trial_comeback_auto_present` is on.
- `deadlineCopy` is decided by the service for the calling person and platform under every condition of 4.6, never by the key alone. Once an offer was opened with it true, `deadline_shown_at` is stamped and the value stays true for that offer on that platform.
- `platformHold: true` is added when this platform reported a definitive "unavailable" reason in the last 24 h; the Home card is not served to that platform meanwhile.

**`POST /api/mobile/offers/{id}/open`** body `{ "surface": "card" | "push" | "auto" | "workouts" | "upgrade_page" | "dashboard_banner" }`. Stamps the window if the offer is `ready`; otherwise returns the existing stamps. Response: the offer object plus `serverNow`.

**`POST /api/mobile/offers/{id}/claim`** body `{ "platform": "ios" | "android" | "web" }`. Called immediately before the store sheet or the Stripe redirect. Stamps `claimed_at`. Response `{ "ok": true, "expiresAt": "...", "serverNow": "..." }`.

**`POST /api/mobile/offers/{id}/events`** body `{ "event": "viewed" | "dismissed" | "unavailable", "surface"?: "...", "reason"?: "offering_missing" | "not_cheaper" | "currency_mismatch" | "store_unavailable" | "offline" | "purchases_not_allowed" }`. Appends one row; `204`. The first three reasons are definitive (they set the 24-hour platform hold); the last three are transient and change nothing.

Errors on open, claim and events:

| HTTP | `error.code` | When |
|---|---|---|
| 404 | `OFFER_NOT_FOUND` | Unknown id, another person's offer, or no token |
| 410 | `OFFER_EXPIRED` | Past `expires_at` or `open_by`, or status `expired` |
| 409 | `ALREADY_PRO` | The person has Pro now |
| 403 | `OFFER_UNAVAILABLE` | The pricing discount switch is off (always, the hard stop); or `trial_comeback` is off and the offer was never opened; or the master is off and the offer was not opened with a deadline sentence |

### 4.4 Redemption

Redemption is decided from the **stored event**, not from the profile patch. `processRevenueCatEvent` inserts the `subscription_events` row (with `raw.presented_offering_id`) before anything else, and for an in-app purchase it then usually returns `stale_event`, before `mapEvent` and before the profile update, because both apps call `POST /api/mobile/subscriptions/sync` first (section 2). A hook placed after the profile update would miss most purchases: the offer would stay open, be written `expired` with a lockout, and the Offers view would report redemptions as expiries.

`ConversionOfferService.reconcilePurchases(userId)` is idempotent and reads stored rows only: the person's live offer row (`ready` or `open`) and the earliest `subscription_events` row after that row's `anchor_at` with store `APP_STORE`, `MAC_APP_STORE`, `PLAY_STORE` or `STRIPE` and type `INITIAL_PURCHASE`, `RENEWAL` or `NON_RENEWING_PURCHASE`. `PRODUCT_CHANGE` and `UNCANCELLATION` are ignored: they never set the premium tier and are not purchases by a lapsed trialist. Promotional grants never count.

| Purchase event | Offer | Result |
|---|---|---|
| App Store or Play; `raw.presented_offering_id` equals the offer's exit-save offering | Claimed no more than 24 h before the event | `redeemed`, `redeemed_match = 'offering'` |
| App Store or Play; presented offering missing | Claimed no more than 24 h before | `redeemed`, `redeemed_match = 'claim_only'` |
| App Store or Play; a different presented offering | Any | `void`, `void_reason = 'purchased_other'` |
| App Store or Play | No claim, or a claim older than 24 h | `void`, `void_reason = 'purchased_other'` |
| Stripe | A `completed` `web_checkout_sessions` row of this person carries this `offer_id` | `redeemed`, `redeemed_match = 'web_session'` |
| Stripe | No such row, and another session of this person since the anchor is `completed` | `void`, `void_reason = 'purchased_other'` (the offer's checkout was left and another plan bought) |
| Stripe | The row with this `offer_id` is still `created` | Nothing yet: the Stripe webhook completes the row and reconciles again |
| Stripe | No row with this `offer_id` that is `created` or `completed` | `void`, `void_reason = 'purchased_other'` |
| `NON_RENEWING_PURCHASE` (lifetime), any store | Any | `void`, `void_reason = 'purchased_other'` |

Every transition is a conditional update on the current status, so running it twice changes nothing.

Where it runs:

1. `processRevenueCatEvent`, on **both** exits that follow a stored purchase event: the `applied` path, **after the payments insert**, and the `stale_event` path. It is called through a lazy import with `.catch`, the pattern the streak-save backstop already uses in that function, so it can never throw into the webhook and never changes the outcome. If it rejects, the outcome is still `applied` and the payments row exists. It runs for every premium event from every app version, so for a person with no live offer it is one indexed read.
2. The Stripe webhook, as a post-forward step (5.6). The Stripe rows of the table read the ledger, so the result is the same whichever of the two webhooks arrives first.
3. The trial-comeback cron, before it writes `expired`.
4. `GET /api/mobile/offers`, when the caller is Pro now and still has a live row.

- Nothing keys on a product id. On Android all three annual plans share one Play subscription id.
- iOS: seam S15 makes a purchase resolve its package inside the offering the paywall loaded, so a product that sits in two offerings is recorded under the one that was shown. The exit-save and primary annual products each sit in one offering, so the `offering` match works without it. S15 matters for the `current_ladder` mode of 4.1 and for the sandbox check in E6.
- Tests: one runs `syncFromRevenueCat` first and then delivers the webhook with the earlier purchase timestamp (outcome `stale_event`, offer `redeemed`); one makes the reconcile reject (outcome `applied`, payments row present).
- Reporting note: `trialPatchFor` stamps `trial_converted_at` for a purchase within 30 days of trial end, so comeback purchases are counted as trial conversions in the Trials admin view. The offers admin view (12.3) reports them separately.

### 4.5 User experience on iOS and Android

**Entry points** (all end in the same screen):

| Entry | Detail |
|---|---|
| Home card | `promo@1` system promo `trial_comeback`, action `paywall@1 {"placement":"trial_comeback"}` (section 4.7) |
| Push | `trial_comeback`, `data.deepLink = fitcircle://offer/trial_comeback` (section 7.2) |
| Auto | Once, on the first foreground with `autoPresent: true`; not during onboarding, not over another modal, only while `subscriptionsEnabled` |
| Workouts | The trial-ended sheet's button and the `workouts_teaser` `plan_saved` button open the offer when one is live |

**Screen.** The paywall feature opens in an offer layout: new context `trial_comeback` (iOS `PaywallContext.trialComeback`, Android `PaywallContext.TRIAL_COMEBACK`; raw value and analytics source `trial_comeback`). It is the paywall, not a sheet stacked on it, so the one purchase pipeline (Meta `event_id` dedupe, AdAttribution, SKAN, RevenueCat reconcile) is reused. Body, top to bottom:

1. Hero (by `variant`): plan name, "Week {n}", next day name; or the trial counts; or none.
2. The pricing team's exit-save card (pricing addendum 6.2, strings C1 and C6 to C9: pill `SPECIAL OFFER · SAVE {percent}%`, `Annual plan` struck through, `This offer`, the saving line and the per-month line; percent rounded down), rendered by their content component (seam S3).
3. Deadline sentence, only when `deadlineCopy` is true and `expiresAt` is set.
4. Purchase button and its second line (their strings C10 to C13, from their builders with the exit plan), then their disclosure block built from the exit plan.
5. Links: "See all plans" (switches the same paywall to the normal plan list), "Restore purchases", "Terms", "Privacy". A close button is always present.

Opening this paywall sets the pricing team's `hasShownExitSaveThisSession`, so their exit-save sheet never stacks after it.

**Before showing:** the client resolves the exit plan with the pricing team's strict resolution (pricing addendum 4.3, steps 2 to 7), using the offer's `offeringId` in place of `exitSave.offeringId`, against the primary annual of the offering this paywall actually loaded. That loaded offering's identifier must equal `compareOfferingId`. Their rules E2 (signed in, not Pro by any source), E3 (paywall state) and E8 (trial state known) apply as written. Their placement, trigger and cooldown rules (E4 to E6) do not apply, because the server decides who gets this offer. If any step fails, the client posts `unavailable` with the reason and shows the normal paywall with no discount claim. On the first render of the offer layout the client calls `open`, then posts `viewed`. The offer is held in memory only and refreshed on every foreground; it is never written to disk.

**Copy** (`{...}` from the store or the server):

| Slot | saved_plan | trial_activity | generic |
|---|---|---|---|
| Title | "Your Week {n} plan is waiting" | "Welcome back" | "Welcome back" |
| Subtitle | "Pick up {nextDayName} where you left off." (no day name: "Pick up where you left off.") | "In your trial: {meals} meals logged · {workouts} workouts done." | "Pro is ready when you are." |

| Slot | Text |
|---|---|
| Deadline | "This price is available to you until {weekday}, {month} {day} at {time}." |
| Button and second line, trial confirmed by the store | Pricing strings C10 and C11 (their builders with the exit plan) |
| Button and second line, no trial | Pricing strings C12 `Get Pro for {offerPrice}/year` and C13 `{offerPrice} due today` |
| Close | "Not now" |
| Expired (also on `410`) | Title "This offer has ended". Body "You can still go Pro at the standard price." Button "See all plans" |
| Unavailable | "This offer is not available on this device right now." Button "See all plans" |
| Claim failed (network) | "Check your connection and try again." No store sheet opens |

A lapsed trialist has normally used the store's free trial, so the button is usually the price form. Singular forms: "1 meal logged", "1 workout done".

**Purchase:** tap, then `claim` (3 s timeout). `200`: start the purchase of the exit-save package through the normal pipeline. `410`, `409`, `403`: show the matching state. Timeout or 5xx: show the claim-failed text.

**Expiry while open:** the client compares `expiresAt` with `serverNow` plus elapsed monotonic time and switches to the expired state. There is no ticking countdown anywhere.

**Home card filter:** a 1.2.2 client drops any promo card whose action is `paywall@1` with placement `trial_comeback` unless it holds a live offer from `GET /api/mobile/offers` that passed the guard on that device. The feed can be cached; the offer store is refreshed on every foreground.

**iPhone Duo and Android large screens:** the offer layout uses the paywall's existing width rules (iOS column no wider than 440 pt; Android opens inside the pane). Headers use single-line scaling; at accessibility sizes they wrap.

### 4.6 The deadline sentence: when the server may say it

"This price is available to you until ..." is a promise that the price is refused afterwards. `ConversionOfferService` returns `deadlineCopy: true` only when **all** of these hold. An admin setting alone is never enough.

1. `trial_comeback_deadline_copy` is on for the calling platform.
2. `trial_comeback_lockout_days` is at least 30 at that moment. With 0, the pricing team's exit-save sheet could sell the same price minutes after the date shown.
3. Apple. Unless the owner has recorded decision D3 (the id `d3_apple_gap_accepted` in `conversion_manual_checks`): the calling platform is not iOS, and the person has no App Store subscription or trial in their history (no `subscription_events` row with store `APP_STORE` or `MAC_APP_STORE`). Apple lists every product of the group under Manage Subscriptions for a lapsed subscriber, whatever platform showed the date. The Readiness view shows an iOS rule without that record as a failed check.
4. Google Play, whatever platform is calling: every Play purchase in the person's history (each `subscription_events` row of type `INITIAL_PURCHASE` with store `PLAY_STORE`) carries a `raw.presented_offering_id` for which `isTieredPrimaryOffering(id)` is true. A legacy, exit-save, missing or unknown offering fails the condition; a person with no Play purchase passes it. Reason: Google Play can offer Resubscribe on an expired base plan from the Play Store, outside the app. The exit-save base plan is the offer itself, and the legacy annual base plan has the same price as the exit-save plan in every currency (pricing addendum 12.2), so for those people the price does not go away on the date shown. When the calling platform is Android, the id `play_resubscribe_off_annual_save` must also be recorded in `conversion_manual_checks` (the owner has confirmed in Play Console that Resubscribe is off for base plan `annual-save`).
5. Web: the id `stripe_portal_no_save_switch` is recorded in `conversion_manual_checks` (the owner has confirmed that the Stripe customer portal does not offer the exit-save Price as a plan switch).

When an offer is opened with `deadlineCopy: true`, the row gets `deadline_shown_at`. For such a row:

- the lockout after an unredeemed expiry is `max(trial_comeback_lockout_days, 90)` days, even if the key is lowered later;
- the offer stays reachable and claimable until `expires_at` when the master or `trial_comeback` is turned off (4.9). The only hard stop is the pricing team's `paywall_exit_save_enabled`.

| Platform | Can the server refuse the price after expiry? | Recommended rule for `trial_comeback_deadline_copy` |
|---|---|---|
| Web | Yes, at checkout, provided the Stripe customer portal does not offer the exit-save Price as a plan switch (external setup E1; a manual Readiness item) | on, after that check |
| Android | Yes, for people whose Play purchases were all sold from a tiered primary offering. Not for a legacy trialist (Resubscribe on the legacy annual base plan is the same price) and not for an exit-save trialist; they get the offer without the sentence. Resubscribe is also turned off for base plan `annual-save` in Play Console (external setup E0) | on, after that check |
| iOS | No. Apple lists every product of the group under Manage Subscriptions for an expired subscriber | off until the owner accepts that gap (decision D3) |

The code default is `off` everywhere. The window closes on the server on every platform regardless. After the lockout the pricing team's exit-save sheet can show the same price again on its own cooldown. Whether a pause of 90 days is enough to call the date a deadline is part of decision D3 and of the questions for counsel (D12).

### 4.7 Home card (`promo@1`, kind `promo`)

Defined in new `lib/promos/conversion-promos.ts` and registered in `SYSTEM_PROMOS`, which then holds eight promos; `api/admin/home-feed/__tests__/promo-styles-routes.test.ts` pins the ordered key list and is updated in the same slice. `score` 968 (under the campaign card at 970, above `log_meal_now` at 965, so it is the promo that stays in the first four cards), `caps` `{ cooldownHoursAfterDismiss: 48, hideAfterConversion: true }`, `requiresState: true`. A dismissal hides the card for 48 h; the offer stays reachable from the Workouts entry points. A Pro lifecycle card (score 988) still outranks it. A test asserts the card is within the first four for an eligible person.

Audience: the feed request declares `conversion@1`, an offer is `ready` or `open` for this person, and the platform is not on hold. Promo definitions cannot see the client token (`PromoMatchInput` is `{ctx, journey, liveProFeatures}`), so the token and the new facts travel on `JourneyContext` as an optional `conversion` object (`{ client, offer, recap }`) that `HomeFeedService.selectPromosFor` fills from the promo round. `lib/promos/engine.ts` needs no change. The offer read is a new optional loader in `PromoLoaders` (`lib/services/promo-service.ts`), run in `promoRound` only when the request declares `conversion@1` and `profiles.trial_ends_at` is in the past within `trial_comeback_open_days` plus the window, wrapped in `softly` with the promo loader timeout. Every other request, which today is every shipped app, pays nothing.

While the card is a candidate, `pro_value`, `fitzy_recommendations` and the legacy `pro_upsell` card step aside (reason `superseded_by_trial_comeback`, added beside the existing exclusions in `selectPromosFor`). `workouts_teaser@1` is superseded only when its variant is `plan_saved` (reason `comeback_offer_live`); the existing supersede tables are keyed by card type, so this variant rule is applied in `selectPromosFor`, where `ctx.workoutsTeaser` is known. Banner layout, an existing icon key, no `emoji`, **no countdown, no price, no percent, no deadline**.

| Variant | Eyebrow | Title | Body | Button |
|---|---|---|---|---|
| saved_plan | WELCOME BACK | "Week {n} of {planName} is ready" (longer than 44: "Your Week {n} plan is ready") | "Pick up {nextDayName} where you left off." (too long or no day: "Pick up where you left off.") | See my offer |
| trial_activity | WELCOME BACK | "Your progress is still here" | "In your trial: {meals} meals logged · {workouts} workouts done." | See my offer |
| generic | WELCOME BACK | "Pick up where you left off" | "Pro is ready when you are." | See my offer |

Every string is built by a function that enforces the wire limits, and a test runs each variant with a 60-character plan name and day name through `promoPropsSchema`.

### 4.8 Web

- One client and one hook for the web: `lib/api/offers-client.ts` and `hooks/useComebackOffer.ts`, used by the dashboard banner and by `/upgrade`. Calls carry the headers of 3.1.
- Dashboard: an inline banner (`components/billing/ComebackOfferBanner.tsx`) when `useComebackOffer()` returns an offer and `useWebOffer()` has `exitSave`. Title and body as the card. Button "See my offer" goes to `/upgrade?source=trial_comeback`.
- `/upgrade?source=trial_comeback`: opens the pricing team's `ExitSaveModal` in timed mode once per offer (seam S3): calls `open`, shows the hero line and the deadline sentence when allowed, amounts from `useWebOffer()` only. It records a showing in the pricing team's browser cooldown (seam S16), so their exit-save modal does not follow it in the same visit.
- Button: `claim`, then `POST /api/billing/checkout { "plan": "annual_save", "expect": {...}, "offerId": "<id>" }`. A session created with `offerId` accepts no promotion codes (5.6).
- Checkout with `offerId`: the offer must belong to the caller and be `open` and unexpired, else `410 { "error": "OFFER_EXPIRED", "message": "This offer has ended." }` (a flat body, like the route's other errors). The pricing addendum's checks keep their order (its section 2.5): the `403 OFFER_UNAVAILABLE` gate runs first, then this check, then the existing 409 and `409 PRICE_CHANGED`.
- Trial wording on the modal only when `exitSave.trialDays > 0` in the offer payload; the disclosure is their string C18 or C19.

### 4.9 Edge cases

- Two devices open at once: one `opened_at` (conditional update on `status = 'ready'`).
- The person subscribes at the standard price: offer `void`; card and banner go on the next fetch.
- The trial ends, then a second trial through another store: a new `trial_ends_at` is a new anchor; at most one offer per ended trial.
- `trial_comeback` turned off mid-window: open offers are honoured until `expires_at`; nothing new is created or pushed.
- Master turned off mid-window: offers stop at once, except an open offer whose deadline sentence was shown, which stays reachable (3.3) and claimable until its `expires_at`. A person is never refused before a date they were shown.
- The pricing discount switch (`paywall_exit_save_enabled = off`) is the only hard stop. It refuses every discount, a dated one included. Use it only as an emergency stop.
- Migration 153 not applied: the offers service treats a missing relation as "no offers" and logs once per process. That does not cover the promo seed rows. `promo_user_state.promo_key` references `promos(key)` and `recordFeedEvents` upserts a whole batch in one call, so without the seed rows one recap impression or dismissal would fail the batch, and other promos' caps and dismissals in it would be lost. Therefore the migrations are applied **before** the backend deploy (section 16). As a second guard, `PromoService.recordFeedEvents` retries once without the offending key on a foreign-key error (code `23503`) and logs it.
- A rewarded pass after the trial: no offer is served while the pass runs; the row is created at the first fetch after it ends if 4.1 rule 2 still holds.
- Play returns no free phase to anyone who has ever subscribed or trialled; the price-form button is used.

## 5. Change 2: web quiz, Blueprint reveal, Stripe checkout

Kill switch `web_funnel` (default off). With it off every page under `/start` redirects to `/register` with the same query, and the landing pages link to `/register` as today.

### 5.1 Flow

```
/new-year | /photo-food-log | /workouts
  -> "Start free"  ->  /start?lp=<page>[&lpt=1]     quiz, public, 5 taps
  ->  /start/plan                                   Blueprint reveal, public
  ->  /register?lp=..&flow=funnel                   existing sign-up (18+, terms)
  ->  /start/ready                                  signed in, no form field: the registration conversion is reported here
  ->  /start/finish                                 health-data consent, save commitment, optional body details
  ->  /start/checkout                               plan choice, live Stripe prices, free path
  ->  Stripe Checkout
  ->  /start/done?session_id=...                    truthful result
  ->  /welcome/app?next=...                         "open the app"
```

Sign-up sits before checkout because checkout needs a session and a profile id, and saving health data needs the health-data consent on a session.

The landing button stays the existing `LandingSignupLink` plain anchor. Every hop out of a page where the OpenAI pixel may run (`/new-year`, `/photo-food-log`, `/workouts`, `/start/ready`, `/start/done`, `/welcome/app`) is a full page load, so the pixel never reaches the quiz, `/register` or any page with a form. The existing landing sign-up test is extended to assert it.

`next` on `/welcome/app` is `/dashboard` when a `health_data` consent is recorded for the person and `/onboarding` otherwise. `/onboarding` is today's destination for landing sign-ups, and the web onboarding asks for that consent before anything else, so nobody reaches the web dashboard's weight and meal logging without it (hard constraint 8).

### 5.2 Quiz (`/start`)

One question per screen, no free text, progress "1 of 5". Options use icon components, never emoji.

| # | Question | Options (stored value) |
|---|---|---|
| 1 | "What do you want most from the next 21 days?" | Lose weight (`lose_weight`), Build muscle (`build_muscle`), Stay active (`stay_active`), Eat better (`eat_healthier`) |
| 2 | "What usually gets in the way?" | "Logging meals takes too long" (`logging`), "I'm not sure what to do in a workout" (`workouts`), "I lose motivation on my own" (`alone`), "My week keeps changing" (`schedule`) |
| 3 | "Where will you train?" | Full gym (`full_gym`), Home with dumbbells (`home_dumbbells`), No equipment (`bodyweight`) |
| 4 | "How many days a week?" | 2, 3, 4, 5, 6 |
| 5 | "How active are you day to day?" | The existing web onboarding activity options (`sedentary`, `light`, `moderate`, `very_active`) |

Answers live in `sessionStorage` key `fc_funnel_v1` (`lib/funnel/answers.ts`). No pixel loads on `/start` or `/start/plan`. The quiz asks nothing health-derived; age stays on `/register`.

`lib/funnel/answers.ts` maps `moderate` to the engine's `active` before `computePlan` is called, as `onboarding/page.tsx:189` does. The engine knows `sedentary`, `light`, `active`, `very_active` and silently uses its default factor for any other id. A test pins the mapping.

Copy on every funnel page follows the ad-landing rules in `components/ad-landing/AdLanding.tsx`: general wellness only, no weight-loss or medical claims, no body-image pressure, Fitzy is an "AI assistant", and no invented ratings, reviews, counts or testimonials.

### 5.3 Reveal (`/start/plan`)

Computed in the browser with the existing pure functions `computePlan` and `computeBlueprint` (`lib/onboarding/plan.ts`, `lib/onboarding/blueprint.ts`); no API call.

- Headline "Your 21-day Blueprint". Sub: the Blueprint's `headline`.
- Rows: matched workout name, days per week and session minutes; "{workoutsIn21Days} workouts in 21 days"; daily steps.
- Calories and protein show as two locked rows: "Daily calories" and "Daily protein", each with "Add your height and weight after sign-up to see your number." Reference-body numbers are never shown as personal.
- One feature block chosen by answer 2: `logging` "Snap a photo. Calories and macros are counted for you."; `workouts` "Every session is planned, with video demos to follow." (the product's published numbers are 1,200+ exercises and 560+ video demos, so "a demo for each exercise" would not be true); `alone` "Join a 21-day Circle and keep each other going."; `schedule` "Tell Fitzy what changed and your plan is rebuilt around it." (only when `resolvePaywallHighlights` returns `fitzy_plan_update` for a signed-out web visitor, resolved in the server component as in 3.4; else the `workouts` block).
- Button "Save my Blueprint" goes to `/register?lp=...&flow=funnel`. Under it: "Free account. No card needed to save your plan."
- Answers missing (deep link, new tab): redirect to `/start`.

### 5.4 After sign-up (`/start/ready`, then `/start/finish`; both signed in)

- `/register` with `flow=funnel` sends a new account to `/start/ready` instead of `/welcome/app`. Invite return URLs still win.
- **`/start/ready`** has no form field. It shows "Your account is ready", the line "One more step and your 21-day Blueprint is set.", and one button, "Continue", a plain anchor to `/start/finish`. Nothing has been saved yet at this point, so the page does not say so. It mounts the existing `LandingRegistrationPixel`, so the OpenAI `registration_completed` conversion is reported here, once, under today's marketing-consent rule. Today that pixel is mounted only on `/welcome/app`, which the funnel reaches last; without this page a person who signs up and stops at the finish step, at plan choice or on Stripe would be a real registration that is never reported. The hand-off note is one-shot, so `/welcome/app` does not report it a second time. It cannot move to `/start/finish`, which has height, weight and sex fields.
- Email confirmation (`AUTH_SIGNUP_CONFIRM_EMAIL=true`, no session after sign-up; whether production uses it cannot be read from code): the existing "check your email" screen is shown. `POST /api/auth/register` gains one optional body field, `flow: 'funnel'`, which selects the confirmation link's destination, `/start/ready`, in place of the fixed `/onboarding` (`api/auth/register/route.ts:170`). Any other value keeps today's link. The Supabase redirect allow-list needs the new destination (external setup E4).
- A signed-out visit to any signed-in funnel page goes to `/login?returnUrl=<path>` through the existing middleware redirect; `/login` already honours `returnUrl` through `safeReturnUrl` and has no `next` parameter.
- **`/start/finish`** first asks for the health-data consent, as the web onboarding's first step does today: the existing checkbox, unchecked, recorded with `consentClient.set('health_data', true)`. It is required before anything from this page is saved. "Not now" saves nothing and continues to `/start/checkout`.
- With consent: the commitment is saved with the existing `POST /api/mobile/onboarding/commitment` (idempotent; the start date is fixed at the first save). Then the optional step "Two answers to finish your Blueprint": height, weight and sex, with "Skip for now" equal in weight. With answers: saved through the existing profile update, and the two locked rows show real targets with `basis: 'personal'`. Skipped: the rows stay locked.
- Does **not** write app onboarding progress and does **not** set `onboarding_completed`; a web-written progress row would be resumed by shipped apps. The app's own onboarding still runs on first sign-in, and 1.2.2 prefills it from the commitment (5.11).
- Answers missing: a short form re-asks questions 1, 3 and 4 with "We could not find your answers on this device."
- Already Pro: skip to `/welcome/app`.

### 5.5 Plan choice (`/start/checkout`)

Reads the pricing team's `GET /api/billing/offer` through `useWebOffer()` (seam S8). No constant from `lib/config/pricing.ts`, no literal amount.

- `plans === null` (Stripe unreadable or subscriptions off), or the visitor's country is not in `web_funnel_trial_countries`, or the region gate applies, or `web_checkout_terms_consent` is off, or `web_billing_v2` is off: only the free path is shown, with "Plans are not available here right now." where relevant. The funnel never sells without the consent checkbox and the ledger, whatever the order in which switches were turned on.
- Otherwise two plan rows, annual pre-selected, then monthly. No lifetime, no badge that makes a claim, no struck price.
- The free path is a full-width secondary button of the same size: "Continue with the free plan", to `/welcome/app` with the `next` rule of 5.1.

Disclosure, directly above the pay button, built from the offer payload for the selected plan (`plans.<plan>.amount`, `interval`, `trialDays`, and `currency`; amounts are integer minor units, formatted with the pricing team's `formatMinor`). `{date}` is the calendar date `trialDays` days from now in the browser's time zone, recomputed when the tab regains focus; the exact stamps from Stripe appear on the return page and in the email.

| Case | Text |
|---|---|
| Trial (`trialDays > 0`) | "$0 today. Your {trialDays}-day free trial ends on {date}. On {date} you will be charged {amount}, and then {amount} every {year or month} until you cancel. Cancel before {date} in Settings, Billing and you will not be charged." |
| No trial | "You will be charged {amount} today, and then {amount} every {year or month} until you cancel. Cancel anytime in Settings, Billing." |
| `plans.annual.launchDiscount` is true | The amount sentence is replaced by the pricing caption P5: "A launch discount is applied at checkout. Renews at {amount} every year until you cancel." |

The launch coupon must be unset before `web_funnel` is turned on (readiness check, 12.4). The third row only keeps the page truthful if it is not.

Button: trial "Start {trialDays}-day free trial"; no trial "Continue to payment". Under it: "Card required. Payment is handled by Stripe, where you confirm these subscription terms before you pay." with links to the Terms and the Privacy Policy. The express consent itself is Stripe's required checkbox (5.6), not this line.

Button action: `POST /api/billing/checkout { "plan": "annual" | "monthly", "expect": { "amount", "currency", "trialDays" }, "returnTo": "funnel" }`, with `expect` copied from the offer payload as on `/upgrade`. `409 PRICE_CHANGED`: refetch the offer payload and show the route's `message` ("Prices were updated. Reload this page to continue."). Returning with `?checkout=cancelled` shows the same page with no extra prompt.

### 5.6 Checkout changes (pricing-team files, seam S7)

`POST /api/billing/checkout` gains two optional body fields. With both fields absent the route behaves exactly as pricing addendum 2.5 describes; `expect` stays required for every plan.

Everything in this section is behind `web_billing_v2` (default on), because it changes the live `/upgrade` checkout at deploy. Off: sessions are created exactly as the pricing build creates them, a request carrying `returnTo: 'funnel'` or `offerId` is refused with `503 CHECKOUT_UNAVAILABLE`, no ledger row is written, and a rewarded-pass holder gets the 409 again.

| Field | Values | Effect |
|---|---|---|
| `returnTo` | `upgrade` (default), `funnel` | Server-chosen URLs. `funnel`: success `/start/done?session_id={CHECKOUT_SESSION_ID}`, cancel `/start/checkout?checkout=cancelled`. Never a client URL |
| `offerId` | uuid | Section 4.8. Only valid with `plan: "annual_save"` |

Session parameters:

- Subscription-mode sessions only: `payment_method_collection: 'always'`. Lifetime stays mode `payment` and does not get it.
- Sessions with a trial: `subscription_data.trial_settings.end_behavior.missing_payment_method = 'cancel'`.
- `allow_promotion_codes` is not set on sessions with `returnTo: 'funnel'` or with `offerId`, so the amounts in the disclosure and in the consent text cannot change on Stripe's page. `/upgrade` sessions keep today's behaviour (`billing-service.ts` sets it for monthly, and for annual without the launch coupon). The ledger records which it was (`promotion_codes_allowed`).
- `custom_text.submit.message`: the disclosure text for the plan, built by the same function as 5.5 (at most 1,200 characters). When the session allows promotion codes, the amount-free form is used: "The total shown above is charged {today | when your {trialDays}-day free trial ends}. The plan then renews every {year or month} until you cancel. Cancel anytime in Settings, Billing."
- An annual session with the launch coupon and a trial also uses the amount-free form: the first invoice of a trial is zero, so no discount is promised on it. The coupon stays attached.
- Sessions with `offerId`: `expires_at` is the end of the offer, so the price is not payable after it. With more than 24 h left it is not set (Stripe's own limit is 24 h). Stripe accepts no less than 30 minutes, so a checkout started in the last half hour stays payable for up to 31 minutes; it is not refused, because the offer was still open.
- `consent_collection.terms_of_service = 'required'` plus `custom_text.terms_of_service_acceptance.message` **only** when `web_checkout_terms_consent` is on. The message is produced by the same disclosure function: "I agree to the [Terms of Service]({termsUrl}) and to this subscription: {the disclosure sentence for the plan, with the amount, the period, the trial end date and how to cancel}." The wording is identified by `disclosure_version` and needs counsel's approval before `web_funnel` is turned on (decision D12). Stripe rejects session creation until a Terms URL exists in the Dashboard, so the key is off by default.
- `metadata.flow` (`upgrade | funnel | comeback | keep_pro`) and `metadata.offer_id` when present.

The route's existing already-subscribed 409 (step 6 of pricing addendum 2.5) narrows by one case: a profile whose `subscription_tier` is not free **and** whose `subscription_product_id` is `rewarded_pass` may check out `monthly` or `annual` (Keep Pro, 8.3). Referral and complimentary Pro still get 409. The free-tier condition inside the exit-save gate (W6) is not changed, so a pass holder is never sold `annual_save`. New error bodies are flat, like the route's other errors: `410 { "error": "OFFER_EXPIRED" }` and `503 { "error": "CHECKOUT_UNAVAILABLE" }`, each with a `message`.

`returnTo: 'funnel'` is accepted only while the paid step of 5.5 may be shown: `web_funnel`, `web_billing_v2` and `web_checkout_terms_consent` on and the visitor's country in `web_funnel_trial_countries`. Otherwise `503 CHECKOUT_UNAVAILABLE`, also for a page that was already open when a switch was turned off.

A person who has just paid is not sold a second plan while the first is being confirmed: when a session of theirs from the last 24 h is `complete` at Stripe but still `created` in the ledger, or was completed in the last 5 minutes, the route answers `409 { "error": "CHECKOUT_PROCESSING", "message": "We are still confirming your plan. This can take a minute." }`. If that cannot be checked, checkout continues.

Every created session writes a `web_checkout_sessions` row (9.2), including the exact consent text that was sent. The row can only be inserted after Stripe has created the session (`stripe_session_id` is `not null unique`). For `returnTo: 'funnel'` and for `offerId` the row is required: on an insert error the route expires the Stripe session through the API (`checkout.sessions.expire`), does not return its URL, and answers `503 CHECKOUT_UNAVAILABLE`. For the legacy `/upgrade` flow a failed insert is logged with the error and checkout continues.

**`GET /api/billing/checkout/status?session_id=...`** (web session, no-store): reads the caller's ledger row and the Stripe session. Flat JSON, like the other billing routes.

```json
{ "state": "trial_started", "plan": "annual", "interval": "year", "currency": "usd",
  "trialEndsAt": "2027-01-07T15:00:00.000Z", "firstChargeAt": "2027-01-07T15:00:00.000Z",
  "firstAmount": 3999, "renewAmount": 3999 }
```

`state`:

- `trial_started` or `active`: the caller's ledger row is `completed`. Only the webhook sets that, after the RevenueCat forward has succeeded.
- `failed`: only when Stripe reports the session `expired`, or `complete` with `payment_status: 'unpaid'` and no subscription. It is never derived from a missing entitlement, so "You were not charged" is true whenever it is shown.
- `processing`: everything else (the session is still open, or it completed on Stripe and the webhook has not finished).

`firstAmount` and `firstChargeAt` come from the Stripe invoice preview for the new subscription, `stripe.invoices.createPreview({ subscription })` (the installed SDK, stripe 22.4.0, has no `invoices.retrieveUpcoming`), read after `checkout.session.completed` and stored on the ledger row. The date is the end of the trial (the invoice's `period_end`), not the later moment Stripe attempts the payment. If that read failed: for a session with a trial that accepted no promotion codes, the ledger's `quoted_first_amount` and `trial_ends_at` are returned, which is what the person agreed to at checkout; for a session that accepted codes, or that has no trial and no settled payment, the two fields are omitted. A unit amount is never used as a substitute.

With `?latest=1` in place of `session_id` the route returns the state of the caller's most recent `completed` row from the last 24 hours, or `{ "state": "none" }`. `/welcome/app` uses it.

**Stripe webhook (`POST /api/webhooks/stripe`): order and failure isolation.** This route is the only path that grants a web purchase, and its catch block deletes the idempotency row and answers 500 so that Stripe retries. Nothing added here may fail or delay the grant, and nothing may be sent twice.

1. The idempotency row and the RevenueCat forward stay first, exactly as today. The forward is the only step that can make the route answer 500.
2. Every new step runs after a successful forward, each in its own `try/catch` that logs and continues. Whatever they do, the route answers 200.
3. Ledger completion is a conditional update (`status = 'created'` to `'completed'`, with `completed_at`, `stripe_subscription_id`, `trial_ends_at` and `terms_consent_accepted` from the completed session's `consent.terms_of_service`). The first-charge read follows as its own update.
4. Web offer redemption is the idempotent reconcile of 4.4.
5. An email is sent only by the delivery whose conditional update moved the row from `created` to `completed`, with a Resend idempotency key (`trial-started:{session_id}` or `plan-active:{session_id}`). No ledger row means no email. A second delivery of the same event sends nothing.
6. With migration 154 not applied, steps 3 to 5 find no table, log once and are skipped. The grant is unaffected.

Tests: each new step throwing in turn, and the table missing, still give 200 after a successful forward; two deliveries send at most one email; a failed forward gives 500 and runs none of the new steps.

### 5.7 Return page and `/welcome/app`

`/start/done` polls the status endpoint and `/api/entitlements` (15 times, 2 s apart).

| State | Title | Body |
|---|---|---|
| `trial_started` | "Your free trial has started" | "Pro is on until {trialEndsAt date}. Your card will be charged {firstAmount} on {firstChargeAt date} unless you cancel first. Manage or cancel anytime in Settings, Billing." With no amount from the status route: "Pro is on for this account. Your first charge date and amount are in Settings, Billing." |
| `active` | "FitCircle Pro is active" | "You were charged {firstAmount} today. It renews at {renewAmount} every {interval} until you cancel." |
| `processing` after 30 s | "We are still confirming your plan" | "This can take a minute. You can leave this page. Your plan will show in Settings, Billing as soon as it is confirmed." (no promise of an email: none is sent when `web_billing_emails` is off or the session never completes) |
| `failed` | "Your plan was not started" | "You were not charged. You can try again or continue with the free plan." |

Button "Get the app" goes to `/welcome/app` with the `next` rule of 5.1.

`/welcome/app` gains a paid state, shown only when `GET /api/billing/checkout/status?latest=1` reports `trial_started` or `active`, that is, a completed web checkout for this person. Premium from a rewarded pass, referral Pro or complimentary Pro leaves the page exactly as today.

- Headline, on the commitment's start date or with no commitment: "Your Pro plan is active. Open the app to start Day 1." From the next local day on: "Your Pro plan is active. Open the app to continue Day {n} of 21." The 21 days start when the plan is saved on the web (`CommitmentService.save` fixes the start date at the first save), so the page never promises a Day 1 that has passed.
- Trialing: "Free trial until {date}. Then {amount} every {interval} unless you cancel in Settings, Billing." With no amount from the status route: "Pro is on for this account."
- Always: "Sign in to the app with the email and password you just created." The address itself is not rendered: this is a page where the OpenAI pixel can run.
- Otherwise the page is exactly as today.

### 5.8 Emails and existing gaps closed

| Email | When | Content | Kind |
|---|---|---|---|
| `trial_started@1` (`lib/email/trial-started-email.ts`) | The webhook delivery that completes the ledger row (5.6), with a trial | Trial end date, first charge date and amount (from the ledger; the amount line is dropped if unknown), renewal period, "Cancel anytime at {billing settings link}", how to get the app | Transactional |
| `plan_active@1` (`lib/email/plan-active-email.ts`) | The webhook delivery that completes the ledger row, without a trial | Amount charged, renewal date and amount, billing settings link, how to get the app | Transactional |
| Trial reminder, Stripe-billed | Existing schedule | **Always emailed** for `subscription_platform = 'stripe'`, not only when the push fails; adds the amount and the charge date from the ledger and the billing settings link. The push for Stripe-billed people says "Manage it in Settings, Billing on fitcircle.ai" | Transactional |

Switch: remote-config key `web_billing_emails` (default on) covers the two new emails and the reminder changes in the table. Off restores today's reminder (push first, email only as a fallback, today's wording) and sends neither new email. No env var is involved, so turning them off needs no deploy. Other fixes in the same change:

- Every web trial phrase reads the web offer payload or `GET /api/billing/trial`. `components/workouts/WorkoutsHub.tsx` and the food-limit message can promise a trial Stripe will not give today (section 8.4).
- New public paths: `/start` and `/start/plan` only, matched **exactly**. `isPublicPath` matches a route and every sub-path, so adding `/start` to `PUBLIC_ROUTES` would make the signed-in pages public. The middleware gains a small exact-match list for these two. `/start/ready`, `/start/finish`, `/start/checkout` and `/start/done` stay protected: a signed-out visitor is redirected to `/login?returnUrl=...` by the existing rule, and `middleware-public-routes.test.ts` gains the four as must-redirect cases. `restrictedPagePath` (`lib/geo/region-restriction.ts`) returns `signup` for `/start`, `/start/plan`, `/start/ready` and `/start/finish`, and `checkout` for `/start/checkout` and `/start/done`.
- Annual renewal notice: Stripe's own upcoming-renewal email is used, set to a lead time inside 15 to 45 days and carrying the billing-portal link (external setup E1; the number is recorded on the Readiness view). If Stripe offers no lead time in that window for yearly plans, a notice from our own code (deferred X10) becomes a condition for `web_funnel`.
- People billed through Stripe are told the truth inside the apps as well: section 8.7.
- The ad landing copy "Free account, no card needed" stays true because the free path is always present. A test asserts `/start/checkout` renders the free button in every state.

### 5.9 Analytics and ad networks

Amplitude events (analytics consent): section 10. Properties are product enums only.

Ad networks:

- **Registration (the existing OpenAI conversion): kept.** It is reported on `/start/ready` (5.4), once per sign-up, whether or not the person goes on to `/welcome/app`. A test covers both paths.
- **Trial start or purchase: built, and off until an event is chosen.** `/start/done` mounts a small component, `FunnelConversionPixel`, with the same consent and loading rules as `LandingRegistrationPixel` (marketing consent, `shouldLoadOpenAiPixel`). It fires once per checkout session (a `localStorage` marker keyed by the session id), only when the status route reports `trial_started` or `active`, and only when an event name is configured in `NEXT_PUBLIC_OPENAI_TRIAL_EVENT`. With the variable unset, which is the default, the pixel script is not loaded on that page at all. The call carries the event name and a fresh event id: no amount, no plan, no email, no Stripe id. `/start/done` has no form field and is left by full page loads. Decision D7 now only chooses the event name.
- Nothing is sent to Meta or GA4 in this build. Meta CAPI maps only store purchases and needs a device id, and GA4 Measurement Protocol needs an Android app instance (deferred X2).

So the funnel gives same-session attribution for OpenAI campaigns, for visitors who granted marketing consent, and nothing yet for Meta or Google. It does not deliver the plan's "zero signal loss".

### 5.10 Edge cases

- Already Pro at `/start/checkout`: redirect to `/welcome/app`.
- Rewarded pass holder: may check out (5.6).
- EU, EEA, Swiss, UK visitor: stopped at `/start` by the existing region page.
- The person closes the tab on Stripe: nothing is charged; the ledger row stays `created`.
- The Stripe webhook is late: `/start/done` shows `processing`; the plan appears when the webhook completes. Without a session id it asks `latest=1` a few times before it goes back to the plan choice, and the sign-in redirect keeps the `session_id` of `/start/done`.
- `web_checkout_terms_consent` or `web_billing_v2` is off: `/start/checkout` shows only the free path.
- The person says "Not now" to the health-data consent: no commitment is saved, no prefill exists for the app, and the web continue link goes to `/onboarding`.

### 5.11 Carrying the web answers into the app (iOS and Android 1.2.2)

A person who answered the quiz and saved a plan on the web is not asked from a blank slate in the app, and does not end up with a different plan from the one they chose.

- Server: `GET /api/mobile/onboarding/status` gains `prefill` for callers with `conversion@1`, while the master and `onboarding_web_prefill` are on, when all hold: `onboarding_completed` is not true; the person has no saved onboarding step (no `onboarding_progress` row with a `step`); and an active `user_commitments` row exists. A commitment that exists before app onboarding began can only come from the web, because the apps save it at step 5, after progress is stored. Older apps never see the field, so no shipped-client replay is needed.

```json
"prefill": { "source": "commitment", "goal": "build_muscle", "equipment": "home_dumbbells", "daysPerWeek": 3,
             "templateKey": "<the saved template key>", "startDate": "2027-01-02", "dayNumber": 2 }
```

- Clients: every onboarding step still runs, in today's order, with the privacy gate first. With `prefill` present the goal step opens with the goal selected, and the plan step (step 5) builds the Blueprint with the saved training place and days and shows the commitment as already made ("Day {dayNumber} of 21") in place of "Commit to 21 days". The person can change any answer; a changed goal, place or number of days saves the commitment again through the existing call, which keeps the start date.
- Activity, age and body details are asked as today. The web stores no activity level (`profiles` has no such column), and body details are entered behind the app's own privacy gate.
- `prefill` absent: today's onboarding, unchanged. Clients never build it from anything else.
- No step is skipped, so step numbers, resume points and saved-progress snapshots are unchanged. Skipping answered steps is deferred (X3).

## 6. Change 3: one real aha before the paywall

### 6.1 First-meal result inside onboarding step 6 (iOS, Android)

Switch: `clientConfig.conversion.firstMealResult.enabled`. Absent or false: today's behaviour (hand off and advance at once).

No onboarding step is added and no step is renumbered. Step 6 (`v3_first_meal`) gains internal states. The forced-trial paywall stays after step 10.

| State | Shown | Leaves by |
|---|---|---|
| `capture` | Today's step: the existing photo and describe actions, plus a secondary button of equal weight, "See an example" (hidden when the meal-step experiment already shows its inline example, below) | A photo, a description, "Maybe later", or the example button |
| `analyzing` | Photo thumbnail (photo path only), progress, "Reading your meal", "Calories and macros are on the way." | Job ready, job failed, or `waitSeconds` elapsed |
| `result` | Result card | "Save to my log", "Review and edit", "Not now" |
| `timeout` | "Still working on it. Your meal will be ready on the next step." Button "Continue" | Continue (today's banner on step 7 then shows it) |
| `failed` | Photo: "We could not read that photo." Buttons "Try another photo", "Describe it instead", "Skip". Description: "We could not read that description." Buttons "Try again", "Snap a photo instead", "Skip" | Any button |
| `example` | Example card | "Snap my own meal", "Describe my own meal", "Maybe later" |

**All three entry paths give a result.** Most people are not in front of a meal during setup, so the description and the example matter as much as the photo.

- Photo: goes through the app-wide analysis queue as today; the step observes the job instead of advancing. The upload carries the multipart field `analysis_context=onboarding_first_meal` (`POST /api/mobile/food/photo-parse`).
- Description: the describe action that is already on the step hands its text to the same queue (`POST /api/mobile/food/voice-parse`). It gets the same `analyzing`, `result`, `timeout` and `failed` states, without a thumbnail, and carries the same value as the optional JSON field `analysisContext`.
- Example: the labelled sample below.

The `analyzing` and `result` states are replay-blocked (1.3).

**Result card** (all values from the real draft):

- Eyebrow "YOUR FIRST MEAL"; photo thumbnail (photo path); meal name (first item, "+{n} more" when there are more).
- "{kcal} kcal · {protein} g protein · {carbs} g carbs · {fat} g fat".
- Note line: `mealNote.text` from the parse response, in the app's own voice, with no Fitzy name and no Fitzy avatar. Fitzy does not comment on meals anywhere else in the product, so the only place a person would see it must not be the step before the paywall. A line that carries Fitzy's name waits until Fitzy comments on meals for subscribers too (deferred X8, decision D14). Field absent: no line.
- Day 1 line, only when the plan from step 5 has `basis: 'personal'`: "Day 1: {kcal} of {targetKcal} kcal · {protein} of {targetProtein} g protein".
- Scan meter line from the response `allowance` (existing `FoodScanCopy`), so the person sees that this scan used one.
- "Save to my log" (primary; saves through the normal save call; then "Saved. Day 1 has started." and "Continue"), "Review and edit" (opens the normal review sheet), "Not now" (continues; the draft follows the existing meal-draft rules).

**Example card:** badge "Example meal", line "This is a sample, not your data.", the existing example copy (`V3Copy.mealExample*`, Android `V3MealStepCopy`) and, under the badge, the sample note line that belongs to the example, so the person sees the whole result. It sends no request and writes nothing: no quota, log entry, streak claim, journey count or training sample. It never appears on the paywall.

**The meal-step experiment.** `onboarding_meal_step` can serve `example_describe` (iOS `OnboardingMealStepVariant.exampleDescribe` with the inline `V3MealExampleCard`; the same variant on Android). When it does, the step already shows one example card in `capture`. That card gets the "Example meal" badge and the sample line, the "See an example" button is hidden, and the `example` state is not used: one example card, never two. The `analyzing`, `result`, `timeout` and `failed` states apply in both variants.

**"Your Day 1" row on the onboarding paywall** (forced and closable): shown only when a real meal was analysed in this onboarding session. Title "Your Day 1"; lines "{mealName} · {kcal} kcal" and, with a commitment, "{templateName} · {daysPerWeek} days a week". Client-held, replay-blocked, never sent to analytics. On compact heights and the Duo outer display it replaces the lowest benefit row so the button and the disclosure do not move.

**Server side:**

- `mealNote` (new `lib/onboarding/first-meal-note.ts`, pure, no model call) is added to a successful `photo-parse` or `voice-parse` response when the caller has the token, `first_meal_result` is on, and the onboarding context value is present (`analysis_context` in the multipart body, `analysisContext` in the JSON body; both route schemas accept the new optional field):
  - protein at least 25 g: "{protein} g of protein in one meal. That is a strong start to Day 1."
  - else calories above 0: "{kcal} kcal counted in seconds. Log your next meal and today's total keeps adding up."
  - else: field omitted.
- `allowance` (the same object as `entitlements.allowances.foodScans`, computed after the reservation) is added to successful `photo-parse`, `voice-parse` and `estimate-item` responses for callers with the token.
- The onboarding scan consumes a starter scan, as today (decision D6).

```json
{ "success": true, "error": null,
  "data": { "items": [], "totals": { "calories": 610, "proteinG": 45, "carbsG": 52, "fatG": 22 },
            "allowance": { "mode": "starter", "remaining": 4, "starterTotal": 5, "starterRemaining": 4,
                           "dailyLimit": null, "dailyRemaining": null, "resetsAt": null, "timezone": "America/New_York" },
            "mealNote": { "text": "45 g of protein in one meal. That is a strong start to Day 1." } } }
```

**Edge cases:** AI consent declined: today's path. Quota already 0 (a person onboarding again): today's path. App backgrounded during `analyzing`: the wait resumes from the job state. Resume after a kill: progress `data.mealResultSeen` (inside `data`; the progress schema is strict at the top level) prevents a replay. Tests use `TestClock` for the wait.

### 6.2 "Tell Fitzy what changed" on the paywall

Shown only when the server says so: in the apps, when the paywall config has `highlights` containing `fitzy_plan_update`; on the signed-in web, when `clientConfig.conversion.fitzyTile` is true; on `/start/plan`, when the server component resolved it. All three come from `resolvePaywallHighlights` (3.4).

| Surface | Form |
|---|---|
| Onboarding paywall, forced and closable (iOS, Android) | Tile in the benefits area |
| Crown and feature paywalls (iOS, Android) | Benefit row |
| Web `/upgrade` | Feature list entry |

Copy: title "Tell Fitzy what changed"; body "Type \"hotel gym, only dumbbells, 3 days this week\" and Fitzy rebuilds your plan."

Where there is room (regular phone height, Duo inner, large Android shells) the tile shows a small visual with the visible label "Example": a typed-message chip and two rows titled "Plan updated" ("Equipment: dumbbells only", "Days this week: 3"), the same shape as the real `profile_changes` list. On compact heights and the Duo outer display it is text only and replaces the lowest benefit row. No superiority claim is made.

The unused iOS string "Then the best price we offer" is deleted by the pricing build (pricing addendum X23). It must stay deleted.

## 7. Change 4: the trial days

### 7.1 Trial recap (card and push)

**Timing.** `recapAt = reminderSendAt(trial_ends_at, tz) - 24 h`, with the same time-zone resolver as the reminder (`quiet_hours_timezone`, then `profiles.timezone`, then the default). The recap never delays, replaces or restyles `trial_ending_reminder`.

- Skipped when the trial is shorter than 5 days, or `recapAt` is less than 48 h after `trial_started_at`. The 3-day exit-save trial never gets a recap: its reminder goes on day 2 and there is no day left before it. Those trialists get the renewal reminder only.
- Push window: from `recapAt` until 6 h before the reminder. Missed: no push. Quiet hours: deferred to the next hourly run.
- The day number is computed: `n` = local days since `trial_started_at`, inclusive. Never a fixed "Day 5".

**Data** (the person's own rows, inside the trial dates): meals = confirmed `food_log_entries` read through `confirmedOnly(...)` (`lib/meal-drafts/config.ts`), deleted rows excluded, so an unconfirmed draft is never counted as a logged meal (the reader guard `__tests__/unit/meal-drafts-readers.test.ts` fails any unwrapped read); workouts = completed `exercise_logs` through `completedOnly(...)` and `withWorkoutSessionColumns(...)`; streak = `engagement_streaks` current length when at least 2; rank = live board (`LeaderboardOvertakeService.boardFor` and `competitionRanks`) under rule 1.2. The rank is used on the card only, computed when the feed is composed.

**Variants:** `active` (at least 2 actions), `kickstart` (0 or 1), `renewal_off` (trial will not renew). If the existing `trial_expiring` lifecycle promo is eligible for the person, the recap is not served. While the recap is served, `first_meal` steps aside: both ask for a meal. For any other `utility` promo the recap waits, so that the feed keeps at most one such card.

**Card** (`promo@1` system promo `trial_recap`, kind `utility`, `score` 978, `caps` `{ cooldownHoursAfterDismiss: 336 }`, `requiresState: true`, banner layout, existing icon key, no countdown):

| Variant | Eyebrow | Title | Body | Button and action |
|---|---|---|---|---|
| active | TRIAL RECAP | "Your first {n} days of Pro" | Up to four fragments joined with " · ", in this order, while the total stays within 120: "{meals} meals logged", "{workouts} workouts done", "{streak}-day streak", "Top {rank} in {circleName}" (rank 1: "1st in {circleName}"). The Circle name is cut to 24 characters with an ellipsis; the rank fragment is dropped first | "Keep it going", `open_screen@1 {"screen":"log_meal"}` |
| kickstart | PRO TRIAL | "Day {n} of your Pro trial" | "Snap one meal today. Calories and macros are counted for you." | "Log a meal", `open_screen@1 {"screen":"log_meal"}` |
| renewal_off | TRIAL RECAP | "Your first {n} days of Pro" | The `active` fragments, or with none: "Your trial is on until {date}." | "Keep it going", `open_screen@1 {"screen":"log_meal"}` |

Served from `recapAt` until `trial_ends_at`. Dismissible; a dismissal hides it for the rest of the trial. Reach: `trial_recap = conversion_clients` serves it only to feed requests that declare `conversion@1`; `all_clients` also serves 1.1.0 and later, which already render `promo@1`. No client code is needed for the card. The code default is `conversion_clients`, so nothing changes for shipped apps at deploy. Until the key is set to `all_clients`, trialists on 1.2.0 and 1.2.1, which is nearly everyone at launch, still get only the renewal reminder; decision D10 recommends the change as soon as the first deploy is verified (section 16, step 3).

"Of Pro", not "in FitCircle": a trial can start from any gate paywall, months after the account was created, and `n` counts from the trial start.

The recap counts are a new optional loader in `PromoLoaders`, run in `promoRound` only when the request qualifies for the card (it declares `conversion@1`, or `trial_recap` is `all_clients`) and the profile is in a trial with `now >= recapAt`, wrapped in `softly`. Every other request pays nothing.

**Push** `trial_recap` (cron `/api/cron/trial-recap`, hourly at minute 35; `lib/conversion/trial-recap/`):

| Variant | Title | Body |
|---|---|---|
| active | "Your first {n} days of Pro" | "{meals} meals logged and {workouts} workouts done. See your recap." (zero part dropped) |
| kickstart | "Day {n} of your Pro trial" | "Log one meal today and watch your day add up." |
| renewal_off | none | none |

Category `journey` (the person's journey toggle, quiet hours and the daily cap apply; not transactional). `screen: 'dashboard'` and no `data.deepLink`: the push opens Home, which needs no custom route, and Android's sanitiser would drop `fitcircle://home` anyway. Data key `variant` only; `dayNumber` is not in Android's `ALLOWED_DATA_KEYS` and is not sent. Delivered only to devices that declared `conversion@1` (`REQUIRED_CLIENT_FEATURE`). Dedupe key `trial_recap:{trial_ends_at}` plus the `notification_log` backstop. Registered in `NotificationPreferencesService`. In `lib/notifications/audience.ts` it is in none of the three sets (`TRANSACTIONAL_AUDIENCE_TYPES`, `HABIT_TYPES`, `WINBACK_TYPES`): test and dormant accounts are suppressed, and a trialist who has been away for a few days still gets it. Switch `trial_recap_push`; cron `?dryRun=1` returns the decisions without sending.

**The cron selects only people who can receive it:** at least one active `push_tokens` row whose `client_features` contains `conversion@1`, checked before the orchestrator is called. Without that filter, every trialist whose devices are all on shipped apps would get a `failed` log row and a `Push Sent` event with outcome `failed` on each hourly run of the window (about 18 runs per trial), because a push that reaches no capable device is logged as `no_delivery` and its dedupe claim is released. Skipped people are counted in the cron summary (`skipped_no_capable_device`).

No recap email is sent (deferred X1). The web dashboard does not draw `promo@1`, so the recap is app-only. A web-funnel trialist who has not opened the app therefore gets no recap, only the trial reminder, which for Stripe-billed people is always emailed with the amount (5.8). A recap email should come before the web funnel is scaled.

### 7.2 Post-trial push and the comeback offer

Owner's request: turn on the trial-ended push and deep link lapsed trialists who saved a plan to the offer showing their Week 2 plan.

**New push `trial_comeback`** (cron `/api/cron/trial-comeback`, hourly at minute 27; `lib/conversion/comeback-push-service.ts`). The cron also persists expiries, after the reconcile of 4.4, and creates offer rows for the people it will push to. Everyone else gets their row at the first fetch (4.3).

- When: from 10:00 local on the day after the trial ended, that day only, the same slot as `workouts_trial_ended`.
- Who: people who meet 4.1, whose variant is `saved_plan`, and who have at least one active push device declaring `conversion@1` (the same pre-filter and summary count as 7.1). `trial_comeback_push = saved_plan` is the default; `off` sends none. There is no value for the other variants in this build. A push to a lapsed trialist with no saved plan, some of whom logged nothing in the trial, would have nothing to say but "come back", and its only destination is a discounted paywall: that is a promotional push, and the app has no opt-in category for one (Apple 4.5.4; deferred X5, decision D2). Those people get the Home card and the one auto-present.
- Copy: title "Your plan is saved", body "Pick up {nextDayName} where you left off." (no day: "Pick up where you left off."). No price, percent, deadline or the word "offer".
- Category `journey`. `screen: 'dashboard'`, `data.deepLink: 'fitcircle://offer/trial_comeback'`, data keys `offerId`, `variant` (both already in Android's allow-list). Delivered only to `conversion@1` devices. Dedupe `trial_comeback:{anchor_at}` and `conversion_offers.push_sent_at`. Registered in `NotificationPreferencesService`; in none of the three sets of `lib/notifications/audience.ts`.
- **One post-trial push per person.** `trial-ended-push-service.ts` skips a person for a trial-ended episode only when an offer row exists whose `anchor_at` equals that episode's `endedAt` **and** the comeback push can actually go out for it (`trial_comeback_push` is not `off`, the variant is `saved_plan`, and a push device declares `conversion@1`). That service also covers an ended rewarded pass: pass-ended episodes are never skipped, and offer rows, which are permanent, never silence a later one. With the comeback push off, the legacy push is unchanged. The legacy push stays behind the owner's env switch `WORKOUTS_TRIAL_ENDED_PUSH_ENABLED` (external setup E5) and is unchanged for shipped clients.
- **Suppression pair:** the activity win-back ladder (`lib/services/winback-service.ts`) skips a person who received `trial_comeback` in the last 24 h, and the comeback cron skips a person who received a `winback_*` push in the last 24 h.

**Deep link on 1.2.2 clients:** iOS adds `DeepLinkRoute.offer` parsed from `data.deepLink` before the other rules (`Core/Services/DeepLinkRouter.swift`), and waits in `pendingRoute` until signed in. Android accepts the link with the pattern `^(fitcircle://)?offer/trial_comeback$` in `core/services/NotificationDeepLink.kt`. Today the `deepLink` rule there accepts only `workouts...` without a scheme and `quick-save`, and drops everything else, so the server string would be removed without this. `sanitizeValue` maps it to a fixed internal value, no manifest change is needed, and `navigation/MainScreen.kt` routes it. `NotificationDeepLinkTest` gains a case with the exact server string `fitcircle://offer/trial_comeback`. Both open the offer paywall with surface `push`. No live offer at tap time: Home.

## 8. Change 5: contextual paywalls and visible quotas

### 8.1 Scan meter on more surfaces

Switch `clientConfig.conversion.scanMeterSurfaces === 'all'`. The meter component and its copy already exist (iOS `FoodScanMeterView`, Android `FoodScanMeterLine`, copy table in `docs/ENGAGEMENT_115_SPEC.md` section 2.4). No new string is invented and "5" is never a literal: totals come from `allowances.foodScans`.

| Platform | Today | Added |
|---|---|---|
| iOS | Add-food modal, meal preview | Camera screen, Food Log list header, onboarding result card |
| Android | Under "Analyze with AI" on the photo composer | Food Log list header, logger entry sheet, voice and describe entry, onboarding result card |
| Web | None | `PhotoLog`, `QuickLogPanel`, `/food-log/new`, through one shared entitlements store |

Meters refresh from the `allowance` on each successful parse response. At 0 remaining the web no longer uploads; it shows the prompt of 8.4. The web meter and the web parse calls resolve limits with the same inputs, because every web call now carries the platform and the browser time zone (3.1); before that, the meter and the allowance on a parse response could disagree about the daily reset.

### 8.2 Trigger-specific heroes

Switch `clientConfig.conversion.triggerHeroes`. Off or absent: today's paywalls. Prices, plan rows, the trial timeline, disclosure, Restore, Terms and Privacy are unchanged on every paywall.

| Trigger | Hero | Headline and subhead |
|---|---|---|
| Scan refused (`food_scan_limit`) | The held photo, as today. No macros and no placeholder numbers | "Scan every meal" / "Get calories and macros for this meal in seconds." |
| Last free scan succeeded (new context `food_scan_last`) | The real macro card of the meal just analysed | Mode `exhausted`: "That was your last free scan". Mode `daily`: "That was your last free scan today" / "Scan every meal, and fix any item with AI." |
| Fitzy first message (`fitzy_send`) and Fitzy weekly limit (`fitzy_weekly_limit`) | The person's unsent message, quoted (the weekly-limit paywall already has this hero; the first-message gate gains it) | "Ask Fitzy anything" / "Get an answer to this." plus, when `highlights` has `fitzy_plan_update`, " And tell Fitzy when your week changes." The weekly-limit paywall keeps its line about when messages come back, under the subhead |
| Workouts gates (`workout_start`, `workout_plan_save`) | Their plan (below) | Server headline and bullets as today |
| Comeback | Section 4.5 | Section 4.5 |

**Both Fitzy gates.** Which gate a free person meets depends on live remote config that cannot be read from code: with `free_fitzy_messages_per_week` above 0 (repo docs record a production rule of 3 a week for apps 1.1.5 and later) the gate is `fitzy_weekly_limit`; otherwise it is `fitzy_send` (Android `features/fitzy/FitzyRules.kt` `sendPaywallSource`). The headline and subhead apply to both, on both apps and in the web headline map, so the owner's Fitzy bullet is seen whichever rule is live.

**Last free scan.** Decided from the `mode` of the `allowance` on a successful parse response, never from `starterRemaining`. After the last starter scan the server does not return `starter` with 0 left; it returns `exhausted` (no daily allowance) or `daily` with the full daily allowance (`lib/usage/allowance.ts:81-101`).

| Response `allowance` | Moment |
|---|---|
| `mode: 'exhausted'` | "That was your last free scan". Once ever (a stored flag) |
| `mode: 'daily'` and `remaining === 0` | "That was your last free scan today". At most once in 7 days |
| `mode: 'daily'` and `remaining > 0`, including the first response after the starter scans ran out | None. The person has more scans today |
| `starter`, `unlimited`, `legacy`, or no `allowance` | None |

Two parts when a moment applies:

- An inline card on the result screen under the macros: the title above, and button "Scan every meal with Pro". It is replay-blocked (1.3).
- One automatic soft paywall with the macro hero after the person saves or leaves the result, through the existing auto-paywall throttles. It has the normal close button and the rewarded option where that already applies.

**Workouts hero.** Source, in order:

1. The template or plan day held by the screen that fired the gate. Gates fire from screens that already hold the workout: the template preview and plan save (iOS `TemplateDetailFeature`, `GetPlanFeature`; Android `features/workouts/plan/templates/TemplateDetailScreen.kt`, `TemplatesViewModels.kt`) and the workout start (iOS `PlanDayDetailFeature`). The screen passes what it shows through the hero hand-off: plan name, "Week 1 · {daysPerWeek} days", the first three exercises, and the first exercise's looping demo from `animation_url` (no demo when it is null). A person previewing one template never sees a different one. This is the source most free people get: every plan write is gated, so a never-Pro person has no saved plan, and a commitment exists only for people who onboarded on 1.2.1 or later.
2. A saved plan (former trialist): `workouts_access.plan_name` and `next_day_name`, with the first three exercises of the next day.
3. A 21-day commitment: `templateKey` from the existing `GET /api/mobile/onboarding/commitment`, then the free preview `GET /api/mobile/workouts/templates/{key}`, shown as in source 1.
4. None of these: today's demo still.

Load targets stay locked. Template previews are adapted to the person's limitations, so they never go to analytics or replay.

**New contexts** (raw value and analytics source): `trial_comeback`, `pass_keep_pro`, `food_scan_last`. Each gets a `PaywallContext` case on both apps with every exhaustive switch updated. In the tracking plan `Paywall Viewed.source` is a plain string, not an enum, so its description gains the three values (section 10). Each is also given a placement class in the pricing team's exhaustive table (pricing addendum 4.4, which has no default branch): `trial_comeback` is NEVER (the layout is itself the offer), `pass_keep_pro` is OTHER, `food_scan_last` is GATE.

**Web `/upgrade`:** the headline map gains `food_scan_limit` and `food_ai` ("Scan every meal"), `fitzy_send` and `fitzy_weekly_limit` ("Ask Fitzy anything"), `pass_keep_pro` ("Keep Pro after your pass ends"), `trial_comeback` (section 4.8). With source `pass_keep_pro`, a person whose Pro comes only from the rewarded pass sees the plan cards, not the already-Pro state.

### 8.3 Keep Pro banner in the pass's last hours

Shown when `proPass.keepPro` is present and server time (device time corrected by `serverTime`) is at or after `showFrom`.

- An **inline** banner in the content, never docked over the tab bar and never a full-screen overlay. iOS and Android: top of Home (replacing the pass chip for those hours), top of the Workouts tab (replacing the strip's label), above the Fitzy composer, top of the Food Log. Web: top of the dashboard.
- Title "Your Pro pass ends at {time}".
- Body, when the store confirms a free trial on the package the paywall will sell for this person: "Keep Pro with a {n}-day free trial. Price and terms are on the next screen." Otherwise: "Keep Pro after your pass ends."
- Button "Keep Pro". Dismiss control with accessibility label "Dismiss".
- Tap: the paywall with context `pass_keep_pro` and the default plan pre-selected. The banner never starts a purchase.
- Dismissal is stored keyed to the pass `expiresAt` (UserDefaults, DataStore, `localStorage`), so it lasts for this pass only and survives a restart. It is never an in-memory flag.
- Trial eligibility is read from the same offering the paywall will sell (the offering id in the cached paywall config, the same lookup the pricing build gives the trial teasers in addendum D40), not `offerings.current`. Unknown: the no-trial body.
- Hidden for anyone with a store or Stripe subscription.

**The paywall must sell during a pass.** Android: decode `proPass`, and treat "Pro only from the rewarded pass, with no active store entitlement" as not-already-Pro in `PaywallViewModel`. iOS: the same rule in `ProAccessResolver` for the `pass_keep_pro` context. Referral and complimentary Pro keep the already-Pro screen.

**After a purchase during a pass** the pass expiry must not downgrade the person. `lib/services/rewarded-pro-service.ts` guards by platform today; a test covers both a store purchase and a Stripe purchase forwarded to RevenueCat.

### 8.4 Web signed-in surfaces

- `hooks/useEntitlements.ts` becomes one shared store (one fetch, `refresh()` updates every consumer).
- Food AI limit (`PhotoLog`, `VoiceLog`, `AiTextEstimate`): the existing `components/billing/UpgradePrompt.tsx` is wired in with a link to `/upgrade?source=food_scan_limit`. The server sentence is shown only when it makes no trial promise; trial wording comes from the web quote.
- `components/workouts/WorkoutsHub.tsx`: "Start {n}-day free trial" only when the web quote says so; otherwise "See plans". The gate dialog lists the first three exercises of day 1 from the template preview when a commitment exists (no demo video on web, deferred X8).
- `settings/billing/page.tsx`: the hardcoded "5 free AI food analyses" reads `starterTotal`.
- Keep Pro banner (8.3) and comeback banner (4.8) on the dashboard.

### 8.5 Edge cases

- `allowances.foodScans` in `unlimited` or `legacy` mode: no meter, no last-scan moment.
- A pass renewed by another video: `expiresAt` changes, so a dismissed banner can show again in the new last hours.
- Device clock wrong: the banner and the offer use `serverTime` and `serverNow` offsets.
- Hard onboarding paywall: never gains a rewarded option or a close button from this spec.

### 8.6 Copy corrections

Each row brings existing copy in line with founder rule 13.5 ("Scan every meal"; "unlimited" is never said about scans, which are metered by a fair-use ceiling) or with the rule against urgency that nothing enforces. The server rows are strings a shipped app shows as soon as the backend deploys; that is intended, and they are the only strings a shipped app sees change apart from the reminder wording of 5.8.

**Server strings**

| Where | Today | Becomes |
|---|---|---|
| `lib/rewards/eligibility.ts:98` `PRO_PASS_PERKS[0]` | "Unlimited AI meal scans" | "Scan every meal with AI" |
| `lib/rewards/eligibility.ts:156` offer body | "... unlock unlimited AI meal scans, weekly plans from Fitzy and no ads for {hours}." | "Watch one short video to scan every meal with AI, get weekly plans from Fitzy and remove ads for {hours}." |
| `lib/services/rewarded-pro-service.ts:792` `pro_pass_ending` body (the string that is actually sent) | "Keep Fitzy plans and unlimited food AI. Tap to keep Pro." | "Keep Fitzy plans and scan every meal. Tap to keep Pro." |
| `lib/services/notification-orchestrator.ts:852` (fallback for the same push) | same | same |
| `lib/services/notification-orchestrator.ts:843` | "... unlimited ..." about scans | "Keep scanning every meal and your weekly plans from Fitzy. Keep Pro from your Home screen." |
| `lib/pro-lifecycle/config.ts:154, 165, 166, 175, 196` (code defaults of the Pro lifecycle cards) | "unlimited AI meal scans" | "AI scans for every meal" |
| `lib/promos/system-promos.ts:171` (`pro_value` body) | "unlimited" about scans | "With Pro, every photo and description gets its calories and macros." |
| Trial reminder push for Stripe-billed people (5.8) | Points at store settings | Points at Settings, Billing on the web |

The tests that pin these strings change with them (`lib/rewards/__tests__/eligibility.test.ts`, `lib/services/__tests__/rewarded-pro-service.test.ts`). Pro lifecycle copy can be overridden in the database from Admin Tools; whether production has overrides cannot be read from code, so the runbook has the owner check the live lifecycle copy for "unlimited" (external setup E5).

**App strings (1.2.2)**

| Where | Today | Becomes |
|---|---|---|
| iOS `Core/Rewards/RewardsCopy.swift:50` `scanLimitSubtitle` | "Unlimited AI meal scans for {duration}" | "Scan every meal for {duration}" |
| iOS `Features/Rewards/RewardedViews.swift:587, 592` (fallback body and perks) | "unlimited AI meal scans" | The server rows above, word for word |
| Android `core/rewards/RewardRules.kt:161` | "Unlimited AI meal scans for {hours}" | "Scan every meal for {hours}" |
| Android `features/rewards/RewardedComponents.kt:508, 512` (fallback body and perks) | "unlimited AI meal scans" | The server rows above, word for word |

iOS tests `FoodScanLimitRewardedTests` and `RewardedCelebrateCardTests` pin the old strings and are updated; the Android tests for `RewardRules` likewise.

**Web copy**

| Where | Today | Becomes |
|---|---|---|
| Web `/upgrade` feature list | "Unlimited AI logging" | "Scan every meal" |
| Web lifetime card (drawn only while the lifetime offer is on) | Badge "LIMITED" and "Launch-window only" | Removed: no server enforces an end date (pricing addendum O20 flagged it and left it) |

### 8.7 Manage and cancel for web-billed accounts (iOS and Android 1.2.2)

The funnel sends people who pay through Stripe into the apps, and today both apps tell every Pro account to manage or cancel in the store. Android prints "Cancel anytime in Google Play to stop the next renewal..." (`features/paywall/PlanCopy.kt:172`) and opens the Play subscriptions page, where a Stripe subscription is not listed. iOS shows "Manage or cancel subscription" and opens Apple's sheet (`Features/Paywall/ManageSubscriptionFeature.swift:113-116`). For a web-billed person that is a false cancel path.

When entitlements report `subscription.platform == 'stripe'` (both apps already decode the field):

- The manage row and the cancel sentence are replaced by plain text: "You subscribed on the web. Manage or cancel in Settings, Billing at fitcircle.ai."
- No tappable link and no button to a web page (an in-app link to web billing needs an owner decision, deferred X11).
- App Store and Google Play cancel wording is hidden for these accounts wherever it appears on the plan and manage screens. Restore Purchases stays.
- Not behind a switch and not behind the token: it corrects a false statement.
- Tests: iOS `ManageSubscriptionFeatureTests` plus a snapshot case; Android `ManageSubscriptionViewModelTest` plus a golden.

Apps up to 1.2.1 keep the wrong text, so "1.2.2 is live in both stores" is a manual Readiness item that blocks `web_funnel` (12.4).

## 9. Data model

Rules: one numbered file per migration, each can be applied alone; no functions, triggers or DB cron; RLS on with no policies (service role only); `updated_at` is written by the TypeScript service. New tables go into `PENDING_RELATIONS` in `apps/web/__tests__/unit/db-contract.test.ts`. Because that test skips pending tables, each service has a test that checks every insert and update key against the column list parsed from the migration SQL. Both files are create-if-not-exists plus an idempotent seed, and no application code reads `promos` rows (system promos are defined in code), so both are safe to apply before the code that uses them. They are applied before the backend deploy (section 16).

### 9.1 Migration `153_conversion_offers.sql`

```sql
create table if not exists public.conversion_offers (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.profiles(id) on delete cascade,
  kind            text not null check (kind in ('trial_comeback')),
  anchor_at       timestamptz not null,
  variant         text not null check (variant in ('saved_plan','trial_activity','generic')),
  status          text not null default 'ready' check (status in ('ready','open','redeemed','expired','void')),
  created_via     text not null check (created_via in ('cron','fetch','admin')),
  open_by         timestamptz not null,
  window_hours    integer not null check (window_hours between 24 and 168),
  opened_at       timestamptz,
  opened_surface  text,
  opened_platform text check (opened_platform in ('ios','android','web')),
  deadline_shown_at timestamptz,
  expires_at      timestamptz,
  claimed_at      timestamptz,
  claimed_platform text check (claimed_platform in ('ios','android','web')),
  redeemed_at     timestamptz,
  redeemed_event_id text,
  redeemed_match  text check (redeemed_match in ('offering','claim_only','web_session')),
  lockout_until   timestamptz,
  void_reason     text,
  push_sent_at    timestamptz,
  facts           jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, kind, anchor_at)
);
create index if not exists conversion_offers_user_status_idx on public.conversion_offers (user_id, status);
create index if not exists conversion_offers_status_open_by_idx on public.conversion_offers (status, open_by);
alter table public.conversion_offers enable row level security;

create table if not exists public.conversion_offer_events (
  id          bigint generated always as identity primary key,
  offer_id    uuid not null references public.conversion_offers(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  event       text not null check (event in ('opened','viewed','claimed','dismissed','unavailable')),
  platform    text check (platform in ('ios','android','web')),
  app_version text,
  surface     text,
  reason      text,
  created_at  timestamptz not null default now()
);
create index if not exists conversion_offer_events_offer_idx on public.conversion_offer_events (offer_id, created_at);
create index if not exists conversion_offer_events_user_platform_idx on public.conversion_offer_events (user_id, platform, event, created_at);
alter table public.conversion_offer_events enable row level security;

insert into public.promos (key, name, system, status, priority) values
  ('trial_recap',    'System: trial recap',          true, 'live', 0),
  ('trial_comeback', 'System: trial comeback offer', true, 'live', 0)
on conflict (key) do nothing;
```

`facts` holds counts and plan labels only (`planName`, `weekNumber`, `nextDayName`, `mealsLogged`, `workoutsCompleted`), frozen when the row is created. `deadline_shown_at` is stamped when the offer is opened with `deadlineCopy: true` (4.6); it decides the 90-day lockout floor and the soft stop of 4.9. The promo seed rows use `status = 'live'`, the only value the CHECK from migration 110 allows for a served promo.

### 9.2 Migration `154_web_checkout_sessions.sql`

```sql
create table if not exists public.web_checkout_sessions (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid references public.profiles(id) on delete set null,
  stripe_session_id    text not null unique,
  flow                 text not null check (flow in ('upgrade','funnel','comeback','keep_pro')),
  plan                 text not null check (plan in ('monthly','annual','annual_save','lifetime')),
  offer_id             uuid references public.conversion_offers(id) on delete set null,
  price_id             text not null,
  currency             text not null,
  unit_amount          integer not null,
  quoted_first_amount  integer not null,
  annual_amount_at_checkout integer,
  trial_days           integer not null default 0,
  disclosure_version   text not null,
  disclosure_text      text not null,
  promotion_codes_allowed boolean not null default false,
  terms_consent_required boolean not null default false,
  terms_consent_text   text,
  terms_consent_accepted boolean,
  status               text not null default 'created' check (status in ('created','completed','expired')),
  stripe_subscription_id text,
  trial_ends_at        timestamptz,
  first_charge_at      timestamptz,
  first_amount         integer,
  completed_at         timestamptz,
  created_at           timestamptz not null default now()
);
create index if not exists web_checkout_sessions_user_idx on public.web_checkout_sessions (user_id, created_at desc);
alter table public.web_checkout_sessions enable row level security;
```

Purpose: proof of the disclosure shown and of the consent given, the truthful return page, web offer redemption, the prior-price check of 4.1, and server-side funnel counts for Admin Tools. It holds no card data and no health data. It needs migration 153 (foreign key), so 153 is applied first.

- `terms_consent_text` is the exact acceptance message sent to Stripe (5.6). `terms_consent_accepted` is filled from the completed session's `consent.terms_of_service` by the webhook. Null means the checkbox was not required for that session.
- **The row outlives the account.** `user_id` is nullable with `on delete set null`, the pattern `subscription_events` already follows: account deletion hard-deletes the profile row (`account-deletion-service.ts:381`), and that is the day a billing dispute is most likely. `stripe_session_id` and `stripe_subscription_id` still tie the row to Stripe's record. The deletion service's list of records that outlive the profile names this table, and a test deletes a profile and finds the ledger row with a null `user_id`. `offer_id` is set null by the cascade from `conversion_offers`.
- Retention: the longer of three years, or one year after the subscription ends. No cleanup job deletes these rows.

## 10. Analytics (tracking plan version 47)

The pricing team takes version 46; this work takes 47. The plan file is edited once, by the backend foundation slice. Codegen is run per target, by the slice that owns that repo's generated file, because the pricing team's app lanes pin "plan version 46" in their generated headers until they finish (pricing addendum 9.0 and 10.7):

```
# backend foundation slice (after the pricing team's backend lanes), from the backend repo root
node analytics/codegen.mjs --only web

# iOS foundation slice (after the pricing team's iOS lanes), from the backend repo root
IOS_REPO=/Users/ani/Code/FitCircle/FitCircle-iOS-review node analytics/codegen.mjs --only ios

# Android foundation slice (after the pricing team's Android lanes), from the backend repo root
ANDROID_REPO=/Users/ani/Code/FitCircle/Fitcircle-Android-review node analytics/codegen.mjs --only android

# final check, backend integration slice: all three generated files match the plan
IOS_REPO=/Users/ani/Code/FitCircle/FitCircle-iOS-review ANDROID_REPO=/Users/ani/Code/FitCircle/Fitcircle-Android-review node analytics/codegen.mjs --check
```

Without the two variables the script reads and writes the primary checkouts, which must never be touched. `npm run analytics:check` is `--check --only web`: it does not look at the iOS or Android file, so it is not the final check. Generated files are never edited by hand. The pricing team's three exit-offer events are not changed. Every property added to an existing event is `required: false`, so the app targets keep compiling between the codegen and the slices that update call sites.

| Event | Platforms | Properties |
|---|---|---|
| `Comeback Offer Viewed` | ios, android, web | `variant`, `surface`, `deadline_shown` (bool), `percent_off` (int from live prices), `hours_left` (int), `trial_offered` (bool) |
| `Comeback Offer Claimed` | ios, android, web | `variant`, `surface`, `trial_offered` |
| `Comeback Offer Dismissed` | ios, android, web | `variant`, `surface`, `reason` (`not_now`, `see_all_plans`, `expired`, `unavailable`) |
| `Comeback Offer Unavailable` | ios, android, web | `reason` (the six of 4.3) |
| `Onboarding Meal Result Viewed` | ios, android | `input` (`photo`, `description`, `example`), `outcome` (`ready`, `timeout`, `failed`, `example`), `wait_seconds` (int), `has_note` (bool) |
| `Onboarding Meal Result Action` | ios, android | `action` (`save`, `review`, `not_now`, `retake`, `describe`, `skip`, `snap_own`) |
| `Last Free Scan Prompt Viewed` | ios, android, web | `mode` (the existing enum `scan_allowance_mode`; the values sent are `exhausted` and `daily`), `surface` (`inline`, `paywall`) |
| `Onboarding Web Prefill Applied` | ios, android | `day_number` (int) |
| `Keep Pro Banner Viewed` | ios, android, web | `surface` (`home`, `workouts`, `fitzy`, `food_log`, `web_dashboard`), `minutes_left` (int), `trial_offered` (bool) |
| `Keep Pro Banner Tapped` | ios, android, web | `surface`, `minutes_left` |
| `Keep Pro Banner Dismissed` | ios, android, web | `surface` |
| `Web Funnel Step Viewed` | web | `step` (`quiz_goal`, `quiz_obstacle`, `quiz_place`, `quiz_days`, `quiz_activity`, `reveal`, `ready`, `finish`, `checkout`, `done`), `landing`, `tagged` (bool) |
| `Web Funnel Quiz Completed` | web | `goal`, `obstacle`, `equipment`, `days_per_week` |
| `Web Funnel Plan Chosen` | web | `choice` (`annual`, `monthly`, `free`), `trial_offered` (bool), `trial_days` (int) |
| `Web Funnel Checkout Returned` | web | `state` (`trial_started`, `active`, `processing`, `failed`) |

Changes to existing events (additive): `Paywall Viewed` gains `hero_kind` (`none`, `meal_photo`, `meal_macros`, `fitzy_message`, `workout_plan`, `workout_demo`, `comeback_plan`, `comeback_activity`) and `fitzy_tile_shown` (bool); `Paywall Viewed.source` is a plain string in the plan, so its description (not an enum) gains `trial_comeback`, `pass_keep_pro`, `food_scan_last`; `Food Scan Meter Viewed` gains platform `web` and `surface`. All added properties are `required: false`. The recap card uses the existing promo and feed events.

Server-side rows that make the funnels visible without Amplitude: `conversion_offers`, `conversion_offer_events`, `web_checkout_sessions`, `home_feed_events`, `notification_log`.

## 11. Pushes and emails (summary)

| Item | Type | Category | Capability gate | Deep link | Switch |
|---|---|---|---|---|---|
| Trial recap | `trial_recap` | journey | `conversion@1` | none (`screen: 'dashboard'`) | `trial_recap_push` |
| Comeback | `trial_comeback` | journey | `conversion@1` | `fitcircle://offer/trial_comeback` | `trial_comeback_push` |
| Trial ended (legacy) | `workouts_trial_ended` | journey | `workouts@1` | unchanged | env `WORKOUTS_TRIAL_ENDED_PUSH_ENABLED` |
| Trial reminder | `trial_ending_reminder` | transactional | none | unchanged | unchanged; the wording and always-email rule for Stripe-billed people are behind `web_billing_emails` |

Both new types are added to the orchestrator's type union, screen map (`dashboard`), `REQUIRED_CLIENT_FEATURE`, data-key list and builders, and to `NotificationPreferencesService`. In `lib/notifications/audience.ts` they join none of the sets; the file's test gains a case for each. Both crons select only people with a capable device before calling the orchestrator (7.1). No push carries a price, a percent or a deadline. Emails: section 5.8. No marketing email is added.

## 12. Home feed and Admin Tools

### 12.1 Cards

No new Home feed card type is introduced, so the "new card type" rule is not triggered. Both cards are `promo@1` system promos, drawn by the existing promo renderers on every client and by Admin Tools' `PromoCardV1.tsx`, and listed automatically under Promo looks.

### 12.2 Editor and preview (same change)

Backend (`lib/services/home-feed-admin-service.ts`, `lib/home-feed/admin/ruleset.ts`):

- `PREVIEW_PERSONAS` gains `trial_recap` and `trial_comeback`: the typical member in a trial with sample counts, and the typical member with an ended trial and a `ready` sample offer. `draftPreviewBodySchema` is strict and gains the two values. Their promo round is evaluated (the `typical` persona never evaluates promos).
- The existing gap is closed: `composeBoth` sets `wantQuickSave` and `wantStarterSquad`, and `personaLoaders` gains samples for both, so `quick_save` and `starter_squad` appear in the preview.

Admin Tools (`components/modules/home-feed/`): the persona picker gains the two personas; `previewCardsOverride` gains `quick_save` and `starter_squad`; `APP_VERSIONS` gains 1.2.1 and 1.2.2 and the preview can send `conversion@1` for 1.2.2. The two personas carry sample `conversion` journey facts (4.7), so the preview shows each card in the position the guardrails give it. Tests: `tests/modules/home-feed-model.test.ts`, `home-feed-platform-preview.test.ts`, `wave0-admin.test.ts`.

### 12.3 Offers view

`GET /api/admin/conversion/offers?range=30d&status=&includeTest=` (`requireAdsAdmin`):

```json
{ "generatedAt": "...",
  "summary": { "ready": 4, "open": 2, "redeemed": 1, "expired": 3, "void": 1,
               "exitPriceShare": { "annualStarts": 12, "atExitPrice": 3, "share": 0.25, "warn": false } },
  "offers": [{ "id": "...", "userId": "...", "variant": "saved_plan", "status": "open", "createdVia": "cron",
               "anchorAt": "...", "openedAt": "...", "expiresAt": "...", "claimedAt": null, "redeemedAt": null,
               "redeemedMatch": null, "lockoutUntil": null, "pushSentAt": "...", "isTest": false,
               "events": { "viewed": 2, "dismissed": 1, "unavailable": 0 } }] }
```

- `exitPriceShare`: of annual starts in the range, the share whose presented offering was the exit-save one. A `RENEWAL` counts as a start when it restarts a plan after an `EXPIRATION`, or when it is the purchase that redeemed an offer; a trial that converts does not count twice. `warn` is true above 0.5. A standing "discount" that most buyers pay is a reference-pricing risk (decision D12).
- `GET /api/admin/conversion/offers/{userId}`: that person's rows and events.
- `POST /api/admin/conversion/offers/test-issue { "userId" }`: creates a `ready` offer with `created_via = 'admin'` for a profile with `is_admin = true`, or for an account whose email is listed in `integrity_reviewer_emails`, and for nobody else. It is for device QA and for store review: with a per-user remote-config rule that turns `trial_comeback` on for the review account (external setup E7), the reviewer can open the screen the review notes describe from the Home card. An admin-issued row is the one exception to 4.1 rule 5. Issuing one closes a live offer of that account and ends any comeback lockout on it. Needs `X-Admin-Actor`.
- Each offer row in the list also carries `deadlineShownAt`.
- No meal contents, measurements or message text in any admin payload.

Admin Tools: two sub-routes under the existing Trials module, `trials/offers` and `trials/readiness`, with whitelist rules in `lib/apps/modules.ts` (and the exact list in `tests/apps/whitelist.test.ts`), a client in `components/modules/api.ts`, vendored optional types, `components/modules/routes.ts`, and a README entry.

### 12.4 Readiness view

`GET /api/admin/conversion/readiness` (`requireAdsAdmin`, read-only) returns `checks[]` (`id`, `system`, `status` `pass | fail | unknown | manual`, `detail`, `blocks[]`) and `switches[]` (`key`, `value`, `ready`, `blockedBy[]`).

| System | Check |
|---|---|
| Database | Migrations 153 and 154 applied (table probe, and the two promo seed rows) |
| Stripe | Monthly, annual and exit-save Prices are retrievable; annual and exit-save are yearly, same currency, exit-save at least 5% cheaper; the launch coupon variable and the public launch-promo variable are unset (presence only, values never returned); `STRIPE_TRIAL_DAYS` is above 0 |
| RevenueCat | Both offerings exist with an annual package; their products are attached to the Pro entitlement. `unknown` when the API key cannot read offerings |
| Stores | From the Trial Sync status (pricing addendum 2.6): the primary annual has a 7-day trial; the exit-save product or base plan is listed in `trial_sync_excluded_products`, reports `excluded: true` and has a 3-day trial. `unknown` without store credentials |
| Config | `trial_days` per platform equals the store trial; the pricing spec's exit-save keys are set; `trial_comeback_lockout_days` is at least 30 wherever a deadline rule is on; no deadline rule exists for iOS unless `d3_apple_gap_accepted` is recorded, and none for Android unless `play_resubscribe_off_annual_save` is recorded; `web_checkout_terms_consent` and `web_billing_v2` are on (both block `web_funnel`) |

Manual checks cannot be read from code. Each has an id; it is `pass` when the id is present in the remote-config key `conversion_manual_checks`, and `manual` (not passed) otherwise. The owner records an id in Admin Tools after doing the check, so the record has an author and a time.

| Id | What the owner confirmed | Blocks |
|---|---|---|
| `stripe_terms_url` | The Terms of Service URL is set in the Stripe Dashboard | `web_checkout_terms_consent`, `web_funnel` |
| `terms_trial_section` | The public Terms (section 11) state the free-trial and renewal terms | `web_funnel` |
| `counsel_consent_text` | Counsel approved the disclosure and consent wording of 5.5 and 5.6 (decision D12) | `web_funnel` |
| `stripe_renewal_notice_days=<n>` | Stripe's upcoming-renewal email is on, with a lead time of `n` days and the billing-portal link. The check passes only for `n` from 15 to 45 | `web_funnel` |
| `stripe_portal_no_save_switch` | The customer portal does not offer the exit-save Price as a plan switch | The web deadline rule (4.6) |
| `stripe_statement_descriptor` | The statement descriptor names FitCircle | `web_funnel` |
| `apps_122_live` | 1.2.2 is live in both stores, so web-billed people see truthful manage and cancel text (8.7) | `web_funnel` |
| `d11_funnel_free_path` | Decision D11 is recorded | `web_funnel` |
| `play_resubscribe_off_annual_save` | Resubscribe is off for Play base plan `annual-save` | The Android deadline rule (4.6, condition 4) |
| `d3_apple_gap_accepted` | Decision D3: the owner accepts that Apple's Manage Subscriptions still lists the exit-save product, and the legacy annual at the same price, for a lapsed subscriber | Any iOS deadline rule (4.6) |
| `web_rules_reviewed` | Remote-config rules scoped to platform `web` were reviewed before the deploy (3.1) | Rollout step 2 |
| `lifecycle_copy_reviewed` | Live Pro lifecycle copy in Admin Tools has no "unlimited" claim about scans (8.6) | None (reported only) |

The screen is the gate for section 16: a switch is turned on only when every check in its `blockedBy` is `pass`. The server enforces two of these itself: the funnel shows no paid step while `web_checkout_terms_consent` or `web_billing_v2` is off (5.5), and the deadline sentence follows 4.6 whatever the switches say. The view never writes to a store, RevenueCat, Stripe or Vercel.

## 13. Cross-cutting edge cases

- Offer capability is the one rule of 3.1. An app that declares `conversion@1` without `paywall_exit_save@1` is served no offers. The web, which declares `conversion@1` with platform `web`, is served offers, because its exit-save support is resolved on the server.
- A person with a 1.2.2 phone and a 1.2.1 tablet: the card and the push go to the phone only; the tablet behaves as today.
- Account switch on a device: the offer store, banner dismissals and the "Your Day 1" row are scoped by user id and cleared on sign-out. No response gains a cache header.
- Robot and review accounts: no offers except an admin-issued one (12.3), and no comeback or recap pushes.
- Every Supabase write destructures `{ error }`. A failed prerequisite write aborts the dependent write (for example: no `opened_at` stamp, then no `opened` event row and a 5xx to the client).
- That rule never reaches into the two purchase webhooks. In `processRevenueCatEvent` and in the Stripe webhook, every step added by this spec is a follower: it runs after the grant, catches and logs its own errors, and cannot change the response (4.4, 5.6). "Abort the dependent write" there means "skip the follower step", never "fail the webhook".
- What goes live at deploy for shipped clients and for the existing web `/upgrade` page, outside the master switch: the server copy corrections (8.6), the web billing changes (`web_billing_v2`, `web_billing_emails`), and the web's new request headers (3.1). Section 16 lists the lever for each.
- Concurrency: creation uses the unique key; open and claim use conditional updates; each has a concurrent-call test.

## 14. Tests

Run the full affected suites, not only the new tests.

**Backend and web** (from `apps/web`): `npx tsc --noEmit -p .`, `npx eslint <changed files>`, `npx vitest run __tests__/unit/db-contract.test.ts <paths>`; from the repo root `npm run analytics:check` (web file only) and, in the integration slice, the full `--check` of section 10 with both repo variables.

Several builders share one uncommitted backend tree. A type or test failure located only in files owned by another running slice is reported, not fixed, and the check is run again when that slice finishes. Each slice runs vitest on its own files; each lane's last slice and the integration slice run the wider suites.

| Area | Tests |
|---|---|
| Flags, registry | `lib/conversion/__tests__/flags.test.ts`; registry and admin remote-config list tests |
| Shipped clients | Entitlements (key-set assertion, 3.3), the sync route, paywall config, the onboarding status route and the three parse routes are byte-stable without the token |
| Offers | `lib/conversion/offers/__tests__/{rules,service,redemption,schema-keys}.test.ts`; `api/mobile/offers/__tests__/routes.test.ts`: eligibility in both prior-price modes, a null primary offering, a pass after the trial, lazy create, concurrent open, claim after expiry, lockout and its 90-day floor, the deadline conditions of 4.6 one by one, the soft stop with the master off, the web call shape (no `paywall_exit_save@1`, platform `web`), reconcile after `syncFromRevenueCat` (`stale_event`), reconcile rejecting, RENEWAL redemption, purchased-other void, expiry never written over a purchase, platform hold, bodies parsed by the real Zod schemas; `__tests__/unit/meal-drafts-readers.test.ts` stays green |
| Pricing seam | `resolvePaywallPricing` and the mobile config route return no `exitSave` in lockout; `ignoreComebackLockout` skips it; a second ended trial during a lockout; `annual_save` refused while the discount switch is off even with a live offer |
| Promos | `lib/promos/__tests__/conversion-promos.test.ts`: every variant through `promoPropsSchema` with long names; supersede of `plan_saved`, `pro_value`, `fitzy_recommendations` and `pro_upsell`; the comeback card within the first four; recap suppressed by `trial_expiring`; no loader runs for a request without the token; `recordFeedEvents` retry on a foreign-key error; `promo-styles-routes.test.ts` with eight system promos |
| Recap | `lib/conversion/trial-recap/__tests__/{rules,service}.test.ts`: timing against `reminderSendAt` across time zones and DST, short trials skipped, rank rule, counts through `completedOnly` and `confirmedOnly` (a draft is not counted), the capable-device pre-filter and its summary count |
| Pushes | Both types registered in `NotificationPreferencesService`; per-device gate; no `failed` log row for a person with no capable device; one post-trial push for mixed devices; a pass-ended episode still gets the legacy push for a person who has an offer row; the win-back suppression pair |
| Billing | `api/billing/checkout/__tests__/route.test.ts` (the pricing build creates this file; extend it): `payment_method_collection` only in subscription mode, consent only when the key is on, `returnTo` allow-list, `offerId` rules, narrowed 409, no promotion codes on funnel and offer sessions, ledger write and the expire-on-failure path, `web_billing_v2` off restores today's session; status route incl. `latest=1` and the strict `failed`; `api/webhooks/stripe/__tests__/route.test.ts` (each new step throwing, table missing, two deliveries send one email, a failed forward runs no new step); deleting a profile leaves the ledger row; the reminder for store-billed people is unchanged; purchase during a pass survives its expiry |
| Funnel | Quiz (`moderate` mapped to `active`), reveal (locked rows, no reference-body numbers), ready (registration pixel reported once, with and without reaching `/welcome/app`; no form field), finish (consent required before any save), checkout (free button in every state, free path only while the consent key is off, disclosure cases), done (strict states, trial pixel only with an event name and consent); the confirmation redirect for `flow: 'funnel'`; `middleware-public-routes` (two public, four must-redirect), `region-restriction`; every link out of a pixel page is a plain anchor; a test that no file under `app/start`, `components/funnel` or `lib/funnel` contains `PRO_PRICES_USD` or a price literal |
| Parse | `mealNote` rules on photo and description; `allowance` present only with the token |
| Onboarding prefill | `api/mobile/onboarding/status`: `prefill` only with the token, the key on, no saved step and an active commitment; absent otherwise |
| Admin | `api/admin/conversion/__tests__/routes.test.ts`; `lib/conversion/__tests__/readiness.test.ts`; `api/admin/home-feed/__tests__/editor-routes.test.ts` |
| Client fixtures | New request fixtures from both apps replayed through `__tests__/unit/client-payload-replay.test.ts` |

**iOS**: one derived-data directory for the whole lane, the path `scripts/ci/run-tests.sh` uses by default for this worktree (`~/FitCircleCI/DerivedData/ios-FitCircle-iOS-review`); the integration slice deletes it. Full run: `scripts/ci/run-tests.sh unit`. Targeted run: `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild test -project FitCircle.xcodeproj -scheme FitCircle -destination 'platform=iOS Simulator,name=FitCircle CI iPhone' -derivedDataPath ~/FitCircleCI/DerivedData/ios-FitCircle-iOS-review -skipPackagePluginValidation -skipMacroValidation ARCHS=arm64 ONLY_ACTIVE_ARCH=YES -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO -only-testing:FitCircleTests/<Class>`.

The simulator is the one named "FitCircle CI iPhone" (UDID `4151BF4C-AF37-45E3-9EF9-595F0B2C9873` on this machine), which `scripts/ci/run-tests.sh` uses by default and creates when it is missing. Snapshot references are valid only on it, so the targeted command uses it too; if the name matches more than one device, pass `id=<UDID>` instead. New references are recorded with `TEST_RUNNER_SNAPSHOT_RECORD=1` on a targeted run limited with `-only-testing:` to the new or intentionally changed tests, so no other reference is rewritten. The iOS 27.1 "iPhone Duo" simulators are not used for tests. A simulator booted only for testing is shut down afterwards; other booted simulators are left alone. Editor diagnostics in this repo are noise; the build is the truth.

Failures already on main and not caused by this work (pricing addendum 10.4), to be reported and not fixed: `CirclesHomeTests.testFailedLoadWithNothingCachedShowsTheInlineNotice`, four `OnboardingV3SnapshotTests` Duo `v3_plan` snapshots, `Wave0Tests.testOnboardingBlueprintRevertsWhenServerOmitsBlueprintFlagOff`; `AppUpdateQuietMomentTests.testAFlickerOfQuietIsNotEnough` is flaky.

`-only-testing` takes XCTest **class** names, not file names, and a name that matches no class selects nothing while the run still looks green. Each slice reports the number of tests executed per class, and a class with 0 executed tests is a failed check. Existing classes, by file:

| File | Classes |
|---|---|
| `ForcedTrialPaywallTests.swift` | `ForcedTrialMappingTests`, `ForcedTrialPaywallFeatureTests`, `ForcedTrialOnboardingTests`, `ForcedTrialResumeTests`, `ForcedTrialResumeReducerTests` |
| `PushEngagementTests.swift` | `PushInteractionTests`, `PushRouteTests`, `PushPrimerDecisionTests`, `PushPrimerFlowTests`, `PushPrimerAnyMealTests` |
| `WorkoutsProGateTests.swift` | `WorkoutsAccessDecodingTests`, `WorkoutsGateTests`, `WorkoutsTrialEndedSheetTests`, `WorkoutsTeaserCardTests`, `WorkoutsProGateAnalyticsTests`, `WorkoutsTodayRedesignTests` |
| `ProAccessTests.swift` | `ProAccessResolverTests`, `ProAccessHubTests`, `ProAccessCrownTests` |
| `RewardedProTests.swift` | `RewardedDecodingTests`, `RewardedClaimFlowTests`, `RewardedPaywallTests`, `RewardedVisibilityTests`, `RewardedFitzyTests` |
| `RewardedCelebrateTests.swift` | `RewardedCelebrateCardTests` |
| `FitzyV2Tests.swift` | `FitzySSEParserTests`, `FitzyStateTests` |
| `OnboardingPaywallLayoutTests.swift` | `OnboardingPaywallRoutingTests`, `PaywallSavingsTests`, `OnboardingPaywallAnalyticsTests` |
| `OnboardingV3Tests.swift` | `OnboardingV3FeatureTests`, `OnboardingV3ResumeTests`, `OnboardingV3RulesTests` |
| `Engagement115Tests.swift` | `Engagement115DecodingTests`, `Engagement115HeaderTests`, `FoodScanMeterTests`, `FoodScanLimitFlowTests`, `Engagement115PaywallTests`, `FitzyWeeklyTests`, `Engagement115DeepLinkTests` |
| `PaywallExitSaveTests.swift` (pricing team) | `PaywallExitSaveConfigTests`, `PaywallOfferingMappingTests`, `PaywallExitSaveGateTests`, `PaywallExitSaveTests`, `TrialTeaserOfferingTests` |
| `Snapshots/PaywallExitSaveSnapshotTests.swift` (pricing team) | `PaywallExitSaveSnapshotTests` |
| One class per file | `PaywallFeatureTests`, `HomeFeedTests`, `PaywallV2CopyTests`, `DesignGuardsTests`, `OnboardingMealAnalysisAdapterTests`, `MealAnalysisQueueTests`, `FoodScanLimitRewardedTests`, `PaywallAutoThrottleTests`, `ClientHeadersTests`, `PaywallPlacementTests`, `PaywallPriceComparisonTests`, `ManageSubscriptionFeatureTests` |

New classes: `ConversionConfigTests`, `OffersClientTests`, `PurchaseOfferingResolutionTests` (seam S15: one product in two offerings), `TrialComebackPaywallTests`, `OfferDeepLinkTests`, `OnboardingMealResultTests`, `OnboardingPrefillTests`, `PaywallHeroTests`, `KeepProBannerTests`, `WebBilledManageTests`, `ConversionSnapshotTests` (phone, XXL type, Duo inner open, inner portrait, outer). `ConversionSnapshotTests` runs under `scripts/ci/run-tests.sh unit`; the script's `snapshot` mode runs only `KeyScreenSnapshotTests`. `TestStore` with `TestClock()`; every asserted action is awaited with `store.receive`. Updated: `ClientHeadersTests`, `PaywallPlacementTests`, `FoodScanLimitRewardedTests`, `RewardedCelebrateCardTests`, `ManageSubscriptionFeatureTests`; `DesignGuardsTests` stays green.

**Android** (from `FitCircle/`, `JAVA_HOME` = Android Studio JBR): `./gradlew :app:compileDebugKotlin :app:testDebugUnitTest --tests "<package>.*"`, `:app:verifyRoborazziDebug --tests "com.fitcircle.app.screenshots.*"`; record only new tests with `:app:recordRoborazziDebug --tests "<class>"`. New: `core/conversion/*Test`, `features/paywall/TrialComebackPaywallTest`, `core/services/NotificationDeepLinkTest` cases (the exact server string `fitcircle://offer/trial_comeback`), `features/onboarding/v3/OnboardingMealResultTest`, `features/onboarding/v3/OnboardingPrefillTest`, `features/rewards/KeepProBannerTest`, `features/paywall/WebBilledManageTest` plus the updated `ManageSubscriptionViewModelTest`, replay-block assertions through `ReplayBlockedKey`, `screenshots/ConversionScreenshotTest` (phone `RobolectricDeviceQualifiers.Pixel7`, the cover display `w344dp-h882dp-420dpi`, `fontScale = 2f`, `w1280dp-h800dp-land-xhdpi`, `w800dp-h1280dp-port-xhdpi`), `contract/OffersRequestContractTest`. Every optional request field uses `@EncodeDefault(NEVER)`.

**Admin Tools:** `npm run typecheck`, `npm run lint`, `npx vitest run tests/apps/whitelist.test.ts tests/modules/routes.test.ts tests/modules/home-feed-model.test.ts tests/modules/home-feed-platform-preview.test.ts tests/modules/wave0-admin.test.ts tests/modules/trials.test.ts`, plus new `tests/modules/conversion-offers.test.ts` and `conversion-readiness.test.ts`.

## 15. External setup for the owner

**None of this was performed by this design, and no build slice performs any of it.** Builders never touch a store, RevenueCat, Stripe, Vercel or the production database.

What has been asked for, and what is still open:

- **Play Billing, App Store pricing, Stripe and RevenueCat: the owner has asked for these to be updated** (request of 2026-12-24: make the required updates so they are compliant and accurate). The instruction exists; what each still needs is the owner's sign-in. They are carried out in the main session with the owner signed in, in the order E0 to E3, Stripe in test mode first, and each is confirmed on the Readiness view (12.4) before the next. They are production, real-money changes, so the owner sees each change before it is saved.
- **Vercel environment, Supabase migrations, turning switches on, and the store submission** were not part of that request. Each still needs the owner's go-ahead (decision D1).

The store identifiers are final (pricing addendum section 12.1). Nothing in code depends on a product id.

Status on 2026-12-24, as recorded in the pricing addendum section 12.2 (not verified here; production was not contacted):

| System | Status |
|---|---|
| Google Play | Recorded as done at the owner's instruction: base plans `annual-3999` (offer `annual-3999-trial7d`) and `annual-save` (offer `annual-save-trial3d`) are active in CA, IN, SG, US. Nobody can buy them until RevenueCat points at them. E0 confirms it |
| App Store Connect | Not done. Instructed; pending the owner's sign-in |
| RevenueCat | Not done. Instructed; pending the owner's sign-in |
| Stripe | Not done. Instructed; pending the owner's sign-in |
| Vercel env, remote config, Supabase migrations | Not done. Need a go-ahead |

Order: E0 Google Play check, E1 Stripe, E2 App Store Connect, E3 RevenueCat, E4 Supabase, E5 Vercel and config, E6 verify, E7 store submission, E8 switches. The per-flip conditions F0 to F6 of the pricing addendum section 11.2 stay in force; the steps below repeat them only where this spec depends on them.

**E0 Google Play** (confirm what is recorded as done; change only what differs)

1. Base plans `annual-3999` and `annual-save` exist on the existing annual subscription with the recorded prices (USD 39.99 and 29.99; CAD 53.99 and 39.99; INR 1,999 and 1,499; SGD 53.98 and 39.98), and `annual-save` is at least 5% below `annual-3999` in every country.
2. Each has exactly one free-trial offer (7 days and 3 days) whose eligibility is "never had any subscription", and neither offer carries the tag `rc-ignore-offer`.
3. Resubscribe is turned off for base plan `annual-save` (to my knowledge a per-base-plan setting; confirm it in the Console). Record `play_resubscribe_off_annual_save`. This is required before any Android deadline rule.
4. The subscription's benefits and description text make no claim that is not true for all three annual base plans (no "limited", "sale" or "one-time").

**E1 Stripe** (test mode first, then live)

1. On the existing annual Product create two new yearly Prices: the primary annual and a **separate** exit-save Price. Do not reuse the legacy $29.99 Price for exit-save, or reports cannot tell new buyers from legacy renewals. Keep the legacy Price for current subscribers.
2. Dashboard: set the public Terms of Service URL (record `stripe_terms_url`); check the statement descriptor (Stripe appends trial text after character 10; record `stripe_statement_descriptor`); confirm Adaptive Pricing is off.
3. Customer emails: turn on the trial-ending email and the upcoming-renewal email. Set the renewal email's lead time inside 15 to 45 days (30 if offered) and make sure it carries the billing-portal link. Record the number as `stripe_renewal_notice_days=<n>`. If Stripe offers no lead time in that window for yearly plans, say so: a notice from our own code (deferred X10) then becomes a condition for `web_funnel`.
4. Customer portal: the portal session uses the Dashboard's default configuration (`billing-service.ts` passes no `configuration`). Confirm that plan switching is off, or that the exit-save Price is not among the products a subscriber can switch to. Otherwise any subscriber could move to the exit-save price at any time, and the web deadline of 4.6 would not be true. Record `stripe_portal_no_save_switch`.
5. Promotion codes: list the active promotion codes. Funnel and offer sessions do not accept codes (5.6); `/upgrade` sessions still do, as today.
6. Attach the new Prices' product to the Pro entitlement in RevenueCat (E3).

**E2 App Store Connect**

1. In the existing subscription group, same level as the current annual: create the primary annual product with a 7-day free trial and the exit-save annual product with a 3-day free trial, with the final ids. Upfront yearly billing only.
2. Give the three annual products distinct, honest display names. Apple's Manage Subscriptions screen lists them side by side, so a person must be able to tell them apart; no "limited", "launch", "sale", "one-time" or "exit" in a name (pricing addendum F1 and F2).
3. Price each territory so exit-save is at least 5% below primary in the same currency (scale as on Play).
4. Do not promote the exit-save product on the product page. Add localizations and review screenshots; attach both products to version 1.2.2.
5. Before anyone presses Apply on the Admin Tools Free trial view: add `com.inov8rlabs.fitcircle.pro.annual_2999_save` and `com.inov8rlabs.fitcircle.pro.annual:annual-save` to `trial_sync_excluded_products` (possible once the backend with that key is deployed). Until then nobody presses Apply, or the exit-save trial becomes 7 days.

**E3 RevenueCat**

1. Import the two App Store products and the two Play base plans; attach all of them and the Stripe product to the Pro entitlement.
2. Offering `q5_annual_3999_7d`: exactly two packages, annual = the new primary annual on each store and monthly = the existing monthly (pricing addendum F1). No lifetime package and no metadata that states a price, percent or trial length; see decision D8.
3. Offering `q5_exit_save_2999`: exactly one annual package per store.
4. Leave the current offering and the legacy products unchanged: every shipped client sells from it.
5. Do not tag the Play trial offers `rc-ignore-offer`.

**E4 Supabase** (before the backend deploy, section 16)

1. Apply migration 153 alone, then 154 alone (never `db push --include-all`), record each in the migration history, refresh the schema snapshot and remove the three tables from `PENDING_RELATIONS`.
2. Auth redirect allow-list: add `https://fitcircle.ai/start/ready` (and the preview-domain form if previews are used), so the funnel's confirmation link is accepted. Only needed when email confirmation is on.

**E5 Vercel and config**

1. Point the annual price variable at the new primary Price and set the exit-save price variable in the same deploy as the code that reads live Prices; unset the launch coupon and the public launch-promo variables in that step; keep `STRIPE_TRIAL_DAYS` above 0. Leave `NEXT_PUBLIC_OPENAI_TRIAL_EVENT` unset until decision D7 names an event. Set `WORKOUTS_TRIAL_ENDED_PUSH_ENABLED=true` when the legacy trial-ended push should start. Confirm the deployment is READY.
2. Before the deploy, in Admin Tools: look for remote-config rules scoped to platform `web`. The web starts sending its platform on every call, so such rules begin to match. Record `web_rules_reviewed`.
3. After the deploy, in Admin Tools: read the live Pro lifecycle copy and remove any "unlimited" claim about scans that an override still carries (8.6). Record `lifecycle_copy_reviewed`.

**E6 Verify:** Admin Tools, Trials, Readiness: every check `pass`, manual ids recorded. Sandbox, per store: one purchase of each package of each new offering, and the RevenueCat webhook event carries the expected `presented_offering_id`. On iOS that includes the **monthly** package of `q5_annual_3999_7d`: the event must name that offering, not the current one (seam S15). One claimed comeback offer bought in sandbox ends `redeemed` although the app's sync call ran before the webhook. Web: one test-mode checkout per plan; the consent checkbox is required and `terms_consent_accepted` is true on the ledger row; the return page and the email show the real dates and amounts; the portal offers no switch to the exit-save Price.

**E7 Store submission (1.2.2)**

1. Before submitting, add remote-config user rules so the App Review and Play review accounts get the primary offering, the exit-save and `trial_comeback = on`, and issue each review account a test offer from Admin Tools (12.3). Otherwise the reviewer cannot reach the new products or the comeback screen.
2. Review notes: the forced-trial paywall for trial-eligible new users; the exit-save offer; the comeback offer for lapsed trialists, including how to open it (Home, the "Your plan is saved" card) and where Restore, Terms and Privacy appear on it; the Keep Pro banner; the plain-text manage and cancel wording for web-billed accounts.
3. Run `bash scripts/release-preflight.sh`; log the release with commit SHAs in the releases tracker; bump `app_update_policy` after approval.
4. Play: record the owner's decision on the no-close paywall first (decision D4).
5. When 1.2.2 is live in both stores, record `apps_122_live`.

**E8 Switches:** section 16.

## 16. Rollout and kill switches

| Step | Action | Effect |
|---|---|---|
| 1 | Apply migration 153 alone, then 154 alone (E4) | None for anyone. The tables and the two promo seed rows exist before any code refers to them |
| 2 | Review web-scoped rules (E5), then deploy the backend with code defaults | Shipped apps: the server copy corrections of 8.6, nothing else. Web `/upgrade`: new Checkout session parameters and the ledger (`web_billing_v2`), the two billing emails and the always-emailed Stripe reminder (`web_billing_emails`). The two new crons run and skip everyone, because no device declares `conversion@1` yet |
| 3 | Verify the deploy (one test-mode checkout, the Readiness view), then `trial_recap = all_clients` (decision D10) | Trialists on 1.1.0 and later get the recap card. The recap push still waits for 1.2.2 devices |
| 4 | Owner setup E0 to E3, E5, E6 | Readiness green |
| 5 | Ship 1.2.2 (E7) | 1.2.2 clients get: scan meter surfaces, trigger heroes, Fitzy tile, first-meal result, Keep Pro banner, recap push, onboarding prefill, truthful manage text for web-billed accounts |
| 6 | Pricing spec switches (its own checklist) | Primary and exit-save live |
| 7 | `trial_comeback = on`. Deadline rules only after their checks: `trial_comeback_deadline_copy = on` for android (`play_resubscribe_off_annual_save`) and for web (`stripe_portal_no_save_switch`), with `trial_comeback_lockout_days` at 30 or more | Comeback offers for lapsed trialists |
| 8 | `web_checkout_terms_consent = on`, after the Dashboard Terms URL and one test checkout | Stripe consent checkbox on every web checkout |
| 9 | `web_funnel = on`, only when Readiness shows no blocker for it: step 8 done, `terms_trial_section`, `counsel_consent_text`, `stripe_renewal_notice_days`, `stripe_statement_descriptor`, `apps_122_live`, `d11_funnel_free_path` | Landing pages lead to the quiz |

Step 1 comes before step 2 because of the promo seed rows (4.9). Step 8 comes before step 9 because the funnel must never sell without the consent checkbox; the server also refuses to show the paid step while the key is off (5.5).

Rollback is a remote-config change in Admin Tools (about 30 s to take effect), no deploy:

| Problem | Switch |
|---|---|
| Any app or web surface of this spec | `conversion_sprint_enabled = off`. It does not undo the web billing changes or the copy corrections, and an open offer whose deadline sentence was shown stays claimable until its date |
| Web checkout sessions failing after the deploy | `web_billing_v2 = off`: sessions are created as the pricing build creates them |
| Stripe rejects the consent checkbox | `web_checkout_terms_consent = off`. The funnel then shows only the free path |
| A billing email or the Stripe reminder is wrong | `web_billing_emails = off` |
| Comeback offers, soft stop (open windows honoured) | `trial_comeback = off` |
| Every discount, hard stop (also refuses dated offers; emergency only) | the pricing spec's `paywall_exit_save_enabled = off` |
| Offers reach people they should not | `trial_comeback_prior_price = current_ladder` |
| Comeback or recap pushes | `trial_comeback_push = off`, `trial_recap_push = off` |
| Recap card | `trial_recap = off` |
| Onboarding completion drops | `first_meal_result = off`; `onboarding_web_prefill = off` |
| Paywall layout issue | `paywall_fitzy_tile = off`, `paywall_trigger_heroes = off` |
| Keep Pro banner | `pass_keep_pro_hours = 0` |
| Web funnel | `web_funnel = off` |

Two things have no switch, and need a code revert: the server copy corrections (strings only) and the web's new request headers. If a web-scoped remote-config rule misbehaves once the header is sent, the rule is edited in Admin Tools.

Watch after each step: onboarding completion and step-6 exits, trial starts, trial-to-paid, `exitPriceShare`, offer funnel counts (redeemed against expired), push opt-outs and the push failure rate, checkout errors in Sentry, Stripe webhook response codes.

## 17. Deferred, and why

| # | Item | Why |
|---|---|---|
| X1 | Recap on the web dashboard, and a recap email | The web does not draw `promo@1`. A recap email is marketing mail: it needs a template, an unsubscribe category and the footer from `lib/email/compliance.ts`. Until then web-funnel trialists who never open the app get only the reminder. It should ship before the funnel is scaled |
| X2 | Server-side web conversions to Meta and GA4; purchase value on any ad event | Meta CAPI needs a device id and GA4 needs an app instance; no consented server path exists for Stripe sales. The OpenAI pixel call is built (5.9) |
| X3 | Skipping app onboarding steps the person answered on the web; carrying the activity answer | Skipping changes step numbers and resume points that shipped snapshots rely on; the web stores no activity level. 1.2.2 prefills instead (5.11) |
| X4 | A truly enforceable deadline on iOS (promotional offers or offer codes) | Needs a signing key, new App Store Connect offers and a new purchase path |
| X5 | Promotional push opt-in category, and with it a comeback push for people without a saved plan | Required before any push names an offer or reaches lapsed trialists who have nothing saved (Apple 4.5.4) |
| X6 | Server-enforced exit-save cooldown across devices | It changes the pricing spec's flow (its web cooldown lives in the browser); proposed to that team |
| X7 | Exempting the onboarding scan from the free allowance | Needs a marker column and allowance changes; owner decision D6 |
| X8 | A Fitzy comment on meals for subscribers (and then Fitzy's name on the first-meal note); a model-written note; demo video in the web Workouts gate dialog | The product has no Fitzy meal comment today; a model note needs a live evaluation first; media licensing on web |
| X9 | A no-discount comeback layout (saved-plan hero opening the normal plan list) | Only needed if the owner chooses `current_ladder` in decision D5, for the people that mode excludes |
| X10 | Annual renewal notices sent by our own code; sales tax on Stripe | Stripe's renewal email is used (E1). It becomes required if Stripe offers no lead time inside 15 to 45 days. Tax is a legal decision |
| X11 | In-app links to web checkout or web billing | Store link-out rules are still moving; owner decision. 8.7 uses plain text |
| X12 | A typed recap card with a richer layout; A/B tests | `promo@1` reaches every client with no client work; the user base is too small for tests |
| X13 | Moving the forced-trial paywall to right after the first-meal result | The hard arm's position is fixed at the end on both apps; moving it is a separate experiment |

## 18. Open decisions

None of these blocks the build. Each names the switch or check it holds back.

| # | Question | Default taken in this build |
|---|---|---|
| D1 | Play Billing, App Store pricing, Stripe and RevenueCat are owner-instructed and pending sign-in (section 15). Is there a go-ahead for what was not named: Vercel environment, Supabase migrations, turning switches on, the store submission? | Not performed; listed in section 15 and 16 |
| D2 | Should lapsed trialists without a saved plan get a comeback push? | No. The value is not in the enum; it arrives with the opt-in category (X5). They get the card and one auto-present |
| D3 | May iOS show the "available until" sentence although the cheaper product (and the legacy annual at the same price) stays reachable from Manage Subscriptions? And is a 90-day pause before the same price can return enough to call the date a deadline? | No sentence on iOS, and none for anyone with App Store history. 90 days for dated offers; counsel to confirm (D12) |
| D4 | Keep the no-close forced-trial paywall on Android, where Play lists a missing dismiss control beside a free tier as a violation example? | Unchanged |
| D5 | Who gets the comeback offer: every lapsed trialist (`any`), or only trials sold under the current price ladder (`current_ladder`)? With `current_ladder` nobody is eligible until a trial that started after the price flip has run out, and the owner's Day 8 and saved-plan offers reach almost nobody at launch | `any`. The saving shown is the live exit-save price against the live standing annual price, the same comparison the approved exit-save sheet shows the same person |
| D6 | Does the onboarding first-meal scan use one free scan? | Yes, and the meter shows it |
| D7 | Which OpenAI event name marks a web trial start? (The call is built and off until a name is set.) Is server-side sending to Meta or GA4 wanted later? | No name set, so nothing is sent |
| D8 | The pricing addendum (F1) gives the new primary offering exactly two packages, so lifetime leaves the 1.2.2 paywalls once the primary is flipped. Keep that? | Yes, as the addendum says |
| D9 | May the Keep Pro banner mention the free trial? | Yes, only when the store confirms it; the button is "Keep Pro" |
| D10 | Show the recap card to 1.1.0 to 1.2.1 clients as well? Until it is, nearly every trialist still gets only the renewal reminder | Code default `conversion_clients`; recommended `all_clients` at rollout step 3 |
| D11 | Does an account created by email on the web resolve to the same profile when the person signs in to the app, including with Apple or Google? | Must be verified before `web_funnel` is on (`d11_funnel_free_path`) |
| D12 | Counsel: reference-price risk if most annual buyers pay the exit-save price; the Terms section 11 trial terms; the consent and disclosure wording of 5.5 and 5.6; whether a 90-day pause supports "available until"; the renewal-notice timing; Quebec and tax; Play's 2027-01-27 discount disclosure | Metric and warning only; `counsel_consent_text` blocks `web_funnel` |
| D13 | Which countries see the paid step of the web funnel? | US |
| D14 | May the first-meal note carry Fitzy's name and avatar? | No, until Fitzy comments on meals for subscribers too (X8) |
| D15 | Web answers in the app: prefill every step's answers and skip none (built), or no carry-over? | Prefill, behind `onboarding_web_prefill` |

## 19. Seams with the pricing spec

This spec was drafted before the pricing addendum existed and was then checked against it (sections 0 to 12). On the second check, later on 2026-12-24, the pricing team's backend and web code was in the backend tree, uncommitted (`lib/paywall/exit-save.ts`, the config route, the billing service and checkout route, `lib/billing/`, `GET /api/billing/offer`, `useWebOffer`, `useExitSaveOffer`, `ExitSaveModal`), and so were its iOS and Android core changes. Its iOS exit-save sheet (`PaywallExitSaveSheet.swift`, with `PaywallExitSaveSnapshotTests`) and Android exit-save dialog (`PaywallExitSaveDialog.kt`) appeared in the trees later the same day, after these seams were written. Seams S1, S2, S7, S8 and S10 were read against landed code; S3 and S4 were written against the addendum only and are the first thing the app comeback slices re-check. Names below are the addendum's. **The first step of every seam slice is to read the landed code against the addendum, and to stop and report if a seam differs.** No pricing contract is changed.

| # | Their piece | What this layer does with it |
|---|---|---|
| S1 | `lib/paywall/exit-save.ts` `resolvePaywallPricing(opts)`, and the `decidePaywallPricing` call in the mobile config route | Forces `exitSave` to null while the person is in a comeback lockout (4.2). One new option, `ignoreComebackLockout`, skips that for the eligibility call of 4.1. The lockout reader is the leaf module `lib/conversion/comeback-state.ts`, which imports nothing from `lib/paywall`. `decidePaywallPricing` itself is not edited |
| S2 | `GET /api/mobile/paywall/config` | Adds `highlights` for `conversion@1` callers |
| S3 | iOS `Features/Paywall/Components/PaywallExitSaveSheet.swift`, Android `PaywallExitSaveDialog.kt` (a window wrapper plus a stateless content composable), web `components/billing/ExitSaveModal.tsx` | Reuses the card content inside the offer layout with an optional hero slot and an optional footnote. On iOS, if the sheet has no separable content view, extract one without changing its behaviour or its snapshots |
| S4 | `PaywallFeature.State` / `PaywallState` (`exitSavePlan`, `hasShownExitSaveThisSession`, `purchasingPlan`) | Offer mode sets `hasShownExitSaveThisSession` and purchases through their pipeline |
| S5 | Strict offering resolution (addendum 4.3: iOS the exact-id closure on `PurchasesClient`, Android the pure resolver) | Used with the offer's `offeringId` |
| S6 | `PriceComparison` and the comparison function (addendum section 5) | Used as is, kind `plan`, `minPercent` 5; no second formula |
| S7 | `POST /api/billing/checkout`, `BillingService` | Adds `returnTo`, `offerId`, session parameters, the ledger write and the narrowed 409, all behind `web_billing_v2`; keeps `expect`, `409 PRICE_CHANGED`, `403 OFFER_UNAVAILABLE`. With the key off the route is the pricing build's, unchanged |
| S8 | `GET /api/billing/offer`, `hooks/useWebOffer.ts`, `lib/billing/web-prices.ts` | Read only. No second price endpoint is created |
| S9 | `lib/remote-config/registry.ts`, tracking plan, generated analytics | Keys of 3.2; plan version 47 |
| S10 | Client-features header on all three clients | The apps add `conversion@1` beside `paywall_exit_save@1`. The web adds `conversion@1`, its platform and its time zone, and still does not send `paywall_exit_save@1` (addendum 2.1) |
| S11 | Trial Sync exclusion list `trial_sync_excluded_products` (addendum D16) | Depended on, not built here. The readiness view reads its status |
| S12 | `/upgrade` page, `PricingCards` | Headline map, the pass-holder rule of 8.2 and the web copy corrections of 8.6 |
| S13 | Placement classes of `PaywallContext` (addendum 4.4, exhaustive, no default branch) | The three new contexts are classified: `trial_comeback` NEVER, `pass_keep_pro` OTHER, `food_scan_last` GATE |
| S14 | Addendum 6.3 (no expiry wording on the exit offer) | One exception, in the comeback layout only: the sentence of 4.5, shown only to a person for whom every condition of 4.6 holds (default off, decision D3) |
| S15 | iOS `Core/Services/PurchasesClient.swift`, the `purchase` closure, which looks the plan up by product id in `offerings.current` first | Add an optional closure beside `purchase`, in the pattern of the existing `exactOffering`: `var purchaseInOffering: (@Sendable (PlanOption.ID, String) async throws -> PurchaseOutcome)? = nil`. The live value resolves the package inside the named offering first and falls back to today's lookup when the offering or the product is not found there. `PaywallFeature` calls it, when it is set, with the identifier of the offering the plan was loaded from (`PaywallOfferings.offeringId` for the plan list, the exit-save offering id for the exit plan), and calls `purchase` otherwise. The signature of `purchase` does not change, so every existing stub and the pricing team's tests compile and pass untouched. Without it, the monthly product (in the current offering and in `q5_annual_3999_7d`) is recorded under the legacy offering. Test: one product in two offerings. If the pricing team refuses the seam, `trial_comeback_prior_price` must stay `any` on iOS |
| S16 | Web `hooks/useExitSaveOffer.ts` and `lib/billing/exit-save-cooldown.ts` (a browser-local cooldown) | Read only. The comeback modal on `/upgrade` is opened by the offer, not by that cooldown, and marks the cooldown as shown so the exit-save modal does not follow it in the same visit |

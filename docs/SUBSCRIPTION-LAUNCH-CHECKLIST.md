# FitCircle Pro — Manual Launch Checklist

Everything code-side is built, tested, and **dark**. This file lists every manual step to take FitCircle Pro from "in the codebase" to "live", in order. Companion docs: `SUBSCRIPTION-PLAN.md` (full plan + test program), `SUBSCRIPTION-MODEL-CALCULATOR.html` / `SUBSCRIPTION-MODEL.xlsx` (revenue model).

## The three switches (know these first)

| Switch | What it controls | Where |
|---|---|---|
| **1. Feature flag `subscriptions`** (OFF today) | Whole subscription *surface* on iOS/Android/Web: paywalls, upgrade CTAs, web checkout. Off = app looks pre-subscription. | `feature_flags` table row — SQL below, no deploy/release |
| **2. RevenueCat API keys** (absent today) | Whether the mobile SDKs talk to RevenueCat at all. Absent = billing code inert. | iOS `Config.revenueCatAPIKey` / Android `REVENUECAT_API_KEY` build property |
| **3. Migration 083** (formerly 077/082; NOT applied today) | Free-tier *quotas* (5 AI parses, 5 Fitzy msgs, 14-day history, 2 circles, ads gating). Until applied, behavior is byte-identical to today. | `supabase/pending/083_enable_pro_gates.sql` |

Launch order is always **1 → (verify) → 3**. Turning on the flag before 083 means people can buy Pro while free users lose nothing — a safe soft-launch. 083 is the moment free limits begin.

### How to turn the feature ON

Run against Supabase (SQL editor, service role). Takes effect within ~5 minutes (client entitlement cache), no deploy, no app release:

```sql
-- Stage 1: just you / test accounts (get profile ids from the profiles table)
UPDATE feature_flags SET is_enabled = true,
  allowed_user_ids = ARRAY['<your-profile-uuid>']::uuid[]
WHERE name = 'subscriptions';

-- Stage 2: percentage rollout
UPDATE feature_flags SET is_enabled = true, rollout_percentage = 10 WHERE name = 'subscriptions';

-- Stage 3: everyone
UPDATE feature_flags SET is_enabled = true, rollout_percentage = 100 WHERE name = 'subscriptions';

-- KILL SWITCH (any time)
UPDATE feature_flags SET is_enabled = false WHERE name = 'subscriptions';
```

---

## Phase A — Database (do now, zero user impact)

- [ ] Apply `supabase/migrations/075_subscription_infrastructure.sql` (subscription_events, fitzy_message_log, profile columns, dark gates)
- [ ] Apply `supabase/migrations/076_subscriptions_feature_flag.sql` (the flag row, `is_enabled=false`)
- [ ] Verify migration 066 is applied in prod (`payments` client writes revoked) — it predates this work but is a security prerequisite
- [ ] Do **NOT** apply 083 yet

## Phase B — Stripe (web billing)

- [ ] Create Products/Prices: Pro Monthly $9.99/mo, Pro Annual $29.99/yr, Pro Lifetime $179.99 one-time (App Store prices as of 2026-09-23; Stripe must match)
- [ ] Create the launch coupon (e.g. **$20 off, duration "once"** → first year $39.99) — optional until you run the promo
- [ ] Enable the Customer Portal (cancel + payment-method update)
- [ ] Add webhook endpoint `https://<your-domain>/api/webhooks/stripe`, subscribe to `checkout.session.completed` and `invoice.payment_failed`; copy the signing secret
- [ ] Set Vercel env vars: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_PRO_ANNUAL`, `STRIPE_PRICE_PRO_LIFETIME`, optionally `STRIPE_COUPON_LAUNCH`, `NEXT_PUBLIC_LIFETIME_OFFER=true` when the lifetime window opens, and `STRIPE_PRICE_PRO_ANNUAL_SAVE` for the web exit-save offer (unset = the web exit offer is off)
- [ ] Web pages take every price from the live Stripe Price objects these variables name (`GET /api/billing/offer`); no price is typed into the web code or into an env var. A Price must be active, per-unit, and bill every 1 month (monthly) or every 1 year (annual and annual-save); the lifetime Price is one-time. All of them must share one currency, and it must be one whose amounts print exactly (USD, CAD, EUR, GBP and most others; not ISK or UGX, and not a currency the server formats with a different minor unit than Stripe writes, such as HUF or IDR on the current runtime). A Price that does not fit is treated as unavailable: the page shows no figure and no checkout button for it
- [ ] **Before deploying a build that reads live Prices** (the tiered-pricing build and every later one): the pricing page and `POST /api/billing/checkout` now need a successful Stripe Price read, and no flag switches that off. Confirm in the Stripe Dashboard that the production `STRIPE_SECRET_KEY` may read Prices (a restricted key needs the Prices read permission), and that the Prices named by `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_PRO_ANNUAL` and, when the lifetime window is open, `STRIPE_PRICE_PRO_LIFETIME` are each active, per-unit and bill every 1 month / every 1 year (lifetime: one-time), in one currency, **at the amounts the web charges today** (the page now prints whatever amount the Price holds, so a variable that points at a different Price changes the figure people see the moment the build is live). If the key cannot read them, every web visitor sees "Pricing is unavailable right now", the landing page states no Pro price, and checkout answers 500. Nothing in code can check this ahead of the deploy: the previous build never read a Price, so a key or a Price that does not fit only shows once this build is live
- [ ] **Right after that deploy:** sign in on the web with a free test account and open `/upgrade`. The plans must show with figures and a checkout button (`GET /api/billing/offer` answers a non-null `plans`), at the same amounts as before the deploy. Then open the landing page signed out: the Pro block must show the annual and the monthly price. **If `/upgrade` says "Pricing is unavailable right now" (or the landing page shows no Pro price), roll back to the previous deployment at once** and fix the key or the Prices before deploying again: until then nobody can start a web checkout. `scripts/smoke/prod-smoke.mjs` does not cover this route (it signs in as the apps do, and this route needs a web session), so this is a manual step
- [ ] **Before that deploy as well:** confirm in the Stripe Dashboard that Adaptive Pricing is off and that no Price has extra currencies (`currency_options`). The page prints "Prices in USD." and exact amounts due, and the Checkout Session does not pin the currency, so with Adaptive Pricing on Stripe could present a converted amount that the page did not show
- [ ] **Changing a price:** a Stripe Price amount cannot be edited. Create a new Price on the same Product and repoint the env var; the page and Checkout pick the new amount up within five minutes (per-instance cache). A browser tab that still shows the old figure gets "Prices were updated. Reload this page to continue." on its next checkout attempt

## Phase C — App Store Connect (iOS)

- [ ] Sign the **Paid Applications Agreement** (Agreements, Tax, Banking) — blocks everything else; do first
- [ ] Subscription group "FitCircle Pro" with:
  - `com.inov8rlabs.fitcircle.pro.monthly` — $9.99/mo, **no introductory offer at launch** (decided 2026-09-14; a free-trial promo can be added later and the paywall picks it up from StoreKit)
  - `com.inov8rlabs.fitcircle.pro.annual` — $29.99/yr, **no introductory offer at launch** (same rank level as monthly)
  - For the launch promo: add a pay-up-front intro offer at $39.99 first year on the annual (replaces the free-trial intro while active — decide which intro you run at launch; you cannot stack both)
- [ ] Non-consumable `com.inov8rlabs.fitcircle.pro.lifetime` — $179.99
- [ ] Localized names/descriptions + a paywall screenshot per product (review requirement)
- [ ] App Store Server Notifications **V2** URL (Production + Sandbox) → the RevenueCat-provided URL (RC dashboard → your iOS app → Apple Server Notifications)
- [ ] Generate an In-App Purchase API key and upload to RevenueCat
- [ ] Privacy nutrition label: add "Purchases" data type
- [ ] Sandbox tester account created; review notes mention where the paywall lives (Settings → FitCircle Pro)

## Phase D — Google Play Console (Android)

Pre-existing blockers that also gate this:
- [ ] **Release signing**: create the keystore, fill `keystore.properties` (see `keystore.properties.example`) — unsigned builds can't reach any Play track
- [ ] **Real AdMob app id** replacing the sample id in `AndroidManifest.xml` + real ad unit ids in `AdConfiguration.kt`
- [ ] Play Console app record + **merchant account** (required for paid products)

Then:
- [ ] Subscription `pro` with base plans `pro-monthly` ($9.99, P1M) and `pro-annual` ($59.99, P1Y)
- [ ] (Later, optional) Offer on `pro-annual`: `pro-annual-free-trial` — 7-day free phase, eligibility "never had this subscription". Not at launch.
- [ ] For the launch promo: a time-boxed offer with a discounted first-year phase ($39.99)
- [ ] One-time in-app product `pro_lifetime` ($149.99)
- [ ] **Real-time developer notifications (RTDN)**: create the Pub/Sub topic Google Cloud side, paste into Play Console → Monetization setup, connect in RevenueCat (without RTDN, refunds/grace/hold lag by hours)
- [ ] License testers added (Settings → License testing) for accelerated-renewal test purchases
- [ ] Data safety form: declare purchase history collection

## Phase E — RevenueCat (the hub)

- [ ] Create project "FitCircle" with three apps: iOS (`com.inov8rlabs.apps.fitcircle` — the Inov8r Labs Inc bundle id since 2026-09-12; NOT the old `com.inov8rlabs.FitCircle`), Android (`com.fitcircle.app`), Stripe
- [ ] Upload credentials: App Store Connect IAP key, Play service-account JSON (Pub/Sub + Android Publisher roles), connect the Stripe account
- [ ] Entitlement **`pro`** attached to ALL products (both subs + lifetime on every store)
- [ ] Offerings: `default` (monthly/annual/lifetime packages, annual first) and `launch` (the discounted packages). Optional `metadata` keys `paywall_headline` / `paywall_promo` for remote copy. **Switching the current offering `default`↔`launch` starts/ends a promo with no app release.**
- [ ] Webhook → `https://<your-domain>/api/webhooks/revenuecat` with a custom **Authorization header** value you generate (long random string)
- [ ] Set Vercel env vars: `REVENUECAT_WEBHOOK_AUTH_TOKEN` (that header value), `REVENUECAT_SECRET_API_KEY` (API **v2** secret key, `sk_…`), `REVENUECAT_PROJECT_ID` (`proj…`)
- [ ] Copy the **public** SDK keys into the apps:
  - iOS: `appl_...` → Xcode Cloud workflow environment variable `REVENUECAT_API_KEY` (ci_pre_xcodebuild.sh writes it into Info.plist `RevenueCatAPIKey`; Config.swift reads that, then the env var, then its fallback)
  - Android: `goog_...` → `revenueCatApiKey=` in the gitignored `local.properties` (see `local.properties.example`), or `-PrevenueCatApiKey=` / `REVENUECAT_API_KEY` env in CI

## Phase F — Verification before any public rollout

- [ ] Backend: `stripe listen --forward-to localhost:3000/api/webhooks/stripe`, complete test checkouts (monthly, annual, annual-with-coupon, lifetime; set `STRIPE_TRIAL_DAYS` only when running a trial promo) → confirm profile flips premium and `payments` rows appear once
- [ ] RC dashboard "send test event" → 200; replay the same event → `already_processed`
- [ ] Enable the flag **for your account only** (Stage 1 SQL above)
- [ ] iOS sandbox: purchase both plans, renewal (accelerated), cancel, restore on reinstall, lifetime hides sub UI, ads disappear instantly on purchase
- [ ] Android internal track + license tester: same matrix + grace period (declined card), account hold, resubscribe
- [ ] **Cross-platform acceptance** (the core promise): subscribe on one platform → all three show Pro within webhook latency; cancel → access to period end everywhere; refund → immediate downgrade everywhere
- [ ] TestFlight / internal-track builds pass App Review pre-flight: Restore button visible, terms/privacy links resolve, auto-renew disclosure present

## Phase G — Launch sequence

1. [ ] Flag → staged rollout (10% → 50% → 100%) while watching: purchases, renewals, webhook error logs, reconcile-cron corrected count (should stay ~0)
2. [ ] When conversion loop is proven end-to-end: apply **migration 083** (free-tier quotas begin; ads gate on entitlement; watch the guardrail metrics — K-factor ≥ 0.4, D1/D7/D30 ≥ 40/20/10, week-1 circle-join ≥ 35%; if they drop, loosen free limits before touching the paywall)
3. [ ] Launch promo: switch RC current offering to `launch`, set `STRIPE_COUPON_LAUNCH`, enable the Play/App Store intro offers; time-box and reverse the same way. While the coupon is set the web shows no struck-through price: the annual card says a launch discount is applied at checkout (only for people whose checkout carries no free trial), and the web exit-save offer and the monthly comparison are off
4. [ ] Lifetime window: `NEXT_PUBLIC_LIFETIME_OFFER=true` (web) + include the lifetime package in the current RC offering; retire after the window
5. [ ] Post-launch: RevenueCat Experiments on price/trial/copy; weekly review vs the calculator's Base scenario (`SUBSCRIPTION-MODEL-CALCULATOR.html`); recalibrate monthly

## Quick reference — all new env vars (Vercel)

```
STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET / NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
STRIPE_PRICE_PRO_MONTHLY / STRIPE_PRICE_PRO_ANNUAL / STRIPE_PRICE_PRO_LIFETIME
STRIPE_PRICE_PRO_ANNUAL_SAVE            (optional, web exit-save offer; unset = the web exit offer is off)
STRIPE_COUPON_LAUNCH                    (optional, promo window only)
STRIPE_TRIAL_DAYS                       (on/off: any value > 0 = web free trial on; unset = no trial. Length = remote config trial_days)
NEXT_PUBLIC_LIFETIME_OFFER=true         (optional, lifetime window)
REVENUECAT_WEBHOOK_AUTH_TOKEN           (must match RC webhook config header)
REVENUECAT_SECRET_API_KEY               (RC REST v2 secret key — reconcile cron, transfers, sync fallback)
REVENUECAT_PROJECT_ID                   (RC project id, proj… — required with the v2 key)
REVENUECAT_ENTITLEMENT                  (optional, default "fitcircle_pro" — RC entitlement lookup key)
```

## Complimentary Pro (friends / testers / support)

Grant Pro from the backend without a purchase. Audit rows live in
`complimentary_grants` (migration 084); the profile is pinned to
`premium` / `promotional` while a grant is active, and webhooks, the reconcile
cron and the sync fallback never downgrade below an active grant. A real store
purchase always takes precedence; when it lapses the grant takes over again.

Env: `ADMIN_API_SECRET` (Vercel production). Endpoint: `/api/admin/subscriptions/grants`.

```bash
export ADMIN_API_SECRET=...   # from Vercel → Settings → Environment Variables
B=https://www.fitcircle.ai/api/admin/subscriptions/grants
H=(-H "Authorization: Bearer $ADMIN_API_SECRET" -H "Content-Type: application/json")

curl -s -X POST $B "${H[@]}" -d '{"email":"friend@example.com","note":"beta tester"}'       # until revoked
curl -s -X POST $B "${H[@]}" -d '{"email":"friend@example.com","days":90,"note":"90 days"}'  # time-boxed
curl -s $B "${H[@]}"                                                                          # list active grants
curl -s -X DELETE $B "${H[@]}" -d '{"email":"friend@example.com"}'                           # revoke → back to free
```

The user sees Pro on the next app launch (entitlements are refetched on
foreground); no purchase, RevenueCat or App Store involvement.

### Force a resync ("I paid but the app shows free")

```bash
curl -s -X POST https://www.fitcircle.ai/api/admin/subscriptions/sync "${H[@]}" -d '{"email":"user@example.com"}'
```
Pulls the user's RevenueCat state (v2) into the profile and returns the resulting tier.
The apps pick it up on next foreground; iOS also self-heals on launch when RevenueCat
says Pro but the server says free (`EntitlementsReconciler.reconcileIfDrifted`).


# Rewarded Pro — video ads that unlock Pro, Fitzy and shields

Status: build spec, 2026-12-05. Branch `feat/rewarded-pro` in FitCircleBE, FitCircle-iOS, Fitcircle-Android.
Decision (owner): ship to 100% of users, no A/B arms. Every knob is remote config so we iterate without app releases.

## 0. Summary

| Surface | Who | What the user sees | Reward |
|---|---|---|---|
| Onboarding paywall | free, never subscribed, not in trial | Primary: **Start 7-day free trial**. Secondary: **Watch a video — Pro free for 24 hours**. "Later" only when `skipAllowed`. | `pro_pass` |
| Home feed card `rewarded_offer@1` | free users (not Pro, not trial, no active pass) | "Watch a short video → Pro for today" (first 7 days) or a smaller reward after | `pro_pass` while `daysSinceSignup < rewarded_pro_pass_window_days` (or for every free user when `rewarded_feed_offer = pro_pass`), else `fitzy_messages` (or `streak_shield`) |
| Fitzy limit (UPGRADE_REQUIRED) | free users | "Watch a video → 10 more messages today" next to "Start free trial" | `fitzy_messages` |
| Pro pass active | pass holders | Countdown chip ("Pro · 5h left") + "Keep Pro" button; push ~3 h before it ends | — |
| Circle round winners | winner(s) of a finished round | "You won 7 days of Pro" in the wrap-up | `winner_pro_days` (no ad) |

Hard rules:
- A video is **always the user's choice** (AdMob rewarded opt-in policy). Never auto-play a rewarded ad.
- **No ad → never trapped.** If the ad fails to load or show (offline, no fill, SDK error) on the onboarding paywall, the client shows "Continue" and lets the user through. On other surfaces the video button hides/disables.
- Pro passes never touch a user with a store/web subscription or an active trial (they already have Pro). A pass does not consume store trial eligibility.
- The reward is for watching, never for installing anything (App Review 3.2.2).

## 1. Remote config keys (add to `lib/remote-config/registry.ts`; values change without deploy)

| key | type | default | min–max | meaning |
|---|---|---|---|---|
| `rewarded_ads_enabled` | int | 1 | 0–1 | master switch; 0 = no offers anywhere, paywall shows "Later" |
| `rewarded_pro_pass_hours` | int | 24 | 1–168 | length of a pass |
| `rewarded_pro_pass_window_days` | int | 7 | 0–60 | pro passes offered while days since signup < this |
| `rewarded_feed_offer` | enum | `auto` | `auto` / `pro_pass` | `pro_pass` = the window above applies only on paywalls (`onboarding_paywall`, `paywall`): the feed card, Keep Pro chip, `GET /rewards` offers and the pass-ending push offer the pass to every free user (daily cap still applies). Added 2026-12-10. |
| `ads_keywords` | string_list | fitness, workout, gym, sports, running, healthy eating, nutrition, mobile games | ≤ 12 | sent as AdRequest keywords on every ad request (rewarded + native) by clients that read `adTargeting`. Hints only. |
| `ads_content_urls` | string_list | `https://www.fitcircle.ai/` | ≤ 4 https | first = AdRequest content URL, rest = neighboring content URLs. Hints only. |
| `rewarded_pro_pass_max_per_day` | int | 1 | 0–5 | pass claims per local day |
| `rewarded_fitzy_messages` | int | 10 | 1–100 | messages per Fitzy unlock |
| `rewarded_fitzy_max_per_day` | int | 2 | 0–10 | Fitzy unlocks per local day |
| `rewarded_shield_max_per_week` | int | 1 | 0–7 | shield rewards per 7 days (0 = never offer) |
| `rewarded_require_ssv` | int | 0 | 0–1 | 1 = grant only after AdMob server-side verification; 0 = trust the client completion too (SSV still recorded when it arrives) |
| `onboarding_paywall_skip_allowed` | int | 0 | 0–1 | 0 = hard paywall (trial or video) for clients that declare `rewarded@1`; 1 = also show "Later" |
| `winner_pro_days` | int | 7 | 0–31 | Pro days granted to each round winner (0 = off) |

Old clients (no `rewarded@1` capability) are unaffected: they never get the card, the paywall still shows "Later", Fitzy errors keep their old shape (new fields are additive).

## 2. Capability

Clients send `X-Client-Features: …,rewarded@1` (append to the existing header) and declare `rewarded_offer@1` in the home-feed `cards=` list. The server only sends rewarded fields/cards to clients declaring `rewarded@1`.

## 3. Endpoints (authenticated, `/api/mobile`, `Cache-Control: no-store`, standard `{success,data,error,meta}` envelope)

### 3.1 `GET /api/mobile/rewards`
```json
{ "enabled": true,
  "adUnit": "rewarded",
  "proPass": { "active": true, "expiresAt": "2026-12-06T21:00:00Z" },          // or {"active": false}
  "offers": [
    { "offer": "pro_pass", "available": true, "reward": { "type": "pro_pass", "hours": 24 },
      "title": "Pro free for 24 hours", "cta": "Watch a video", "remainingToday": 1 },
    { "offer": "fitzy_messages", "available": false, "reward": { "type": "fitzy_messages", "count": 10 },
      "title": "10 more Fitzy messages", "cta": "Watch a video", "remainingToday": 0, "reason": "daily_cap" }
  ],
  "paywall": { "skipAllowed": false },
  "adTargeting": { "keywords": ["fitness", "gym"], "contentUrl": "https://www.fitcircle.ai/", "neighboringContentUrls": [] } }
```
Offers are computed per user from §1 + their state. `available:false` reasons: `daily_cap`, `weekly_cap`, `window_closed`, `has_pro`, `disabled`.

### 3.2 `POST /api/mobile/rewards/claims` `{ "offer": "pro_pass", "placement": "onboarding_paywall"|"feed_card"|"fitzy_limit"|"paywall" }`
Known placements (`KNOWN_PLACEMENTS`, `lib/rewards/types.ts`; tracking-plan enum `rewarded_placement`): `onboarding_paywall`, `feed_card`, `fitzy_limit`, `paywall`, `pro_pass_chip`, `workout_plan` (the `workout_plan_ai` paywall), `food_scan_limit`, and from Workouts 1.2.0 (WORKOUTS_SPEC §10.7) `workout_start` (the Start-a-workout / training paywall), `workout_plan_save` (the Save-your-plan paywall), `workouts_teaser` (Home feed Workouts teaser, intro), `workouts_trial_ended` (the plan_saved teaser's "Free Pro day" and the one-time trial-ended sheet); a 403 paywall's placement always equals its trigger. Any other short snake_case token is stored as sent (analytics then omits `placement`). Only `onboarding_paywall` and `paywall` are `PAYWALL_PLACEMENTS` (the signup-window rule under `rewarded_feed_offer = pro_pass`); the Workouts placements follow the feed-offer rule. The teaser shows "Free Pro day" only when `RewardedProService.passAvailable(user, ctx, 'workouts_trial_ended')` is true.
Creates a pending claim **before** the ad is shown (checks eligibility + caps; 409 `REWARD_UNAVAILABLE` with `details.reason` if not). Returns
`{ "claimId": "uuid", "ssv": { "userId": "<profile uuid>", "customData": "<claimId>" }, "expiresAt": "+30 min" }`.
Client sets AdMob `ServerSideVerificationOptions(userIdentifier = ssv.userId, customRewardString = ssv.customData)` on the loaded ad before presenting.

### 3.3 `POST /api/mobile/rewards/claims/{id}/complete` `{ "adRewarded": true, "adNetwork": "admob", "adUnitId": "…" }`
Called from the SDK's reward callback (user earned the reward). If `rewarded_require_ssv = 0`, or SSV for this claim already arrived, the server grants now. Otherwise it returns `status: "pending_verification"` and the client polls `GET /api/mobile/rewards/claims/{id}` (every 1.5 s, up to 15 s) until `granted`/`rejected`.
Response (`GET` and `complete`): `{ "claimId", "status": "pending"|"pending_verification"|"granted"|"rejected"|"expired", "reward": {…}, "proPass": {…}, "fitzy": { "bonusToday": 10 } }`.
Idempotent: completing a granted claim returns the same granted result. A claim expires 30 min after creation.

### 3.4 `GET /api/ads/admob-ssv` (public; AdMob calls it)
Verifies Google's ECDSA signature (keys from `https://www.gstatic.com/admob/reward/verifier-keys.json`, cached 24 h; the signed message is the query string up to `&signature=`). Matches `custom_data` → claim and `user_id` → claim owner; records `transaction_id` (unique) and marks the claim verified; grants if not yet granted. Always answers 200 for a valid signature (even unknown/duplicate claim, logged), 400 for invalid signature. Needs the SSV callback URL set on each rewarded ad unit in the AdMob console (ops step, not code).

### 3.5 Grants
- `pro_pass`: Pro until `max(now, current pass expiry) + hours`. Implemented like a complimentary grant with expiry: `profiles.subscription_tier='premium'`, `subscription_status='active'`, `subscription_platform='promotional'`, `subscription_product_id='rewarded_pass'`, `subscription_expires_at=<expiry>`, `subscription_will_renew=false` — only when the user has no store/web subscription and no trial. Expiry must downgrade correctly through the existing promotional-expiry path (verify the cron/RC webhook logic treats `rewarded_pass` like an expired complimentary grant and that entitlements report free after expiry even before a cron runs). Entitlements gain `proPass: { active, expiresAt }` and `subscription.source = "rewarded_pass"`.
- `fitzy_messages`: adds to today's (user local day) Fitzy allowance: effective free limit = `free_fitzy_messages_per_day` + sum of today's granted fitzy rewards. `UsageService.assertFitzyQuota` and entitlements `limits.fitzyMessagesPerDay`/remaining must include it.
- `streak_shield`: +1 shield through the existing shield service, respecting `streak_shield_max_balance`.
- Winner Pro (`winner_pro_days`): when a circle round is finalized, each winner gets the same promotional grant for N days (extends an active pass/grant; skipped for paying users — they get the badge only). Wrap-up payload gains `winnerReward: { type: "pro_days", days: 7, granted: true }` for the viewer if they won.

### 3.6 Fitzy UPGRADE_REQUIRED (additive)
For `rewarded@1` clients, `error.details.rewarded = { "offer": "fitzy_messages", "count": 10, "available": true, "cta": "Watch a video for 10 more messages" }` (stream: inside the `event: error` data). Absent when unavailable.

### 3.7 Paywall config (additive)
Wherever the paywall content/config is served to clients (e.g. `/api/mobile/paywall`), add for `rewarded@1` clients:
`rewardedOption: { "offer": "pro_pass", "hours": 24, "available": true, "cta": "Watch a video — Pro free for 24 hours" }` and `skipAllowed` (from `onboarding_paywall_skip_allowed`; always true when `rewarded_ads_enabled=0` or the option is unavailable).

## 4. Home feed card `rewarded_offer@1`
Server inserts it (only for declaring clients, free users, `rewarded_ads_enabled=1`, an offer available) **right after `header`/`campaign`, before `hydration`**. `props`:
```json
{ "offer": "pro_pass", "title": "Get Pro free for today",
  "body": "Watch one short video to unlock unlimited AI meal scans, weekly plans from Fitzy and no ads for 24 hours.",
  "cta": "Unlock Pro free", "reward": { "type": "pro_pass", "hours": 24 },
  "style": "celebrate", "eyebrow": "FREE PRO DAY",
  "perks": ["Unlimited AI meal scans", "Weekly plans from Fitzy", "No ads"],
  "note": "One short video · no purchase needed" }
```
`style`, `eyebrow`, `perks`, `note` (2026-12-10) are optional and additive: only the `pro_pass` card carries them. A client that knows `style: "celebrate"` draws the celebratory Pro pass card (eyebrow, title, perk rows, filled CTA, note); any other client (and the Fitzy / shield cards) draws `title` / `body` / `cta` as before. Perks are real Pro features only.
`dismissible: true` (dismiss = hidden until the next local day, client-side). Client hides the card if no rewarded ad is loaded. Not shown while a pass is active (the countdown chip replaces it).

## 5. Data — migration `140_reward_claims.sql` (written, NOT applied until owner OK)
`reward_claims`: `id uuid pk`, `user_id uuid not null → profiles`, `offer text check in (pro_pass,fitzy_messages,streak_shield,winner_pro)`, `placement text`, `status text` (pending|pending_verification|granted|rejected|expired), `reward jsonb`, `local_day date` (user tz day of creation), `ad_network text`, `ad_unit_id text`, `ssv_transaction_id text unique`, `ssv_verified_at timestamptz`, `client_completed_at timestamptz`, `granted_at timestamptz`, `expires_at timestamptz`, `created_at timestamptz default now()`. Indexes `(user_id, local_day)`, `(user_id, offer, created_at)`. RLS on, no policies, anon/authenticated revoked (service role only). No functions/triggers. Refresh the DB-contract schema snapshot.

## 6. Clients (iOS + Android)
1. **Rewarded ad plumbing**: use the existing `RewardedAdManager`; preload on app start for free users and after each show; set SSV options from the claim; flow = create claim → show ad → on reward call complete → poll until granted → refresh entitlements (Pro unlocks immediately) → success toast ("Pro unlocked for 24 hours"). Handle: ad not loaded (button shows loading, then hides / "Continue"), user closes early (no reward, claim expires), network failure on complete (retry with backoff; the claim id is persisted so a relaunch can finish it).
2. **Onboarding paywall**: secondary button from `rewardedOption`; hide "Later" when `skipAllowed=false`; if the ad cannot load within ~5 s or fails → show "Continue" (never trap). Same option on the regular paywall sheet (placement `paywall`), with "Later"/close kept there.
3. **Feed card** `rewarded_offer@1` (declare it in `cards=`): native card, design-language tokens, no emoji icons.
4. **Fitzy**: on UPGRADE_REQUIRED with `details.rewarded.available`, show "Watch a video for 10 more messages" alongside "Start free trial"; after grant, resend the user's blocked message automatically.
5. **Pro pass chip**: when `proPass.active`, a small "Pro · Xh left" chip on Home (tap → paywall placement `pro_pass_chip`). Ads (banner/native) stay off while the pass is active (it is Pro).
6. **Wrap-up**: show `winnerReward` ("You won 7 days of Pro").
7. **Analytics** (add to the tracking plan + codegen): `Rewarded Offer Viewed`, `Rewarded Ad Started`, `Rewarded Ad Completed`, `Rewarded Reward Granted`, `Rewarded Ad Failed` (props: `offer`, `placement`, `reason`), `Pro Pass Expired`. Fix ad revenue so `Ad Paid`/revenue reaches Amplitude on both platforms (today ad impressions arrive but revenue sums to $0).
8. Send `rewarded@1` in `X-Client-Features`.

## 7. Push
"Your Pro pass ends in 3 hours — keep Fitzy plans and unlimited food AI" at expiry − 3 h (only if the pass was ≥ 6 h; respects quiet hours and the daily cap; category `pro_lifecycle`).

## 8. Implementation notes (backend, 2026-12-05)

Wire shapes above are unchanged. Everything below is additive detail or a clarification.

**Code.** `lib/rewards/` (types, eligibility (pure), pro-state (pure), config, store, ssv, http) + `lib/services/rewarded-pro-service.ts`. Routes: `app/api/mobile/rewards/route.ts`, `…/rewards/claims/route.ts`, `…/claims/[id]/route.ts`, `…/claims/[id]/complete/route.ts`, `app/api/ads/admob-ssv/route.ts`. No stored procedures/triggers.

**Migration.** `supabase/migrations/140_reward_claims.sql` (not applied). Adds one column beyond §5: `dedupe_key text unique` (idempotency for server grants: `winner:<circle>:<round>:<user>`), plus a partial index for granted Pro time. `expires_at` is null for winner rows. Until it is applied: offers report `available:false, reason:"disabled"`, `GET /rewards` `enabled:false`, claims → 409 `REWARD_UNAVAILABLE {reason:"disabled"}`, SSV → 503; home feed / entitlements / Fitzy / wrap-ups are unaffected. `reward_claims` is in `PENDING_RELATIONS` of the DB contract test until the snapshot is refreshed.

**Offers (§3.1).**
- `streak_shield` is listed in `offers` only when `rewarded_shield_max_per_week > 0`. A full shield bank is reported as `reason:"weekly_cap"` (no new reason value). `remainingToday` for shields = remaining this rolling week.
- `pro_pass` stays available while a pass is running (the "Keep Pro" extension: new end = current end + hours), subject to the daily cap and the signup window. Any other Pro (store, trial, complimentary/referral grant) → `has_pro`. `fitzy_messages` / `streak_shield` → `has_pro` for any Pro including a pass.
- `fitzy_messages` is `disabled` while free Fitzy is not metered (`fitzy_unlimited` gate dark).
- Caps count claims that are `granted` or `pending_verification` on the user's local day (`x-client-timezone`, else `profiles.timezone`, else America/New_York). Caps are re-checked at grant time (a raced claim is `rejected` with `reward.reason`).

**Claims (§3.2–3.3).**
- A new claim expires the user's earlier *uncompleted* `pending` claim for the same offer (user closed the ad early and retries); abandoned claims never consume a cap.
- `complete` body is optional; `adRewarded:false` → `rejected` (`reward.reason:"not_rewarded"`).
- `reward` in the claim view carries `expiresAt` for a granted pass and `reason` for a rejected claim. Another user's claim id → 404 `NOT_FOUND`.
- Open claims past 30 min with no SSV become `expired` when read/completed.

**SSV (§3.4).** Signature checked over the raw query (`request.url`, not re-encoded). Keys cached 24 h; an unknown `key_id` refetches at most once a minute. A verified callback grants the claim even if the client never calls `complete`; a callback whose `transaction_id` is already on another claim is ignored (200 `duplicate_transaction`). Status codes: 200 for every verified callback (body `{ok, outcome}`), 400 bad/missing signature or unknown key, 503 when Google's keys or the table are unavailable (AdMob retries).

**Pro time (§3.5).** A pass pins the profile with `subscription_product_id='rewarded_pass'`; winner days with `'winner_pro'` (entitlements `subscription.source = "complimentary"` for winner days, `proPass.active=false` → no countdown chip). `ComplimentaryGrantService.pinBest` picks the longer of the active complimentary/referral grant and running rewarded time, and every downgrade path (`holdIfGranted`: RevenueCat webhooks, reconcile cron, post-purchase sync, the hourly promo sweep) uses it, so a running pass is never dropped. Ended rewarded time is free immediately everywhere (`effectiveTier`: entitlements, Usage gates, `isFeatureAllowed`, shields, home feed); `GET /entitlements` also settles the profile (re-pin or downgrade) and records server `Pro Pass Expired`. The hourly `/api/cron/referrals` sweep still downgrades as before and never sends the generic "free Pro ended" push for passes (no grant row → no lifecycle state).
- Entitlements always include `proPass` (`{active:false}` when none).
- Fitzy: daily mode — once the base limit is used, effective limit = base + messages unlocked today (local day), counted against free messages since local midnight; weekly mode (1.1.5 `free_fitzy_messages_per_week`) — unlocks granted this local week extend the weekly allowance. `limits.fitzyMessagesPerDay` and `allowances.fitzy` include the bonus.
- Shield rewards go through `StreakShieldService.creditPurchased(…, 'rewarded_ad')` (bank max respected; tracking-plan `shield_grant_reason` gained `rewarded_ad`).
- Winners = rank 1 with a positive result (ties all win). Granted at `CircleWrapupService.finalize`, stored in the snapshot as `winner_rewards`; `winnerReward` appears in the wrap-up payload only for the winning viewer (`granted:false` for subscribers / lifetime Pro).

**Surfaces.**
- `rewarded@1` is matched as an exact token in `X-Client-Features`. Paywall config: for `rewarded@1` clients `rewardedOption` is always present (with `available:false` + `reason` when unavailable) and `skipAllowed` follows §3.7; signed-out requests get `available:false, skipAllowed:true`. Old clients get exactly `{defaultPlan, badgePlan, trialTimeline}`.
- Fitzy `details.rewarded` is added on `/fitzy/chat` and inside the stream `error` frame's `details` (stream frames for `rewarded@1` clients may now carry `details` on daily refusals; old clients' frames are unchanged).
- Feed card: sent to clients that declare `rewarded_offer@1` in `cards=` (catalog kind utility, slotted right after `campaign`, before `hydration`; rules can hide it). The shield bank is only read when neither a pass nor a Fitzy unlock is available.

**Push (§7).** Type `pro_pass_ending` (screen `dashboard`), sent from the hourly `/api/cron/pro-lifecycle` for passes ending in (30 min, 3 h] whose last claim was ≥ 6 h; title states the real hours left. Daily cap + quiet hours + the Journey toggle apply (there is no separate `pro_lifecycle` toggle; quiet hours → retried next hour while in the window). One push per pass end (dedupeKey `pro_pass_ending:<user>:<end>`). Kill switch: `rewarded_ads_enabled=0`.

**Analytics.** Tracking plan v37: the six §6.7 events (+ enums `rewarded_offer`, `rewarded_placement`; `Rewarded Ad Failed.reason` enum). Server also sends `Rewarded Reward Granted` (insert_id per claim) and `Pro Pass Expired` (insert_id per pass end).

**Go-live (ops).** 1) Apply 140 alone and insert its history row; refresh the DB contract snapshot; drop `reward_claims` from `PENDING_RELATIONS`. 2) AdMob console → each rewarded ad unit (iOS + Android) → Server-side verification → callback URL `https://www.fitcircle.ai/api/ads/admob-ssv` (the apps' API host). 3) No env vars. Remote config defaults are live on deploy (`rewarded_ads_enabled=1`); set it to 0 in Admin Tools to hold the feature dark until the apps ship.

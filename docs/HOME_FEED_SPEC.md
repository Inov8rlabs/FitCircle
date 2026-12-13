# Server-driven Home Feed — v1 contract

Status: build spec (2026-10-22). Owners: backend (`feat/home-feed` in FitCircleBE), iOS (`feat/108-feed`), Android (`feat/home-feed`).
Ships with iOS/Android 1.0.8. Shipped apps (iOS ≤ 1.0.7, Android ≤ 1.0.7) never call this endpoint and must be unaffected.

## 1. Principle

The server decides **which cards appear, in what order, and in which variant**. The apps keep rendering each card from their own code and data sources (exactly as today). The server never sends UI markup. This keeps the blast radius small: a bad rule can reorder or hide cards, never crash an app or show something it can't draw.

## 2. Endpoint

`GET /api/mobile/home-feed` (authenticated, same auth as other `/api/mobile/*` routes, `Cache-Control: no-store`).

Request headers:
- `X-Feed-Schema: 1` (required; the response schema version the client understands)
- `X-App-Platform: ios|android`, `X-App-Version: 1.0.8`, `X-App-Build: <int>` (already sent by apps where available)
- `x-client-timezone: <IANA>` (already sent)

Query:
- `cards` — comma-separated list of card types **and versions** the client can render, e.g. `cards=header@1,campaign@1,hydration@1,referral@1,pro_upsell@1,streak_warning@1,daily_goals@1,progress@1,vitals@1,body_comp@1,past_date_log@1,native_ad@1,charts@1,fitzy_focus@1,health_sync_banner@1,offline_banner@1`.
  Android 1.0.8 additionally declares `missing_days@1` (iOS 1.0.8 does not).
  The server only returns cards in this list (type match + `version <= client version`). Unknown → never returned.
  Exception (1.2.0+): a card type in `FEATURE_DECLARED_CARDS` (today only `workouts_teaser`) may instead be declared in the `X-Client-Features` header (e.g. `X-Client-Features: workouts@1,workouts_teaser@1`); the server merges it into the `cards` support set (`withFeatureDeclaredCards`, `lib/home-feed/candidates.ts`).

Response `200`:
```json
{
  "schema": 1,
  "decision_id": "f3d1…uuid",
  "generated_at": "2026-10-22T21:30:00Z",
  "ttl_seconds": 900,
  "layout_key": "default-v1",          // which rule set / experiment arm produced it
  "experiment": { "key": "water_first", "arm": "treatment" },   // or null
  "cards": [
    { "id": "header",       "type": "header",       "version": 1 },
    { "id": "campaign:hold-the-line", "type": "campaign", "version": 1, "props": { "slug": "hold-the-line" } },
    { "id": "hydration",    "type": "hydration",    "version": 1 },
    { "id": "referral",     "type": "referral",     "version": 1, "variant": "compact" },
    { "id": "progress",     "type": "progress",     "version": 1 }
  ]
}
```
Card fields: `id` (stable per instance, used for dismiss/analytics), `type`, `version`, optional `variant` (string the client may ignore → default look), optional `props` (small JSON, type-specific, optional for every type; clients ignore unknown keys), optional `dismissible` (bool, default per card), optional `section` (`"top"` | `"main"`, default `"main"`, `"top"` renders in the collapsing header stack).

Errors: `401` as usual. Any `5xx`/timeout/decode failure → client uses its cached layout if fresh (≤ 24 h), else its built-in default. Never block the home screen on this call: render the cached/default layout immediately and apply the server layout when it arrives (no re-order flicker after first paint within a session: apply on next appearance or if the first response arrives < 400 ms).

Versioning: `schema` changes only for breaking response changes; servers keep serving every schema still used by a supported app version (`schema=1` until all apps ≥ the version that introduced 2). Adding a new card type or a new optional field is NOT breaking (clients declare support via `cards`).

## 3. Card catalog v1

Each card keeps its existing self-gating on the client (e.g. campaign card hides when no campaign; referral card hides when the program is off/dismissed). The server's job is ordering + eligibility hints; if the server lists a card the client finds nothing to show for, it renders nothing (collapses).

| type | today on iOS | today on Android | notes |
|---|---|---|---|
| `offline_banner` | OfflineBannerView | offline banner | always client-forced to top when offline (server can't know) |
| `header` | headerSection | header | always first (guardrail) |
| `health_sync_banner` | healthSyncBannerSection | HC banner | |
| `campaign` | CampaignHomeCard | CampaignHomeCard | `props.slug` optional (default: featured campaign) |
| `hydration` | HydrationCard | HydrationCard | |
| `referral` | ReferralHomeCard | ReferralHomeCard | |
| `pro_upsell` | ProUpsellCard | Pro card | |
| `streak_warning` | streakWarningSection | streak shield banner | |
| `missing_days` | — (not declared by iOS 1.0.8) | missing-days prompt ("you have unlogged days") | added 2026-10-22; Android only for now |
| `daily_goals` | widgetsSection | daily goals | |
| `progress` | simplifiedProgressSection | steps/weight cards | |
| `vitals` | vitalsSection (BMI) | vitals | |
| `body_comp` | bodyCompSection | body comp | |
| `past_date_log` | Log Data for Past Date | missing days / past log | |
| `fitzy_focus` | (dashboard focus) | FitzyHomeFocusCard | |
| `native_ad` | FitCircleNativeAdView | native ad | client still enforces ads eligibility |
| `charts` | chartsSection | charts | |
| `profile_completion` | — (1.2.0+) | — (1.2.0+) | added 2026-11-02, docs/PROFILE_COMPLETION_CARD_SPEC.md: only for clients that declare `profile_completion@1`; `props` = completion status; placed right after `vitals`; never in the first 3 (guardrail G10); dismiss = 7-day snooze |
| `rewarded_offer` | — (rewarded build) | — (rewarded build) | added 2026-12-05, docs/REWARDED_PRO_SPEC.md §4: only for clients that declare `rewarded_offer@1`; free users with an available rewarded offer (Pro / a running pass / caps / `rewarded_ads_enabled=0` → no card); `props` = {offer, title, body, cta, reward}; `dismissible: true` (hidden until the next local day, client-side); placed right after `header`/`campaign`, before `hydration`; utility kind (not counted by the promo guardrails) |
| `workout_today` | — (1.2.0+) | — (1.2.0+) | added 2026-12-07, docs/WORKOUTS_SPEC.md §3.12.8: only for clients that declare `workout_today@1`; Today's workout / live session / "Get a training plan" door; placed right after `header`/`campaign`, before `hydration`; utility kind. From the 1.2.0 Pro gate it is not built from a locked Today (non-Pro members get `workouts_teaser` instead), except a live session |
| `workouts_teaser` | — (1.2.0+) | — (1.2.0+) | added 2026-12-11, docs/WORKOUTS_SPEC.md §10.5: only for clients that declare `workouts_teaser@1` (in `cards` or `X-Client-Features`); members without Workouts access (`workouts_access.state` free / trial_ended / pass_ended / lapsed) while the `workouts_training` gate is live; card `variant` = `intro` \| `plan_saved`; `props` = {variant, eyebrow, title, body, cta_label, cta_action, paywall_trigger, secondary_label, secondary_action, media, trial_eligible, trial_days, access_state, plan_name, next_day_name, week_number}; `dismissible: true` (server cooldown: remote config `workouts_teaser_cooldown_days`, default 7, via `home_feed_events` dismiss); placed right after `progress`; utility kind (not counted by the promo guardrails); one upsell at a time (see Supersedes in §8): while it is in the feed `pro_upsell` is suppressed (trace reason `superseded_by_workouts_teaser`, a rule `show` restores it) and promo@1 clients lose `promo:pro_value` and `promo:fitzy_recommendations`; a Pro lifecycle promo card outranks it (teaser suppressed, reason `superseded_by_lifecycle`); `rewarded_offer` is never superseded; kill switch remote config `workouts_teaser_enabled`; demo media from remote config `workouts_teaser_media_slugs` (null without `EXERCISE_MEDIA_BASE_URL`) |

## 4. Default layout (also the clients' built-in fallback)

`offline_banner, header, health_sync_banner, campaign, hydration, referral, pro_upsell, streak_warning, missing_days, daily_goals, fitzy_focus, progress, vitals, body_comp, past_date_log, native_ad, charts`

With the guardrail below, when a campaign card is present the referral card moves after `progress` (the 1.0.7 behaviour), and hydration always sits directly above the referral card.

## 5. Server architecture

`apps/web/app/lib/home-feed/`:
- `catalog.ts` — card types, versions, default order, per-card static metadata (promo vs utility, dismissible default).
- `context.ts` — builds a `FeedContext` for the user cheaply (single round of parallel queries, all optional/fail-soft): has circle, circle size, active/featured campaign + phase, referral program state, pro/entitlement, streak at risk (no check-in today & local hour ≥ 18), local hour/weekday, platform/version, days since signup, water logged today, ads eligible.
- `candidates.ts` — eligibility: which catalog cards apply (filtered by client `cards`).
- `rankers/` — `Ranker` interface `rank(candidates, ctx) → ScoredCard[]`. `RulesRanker` (v1) evaluates rules from the DB; `DefaultRanker` = static default order. Future `ModelRanker` (ML) plugs in here; a `BlendRanker` can combine. Rankers are pure and unit-tested.
- `rules.ts` — rule schema (JSON): `{ id, enabled, priority, platforms?, minAppVersion?, maxAppVersion?, audience?: { percent?, bucketSalt?, pro?, hasCircle?, campaignPhase?, daysSinceSignupLt? ... }, actions: [ {op:"move", card, before|after|toTop|toBottom}, {op:"hide", card}, {op:"show", card}, {op:"variant", card, variant}, {op:"boost", card, by} ] }`. Deterministic bucketing by `hash(user_id + salt) % 100`.
- `guardrails.ts` — applied after ranking, always: `header` first; `offline_banner` handled by client; never two promo cards (`campaign`, `referral`, `pro_upsell`) adjacent; max 2 promos in the first 6 cards; `hydration` immediately above `referral` when both present; `native_ad` never in the first 3; (G10, 2026-11-02) `profile_completion` never in the first 3.
- `compose.ts` — orchestrates context → candidates → ranker → guardrails → response; generates `decision_id`; records the decision (async, fail-soft).
- Kill switches: env `HOME_FEED_ENABLED` (default on) and per-platform `HOME_FEED_PLATFORMS=ios,android`, plus a rule `minAppVersion`. When disabled the endpoint returns the default layout (still 200), so clients behave identically.

Storage (migration `106_home_feed.sql`, plain tables, **no stored procedures/triggers**):
- `home_feed_rules` (id uuid pk, key text unique, enabled bool, priority int, definition jsonb, created_at, updated_at, updated_by).
- `home_feed_decisions` (id uuid pk = decision_id, user_id, layout_key, experiment_key, experiment_arm, cards jsonb, platform, app_version, created_at) — retention 90 days (cleanup cron or note).
- `home_feed_events` (id bigserial, decision_id uuid, user_id, card_id, card_type, position int, event text check in ('impression','tap','dismiss','cta'), created_at).
- RLS: service-role only for rules/decisions; events inserted via API only.

Events API: `POST /api/mobile/home-feed/events` body `{ decision_id, events: [{card_id, card_type, position, event, at}] }` (batched, ≤ 50, fire-and-forget, 204). Clients ALSO send the same to Amplitude as `Home Feed Card Viewed/Tapped/Dismissed` with `decision_id`, `layout_key`, `position` (add to `analytics/tracking-plan.json` + codegen).

Admin: rules CRUD on the existing admin portal (admin.fitcircle.ai) behind admin auth: list/enable/disable/edit JSON with validation + a "preview layout for user X" endpoint `GET /api/admin/home-feed/preview?userId=…`.

## 6. Client architecture (both platforms)

- `HomeFeedLayout` model (schema 1) + `HomeFeedRepository`: fetch with the header/query above; cache last good response (per user) with `generated_at`/ttl; expose `layout` stream; fallback to built-in default (section 4).
- Dashboard renders `layout.cards` in order by mapping `type` → existing card view; unknown types skipped; duplicates ignored; `variant` passed when the card supports it.
- `offline_banner` forced first when offline; `header` forced first.
- Impression = card ≥ 50% visible for ≥ 1 s, once per decision per card; tap/dismiss/CTA from the card's own handlers. Batch to the events API (flush on background / every 20 s) and Amplitude.
- Feature flag: remote kill switch honoured via the server (disabled → default layout); a local DEBUG override to force default.
- Tests: decode (including unknown types/fields), fallback paths, ordering, impression de-dup, `cards` param contents.

## 7. Compatibility guarantees (checklist)

- New endpoint only; no existing route changes. Shipped apps unaffected.
- Contract tests on the server with fixtures of the exact iOS and Android 1.0.8 requests (headers + `cards` query) and response snapshot tests.
- Clients treat everything except `schema`, `cards[].id`, `cards[].type` as optional.
- Server never returns a card type the client didn't list.

## 8. Backend implementation notes (2026-10-22, `feat/home-feed`)

Clarifications made while building the server. All are backward compatible with §1–7; mobile teams should mirror the marked (★) ones.

- ★ **200 body is the bare schema-1 object above**, not the `{ success, data }` envelope (Android accepts both; iOS expects the bare object). Errors (`400`/`401`/`5xx`) use the standard envelope `{ success:false, data, error:{ code, message } }`.
- ★ **Validation errors (400)**: missing `X-Feed-Schema` → `FEED_SCHEMA_REQUIRED`; any value other than `1` → `UNSUPPORTED_FEED_SCHEMA` with `data.supported = [1]`; missing/empty/unparseable `cards` → `CARDS_REQUIRED`. Treat any 400 like a 5xx (cached/default layout) and log it — it is a client bug.
- ★ **Headers**: the server reads `X-App-Platform`, falling back to `X-Platform` (what Android's AuthInterceptor already sends). **iOS must add `X-App-Platform: ios`, `X-App-Version`, `X-App-Build` on this request** (iOS doesn't send them today); without them, rules gated on platform/version never apply (the user gets the default layout).
- `cards` parsing is lenient: whitespace trimmed, `type` without `@n` = version 1, malformed tokens ignored, duplicates keep the highest version, max 64 entries.
- ★ **Position of chrome cards**: `offline_banner` is index 0 and `header` index 1 when both are listed (guardrail G1 = "header first after the offline banner"). Guardrail positions (first 3 / first 6) are counted *without* `offline_banner`.
- ★ **Effective default layouts** (what the server returns with no rules, i.e. §4 after the guardrails; the clients' built-in fallback should be identical):
  - no campaign: `offline_banner, header, health_sync_banner, hydration, referral, streak_warning, pro_upsell, missing_days, daily_goals, fitzy_focus, progress, vitals, body_comp, past_date_log, native_ad, charts`
  - campaign present: `offline_banner, header, health_sync_banner, campaign, streak_warning, pro_upsell, missing_days, daily_goals, fitzy_focus, progress, hydration, referral, vitals, body_comp, past_date_log, native_ad, charts`
  (`pro_upsell` steps below `streak_warning` because promos may not be adjacent; with a campaign, hydration follows the referral card below `progress`. `missing_days` only appears for clients that declare it — Android; iOS gets the same lists without it.)
- Server eligibility hints only drop a card when the server *knows*: `campaign` when no campaign is visible, `referral` when the program is off, `pro_upsell` for Pro users / subscriptions off, `native_ad` for Pro users. Unknown (lookup failed/timed out) → the card stays and the client self-gates.
- Supersedes — one upsell at a time (owner 2026-12-11). Priority: **Pro lifecycle promo card** (`promo:pro_expiring` / `pro_expired` / `trial_expiring`; time-sensitive, personal) > **`workouts_teaser`** > `promo:fitzy_recommendations` / `promo:pro_value` / `pro_upsell`. `rewarded_offer` (the user's own unlock) is never superseded, and the teaser stays kind `utility` (the promo caps never drop it).
  - Lifecycle card selected (promo@1 clients, `HomeFeedService.selectPromosFor`): `pro_value` + `fitzy_recommendations` dropped (promo trace outcome `superseded_by_pro_lifecycle`), `pro_upsell` replaced (as before), and `workouts_teaser` suppressed with reason `superseded_by_lifecycle` (`LIFECYCLE_SUPERSEDED_CARD_TYPES`, passed to `composeFeed` as `supersededTypes`).
  - Otherwise, teaser in the feed: `pro_value` + `fitzy_recommendations` dropped (outcome `superseded_by_workouts_teaser`, `TEASER_SUPERSEDED_PROMO_KEYS`; applied before the Fitzy-vs-pro_value exclusion so the trace names the real winner) and `pro_upsell` suppressed with reason `superseded_by_workouts_teaser` (`CARD_SUPERSEDES` in `candidates.ts`; for every client that declares the teaser, promo@1 or not).
  - A suppressed catalog card (teaser, `pro_upsell`) is restorable by a rule `show`; it is decided before rules, so a rule hiding the winner does not bring the loser back by itself. Dropped promo cards are not restorable by rules (as with the lifecycle card before). A winner that is itself out supersedes nothing. No context (kill switch) → nothing superseded.
  - Reason precedence per card: eligibility hint > `replaced` > `superseded_by_lifecycle` > `superseded_by_workouts_teaser`. The admin preview trace carries `suppressedReasons` (card id → reason).
- `section` and `dismissible` are not sent in v1 (clients use their per-card defaults); `variant` only when a rule sets one; `props` only for `campaign` (`{ slug }`, id `campaign:<slug>`).
- Events: `at` is optional (stored as `occurred_at` when within the last 7 days); unknown extra fields are ignored; `event` ∈ `impression | tap | dismiss | cta` (clients send `impression`, `tap`, `dismiss` today; `cta` stays allowed for later). 1–50 events per call, else 400.
- ★ **`position`** (events API and Amplitude) = the card's 0-based index in the **resolved order before client-side collapse**: the order the client decided to render (server/cached/default layout, after the client's own forcing of `offline_banner`/`header` and dropping of unknown types/duplicates), counting cards that later collapse because they had nothing to show. It is *not* the visual index among visible cards.
- Amplitude (tracking plan v12): `Home Feed Card Viewed / Tapped / Dismissed`. Required: `card_type`, `card_id`, `position`, `layout_key`, `layout_source` (enum `home_feed_layout_source` = `server | cache | default` — where the rendered layout came from). Optional: `decision_id` (absent for the built-in default), `variant`, `experiment_key`, `experiment_arm`. Send `Tapped` for both `tap` and `cta`.

## 9. Operating the feed

### Kill switches (Vercel env, no deploy of the apps needed)

| Env var | Default | Effect |
|---|---|---|
| `HOME_FEED_ENABLED` | on | `0`/`false`/`off`/`no` → every request gets the static default layout (200, `layout_key: "default-v1"`, no context queries, no rules, no decision recorded). |
| `HOME_FEED_PLATFORMS` | unset (all) | e.g. `ios` → only iOS gets the server-driven layout; others (and requests with no platform header) get the static default. |
| `HOME_FEED_RULES_ENABLED` | on | `false` → context-aware default ranking, but every DB rule is ignored (use when a bad rule ships). |

| `HOME_FEED_PUBLISH_ENABLED` | on | `false` → the editor's publish / revert routes answer `503 PUBLISH_DISABLED` (previews still work). Freeze switch for incidents and read-only local runs. |

Per rule: set `"enabled": false` (PATCH below), or gate with `minAppVersion` / `maxAppVersion` / `platforms`. Rules are cached per server instance: fresh for 30 s, then refreshed in the background (a request may get the previous rules once while the refresh runs). An admin write clears the cache on the instance that handled it.

### Rule format

A rule is a `home_feed_rules` row: `key` (unique), `enabled`, `priority`, and `definition` (everything else). The admin API takes the flat form:

```json
{
  "key": "streak_rescue_evening",
  "enabled": false,
  "priority": 50,
  "description": "Evening, not checked in: streak warning right under the header.",
  "platforms": ["ios", "android"],
  "minAppVersion": "1.0.8",
  "audience": { "streakAtRisk": true },
  "actions": [{ "op": "move", "card": "streak_warning", "after": "header" }]
}
```

- `actions`: `{op:"move", card, before|after|toTop|toBottom}` (exactly one target), `{op:"hide", card}`, `{op:"show", card, version?}` (restores a hidden/hint-suppressed card; with `version` it can introduce a card type the server catalog doesn't know yet — still only returned to clients that list it), `{op:"variant", card, variant}`, `{op:"boost", card, by}` (score points; 10 = one slot; negative sinks).
- `audience` (all optional, AND-ed; an unknown context value never matches): `percent` + `bucketSalt` (rollout: `bucket < percent`), `pro`, `hasCircle`, `campaignPresent`, `campaignPhase` (string or list: `teaser | live | ended`), `referralProgramEnabled`, `checkedInToday`, `streakAtRisk`, `waterLoggedToday`, `daysSinceSignupLt`, `daysSinceSignupGte`, `localHourGte`, `localHourLt`, `weekdays` (0 = Sunday), `userIds` (≤ 500; for QA).
- `experiment`: `{ key, salt?, arms: [{ name, percent, actions, layoutKey? }] }` — arms fill buckets in order (sum ≤ 100; users past the last arm aren't enrolled). The response reports `experiment: {key, arm}` and `layout_key: default-v1+<key>.<arm>`. A rule has either `actions` or `experiment`, not both.
- `layoutKey` (optional) replaces the rule key in `layout_key` (`default-v1+<rule>`).
- Bucketing: `sha256("<salt>:<user_id>")` first 4 bytes mod 100; salt defaults to the experiment key (experiments) or rule key (`percent`). Changing a salt reshuffles users.

**Evaluation order**: matching rules apply in ascending `priority` (then key) — a higher priority applies later and wins conflicts. Hide/show/variant/boost are applied first, cards are sorted by score, then `move`s apply in rule order. A `move` whose `before`/`after` anchor is a catalog card absent from this feed (the client doesn't declare it — iOS has no `missing_days` — or a hint/rule removed it) still lands where that anchor would have been: the ranker keeps a placeholder for every absent catalog card through the sort and the moves, then drops it. So one rule gives every platform the same relative order (2026-11-05 fix: `campaign after missing_days` was a no-op on iOS only). An anchor that isn't a catalog card at all (e.g. a `promo:<key>` not in the feed) is still a no-op. Only one experiment per response: the highest-priority enrolled one; lower experiment rules are skipped for that user. Guardrails (§5) always run last and silently correct a rule that breaks them — notably **G4 keeps hydration directly above referral**, so to move hydration you must move referral with it (or hide referral).

### Example: `water_first` 50/50 (seeded DISABLED by migration 106)

```json
{
  "key": "water_first",
  "enabled": false,
  "priority": 100,
  "description": "50/50: hydration card directly under the header vs default order.",
  "platforms": ["ios", "android"],
  "minAppVersion": "1.0.8",
  "experiment": {
    "key": "water_first",
    "arms": [
      { "name": "treatment", "percent": 50, "actions": [
        { "op": "move", "card": "hydration", "after": "header" },
        { "op": "move", "card": "referral", "after": "hydration" }
      ] },
      { "name": "control", "percent": 50, "actions": [] }
    ]
  }
}
```

More examples:

```json
{ "key": "new_user_goals_first", "enabled": true, "priority": 10,
  "audience": { "daysSinceSignupLt": 7 },
  "actions": [{ "op": "move", "card": "daily_goals", "after": "header" }] }
```

```json
{ "key": "referral_compact_10pct", "enabled": true, "priority": 20,
  "audience": { "percent": 10 },
  "actions": [{ "op": "variant", "card": "referral", "variant": "compact" }] }
```

```json
{ "key": "hide_charts_android_108", "enabled": true, "priority": 0,
  "platforms": ["android"], "maxAppVersion": "1.0.8",
  "actions": [{ "op": "hide", "card": "charts" }] }
```

### Admin API (admin auth: `profiles.is_admin` session/token, or `Authorization: Bearer $ADMIN_API_SECRET`)

```bash
# List (includes valid:false + issues for rows that no longer validate)
curl -H "Authorization: Bearer $ADMIN_API_SECRET" https://www.fitcircle.ai/api/admin/home-feed/rules

# Create (new rules default to enabled:false). 400 with issues on invalid JSON, 409 on duplicate key.
curl -X POST -H "Authorization: Bearer $ADMIN_API_SECRET" -H 'Content-Type: application/json' \
  -d @rule.json https://www.fitcircle.ai/api/admin/home-feed/rules

# Enable / disable / re-prioritise / replace the definition (by key or id)
curl -X PATCH -H "Authorization: Bearer $ADMIN_API_SECRET" -H 'Content-Type: application/json' \
  -d '{"key":"water_first","enabled":true}' https://www.fitcircle.ai/api/admin/home-feed/rules

# Preview what a user would get right now (read-only; no decision recorded)
curl -H "Authorization: Bearer $ADMIN_API_SECRET" \
  "https://www.fitcircle.ai/api/admin/home-feed/preview?userId=<uuid>&platform=ios&version=1.0.8&includeDisabled=true"
```

Preview query: `userId` (required), `cards` (default: the full v1 catalog), `platform`, `version`, `build`, `timezone`, `includeDisabled=true` (evaluate disabled rules too — test a rule before enabling it). Response: `{ feed, killSwitch, context, trace: { ranker, appliedRules, suppressed, guardrailAdjustments, droppedUnsupported }, rulesEvaluated }`.

### Editor (Admin Tools → FitCircle → Home feed)

`https://admintools.inov8rlabs.com/apps/fitcircle/home-feed` is the owner-facing way to change the feed. It edits the same `home_feed_rules` rows, but every change goes through **draft → preview → confirm → publish → audit**:

- **Draft**: the editor loads the published ruleset and its `version`, and keeps unpublished edits in the browser (per admin). *Simple mode* reorders/hides cards for one audience in a single managed rule (`admin_layout_<audience>`) made of `move`/`hide` actions; *Rules mode* edits any rule with form controls (or validated JSON).
- **Preview**: `POST /api/admin/home-feed/preview` resolves the feed twice from one context — `before` with the published rules, `after` with the draft — through the production path (context loaders, RulesRanker, guardrails, kill switches, promo engine), and returns the ranker's pre-guardrail order (`trace.ranked`) so the editor can say *why* a card didn't land where it was dragged (e.g. G4).
- **Publish**: `POST /api/admin/home-feed/publish` applies the whole changeset atomically, only if the ruleset still has the draft's `baseVersion`, and writes a `home_feed_rule_changes` row (actor = `X-Admin-Actor`). **Revert** re-publishes a change's `rules_before` as a new change.
- **History**: `GET /api/admin/home-feed/changes`; Admin Tools' `/audit` page shows these next to ad changes.

Endpoints (admin auth as above; Admin Tools calls them server-to-server with `Authorization: Bearer $ADMIN_API_SECRET` + `X-Admin-Actor: <google email>`; publish/revert with the secret **require** `X-Admin-Actor` → else `400 missing_actor`):

| Route | Body / query | Response `data` |
|---|---|---|
| `GET /rules` | — | `{ rules: AdminRule[], version, lastChange, killSwitch: { feedEnabled, feedEnabledIos, feedEnabledAndroid, rulesEnabled, publishEnabled }, catalog: { defaultOrder, extraCards, cards[{type,version,kind,dismissible}] }, propagation }` (additive to the old `{ rules }`) |
| `POST /preview` | `{ userId? \| actorAsUser? \| persona?: "typical", platform, version, build?, timezone?, cards?, actions?, promoLayouts?, workoutsTeaser?: { variant: "intro" \| "plan_saved" }, draft?: { rules: FlatRule[] } \| { changes: RuleChange[] } \| { revertOf: changeId } }` | `{ subject, request, killSwitch, context, before, after, draft: { baseVersion, afterVersion, valid, issues[{key,path,message}], changes, revertOf, rules[{key,enabledBefore,enabledAfter,appliedBefore,appliedAfter}] }, render: { user, campaign } }`; `before`/`after` = `{ feed, trace (incl. ranked), order }` |
| `POST /publish` | `{ baseVersion, changes: RuleChange[], summary, note?, descriptions?, snapshotVersion? }` | `{ change: ChangeEntry, version, rules, propagation }` |
| `POST /revert` | `{ changeId, baseVersion, summary?, note?, descriptions?, snapshotVersion? }` | same as publish (`change.action = "revert"`, `revertsChangeId`) |
| `GET /changes` | `?limit=50&before=<seq>` | `{ changes: ChangeEntry[], nextBefore }` newest first, including `rolled_back` attempts |

- **Subject**: default = the FitCircle admin whose email equals `X-Admin-Actor` (`400 USER_REQUIRED` if none); `userId` = any test user; `persona: "typical"` = a synthetic free member (60 days in, one circle, not checked in, no water yet, 2 unread chats, profile 3/7 answered — goal, goal weight, birth year and activity open, so `profile_completion@1` shows when `cards` declares it; real campaign + flags; no promo cards since those depend on a real user's journey). `cards`/`actions`/`promoLayouts` default to what that platform + version declares (1.0.8–1.0.9: §2 lists, Android adds `missing_days`; 1.1.0+: also `promo@1` (+ actions/layouts) and `circle_chat@1`) No shipped version declares `profile_completion@1` yet — pass `cards` to preview it. The preview builds context with the same flags as `GET /api/mobile/home-feed` (`wantChat`, `wantProfileCompletion`, `wantWorkoutToday`, `wantRewarded`, `wantWorkoutsTeaser`). 1.2.0+ declares `workout_today@1` and `workouts_teaser@1`; the typical persona (a free member) then gets the Workouts teaser (`workoutsTeaser.variant`, default `intro`; `plan_saved` = the same member after a trial ended with the sample plan "Full Body 3x", week 2, next "Full Body A", "Back Squat target 60 kg") and no `workout_today` (Today is locked for a free member); live trial days, live demo slugs (media null without `EXERCISE_MEDIA_BASE_URL`), live rewarded config for "Free Pro day"; the `workouts_teaser_enabled` switch applies, the gate row does not (preview before launch). A real user's preview runs the production loader.
- **Privacy**: the preview strips `circle_chat` names/messages (other members' data); `render` carries only the previewed user's display name / Pro state and the featured campaign's public creative.
- **RuleChange**: `{op:"create", rule}` · `{op:"update", key, rule}` (full replacement, no renames) · `{op:"enable"|"disable"|"delete", key}`. Every created/updated rule is validated with `ruleInputSchema`; enabling a stored rule that no longer validates is refused. Max 100 changes / 200 rules.
- **Version**: `r1-` + first 16 hex of sha256 of the canonical ruleset (rules sorted by key, JSON keys sorted). Content-based, so edits made through the legacy `POST/PATCH /rules` routes also invalidate open drafts.
- **Errors**: `400 VALIDATION_ERROR` (message lists the first issues; `data.issues`), `400 NO_CHANGES`, `400 NOT_REVERTIBLE` / `NOTHING_TO_REVERT`, `404 NOT_FOUND`, `409 STALE_DRAFT` (rules changed since `baseVersion`, or another publish claimed the same revision), `409 PUBLISH_IN_PROGRESS` (a `pending` change < 2 min old), `502 PUBLISH_ROLLED_BACK` (write failed, everything restored), `500 PUBLISH_FAILED` (rollback incomplete — check the rules), `503 PUBLISH_DISABLED` / `AUDIT_LOG_MISSING` (migration 125 not applied).

**Publish algorithm** (no stored procedures, `HomeFeedAdminService.commit`): (1) read the latest change — refuse while one is `pending`; (2) recompute the ruleset version — `409` if ≠ `baseVersion`; (3) validate the changeset and compute the effective diff; (4) compute typical-user layouts for iOS + Android (`snapshotVersion`, default 1.1.0) before/after; (5) insert the change row as `pending` with `seq = last + 1` (`UNIQUE(seq)` = the lock: a racing publish gets `409`); (6) one multi-row `upsert … on conflict (key)` for creates/updates/enables/disables, then one `delete … where key in (…)` — each a single atomic statement; if either fails, every touched key is restored to its before-row (created keys deleted) and the row is marked `rolled_back`; (7) read back, mark `applied` with the read-back ruleset, clear this instance's rules cache.

**Propagation**: this instance immediately; other server instances within ~30 s (rules cache); the apps on their next feed fetch — they reuse a layout for up to `ttl_seconds` (15 min) and apply a new one on the next Home appearance (§6), so allow ~15 min before judging a change on a device.

**Audit table** `home_feed_rule_changes` (migration 125, service role only): `id, seq (unique), created_at, applied_at, actor_email, actor_user_id, action (publish|revert), status (pending|applied|rolled_back|failed), summary, note, base_version, version_after, rules_before, rules_after, diff {changes, descriptions}, layout_before / layout_after {appVersion, persona, ios[], android[]}, reverts_change_id, request_id (x-vercel-id), error`.

### Data

- `home_feed_decisions`: one row per served layout (id = `decision_id`), with `cards`, `applied_rules`, `experiment_*` and a coarse `context` snapshot (no health values) for analysis / future model training (`rankers/model-ranker.ts`).
- `home_feed_events`: impressions/taps/dismissals/CTAs; join on `decision_id`.
- Retention 90 days; no cleanup cron yet — purge with the SQL in the header of `supabase/migrations/106_home_feed.sql`.
- Experiment readout: `home_feed_decisions` grouped by `experiment_arm` ⨝ `home_feed_events` (CTR per card), or Amplitude `Home Feed Card *` split by `experiment_arm`.

## 10. Latency budget (first screen)

The home feed is the first request both apps make, so the server is built for a tight P95 and the clients never block on it.

| Stage | Budget | How |
|---|---|---|
| Auth | 1 round trip | JWT verify + profile/blacklist in parallel (existing `requireMobileAuth`). |
| Shared tables (rules, active campaigns, `referrals`/`subscriptions` flags) | 0 round trips warm | Per-instance stale-while-revalidate caches (`lib/home-feed/cache.ts`): fresh 30 s, served stale ≤ 10 min while one background refresh runs. `HomeFeedService.prewarm()` starts them before auth so a cold instance overlaps them with the auth round trip. Rules wait ≤ 250 ms on a cold instance, then rank without rules. |
| Per-user context (circles, today's check-in, today's water) | 1 parallel round, hard cap 250 ms | `CONTEXT_LOADER_TIMEOUT_MS`; a slow loader becomes `null` (unknown → its hint doesn't fire), never a slow response. Campaign context uses `featuredCampaign()` (visibility + phase + order only, no per-viewer joins) — parity-tested against `listForViewer`. Flags use `FeatureFlagService.evaluate()` against the cached rows and the auth profile's tier. |
| Compose + guardrails | < 2 ms | Pure, in memory. |
| Decision logging | 0 (after response) | `runAfterResponse`. |

Target: **P95 server time ≤ 150 ms warm; worst case ≈ auth + 250 ms.**

Observability:
- `Server-Timing: auth;dur=…, ctx;dur=…, total;dur=…` on every 200.
- Requests over `SLOW_FEED_MS` (300 ms) log `[home-feed] slow total=… auth=… ctx=…` (Vercel runtime logs).
- `home_feed_decisions.server_ms` (migration 106) — P95 per day:
  `select percentile_cont(0.95) within group (order by server_ms) from home_feed_decisions where created_at > now() - interval '1 day';`

Clients: paint the cached (or built-in) layout immediately, request the feed in parallel with the dashboard data (≈ 3 s timeout, silent fallback), and never reorder cards in front of the user (§6).

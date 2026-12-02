# Circle days + Circle wrap-up (2026-12-01)

## 1. Circle days are local calendar days, end date is INCLUSIVE

`fitcircles.start_date` / `end_date` stand for calendar days. The **date part** of the stored
value (`YYYY-MM-DD`, first 10 chars of the ISO string, read in UTC) is the day:

- `first_day` = date part of `start_date`
- `last_day`  = date part of `end_date` — the LAST day that counts (inclusive)

A day is always the **viewer's own local day** (device timezone / `x-client-timezone`, falling
back to `profiles.timezone`). A circle is:

- `upcoming` while `localToday < first_day`
- `active` while `first_day <= localToday <= last_day`
- `completed` once `localToday > last_day` (i.e. after local midnight at the end of `last_day`)

So "ends Nov 30" means Nov 30 counts everywhere, until midnight in each member's own timezone.
Activity (steps etc.) is attributed to the member's own local day (daily_tracking.tracking_date).

**Clients must never convert `end_date`/`start_date` to the device timezone for display or
phase logic** (that turned `2026-11-30T00:00:00Z` into "Nov 29" in Toronto). Prefer the new
response fields `first_day` / `last_day`; when absent (older backend), use the first 10 chars
of the ISO string.

### API additions (all circle payloads: list, detail, create, update)
| field | type | meaning |
|---|---|---|
| `first_day` | `"YYYY-MM-DD"` | first counted day |
| `last_day` | `"YYYY-MM-DD"` | last counted day (inclusive) |
| `total_days` | int | `last_day - first_day + 1` |
| `status` | `upcoming\|active\|completed` | computed for the viewer's local today |
| `days_remaining` | int | active: `last_day - localToday + 1` (today counts); else 0 |

### Creating / editing
Send the end date the user picked as the **last day** (`YYYY-MM-DD`). Duration presets
"N days" ⇒ `end = start + (N - 1)`. Display duration as `last_day - first_day + 1`.
The server stores `YYYY-MM-DD` (→ `00:00+00`) and sets `fitcircles.timezone` from the creator.

## 2. Circle wrap-up (celebration)

When a circle's last day has ended for every member, the backend finalizes standings and:
1. emails every member (dark FitCircle shell, podium + their own result + encouragement);
2. sends a push whose FCM/APNs data is `{ "type": "circle_wrapup", "screen": "circle_detail", "circleId": "<uuid>", "category": "circle", "notification_id": "…" }` (same keys as other pushes: camelCase `circleId`; apps that don't know `circle_wrapup` fall back to `screen` = circle detail);
3. exposes the wrap-up to the apps, which show a full-screen celebration once per member.

### Endpoints (mobile JWT auth, standard envelope `{ success, data }`)
- `GET  /api/mobile/circles/wrapups/pending` → `{ wrapups: Wrapup[] }` — finalized wrap-ups the
  caller hasn't seen (newest first, max 5). Call on app foreground / circles tab load.
- `GET  /api/mobile/circles/{id}/wrapup` → `Wrapup` (404 `NOT_FINAL` before the circle is final;
  403 if not a member). Used by the push deep link and a "See final results" button on a
  completed circle.
- `POST /api/mobile/circles/{id}/wrapup/seen` → `{ seen: true }` — call when the celebration is
  dismissed. Idempotent.

```jsonc
// Wrapup
{
  "circle_id": "uuid",
  "circle_name": "Nov steps challenge",
  "circle_type": "step_count",
  "first_day": "2026-11-02",
  "last_day": "2026-11-30",
  "total_days": 29,
  "metric": { "key": "total_steps", "label": "Total steps", "unit": "steps" },
  "standings": [            // every member, best first; ties share a rank
    {
      "rank": 1,
      "user_id": "uuid",
      "display_name": "Minu",
      "avatar_url": "https://…" ,   // nullable
      "value": 312450,                // nullable (nothing synced / hidden)
      "value_label": "312,450 steps",// preformatted, show as-is ("—" when null)
      "days_goal_met": 24,           // nullable; days the daily goal was hit
      "is_me": false
    }
  ],
  "me": {                   // null if caller isn't a member with a result
    "rank": 2, "of": 10,
    "value_label": "248,310 steps",
    "days_goal_met": 19, "total_days": 29,
    "headline": "You finished #2 of 10",
    "message": "19 days at your goal. That's a habit, not a streak."
  },
  "group": { "members": 10, "combined_label": "1.9M steps together" },
  "finalized_at": "2026-12-01T12:00:00Z",
  "seen": false
}
```

### App celebration screen (iOS + Android)
- Full-screen modal over the current tab, shown for the first pending wrap-up (one per launch).
- Hero: circle name + "Circle complete" + date range (`first_day`–`last_day`, no tz conversion).
- Podium of the top 3 (2nd – 1st – 3rd, 1st tallest), avatar/initials, name, `value_label`;
  medal colours gold `#F59E0B`, silver `#AEB6CC`, bronze `#F97316`. Ties: same rank badge.
- "Your result" card from `me` (headline, value_label, days_goal_met / total_days, message).
- Full standings list below (scroll), current user highlighted.
- Group line: `group.combined_label`.
- Primary CTA "Start a new circle" (create-circle flow), secondary "Close"; share optional.
- Tasteful confetti burst once on appear (brand gradient colours), disabled with Reduce Motion.
- No emoji as icons (DESIGN_LANGUAGE.md). Dark + light mode, Dynamic Type / font scale, a11y labels.
- On dismiss → `POST …/wrapup/seen`. Push tap with `type == "circle_wrapup"` opens the same screen for `circleId`.
- Completed circle detail: "See final results" button → `GET …/wrapup`.

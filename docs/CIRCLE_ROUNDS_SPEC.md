# Circle rounds — same group, new challenge (2026-12-03)

Owner decisions: a circle is the GROUP, permanently. Each challenge period is a **round**
of the same circle (same chat, members, history). When a round ends, any member can start
the next one; **every member is in automatically and can opt out** of that round.

Builds on docs/CIRCLE_WRAPUP_SPEC.md (circle days: `first_day`/`last_day` are local
calendar days, last day inclusive).

## 1. Model

- The circle's `start_date`/`end_date` always describe the **current round**. Starting a
  round moves them to the new round's days, and sets status `active` (or `upcoming`).
  Everything that runs on circle dates (status, "Day X of Y", steps leaderboard, wrap-up,
  nudges) therefore works per round with no client changes — older apps simply see the
  circle become active again with the new dates.
- Past rounds live in `fitcircles.metadata.rounds[]` with their frozen final standings.
- Rounds are numbered from 1. A circle that never started a second round is round 1.
- Opted-out members stay circle members (chat etc.) but are left out of that round's
  leaderboard, wrap-up and round pushes.

## 2. API additions

### Circle payloads (GET /api/mobile/circles, GET /api/mobile/circles/{id})
```jsonc
"round": {                 // the current round
  "number": 2,
  "name": "December round",
  "first_day": "2026-12-01",
  "last_day": "2026-12-31",
  "total_days": 31,
  "daily_goal_steps": 8000,       // nullable (non-steps circles)
  "participant_count": 9,          // members not opted out
  "me_opted_out": false,
  "winner_names": []               // filled once THIS round's results are final (use on the completed card)
},
"past_rounds": [            // newest first; [] when none
  { "number": 1, "name": "Round 1", "first_day": "2026-11-02", "last_day": "2026-11-30",
    "total_days": 29, "winner_names": ["Sandy Shivoham"], "has_results": true }
],
"next_round": {             // non-null only when status == "completed": prefill for "Start a new round"
  "number": 2,
  "name": "December round",
  "first_day": "2026-12-01",
  "last_day": "2026-12-31",
  "daily_goal_steps": 8000,       // nullable
  "member_count": 10,
  "earliest_first_day": "2026-12-01",  // pickers must not go before this
  "latest_first_day": "2027-01-02"
},
"can_start_round": true     // caller is an active member and the circle is completed
```
`round.number` is 1 and `past_rounds` is `[]` for circles that never had a second round.

### POST /api/mobile/circles/{id}/rounds — start the next round
Body (all optional; omitted = the `next_round` defaults):
```json
{ "name": "December round", "first_day": "2026-12-01", "last_day": "2026-12-31", "daily_goal_steps": 8000 }
```
- Any active member. Only when the circle is completed for the caller (else 409 `ROUND_IN_PROGRESS`).
- `first_day` ≥ day after the previous round's last day, ≥ caller's today − 7 (steps already
  synced still count), ≤ today + 30; `last_day` ≥ `first_day`, round ≤ 92 days (400 `VALIDATION_ERROR`).
- `daily_goal_steps` (1,000–50,000, steps circles only) — creates the round's steps challenge
  with every member enrolled.
- Everyone else gets a push `circle_round_started`; the round's challenge posts to chat.
- Response: the updated circle (same shape as GET /api/mobile/circles/{id}).

### POST /api/mobile/circles/{id}/rounds/current/opt-out · /opt-in
Sit out / rejoin the current round. Response: `{ "round": <round object> }`. Idempotent.

### GET /api/mobile/circles/{id}/wrapup?round=1
Past round results (same Wrapup shape; `round` omitted = the current round's results, or
while a new round runs, the latest finished one). Every Wrapup now also carries
`round_number` (int, 1 for single-round circles) and `round_name` (string, null for round 1 of a
circle that never re-ran) — show "{circle_name} · {round_name}" when round_name is set.

### Push
`{ "type": "circle_round_started", "screen": "circle_detail", "circleId": "<uuid>", "category": "circle" }`
— title "{Circle} is back on", body "{Starter} started {round name}. You're in — {first day phrase}."
Older apps open the circle (screen fallback).

## 3. App UX (iOS + Android)

**Completed circle detail** (status `completed`, `can_start_round`):
- Hero card: "{last round name} is complete" · winner(s) · [See final results] (existing).
- Primary gradient CTA: **"Start {next_round.name}"** (e.g. "Start December round") → sheet.
**Wrap-up screen**: primary CTA becomes **"Start {next_round.name} with this crew"** when the
wrap-up's circle has `can_start_round` (opens the same sheet for that circle); keep
"Start a new circle" as secondary only when the user can't start a round.

**Start round sheet** (prefilled from `next_round`, one tap to go):
- Title "Round {n} · {name}" (name editable, default e.g. "December round").
- Dates: first/last day pickers (calendar days, no tz shift), bounded by
  `earliest_first_day`/`latest_first_day`; length chips "Rest of month", "2 weeks", "30 days".
- Steps circles: daily goal stepper (default `daily_goal_steps`, 1k steps per tap).
- "Everyone's in — {member_count} members join automatically. Anyone can sit a round out."
- CTA "Start {name}" → POST …/rounds → circle detail refreshes (now active, Day X of Y).

**Active circle detail**:
- Header line "Round {n} · {round.name} · Day X of Y" (round label only when `number` ≥ 2).
- Small row: "You're in this round · Sit this one out" (or, if `me_opted_out`:
  "You're sitting this round out · Rejoin"). Confirm before opting out.
- "Past rounds" section (when `past_rounds` non-empty): rows "Round 1 · Nov 2–30 · 🏆 winner names"
  → wrap-up screen for that round (GET …/wrapup?round=N). Use a trophy icon, not emoji.

No emoji as icons; dark tokens; Dynamic Type / font scale; tablets use readable widths.

# Body measurements (tape) on body-composition logs

Migration `141_body_measurements.sql` adds `body_composition_logs.circumferences` (jsonb). Code:
`apps/web/app/lib/types/body-composition.ts` (schema), `lib/services/body-composition-service.ts`,
`lib/services/body-comp-trends-service.ts`. The server works before and after 141 is applied: until
the column exists, it reads and writes without it (measurements are dropped, nothing fails).

## Wire contract (camelCase, like every other body-comp field)

`circumferences` is an object; every key is optional; values are **cm**, 10–300, rounded to 2 decimals.

| Wire key (`circumferences.*`) | Stored jsonb key |
|---|---|
| `waistCm` | `waist_cm` |
| `hipsCm` | `hips_cm` |
| `chestCm` | `chest_cm` |
| `neckCm` | `neck_cm` |
| `leftArmCm` | `left_arm_cm` |
| `rightArmCm` | `right_arm_cm` |
| `leftThighCm` | `left_thigh_cm` |
| `rightThighCm` | `right_thigh_cm` |
| `leftCalfCm` | `left_calf_cm` |
| `rightCalfCm` | `right_calf_cm` |

Clients convert inches ↔ cm at the UI boundary only (1 in = 2.54 cm).

### Create — `POST /api/mobile/body-comp`

```json
{ "measuredAt": "2026-12-07T07:30:00-05:00", "source": "manual",
  "weightKg": 80.2,
  "circumferences": { "waistCm": 82.5, "hipsCm": 98, "leftArmCm": 33.2 } }
```

- A log needs at least one of `weightKg`, `bodyFatPct`, `skeletalMuscleMassKg`, `fatMassKg` **or** a
  non-empty `circumferences` (tape-only logs are valid).
- A value out of range or not a number → `400 VALIDATION_ERROR`. Unknown keys are ignored (stripped).
  `{}` or all-null values = no measurements.
- Omitting `circumferences` leaves any stored measurements alone (the create upserts on
  measuredAt + source).

### Update — `PUT /api/mobile/body-comp/{id}`

`"circumferences": { … }` **replaces** the stored measurements as a whole; `null` or `{}` clears
them. Omitted = unchanged. Clearing the last measurement of a log with no other metric →
`400` (`AT_LEAST_ONE_METRIC_REQUIRED`).

### Responses (create, update, `GET /body-comp`, `GET /body-comp/latest`)

Each log (`BodyCompLog`) gains two optional fields, absent when there is nothing to show:

```json
{ "id": "…", "measuredAt": "…", "weightKg": 80.2, "source": "manual",
  "circumferences": { "waistCm": 82.5, "hipsCm": 98, "leftArmCm": 33.2 },
  "waistToHeightRatio": 0.46, "derived": {}, "createdAt": "…", "updatedAt": "…" }
```

- `waistToHeightRatio` = `waistCm / profiles.height_cm`, 2 decimals; only when both are known.
- `GET /body-comp` (journal): tape-only logs (no weight / composition metric) are returned **only**
  to clients sending `X-Client-Features: body_measurements` (shipped clients would draw an empty
  row). Logs that have a metric always carry their `circumferences`.
- `GET /body-comp/latest`: the latest log **with a weight / composition metric** (a tape-only log
  never becomes "latest"); it carries `circumferences` when that log has them.
- `GET /body-comp/trends`: `series[].waistCm` (latest waist of that day). Series only: waist does not
  affect `state`, `latestVsPrevious`, the projection or insights.

Body measurements are private like the rest of the log: never in circles, feeds or share cards.

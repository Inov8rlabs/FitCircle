# FitCircle test environment (local)

A complete, throwaway FitCircle on your Mac: its own database, sign-in, file
storage and mail catcher in Docker, plus the backend at http://localhost:3101.
It cannot reach production, send a push or email, or charge anyone.

```sh
node scripts/testenv/testenv.mjs start    # about 20 s after the first download
node scripts/testenv/testenv.mjs server   # keep this running
node scripts/testenv/smoke.mjs            # sign in as everyone, check the answers
node scripts/testenv/testenv.mjs features on   # unreleased features; `off` to undo
node scripts/testenv/testenv.mjs reset    # empty it and start again
node scripts/testenv/testenv.mjs stop
```

Needs Docker running. To test another worktree's code and migrations, put
`FITCIRCLE_BE=/path/to/worktree` in front of `start`, `reset` and `server`.

## People

`<name>@fitcircle.test`; the shared password is `PASSWORD` in `testenv.mjs`.

| Name | State |
|---|---|
| `new` | just signed up, not onboarded |
| `free` | free plan, 3 days of history |
| `trial` | App Store trial, 2 days left |
| `pro` | paying, 60 days of history |
| `web-pro` | paying through the website |
| `lapsed` | trial ended yesterday, did not pay |
| `admin` | free plan, admin rights |

Another 24 generated people fill four circles (large, small, finished, solo) with
meals, water, steps, weight, workouts, streaks and chat. The same data comes back
after every reset on the same day. Dates are relative to today.

## Apps

- **iOS:** debug builds take `API_BASE_URL=http://localhost:3101` from the scheme.
  Unit tests never use a server: they resolve to a dead local address.
- **Android:** `node scripts/testenv/testenv.mjs android`, then the Gradle command it prints.

## What it does not cover

Real purchases, pushes, ads and AI answers: their keys are left out on purpose.
The food table has 14 rows, not production's 1.9 million.

## Safety

`apps/web/app/lib/env/environment-guard.ts` runs when a server starts. With
`APP_ENV=test` or `staging` it refuses to serve if it finds the production
database, a live Stripe key, or any key that reaches real people. Never add
an exception to it to make a test pass.

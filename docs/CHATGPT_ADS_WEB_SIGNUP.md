# ChatGPT ads: web sign-up, then the app

Status: built locally on `feat/chatgpt-landing-v2` (2026-12-18), not deployed. Companion to
`CHATGPT_ADS_IOS_MEASUREMENT.md`, which explains why an iPhone install or trial cannot be credited to a
ChatGPT click.

## Why

On iPhone, nothing ties an App Store install to a ChatGPT ad click, so OpenAI can never optimize for
installs. A web account created right after the ad page can be measured with OpenAI's standard
`registration_completed` event, which can be a Conversions campaign's optimization goal. So the ad
pages now lead with **Start free** (create the account on the web) and keep **get the app** next to it.

## Flow

1. **Ad page** (`/new-year`, `/photo-food-log`, `/workouts`; `components/ad-landing/AdLanding.tsx`)
   - "Start free" → `/register?lp=<page>[&lpt=1]` (`LandingSignupLink`). `lp` is the page key and
     `lpt=1` means the visit had the ChatGPT UTMs (`isChatgptTaggedVisit`). No query value from the ad
     is carried over.
   - "Get the app" depends on the device: the App Store on iPhone, Google Play on Android, and on a
     computer a jump to the get-app section (QR code, plus "Text it to my phone" on a Mac).
   - On phones, a sticky bar shows "Start free" and "Get the app" once the in-page buttons scroll away.
2. **Sign-up** (`app/(auth)/register/page.tsx`)
   - Page-specific copy and a three-step indicator.
   - On success, `reportLandingSignup` runs, then the visitor goes to
     `/welcome/app?next=/onboarding`. Invites keep their own flow.
3. **Get the app** (`/welcome/app`, `GetAppPage`)
   - On a phone: the store button.
   - On a computer: the QR code, "Email me the link" (`POST /api/app-links/email`) and, on a Mac,
     "Text it to my phone".
   - "Continue on the web" goes to the web onboarding. The app runs its own onboarding when they
     first sign in there.
4. **Dashboard:** phones get the dismissible "get the app" banner (`AppBanner`, placement
   `dashboard_banner`), placed above the tab bar.

## What is measured, and the consent each needs

| Signal | Where | Consent | Contents |
|---|---|---|---|
| Signup Tap (Vercel Web Analytics) | "Start free" click on the ad page | analytics | `campaign` (ct), `placement`, `tagged` |
| Ad Landing Signup Clicked (Amplitude) | same | analytics | same categories as Ad Landing Store Clicked, without `store` |
| Landing Signup (Vercel Web Analytics) | after a successful sign-up | analytics | `campaign` (ct), `tagged` |
| `registration_completed` (OpenAI pixel) | `/welcome/app`, once | marketing | standard event, `customer_action`, random `event_id` |
| Store Tap, `lead_created` | unchanged | unchanged | unchanged |

How the `registration_completed` hand-off works:
- With marketing consent, the sign-up form leaves a one-shot note in `sessionStorage`
  (`fc_lp_signup`: the page key and a time, nothing else).
- `/welcome/app` reads the note and removes it, so a reload never reports twice. If the note is under
  2 hours old and marketing consent is still on, the page loads the pixel and sends the event once.
- Withdrawing marketing consent on that page calls `oaiq('consent', false)`.

## Privacy rules this relies on

- **The pixel never runs on a page with personal-data fields.** OpenAI's pixel can be set to hash and
  attach what people type into email, phone and name fields ("automatic advanced matching", a per-pixel
  setting). It also listens to clicks, typing and form submits page-wide. So:
  - it loads only on the ad pages and on `/welcome/app`, neither of which has form fields or shows the
    email address;
  - every link from those pages that stays on fitcircle.ai is a plain `<a>` (a full page load), so the
    pixel never comes along to `/register`, `/login` or anywhere else.
- **Recommended setting (yours to change):** turn automatic advanced matching off in Ads Manager for
  this pixel. We don't use it, and the privacy policy says we don't send name or email.
- **Store links:** the Apple campaign token stays as before. The server renders untagged links, and
  they switch to the tagged link only with analytics consent. The QR code and the "Text it to my phone"
  link are always the untagged App Store link.
- **"Email me the link"** goes only to the signed-in account's own address, read on the server; the
  request body is ignored. It is limited to 3 requests per account per hour, and repeat taps within
  10 minutes send one email (Resend idempotency key).

## What this does not do

- **It does not connect a web sign-up to an install or a trial.** Neither OpenAI nor our Admin funnel
  gets that link:
  - the `registration_completed` count is OpenAI's, matched by their pixel;
  - "Landing Signup" counts only visitors with analytics consent.
- **No per-user record of the ChatGPT source.** We don't write a `user_attribution` row for these
  sign-ups. The Admin funnel and reports assume ChatGPT users are never attributed per person
  (`ATTRIBUTED_AD_CHANNELS`, the ChatGPT pool notes), so adding rows needs those surfaces changed
  first. It would also need a consent decision for storing the ad source on the account.
- **A tagged visit is not proof of an ad click.** Links can be shared and visits repeated.
- **Visitors without consent are not counted.** Without marketing consent there is no OpenAI
  conversion; without analytics consent there are no counts.

## To switch the campaigns over (outside the code)

1. Deploy this branch.
2. In Ads Manager:
   - add a `registration_completed` conversion event for the pixel;
   - turn automatic advanced matching off;
   - create a **Conversions** campaign with that event as the goal. A Clicks campaign cannot be
     switched, and conversion bidding must be enabled on the account.
3. Start on Maximize conversions. Add a target CPA only once there is steady volume.

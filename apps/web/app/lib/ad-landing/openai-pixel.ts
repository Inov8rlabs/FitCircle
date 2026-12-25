/**
 * OpenAI ChatGPT ads Measurement Pixel (https://developers.openai.com/ads/measurement-pixel).
 *
 * Loaded only on the ad landing pages, on the first field-free page after a sign-up that started on
 * one (/welcome/app, or /start/ready in the web funnel: registration_completed) and, when a trial
 * event is configured, on /start/done; only when NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID is set, and only
 * after the visitor allowed marketing cookies (fc_consent.marketing). Before that no OpenAI script
 * is requested at all. Withdrawing consent calls `oaiq("consent", false)`, which stops events and
 * deletes the pixel's own cookies (__oppref, __obref).
 *
 * The pixel reads `oppref` from the URL itself; events:
 *   - page_viewed   (standard, `contents`) once per landing page view
 *   - lead_created  (standard, `customer_action`) on the App Store button tap. The pixel can't
 *     send app_installed (Conversions API only), and only standard events can be a Conversions
 *     campaign's optimization goal, so the store tap is reported as the closest standard event.
 *   - registration_completed (standard, `customer_action`) once, on /welcome/app or (web funnel)
 *     /start/ready, after a web sign-up that started on a landing page's "Start free" button
 *     (lib/ad-landing/signup-handoff.ts).
 *   - the event named in NEXT_PUBLIC_OPENAI_TRIAL_EVENT (`customer_action`) once per checkout
 *     session, on /start/done, when a web checkout started a trial or a plan. Unset (the default):
 *     nothing is reported and the pixel script is not loaded on that page at all.
 * The pixel never runs on a page with personal-data form fields: it can be set to hash and attach
 * what it finds there ("automatic advanced matching"), which our privacy policy does not cover.
 *
 * Browser helpers take window/document as parameters so tests can pass fakes.
 */

export const OPENAI_PIXEL_SRC = 'https://bzrcdn.openai.com/sdk/oaiq.min.js';
export const STORE_TAP_EVENT = 'lead_created';
export const REGISTRATION_EVENT = 'registration_completed';

type Oaiq = ((...args: unknown[]) => void) & { q?: unknown[][] };
type PixelWindow = { oaiq?: Oaiq };

/** Pixel ids are opaque; accept a conservative URL-safe shape so a typo can't inject anything. */
const PIXEL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The configured pixel id, or null (unset or malformed) = the pixel is off. */
export function openAiPixelId(envValue: string | null | undefined = process.env.NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID): string | null {
  const v = envValue?.trim();
  return v && PIXEL_ID_RE.test(v) ? v : null;
}

export function shouldLoadOpenAiPixel(pixelId: string | null, marketingConsent: boolean): pixelId is string {
  return pixelId !== null && marketingConsent;
}

/**
 * OpenAI's installation snippet, as a function: defines the `oaiq` queue, appends the async SDK
 * script once, then `init`s the pixel. Idempotent per page. Returns false when it did nothing.
 */
export function loadOpenAiPixel(
  pixelId: string,
  w: Window & PixelWindow = window as Window & PixelWindow,
  d: Document = document
): boolean {
  if (!PIXEL_ID_RE.test(pixelId)) return false;
  if (!w.oaiq) {
    // Same queue shape as OpenAI's snippet: the SDK replays q.q (arguments objects) on load.
    const q: Oaiq = function () {
      // eslint-disable-next-line prefer-rest-params
      q.q!.push(arguments as unknown as unknown[]);
    };
    q.q = [];
    w.oaiq = q;
    const js = d.createElement('script');
    js.async = true;
    js.src = OPENAI_PIXEL_SRC;
    js.dataset.testid = 'openai-ads-pixel';
    const first = d.getElementsByTagName('script')[0];
    if (first?.parentNode) first.parentNode.insertBefore(js, first);
    else d.head.appendChild(js);
  }
  w.oaiq('consent', true);
  w.oaiq('init', { pixelId });
  return true;
}

function oaiq(w: PixelWindow): Oaiq | null {
  return typeof w.oaiq === 'function' ? w.oaiq : null;
}

/** page_viewed for one landing page (`id` = its App Store campaign token). */
export function measurePageView(
  page: { id: string; name: string },
  w: PixelWindow = typeof window !== 'undefined' ? (window as PixelWindow) : {}
): boolean {
  const fn = oaiq(w);
  if (!fn) return false;
  fn('measure', 'page_viewed', { type: 'contents', contents: [{ id: page.id, name: page.name, content_type: 'page' }] });
  return true;
}

/** The App Store button tap (lead_created). `eventId` lets a later Conversions API call dedupe. */
export function measureStoreTap(
  eventId: string,
  w: PixelWindow = typeof window !== 'undefined' ? (window as PixelWindow) : {}
): boolean {
  const fn = oaiq(w);
  if (!fn) return false;
  fn('measure', STORE_TAP_EVENT, { type: 'customer_action' }, { event_id: eventId });
  return true;
}

/**
 * A web account was created after an ad landing page (registration_completed, standard,
 * `customer_action`). Sent only from a page without form fields: /welcome/app, or /start/ready in
 * the web funnel (see lib/ad-landing/signup-handoff.ts for why).
 */
export function measureRegistration(
  eventId: string,
  w: PixelWindow = typeof window !== 'undefined' ? (window as PixelWindow) : {}
): boolean {
  const fn = oaiq(w);
  if (!fn) return false;
  fn('measure', REGISTRATION_EVENT, { type: 'customer_action' }, { event_id: eventId });
  return true;
}

/** An event name as the pixel takes it: lower-case letters, digits and underscores. */
const EVENT_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * The event reported when a web checkout started a trial or a plan, or null. Unset (the default)
 * or malformed = the conversion is off: nothing is reported and /start/done loads no pixel script.
 * Only the name is configured; which event it is stays the owner's choice (spec decision D7).
 */
export function openAiTrialEvent(envValue: string | null | undefined = process.env.NEXT_PUBLIC_OPENAI_TRIAL_EVENT): string | null {
  const v = envValue?.trim();
  return v && EVENT_NAME_RE.test(v) ? v : null;
}

/**
 * A web checkout started a trial or a plan (`customer_action`). The call carries the event name
 * and an event id for dedupe, and nothing else: no amount, no plan, no email, no Stripe id.
 */
export function measureCheckoutConversion(
  eventName: string,
  eventId: string,
  w: PixelWindow = typeof window !== 'undefined' ? (window as PixelWindow) : {}
): boolean {
  const fn = oaiq(w);
  if (!fn || !EVENT_NAME_RE.test(eventName)) return false;
  fn('measure', eventName, { type: 'customer_action' }, { event_id: eventId });
  return true;
}

/** Marketing consent withdrawn: stop events and delete the pixel's cookies. No-op if never loaded. */
export function revokeOpenAiPixel(w: PixelWindow = typeof window !== 'undefined' ? (window as PixelWindow) : {}): void {
  oaiq(w)?.('consent', false);
}

/** Unique-enough id for event dedupe (crypto.randomUUID where available). */
export function newEventId(): string {
  const c = typeof crypto !== 'undefined' ? crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

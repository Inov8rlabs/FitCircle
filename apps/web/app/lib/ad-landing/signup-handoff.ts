/**
 * Ad landing page → web sign-up → "get the app" handoff (docs/CHATGPT_ADS_WEB_SIGNUP.md).
 *
 * The landing page's "Start free" button opens `/register?lp=<page>` (plus `lpt=1` when the visit was
 * ChatGPT-tagged). `lp` is only the page key (new_year, food_log, workouts) and `lpt` a flag: no
 * identifier and no query value from the ad is carried over. Sign-up uses them
 * for campaign-aware copy, and, with marketing consent, leaves a one-shot note in sessionStorage so
 * the post-sign-up page (/welcome/app) can report OpenAI's `registration_completed` conversion.
 *
 * Why the conversion is sent from /welcome/app and not from /register: the OpenAI pixel can be set
 * (in Ads Manager) to hash and attach customer details it finds in form fields ("automatic advanced
 * matching"). The pixel is therefore never loaded on a page with personal-data fields: only on the
 * ad landing pages and /welcome/app, which have none, and both leave by full-page navigation so the
 * pixel never carries over to another page.
 *
 * Web funnel (docs/CONVERSION_SPRINT_SPEC.md §5, remote-config key `web_funnel`): while it is on,
 * "Start free" opens the quiz at `/start?lp=<page>[&lpt=1]` instead, sign-up carries `flow=funnel`,
 * and the note is consumed on /start/ready, the field-free page right after sign-up, so the
 * registration is reported whether or not the person goes on to /welcome/app.
 *
 * Pure apart from the storage helpers, which take the storage as a parameter so tests can pass a fake.
 */
import { CHATGPT_CAMPAIGNS, type AdLandingPage } from './campaigns';

export const LANDING_PARAM = 'lp';
/** `lpt=1`: the landing visit was ChatGPT-tagged (matching UTMs). A tagged visit, not proof of an ad click. */
export const LANDING_TAGGED_PARAM = 'lpt';
export const SIGNUP_PATH = '/register';
/** sessionStorage key of the one-shot sign-up note (page key + time; nothing else). */
export const SIGNUP_HANDOFF_KEY = 'fc_lp_signup';
/** A note older than this is ignored (and removed): the conversion belongs to this visit only. */
export const SIGNUP_HANDOFF_MAX_AGE_MS = 2 * 60 * 60 * 1000;

const PAGES = Object.keys(CHATGPT_CAMPAIGNS) as AdLandingPage[];

export function isAdLandingPage(value: unknown): value is AdLandingPage {
  return typeof value === 'string' && (PAGES as string[]).includes(value);
}

/** The `lp` query value as a landing page key, or null when absent / unknown / repeated oddly. */
export function parseLandingParam(raw: string | readonly string[] | null | undefined): AdLandingPage | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const v = typeof value === 'string' ? value.trim() : null;
  return isAdLandingPage(v) ? v : null;
}

/** Where "Start free" goes while the web funnel is on: the quiz. */
export const FUNNEL_ENTRY_PATH = '/start';

/**
 * Where every "Start free" button on an ad landing page goes: `/register?lp=<page>[&lpt=1]`, or,
 * with `funnel` (the server resolved `web_funnel` on), the quiz at `/start?lp=<page>[&lpt=1]`.
 * The query is the same either way: the page key and the tagged flag, nothing from the ad.
 */
export function signupHref(page: AdLandingPage, tagged = false, opts: { funnel?: boolean } = {}): string {
  const qs = new URLSearchParams({ [LANDING_PARAM]: page });
  if (tagged) qs.set(LANDING_TAGGED_PARAM, '1');
  return `${opts.funnel === true ? FUNNEL_ENTRY_PATH : SIGNUP_PATH}?${qs.toString()}`;
}

/** Whether `lpt` says the landing visit was tagged (only the exact value "1"). */
export function parseLandingTagged(raw: string | readonly string[] | null | undefined): boolean {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === '1';
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function sessionStore(): Store | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null; // storage blocked (private mode / settings)
  }
}

/**
 * After a successful sign-up that started on an ad landing page: remember (this tab only) that a
 * registration conversion is due. Only with marketing consent; returns whether it was written.
 */
export function writeSignupHandoff(
  page: AdLandingPage,
  { marketingConsent, storage = sessionStore(), now = Date.now() }: { marketingConsent: boolean; storage?: Store | null; now?: number }
): boolean {
  if (!marketingConsent || !storage || !isAdLandingPage(page)) return false;
  try {
    storage.setItem(SIGNUP_HANDOFF_KEY, JSON.stringify({ page, at: now }));
    return true;
  } catch {
    return false;
  }
}

/** Removes the note (marketing consent withdrawn, or already used). */
export function clearSignupHandoff(storage: Store | null = sessionStore()): void {
  try {
    storage?.removeItem(SIGNUP_HANDOFF_KEY);
  } catch {
    // ignore
  }
}

/**
 * Reads and removes the note: the landing page key when it is fresh and well-formed, else null.
 * One-shot, so a reload of /welcome/app never reports the conversion twice.
 */
export function takeSignupHandoff({ storage = sessionStore(), now = Date.now() }: { storage?: Store | null; now?: number } = {}): AdLandingPage | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(SIGNUP_HANDOFF_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  clearSignupHandoff(storage);
  try {
    const parsed = JSON.parse(raw) as { page?: unknown; at?: unknown };
    const at = typeof parsed.at === 'number' ? parsed.at : NaN;
    if (!isAdLandingPage(parsed.page) || !Number.isFinite(at)) return null;
    if (at > now + 60_000 || now - at > SIGNUP_HANDOFF_MAX_AGE_MS) return null;
    return parsed.page;
  } catch {
    return null;
  }
}

/** `sms:` link that opens Messages with the App Store link filled in (no recipient: the visitor picks). */
export function textMeLinkHref(url: string): string {
  return `sms:?&body=${encodeURIComponent(`Get FitCircle: ${url}`)}`;
}

/** A Mac (not an iPad that reports itself as a Mac): Messages there can send texts from a linked iPhone. */
export function isMacDesktop(userAgent: string | null | undefined, maxTouchPoints = 0): boolean {
  return !!userAgent && /Macintosh|Mac OS X/.test(userAgent) && !/iPhone|iPad|iPod/.test(userAgent) && maxTouchPoints <= 1;
}

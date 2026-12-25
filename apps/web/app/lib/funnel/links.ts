/**
 * Where the web funnel's pages lead (docs/CONVERSION_SPRINT_SPEC.md §5.1). Pure.
 *
 *   /start -> /start/plan -> /register?lp=..&flow=funnel -> /start/ready -> /start/finish
 *          -> /start/checkout -> Stripe -> /start/done -> /welcome/app?next=...
 */
import type { AdLandingPage } from '@/lib/ad-landing/campaigns';
import { LANDING_PARAM, LANDING_TAGGED_PARAM, SIGNUP_PATH } from '@/lib/ad-landing/signup-handoff';

export const FUNNEL_START_PATH = '/start';
export const FUNNEL_PLAN_PATH = '/start/plan';
export const FUNNEL_READY_PATH = '/start/ready';
export const FUNNEL_FINISH_PATH = '/start/finish';
export const FUNNEL_CHECKOUT_PATH = '/start/checkout';
export const FUNNEL_DONE_PATH = '/start/done';
export const WELCOME_APP_PATH = '/welcome/app';
export const BILLING_SETTINGS_PATH = '/settings/billing';

/** `flow=funnel` on /register: a new account continues at /start/ready. */
export const FLOW_PARAM = 'flow';
export const FUNNEL_FLOW = 'funnel';

/** Whether the `flow` query value of /register names the funnel (only the exact value). */
export function isFunnelFlow(raw: string | readonly string[] | null | undefined): boolean {
  return (typeof raw === 'string' ? raw : raw?.[0]) === FUNNEL_FLOW;
}

/** Where the email-confirmation link of an ordinary sign-up lands. */
export const SIGNUP_CONFIRM_PATH = '/onboarding';

/**
 * The path the email-confirmation link of a new account returns to (POST /api/auth/register):
 * /start/ready for a sign-up that came through the funnel (`flow: 'funnel'`), /onboarding for
 * every other value of any type. One of two fixed, same-origin paths chosen by the server: the
 * request never supplies a URL. Supabase's redirect allow-list must hold both (external setup E4).
 */
export function signupConfirmationPath(flow: unknown): string {
  return flow === FUNNEL_FLOW ? FUNNEL_READY_PATH : SIGNUP_CONFIRM_PATH;
}

/**
 * "Save my Blueprint": the existing sign-up page with the landing page key (when the visit began
 * on one) and `flow=funnel`. Page key and flags only; no answer travels in the URL.
 */
export function funnelRegisterHref(landing: AdLandingPage | null, tagged = false): string {
  const qs = new URLSearchParams();
  if (landing) {
    qs.set(LANDING_PARAM, landing);
    if (tagged) qs.set(LANDING_TAGGED_PARAM, '1');
  }
  qs.set(FLOW_PARAM, FUNNEL_FLOW);
  return `${SIGNUP_PATH}?${qs.toString()}`;
}

/**
 * "Get the app" and the free path: /welcome/app with the web continue link of §5.1. `next` is
 * /dashboard only when a health-data consent is recorded for the person. Anything else (declined,
 * unknown, the read failed) is /onboarding, whose first step asks for that consent, so nobody
 * reaches the web dashboard's weight and meal logging without it.
 */
export function welcomeAppHref(healthDataConsent: boolean): string {
  return `${WELCOME_APP_PATH}?next=${encodeURIComponent(healthDataConsent ? '/dashboard' : '/onboarding')}`;
}

export type PageSearchParams = Record<string, string | string[] | undefined>;

/** The query string of a page's `searchParams`, unchanged: "" or "?a=1&b=2" (repeated keys kept). */
export function sameQuery(params: PageSearchParams | null | undefined): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (typeof value === 'string') qs.append(key, value);
    else if (Array.isArray(value)) for (const v of value) if (typeof v === 'string') qs.append(key, v);
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

/** With `web_funnel` off: where every /start page sends its visitor. */
export function registerFallbackHref(params: PageSearchParams | null | undefined): string {
  return `${SIGNUP_PATH}${sameQuery(params)}`;
}

/** A Stripe Checkout Session id as the status route accepts it, or null. */
export function checkoutSessionId(raw: string | null | undefined): string | null {
  return typeof raw === 'string' && /^cs_[A-Za-z0-9_]{8,250}$/.test(raw) ? raw : null;
}

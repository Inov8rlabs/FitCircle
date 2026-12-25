/**
 * EU/EEA + UK sign-up + checkout restriction (docs/PRIVACY_COMPLIANCE_SPEC.md §7; audit §7 option A).
 *
 * WEB_EU_SIGNUP_BLOCK: default ON (owner decision 2026-11-06; set 'false' to reopen). Requests
 * whose Vercel edge country (x-vercel-ip-country) is in the EU, EEA, EFTA or the UK cannot open
 * /register, /upgrade or the web funnel (/start and its steps), create an account (POST /api/auth/register, /api/mobile/auth/register,
 * or a FIRST Google / Apple sign-in via /api/mobile/auth/google|apple), or start a Stripe
 * checkout. Existing accounts still sign in (email and social), export and delete. The UK
 * (+ Crown Dependencies) was added 2026-11-06 when the owner pulled the UK from both app stores
 * rather than appoint a UK GDPR Art. 27 representative. Unknown country (no header: local dev,
 * non-Vercel) → not restricted. Reopening plan: docs/EU_COMPLIANCE_PLAN.md. Pure, edge-safe.
 */

/** EU-27 + EEA (IS, LI, NO) + Switzerland (EFTA). ISO 3166-1 alpha-2. */
export const EU_EEA_COUNTRIES: ReadonlySet<string> = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU',
  'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  'IS', 'LI', 'NO',
  'CH',
]);

/** UK + Crown Dependencies (Guernsey, Jersey, Isle of Man). Not offered since 2026-11-06 (no UK representative). */
export const UK_COUNTRIES: ReadonlySet<string> = new Set(['GB', 'GG', 'JE', 'IM']);

/** Every country where new sign-ups and purchases are restricted. */
export const RESTRICTED_COUNTRIES: ReadonlySet<string> = new Set([...EU_EEA_COUNTRIES, ...UK_COUNTRIES]);

export const REGION_NOT_AVAILABLE_CODE = 'REGION_NOT_AVAILABLE';
export const REGION_NOT_AVAILABLE_MESSAGE = "FitCircle isn't available in your region yet.";

type Env = Record<string, string | undefined>;
export type HeaderSource = { headers: { get(name: string): string | null } };

/** Default ON (owner decision 2026-11-06): blocked unless WEB_EU_SIGNUP_BLOCK is explicitly false/0/off/no. */
export function euSignupBlockEnabled(env: Env = process.env): boolean {
  return !['false', '0', 'off', 'no'].includes((env.WEB_EU_SIGNUP_BLOCK ?? '').trim().toLowerCase());
}

export function requestCountry(request: HeaderSource): string | null {
  const c = (request.headers.get('x-vercel-ip-country') ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : null;
}

/** True when the flag is on and the request comes from an EU/EEA/EFTA or UK country. Unknown country → not blocked. */
export function isRegionRestricted(request: HeaderSource, env: Env = process.env): boolean {
  if (!euSignupBlockEnabled(env)) return false;
  const c = requestCountry(request);
  return !!c && RESTRICTED_COUNTRIES.has(c);
}

const under = (pathname: string, route: string): boolean => pathname === route || pathname.startsWith(`${route}/`);

/**
 * Page paths that start a NEW account or a purchase (gated); everything else stays open.
 *
 * The web funnel (docs/CONVERSION_SPRINT_SPEC.md §5.8) leads to both, so all of /start is gated:
 * the plan choice and the return page (/start/checkout, /start/done) as `checkout`, the quiz, the
 * reveal and the two steps after sign-up (and anything else under /start) as `signup`.
 */
export function restrictedPagePath(pathname: string): 'signup' | 'checkout' | null {
  if (under(pathname, '/register')) return 'signup';
  if (under(pathname, '/upgrade')) return 'checkout';
  if (under(pathname, '/start')) return under(pathname, '/start/checkout') || under(pathname, '/start/done') ? 'checkout' : 'signup';
  return null;
}

/** Standard JSON body for gated API routes (HTTP 403). */
export function regionNotAvailableBody() {
  return {
    success: false,
    data: null,
    error: { code: REGION_NOT_AVAILABLE_CODE, message: REGION_NOT_AVAILABLE_MESSAGE, details: {}, timestamp: new Date().toISOString() },
    meta: null,
  };
}

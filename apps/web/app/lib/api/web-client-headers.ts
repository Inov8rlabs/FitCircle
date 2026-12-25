/**
 * The headers the web sends on every /api/mobile/* call (docs/CONVERSION_SPRINT_SPEC.md §3.1).
 *
 * One helper, so every web client declares the same capabilities, platform and time zone. The
 * server then resolves the scan meter (entitlements) and the enforcement (the parse routes) with
 * the same inputs.
 *
 *   X-Client-Features   consents_v1,conversion@1 (after any tokens of the calling client)
 *   X-App-Platform      web
 *   x-client-timezone   the browser's IANA zone; left out when the browser cannot say
 *
 * The web never declares `paywall_exit_save@1` (pricing addendum §2.1): its exit-save support is
 * resolved on the server. The helper drops that token even when a caller passes it.
 *
 * Browser code. It must not import lib/conversion/client-feature.ts (server only: it pulls in
 * node:crypto through lib/integrity/contract); a test pins the token strings to the server's.
 */

/** "I sync consents and handle 403 AI_CONSENT_REQUIRED" (docs/PRIVACY_COMPLIANCE_SPEC.md §4). */
export const WEB_CONSENTS_FEATURE = 'consents_v1';

/** The conversion sprint capability. The server's constant is CONVERSION_CLIENT_FEATURE. */
export const WEB_CONVERSION_FEATURE = 'conversion@1';

/** Tokens every web call declares, in the order they are sent. */
export const WEB_BASE_CLIENT_FEATURES: readonly string[] = [WEB_CONSENTS_FEATURE, WEB_CONVERSION_FEATURE];

/** The value of X-App-Platform on every web call. */
export const WEB_APP_PLATFORM = 'web';

/** A token the web must never declare (pricing addendum §2.1, conversion spec seam S10). */
const NEVER_DECLARED = new Set(['paywall_exit_save@1']);

/**
 * The X-Client-Features value: the caller's own tokens first, then the web's base tokens. Each
 * token appears once (the server matches case-insensitively, so duplicates are judged the same way).
 */
export function webClientFeatures(own: readonly string[] = []): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...own, ...WEB_BASE_CLIENT_FEATURES]) {
    const token = raw.trim();
    const key = token.toLowerCase();
    if (!token || token.includes(',') || seen.has(key) || NEVER_DECLARED.has(key)) continue;
    seen.add(key);
    out.push(token);
  }
  return out.join(',');
}

/** The browser's IANA time zone, or null when it cannot be read. */
export function webClientTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/**
 * Headers for one /api/mobile/* call. Spread them into the request's headers; they carry no
 * Content-Type, so the same call works for JSON and for multipart bodies.
 *
 * `features`: tokens of the calling client that the base set does not hold (the workouts client's
 * card tokens, for example).
 */
export function webClientHeaders(opts: { features?: readonly string[] } = {}): Record<string, string> {
  const timezone = webClientTimezone();
  return {
    'X-Client-Features': webClientFeatures(opts.features),
    'X-App-Platform': WEB_APP_PLATFORM,
    ...(timezone ? { 'x-client-timezone': timezone } : {}),
  };
}

/**
 * Conversion sprint capability token (docs/CONVERSION_SPRINT_SPEC.md §3.1).
 *
 * Apps 1.2.2 and later send `conversion@1` in X-Client-Features (after `paywall_exit_save@1`); the
 * web sends it with `X-App-Platform: web` on every /api/mobile/* call. A caller without the token
 * gets today's responses: no `clientConfig.conversion`, no `proPass.keepPro`, no `highlights`.
 *
 * Server code only. Browser code sends the literal 'conversion@1' through
 * lib/api/web-client-headers.ts and must not import this module (lib/integrity/contract pulls in
 * node:crypto).
 */
import { parseClientPlatform } from '@/lib/experiments/request-info';
import { hasClientFeature } from '@/lib/integrity/contract';

export const CONVERSION_CLIENT_FEATURE = 'conversion@1';

/**
 * The pricing build's token (PAYWALL_EXIT_SAVE_CLIENT_FEATURE in lib/paywall/exit-save.ts). Repeated
 * here so this module stays a leaf: lib/paywall/exit-save.ts reads lib/conversion/comeback-state.ts,
 * and nothing in lib/conversion may import it back. A test pins the two strings together.
 */
const EXIT_SAVE_CLIENT_FEATURE = 'paywall_exit_save@1';

type HeaderSource = { headers: { get(name: string): string | null } };

/** True when the caller declared `conversion@1` (X-Client-Features; comma-separated, case-insensitive). */
export function declaresConversion(request: HeaderSource): boolean {
  return hasClientFeature(request.headers.get('x-client-features'), CONVERSION_CLIENT_FEATURE);
}

/**
 * Offer capability: the one rule the four offers endpoints use (§3.1, §13).
 * `conversion@1` AND (`paywall_exit_save@1` OR platform `web`).
 *
 * An app declares both tokens. The web declares `conversion@1` with `X-App-Platform: web` and never
 * sends `paywall_exit_save@1`: its exit-save support is the server-side one the pricing resolver
 * already uses for the web. An app that declares `conversion@1` alone is served no offers.
 */
export function offersCapable(request: HeaderSource): boolean {
  const features = request.headers.get('x-client-features');
  if (!hasClientFeature(features, CONVERSION_CLIENT_FEATURE)) return false;
  if (hasClientFeature(features, EXIT_SAVE_CLIENT_FEATURE)) return true;
  return parseClientPlatform(request.headers.get('x-app-platform') ?? request.headers.get('x-platform')) === 'web';
}

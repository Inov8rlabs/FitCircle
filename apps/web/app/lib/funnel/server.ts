/**
 * Server side of the web funnel's pages (docs/CONVERSION_SPRINT_SPEC.md §5). Server components
 * only: this file reads remote config, request headers and the session.
 *
 * - `requireWebFunnel`: the kill switch. `web_funnel` is resolved for a signed-out web visitor
 *   (`userId: null`, platform `web`) on every /start page, signed in or not, so the whole funnel
 *   turns on and off together. Off: the page redirects to /register with the same query.
 * - `funnelPaidStep`: whether /start/checkout may show its paid step. The funnel never sells
 *   without Stripe's Terms checkbox and the checkout ledger, so both switches must be on for the
 *   signed-in person (read with the same context POST /api/billing/checkout uses), the visitor's
 *   country must be one of `web_funnel_trial_countries`, and the region gate must not apply.
 *   Anything unknown (no session, no country header, a failed read) means no paid step.
 *   `funnelPaidStepFor` is the same decision for a known person and request: the checkout route
 *   calls it before it creates a funnel session, so the page and the route cannot differ.
 */
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { ConversionFlags } from '@/lib/conversion/flags';
import { PAYWALL_HIGHLIGHT_FITZY_PLAN_UPDATE, resolvePaywallHighlights } from '@/lib/conversion/highlights';
import { isRegionRestricted, requestCountry, type HeaderSource } from '@/lib/geo/region-restriction';
import type { RemoteConfigContext } from '@/lib/remote-config';
import { createServerSupabase } from '@/lib/supabase-server';

import { registerFallbackHref, type PageSearchParams } from './links';

/** How `web_funnel` (and the reveal's highlight) is resolved: a signed-out web visitor. */
const SIGNED_OUT_WEB: RemoteConfigContext = { userId: null, platform: 'web' };

/** `web_funnel` under the master switch. Never throws; a failed read is the code default (off). */
export async function webFunnelOn(): Promise<boolean> {
  try {
    return await ConversionFlags.pillar('web_funnel', SIGNED_OUT_WEB);
  } catch {
    return false;
  }
}

/**
 * The kill switch of every /start page. Returns the page's search params while the funnel is on;
 * otherwise redirects to /register with the same query (redirect() does not return).
 */
export async function requireWebFunnel(searchParams: Promise<PageSearchParams> | undefined): Promise<PageSearchParams> {
  const params = (await searchParams) ?? {};
  if (!(await webFunnelOn())) redirect(registerFallbackHref(params));
  return params;
}

/** Whether the reveal may say that Fitzy rebuilds a plan (resolvePaywallHighlights, signed-out web). */
export async function fitzyPlanUpdateOn(): Promise<boolean> {
  try {
    return (await resolvePaywallHighlights(SIGNED_OUT_WEB)).includes(PAYWALL_HIGHLIGHT_FITZY_PLAN_UPDATE);
  } catch {
    return false;
  }
}

export type PaidStepBlock = 'signed_out' | 'region' | 'country' | 'terms_consent_off' | 'billing_v2_off' | 'unknown';

/** Whether /start/checkout may show plans, and when not, why (for the server log; never shown). */
export type PaidStep = { allowed: true } | { allowed: false; reason: PaidStepBlock };

const paidStepFailed = (error: unknown): PaidStep => {
  console.warn('[funnel] paid step check failed; free path only:', error instanceof Error ? error.message : 'unknown error');
  return { allowed: false, reason: 'unknown' };
};

export async function funnelPaidStep(): Promise<PaidStep> {
  try {
    const request = { headers: await headers() };
    if (isRegionRestricted(request)) return { allowed: false, reason: 'region' };

    const supabase = await createServerSupabase();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return { allowed: false, reason: 'signed_out' };
    return await funnelPaidStepFor({ userId: user.id, request });
  } catch (error: unknown) {
    return paidStepFailed(error);
  }
}

/** The decision for a signed-in person and their request. Never throws; unknown means not allowed. */
export async function funnelPaidStepFor({ userId, request }: { userId: string; request: HeaderSource }): Promise<PaidStep> {
  try {
    if (isRegionRestricted(request)) return { allowed: false, reason: 'region' };

    // The context of POST /api/billing/checkout (webBillingSwitch), so the page and the route agree.
    const flags = await ConversionFlags.resolve({ userId, platform: 'web', appVersion: null, country: null });
    if (!flags.webBillingV2) return { allowed: false, reason: 'billing_v2_off' };
    if (!flags.webCheckoutTermsConsent) return { allowed: false, reason: 'terms_consent_off' };

    // An unknown country is not in the list: the paid step needs a country it is offered in.
    const country = requestCountry(request);
    const offered = flags.webFunnelTrialCountries.map((c) => c.trim().toUpperCase());
    if (!country || !offered.includes(country)) return { allowed: false, reason: 'country' };
    return { allowed: true };
  } catch (error: unknown) {
    return paidStepFailed(error);
  }
}

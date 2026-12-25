import type { Metadata } from 'next';
import { headers } from 'next/headers';

import { LandingRegistrationPixel } from '@/components/ad-landing/LandingRegistrationPixel';
import { GetAppPage } from '@/components/app-links/GetAppPage';
import { WelcomePaidProvider, WelcomeSubtitle, WelcomeTitle } from '@/components/funnel/WelcomePaidState';
import { GradientText } from '@/components/ui/gradient-text';
import { detectPlatform, parseGetAppParams } from '@/lib/app-links';
import { webFunnelOn } from '@/lib/funnel/server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'You’re in · Get the FitCircle app',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Same-origin, relative path only (no //host or scheme), else /dashboard. */
function safeNext(raw: string | string[] | undefined): string {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v || !v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\') || /^[a-z][a-z0-9+.-]*:/i.test(v)) {
    return '/dashboard';
  }
  return v;
}

/**
 * Post-signup handoff: the account works in the app right away; the web stays one tap away.
 *
 * Paid state (docs/CONVERSION_SPRINT_SPEC.md §5.7), only while the web funnel is on: when the
 * person completed a web checkout (GET /api/billing/checkout/status?latest=1 says `trial_started`
 * or `active`), the headline and the line under it say so. In every other case, and always while
 * `web_funnel` is off, the page is exactly as before.
 */
export default async function WelcomeAppRoute({ searchParams }: Props) {
  const [params, h, funnel] = await Promise.all([searchParams, headers(), webFunnelOn()]);
  const parsed = parseGetAppParams(params);
  const platform = detectPlatform(h.get('user-agent'));
  const title = (
    <>
      You&apos;re in. <GradientText tone="sunset">Now get the app.</GradientText>
    </>
  );
  const subtitle = 'Sign in with the same email and everything you set up is already there.';
  const page = (
    <GetAppPage
      source="post_signup"
      platform={platform}
      params={{ ...parsed, placement: parsed.placement ?? 'post_signup' }}
      eyebrow="Account ready"
      title={funnel ? <WelcomeTitle>{title}</WelcomeTitle> : title}
      subtitle={funnel ? <WelcomeSubtitle>{subtitle}</WelcomeSubtitle> : subtitle}
      continueHref={safeNext(params.next)}
      continueLabel="Continue on the web"
    />
  );
  return (
    <>
      {/* Only after a sign-up that started on an ad landing page, with marketing consent (one-shot). */}
      <LandingRegistrationPixel />
      {funnel ? <WelcomePaidProvider>{page}</WelcomePaidProvider> : page}
    </>
  );
}

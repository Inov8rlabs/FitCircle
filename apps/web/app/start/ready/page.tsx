import type { Metadata } from 'next';

import { LandingRegistrationPixel } from '@/components/ad-landing/LandingRegistrationPixel';
import { ReadyStep } from '@/components/funnel/ReadyStep';
import type { PageSearchParams } from '@/lib/funnel/links';
import { requireWebFunnel } from '@/lib/funnel/server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Your account is ready · FitCircle',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<PageSearchParams> };

/**
 * /start/ready: right after a funnel sign-up (docs/CONVERSION_SPRINT_SPEC.md §5.4). Signed in
 * (the middleware sends a signed-out visitor to /login?returnUrl=...). The page has no form field
 * and mounts the existing LandingRegistrationPixel, so the registration conversion is reported
 * here, once, under today's marketing-consent rule, whether or not the person goes on to
 * /welcome/app. `web_funnel` off: redirects to /register with the same query.
 */
export default async function StartReadyPage({ searchParams }: Props) {
  await requireWebFunnel(searchParams);
  return (
    <>
      {/* Only after a sign-up that started on an ad landing page, with marketing consent (one-shot). */}
      <LandingRegistrationPixel />
      <ReadyStep />
    </>
  );
}

import type { Metadata } from 'next';

import { DoneStep } from '@/components/funnel/DoneStep';
import type { PageSearchParams } from '@/lib/funnel/links';
import { requireWebFunnel } from '@/lib/funnel/server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Your plan · FitCircle',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<PageSearchParams> };

/**
 * /start/done: where Stripe Checkout returns to (docs/CONVERSION_SPRINT_SPEC.md §5.7). Signed in.
 * It shows what GET /api/billing/checkout/status says and nothing else. No form field; the
 * trial-start pixel (FunnelConversionPixel) may run here when an event is configured.
 * `web_funnel` off: redirects to /register with the same query.
 */
export default async function StartDonePage({ searchParams }: Props) {
  await requireWebFunnel(searchParams);
  return <DoneStep />;
}

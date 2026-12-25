import type { Metadata } from 'next';

import { CheckoutStep } from '@/components/funnel/CheckoutStep';
import type { PageSearchParams } from '@/lib/funnel/links';
import { funnelPaidStep, requireWebFunnel } from '@/lib/funnel/server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Choose how to start · FitCircle',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<PageSearchParams> };

/**
 * /start/checkout: the plan choice (docs/CONVERSION_SPRINT_SPEC.md §5.5). Signed in. The server
 * decides whether the paid step may show at all (both web billing switches on for this person,
 * the country offered, no region gate; lib/funnel/server.ts); the free path is always there.
 * Returning from Stripe with `?checkout=cancelled` shows the same page with no extra prompt.
 * `web_funnel` off: redirects to /register with the same query. No pixel loads here.
 */
export default async function StartCheckoutPage({ searchParams }: Props) {
  await requireWebFunnel(searchParams);
  const paid = await funnelPaidStep();
  return <CheckoutStep paidStepAllowed={paid.allowed} />;
}

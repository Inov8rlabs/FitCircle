import type { Metadata } from 'next';

import { RevealStep } from '@/components/funnel/RevealStep';
import type { PageSearchParams } from '@/lib/funnel/links';
import { fitzyPlanUpdateOn, requireWebFunnel } from '@/lib/funnel/server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Your 21-day Blueprint · FitCircle',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<PageSearchParams> };

/**
 * /start/plan: the Blueprint reveal (docs/CONVERSION_SPRINT_SPEC.md §5.3). Public, by exact match
 * in the middleware; computed in the browser from the quiz answers. The one server decision is
 * whether the reveal may say that Fitzy rebuilds a plan (resolvePaywallHighlights for a
 * signed-out web visitor). `web_funnel` off: redirects to /register with the same query.
 */
export default async function StartPlanPage({ searchParams }: Props) {
  await requireWebFunnel(searchParams);
  return <RevealStep fitzyPlanUpdate={await fitzyPlanUpdateOn()} />;
}

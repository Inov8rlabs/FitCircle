import type { Metadata } from 'next';

import { FinishStep } from '@/components/funnel/FinishStep';
import type { PageSearchParams } from '@/lib/funnel/links';
import { requireWebFunnel } from '@/lib/funnel/server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Finish your Blueprint · FitCircle',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<PageSearchParams> };

/**
 * /start/finish: the health-data consent, the commitment and the optional body details
 * (docs/CONVERSION_SPRINT_SPEC.md §5.4). Signed in. This page has form fields, so no pixel is
 * mounted here. `web_funnel` off: redirects to /register with the same query.
 */
export default async function StartFinishPage({ searchParams }: Props) {
  await requireWebFunnel(searchParams);
  return <FinishStep />;
}

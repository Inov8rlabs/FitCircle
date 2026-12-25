import type { Metadata } from 'next';

import { QuizStep } from '@/components/funnel/QuizStep';
import type { PageSearchParams } from '@/lib/funnel/links';
import { requireWebFunnel } from '@/lib/funnel/server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Build your 21-day Blueprint · FitCircle',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<PageSearchParams> };

/**
 * /start: the web funnel's quiz (docs/CONVERSION_SPRINT_SPEC.md §5.2). Public, by exact match in
 * the middleware. Kill switch `web_funnel`, resolved on the server for a signed-out web visitor:
 * off, the page redirects to /register with the same query. No pixel loads here.
 */
export default async function StartQuizPage({ searchParams }: Props) {
  await requireWebFunnel(searchParams);
  return <QuizStep />;
}

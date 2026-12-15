'use client';

import { Analytics } from '@vercel/analytics/next';

import { vercelBeforeSend } from '@/lib/analytics/landing-privacy';

/**
 * Vercel Web Analytics (cookie-free) with ad landing privacy: page loads that came through an ad
 * landing page report the URL without its query or hash (UTMs, OpenAI's click id). A client
 * component because beforeSend is a function.
 */
export function VercelAnalytics() {
  return <Analytics beforeSend={vercelBeforeSend} />;
}

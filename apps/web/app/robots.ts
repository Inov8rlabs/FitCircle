import type { MetadataRoute } from 'next';

export const SITE_URL = 'https://www.fitcircle.ai';

/**
 * Signed-in and utility areas crawlers should skip. Prefix rules: '/food-log' covers the signed-in
 * food log only (the public landing page is /photo-food-log). /c/ campaign pages stay crawlable;
 * personal invite pages (/i/, /join/) don't.
 */
export const DISALLOWED_PATHS = [
  '/api/',
  '/admin',
  '/auth',
  '/dashboard',
  '/settings',
  '/profile',
  '/onboarding',
  '/fitcircles',
  '/challenges',
  '/daily-challenge',
  '/food-log',
  '/beverage-log',
  '/exercise-log',
  '/body-composition',
  '/momentum',
  '/streaks',
  '/upgrade',
  '/welcome',
  '/invite',
  '/i/',
  '/join/',
  '/get',
  '/open',
  '/not-available',
] as const;

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: [...DISALLOWED_PATHS] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}

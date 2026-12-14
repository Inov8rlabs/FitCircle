import type { MetadataRoute } from 'next';

import { CHATGPT_CAMPAIGNS } from '@/lib/ad-landing/campaigns';

import { SITE_URL } from './robots';

type Entry = MetadataRoute.Sitemap[number];

/** Public marketing and legal pages. Ad landing pages join while `live` (/workouts waits for 1.2.0). */
export default function sitemap(): MetadataRoute.Sitemap {
  const page = (path: string, priority: number, changeFrequency: Entry['changeFrequency']): Entry => ({
    url: `${SITE_URL}${path === '/' ? '' : path}`,
    changeFrequency,
    priority,
  });

  const landing = Object.values(CHATGPT_CAMPAIGNS)
    .filter((c) => c.live)
    .map((c) => page(c.path, 0.8, 'monthly'));

  return [
    page('/', 1, 'weekly'),
    ...landing,
    page('/support', 0.5, 'monthly'),
    page('/privacy', 0.3, 'yearly'),
    page('/terms', 0.3, 'yearly'),
    page('/privacy-choices', 0.2, 'yearly'),
  ];
}

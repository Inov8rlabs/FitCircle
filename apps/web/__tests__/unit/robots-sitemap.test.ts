import { describe, expect, it } from 'vitest';

import { CHATGPT_CAMPAIGNS, WORKOUTS_LANDING_LIVE } from '../../app/lib/ad-landing/campaigns';
import robots, { DISALLOWED_PATHS } from '../../app/robots';
import sitemap from '../../app/sitemap';

describe('robots.txt', () => {
  const r = robots();
  const rule = Array.isArray(r.rules) ? r.rules[0] : r.rules;

  it('allows the site, points at the sitemap', () => {
    expect(rule.userAgent).toBe('*');
    expect(rule.allow).toBe('/');
    expect(r.sitemap).toBe('https://www.fitcircle.ai/sitemap.xml');
  });

  it('disallows the API and signed-in areas', () => {
    for (const path of ['/api/', '/admin', '/dashboard', '/settings', '/profile', '/onboarding', '/food-log', '/fitcircles', '/i/', '/join/']) {
      expect(rule.disallow).toContain(path);
    }
  });

  it('never blocks the marketing or ad landing pages (crawlers must see /workouts noindex)', () => {
    const blocked = (path: string) => DISALLOWED_PATHS.some((d) => path.startsWith(d));
    for (const path of ['/', '/new-year', '/photo-food-log', '/workouts', '/support', '/privacy', '/terms', '/privacy-choices', '/c/fresh-start']) {
      expect(blocked(path), path).toBe(false);
    }
  });
});

describe('sitemap.xml', () => {
  const urls = sitemap().map((e) => e.url);

  it('lists the public marketing pages and the live ad landing pages', () => {
    expect(urls).toEqual(
      expect.arrayContaining([
        'https://www.fitcircle.ai',
        'https://www.fitcircle.ai/new-year',
        'https://www.fitcircle.ai/photo-food-log',
        'https://www.fitcircle.ai/support',
        'https://www.fitcircle.ai/privacy',
        'https://www.fitcircle.ai/terms',
      ])
    );
  });

  it('leaves /workouts out while it is noindex', () => {
    expect(urls.includes('https://www.fitcircle.ai/workouts')).toBe(WORKOUTS_LANDING_LIVE);
    expect(CHATGPT_CAMPAIGNS.workouts.live).toBe(WORKOUTS_LANDING_LIVE);
  });

  it('lists nothing behind sign-in or under /api', () => {
    for (const u of urls) {
      const path = new URL(u).pathname;
      expect(DISALLOWED_PATHS.some((d) => path.startsWith(d)), path).toBe(false);
    }
  });
});

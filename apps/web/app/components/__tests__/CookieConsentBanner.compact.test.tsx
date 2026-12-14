import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let pathname = '/';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));
vi.mock('@/lib/supabase', () => ({ createBrowserSupabase: () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }) }));

import { CookieConsentBanner } from '../CookieConsentBanner';

async function showBanner() {
  render(<CookieConsentBanner />);
  await act(async () => {
    vi.advanceTimersByTime(600);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  document.cookie = 'fc_consent=;max-age=0;path=/';
  document.documentElement.style.removeProperty('--fc-consent-h');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('CookieConsentBanner on ad landing pages', () => {
  it.each(['/new-year', '/photo-food-log', '/workouts'])('is the one-line version on %s, with both choices', async (path) => {
    pathname = path;
    await showBanner();
    const banner = screen.getByTestId('cookie-consent-banner');
    expect(banner.dataset.compact).toBe('true');
    expect(screen.queryByText('We value your privacy')).toBeNull();
    expect(screen.getByText(/measure our ads/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Customize/ })).toBeInTheDocument();
  });

  it('keeps the full banner everywhere else', async () => {
    pathname = '/';
    await showBanner();
    expect(screen.getByTestId('cookie-consent-banner').dataset.compact).toBe('false');
    expect(screen.getByText('We value your privacy')).toBeInTheDocument();
  });

  it('publishes its height as --fc-consent-h while open', async () => {
    pathname = '/new-year';
    await showBanner();
    expect(document.documentElement.style.getPropertyValue('--fc-consent-h')).toMatch(/^\d+px$/);
  });
});

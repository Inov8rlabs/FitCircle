/**
 * The two joins around the web funnel (docs/CONVERSION_SPRINT_SPEC.md §5.1, §5.4): the ad landing
 * pages link to the quiz only while `web_funnel` is on, and a funnel sign-up through the real auth
 * store tells the server so (its confirmation link then lands on /start/ready).
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as RemoteConfigModule from '@/lib/remote-config';
import NewYearPage from '@/new-year/page';
import { useAuthStore } from '@/stores/auth-store';

import { FUNNEL_ON, type RemoteConfigState } from './funnel-test-kit';

const config = vi.hoisted((): RemoteConfigState => {
  // The auth store picks its storage up on import; this environment's localStorage has no methods.
  const items = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    },
  });
  return { values: {}, calls: [] };
});
vi.mock('@/lib/remote-config', async (original) => {
  const kit = await import('./funnel-test-kit');
  return kit.remoteConfigDouble(await original<typeof RemoteConfigModule>(), config);
});
// The global setup's next/image mock returns a plain object React can't render.
vi.mock('next/image', () => ({ default: ({ alt }: { alt?: string }) => <span>{alt}</span> }));
// An async server component: not renderable here, and not part of these links.
vi.mock('@/components/app-links/QrCode', () => ({ QrCode: () => null }));
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers({ 'user-agent': 'iPhone' })) }));

beforeEach(() => {
  config.values = {};
  config.calls = [];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function signupLinks(): Promise<(string | null)[]> {
  const { AdLanding } = await import('@/components/ad-landing/AdLanding');
  const page = (await NewYearPage({ searchParams: Promise.resolve({}) } as never)) as { props: Parameters<typeof AdLanding>[0] };
  const { container } = render(await AdLanding(page.props));
  return [...container.querySelectorAll('[data-testid^="lp-signup-"]')].map((a) => a.getAttribute('href'));
}

describe('"Start free" on an ad landing page', () => {
  it('opens the sign-up form at the defaults, on all three buttons', async () => {
    expect(await signupLinks()).toEqual(Array(3).fill('/register?lp=new_year'));
  });
  it('opens the quiz while web_funnel is on, on all three buttons', async () => {
    config.values = { ...FUNNEL_ON };
    expect(await signupLinks()).toEqual(Array(3).fill('/start?lp=new_year'));
  });
  it('the master switch turns it off again', async () => {
    config.values = { ...FUNNEL_ON, conversion_sprint_enabled: 'off' };
    expect(await signupLinks()).toEqual(Array(3).fill('/register?lp=new_year'));
  });
});

describe('sign-up through the real auth store', () => {
  const person = { email: 'user@example.com', password: 'not-a-real-password', name: 'Test', username: 'test' };
  async function postedBody(extra: { flow?: 'funnel' }): Promise<Record<string, unknown>> {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response(JSON.stringify({ error: 'stop here' }), { status: 400 })));
    vi.stubGlobal('fetch', fetchMock);
    await useAuthStore.getState().register({ ...person, ...extra }).catch(() => undefined);
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/auth/register');
    return JSON.parse(String(call?.[1]?.body)) as Record<string, unknown>;
  }
  it("posts flow: 'funnel' for a funnel sign-up", async () => {
    expect(await postedBody({ flow: 'funnel' })).toMatchObject({ email: person.email, flow: 'funnel' });
  });
  it('posts no flow for any other sign-up', async () => {
    expect(await postedBody({})).not.toHaveProperty('flow');
  });
});

import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: () => Promise.resolve({ data: { user: session.user } }) } }),
}));

import { isPublicExactPath, isPublicPath, middleware, PUBLIC_EXACT_ROUTES } from '../../middleware';

describe('middleware isPublicPath', () => {
  it.each([
    '/invite/unsubscribe',
    '/invite/unsubscribe/',
    '/i/MAYA7K2',
    '/i/MAYA7K2/og',
    '/join/FITAB12CD',
    '/join/FITAB12CD/og',
    '/.well-known/apple-app-site-association',
    '/register',
    '/',
    '/get',
    '/open',
    '/welcome/app',
    '/new-year',
    '/photo-food-log',
    '/workouts',
  ])('%s is public', (path) => {
    expect(isPublicPath(path)).toBe(true);
  });

  it.each(['/invite', '/invite/', '/invite/unsubscribe-other', '/inviteX', '/ideas', '/dashboard', '/getaway', '/opener', '/welcome', '/food-log'])(
    '%s requires sign-in',
    (path) => {
      expect(isPublicPath(path)).toBe(false);
    }
  );
});

/**
 * The web funnel (docs/CONVERSION_SPRINT_SPEC.md §5.8): the quiz and the reveal are public by exact
 * match; the four pages after sign-up send a signed-out visitor to sign in and back.
 */
describe('middleware: web funnel', () => {
  const visit = (path: string) => middleware(new NextRequest(`https://www.fitcircle.ai${path}`, { headers: { 'x-vercel-ip-country': 'US' } }));

  // jsdom replaces the global Headers; NextResponse.next() accepts only the class NextRequest itself uses.
  beforeAll(() => void vi.stubGlobal('Headers', new NextRequest('https://www.fitcircle.ai/').headers.constructor));
  afterAll(() => void vi.unstubAllGlobals());
  beforeEach(() => {
    session.user = null;
  });

  it('exactly two funnel paths are public, and isPublicPath knows neither (it would open every sub-path)', () => {
    expect(PUBLIC_EXACT_ROUTES).toEqual(['/start', '/start/plan']);
    for (const path of ['/start', '/start/plan', '/start/ready', '/start/checkout']) expect(isPublicPath(path)).toBe(false);
    for (const path of ['/start/', '/start/plan/', '/start/plan/x', '/startX', '/start/ready']) expect(isPublicExactPath(path)).toBe(false);
  });

  it.each(['/start', '/start/plan', '/start?lp=food_log&lpt=1'])('%s opens for a signed-out visitor', async (path) => {
    const res = await visit(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it.each(['/start/ready', '/start/finish', '/start/checkout', '/start/done'])('%s sends a signed-out visitor to /login?returnUrl', async (path) => {
    const res = await visit(path);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`https://www.fitcircle.ai/login?returnUrl=${encodeURIComponent(path)}`);
  });

  it('the return from Stripe keeps its session id through sign-in; anything else in the query is dropped', async () => {
    const back = async (path: string) => new URL((await visit(path)).headers.get('location') ?? '').searchParams.get('returnUrl');
    expect(await back('/start/done?session_id=cs_test_a1B2c3D4e5F6')).toBe('/start/done?session_id=cs_test_a1B2c3D4e5F6');
    expect(await back('/start/done?session_id=not/an/id&x=1')).toBe('/start/done');
    expect(await back('/start/checkout?session_id=cs_test_a1B2c3D4e5F6')).toBe('/start/checkout');
  });

  it.each(['/start/ready', '/start/finish', '/start/checkout', '/start/done'])('%s opens for a signed-in person', async (path) => {
    session.user = { id: 'user-a' };
    expect((await visit(path)).status).toBe(200);
  });
});

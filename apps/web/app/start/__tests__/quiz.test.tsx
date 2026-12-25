/**
 * /start: the kill switch of the whole funnel and the quiz (docs/CONVERSION_SPRINT_SPEC.md §5, §5.2).
 *
 * The switch is the real ConversionFlags over a remote-config double, so "default off", the
 * master and the context it is resolved with (a signed-out web visitor) are all checked.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rc: { values: {} as Record<string, unknown>, calls: [] as Array<{ key: string; ctx: unknown }> },
  router: { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() },
  track: vi.fn(),
  fetch: vi.fn((input: unknown) => Promise.reject(new Error(`unexpected request ${String(input)}`))),
}));

// The global setup's next/image mock returns a plain object React can't render.
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/navigation', async () => {
  const { redirectDouble } = await import('./funnel-test-kit');
  return { useRouter: () => h.router, usePathname: () => '/start', useSearchParams: () => new URLSearchParams(), redirect: redirectDouble };
});
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock('@/lib/supabase-server', () => ({ createServerSupabase: () => Promise.resolve({ auth: { getUser: () => Promise.resolve({ data: { user: null } }) } }) }));
// The reveal's highlight reads one feature gate: answered here, never by a database.
vi.mock('@/lib/supabase-admin', () => ({
  createAdminSupabase: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) }),
  }),
}));
vi.mock('@/lib/remote-config', async (original) => {
  const { remoteConfigDouble } = await import('./funnel-test-kit');
  return remoteConfigDouble(await original<typeof RemoteConfigModule>(), h.rc);
});
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track: h.track, setUserProperties: vi.fn() },
}));

import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import { SIGNUP_HANDOFF_KEY } from '@/lib/ad-landing/signup-handoff';
import type * as AnalyticsModule from '@/lib/analytics';
import { clearFunnelDraft, FUNNEL_STORAGE_KEY } from '@/lib/funnel/answers';
import type * as RemoteConfigModule from '@/lib/remote-config';
import { codeDefault } from '@/lib/remote-config';

import * as checkoutModule from '../checkout/page';
import * as doneModule from '../done/page';
import * as finishModule from '../finish/page';
import * as quizModule from '../page';
import * as planModule from '../plan/page';
import * as readyModule from '../ready/page';

import { cookieConsent, formFields, FUNNEL_ON, pixelCalls, pixelScripts, redirectOf, resetPixel } from './funnel-test-kit';

const MODULES = [
  ['/start', quizModule],
  ['/start/plan', planModule],
  ['/start/ready', readyModule],
  ['/start/finish', finishModule],
  ['/start/checkout', checkoutModule],
  ['/start/done', doneModule],
] as const;
const PAGES = MODULES.map(([path, mod]) => [path, mod.default] as const);
const QuizPage = quizModule.default;

const params = (query: Record<string, string | string[] | undefined> = {}) => ({ searchParams: Promise.resolve(query) });
const stored = () => JSON.parse(window.sessionStorage.getItem(FUNNEL_STORAGE_KEY) ?? 'null') as Record<string, unknown> | null;
const events = (name: string) => h.track.mock.calls.map(([payload]) => payload as { name: string; properties: Record<string, unknown> }).filter((e) => e.name === name);

async function renderQuiz(url = '/start') {
  window.history.replaceState(null, '', url);
  h.rc.values = { ...FUNNEL_ON };
  render(await QuizPage(params()));
}

const tap = (value: string | number) => fireEvent.click(screen.getByTestId(`quiz-option-${value}`));

beforeEach(() => {
  h.rc.values = {};
  h.rc.calls.length = 0;
  h.router.push.mockClear();
  h.router.replace.mockClear();
  h.track.mockClear();
  window.sessionStorage.clear();
  clearFunnelDraft();
  cookieConsent(null);
  resetPixel(OPENAI_PIXEL_SRC);
  window.history.replaceState(null, '', '/start');
  // The quiz makes no request at all: any request fails the test that made it.
  vi.stubGlobal('fetch', h.fetch);
  h.fetch.mockClear();
});
afterEach(() => {
  expect(h.fetch).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cookieConsent(null);
});

describe('kill switch web_funnel', () => {
  it('is off by default in code, and the master is on by default', () => {
    expect(codeDefault('web_funnel')).toBe('off');
    expect(codeDefault('conversion_sprint_enabled')).not.toBe('off');
  });

  it.each(PAGES)('%s redirects to /register with the same query while the switch is at its default', async (_path, Page) => {
    expect(await redirectOf(() => Page(params()))).toBe('/register');
    expect(await redirectOf(() => Page(params({ lp: 'food_log', lpt: '1' })))).toBe('/register?lp=food_log&lpt=1');
    expect(await redirectOf(() => Page(params({ ref: 'ABCD1234', circle: 'WXYZ9876', session_id: 'cs_test_a1B2c3D4e5' })))).toBe(
      '/register?ref=ABCD1234&circle=WXYZ9876&session_id=cs_test_a1B2c3D4e5'
    );
  });

  it.each(PAGES)('%s redirects when web_funnel is on but the master switch is off', async (_path, Page) => {
    h.rc.values = { conversion_sprint_enabled: 'off', web_funnel: 'on' };
    expect(await redirectOf(() => Page(params({ lp: 'workouts' })))).toBe('/register?lp=workouts');
  });

  it.each(PAGES)('%s redirects for any value of the switch that is not exactly "on"', async (_path, Page) => {
    for (const value of ['off', 'ON', 'true', '']) {
      h.rc.values = { conversion_sprint_enabled: 'on', web_funnel: value };
      expect(await redirectOf(() => Page(params())), value).toBe('/register');
    }
  });

  it('with the switch on, /start renders the quiz', async () => {
    h.rc.values = { ...FUNNEL_ON };
    expect(await redirectOf(() => QuizPage(params({ lp: 'food_log' })))).toBeNull();
  });

  it('is resolved for a signed-out web visitor on every page, signed in or not', async () => {
    h.rc.values = { ...FUNNEL_ON };
    for (const [, Page] of PAGES) await redirectOf(() => Page(params()));
    const reads = h.rc.calls.filter((call) => call.key === 'web_funnel');
    expect(reads).toHaveLength(PAGES.length);
    for (const read of reads) expect(read.ctx).toEqual({ userId: null, platform: 'web' });
    for (const read of h.rc.calls.filter((call) => call.key === 'conversion_sprint_enabled')) expect(read.ctx).toMatchObject({ userId: null, platform: 'web' });
  });

  it('the pages are not indexed and are rendered per request', () => {
    for (const [path, mod] of MODULES) {
      expect(mod.metadata.robots, path).toEqual({ index: false, follow: false });
      expect(mod.dynamic, path).toBe('force-dynamic');
    }
  });
});

describe('the quiz', () => {
  it('asks one question per screen with progress "1 of 5", and has no form field', async () => {
    await renderQuiz();
    expect(screen.getByTestId('quiz-progress').textContent).toBe('1 of 5');
    expect(screen.getByTestId('quiz-question').textContent).toBe('What do you want most from the next 21 days?');
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Lose weight', 'Build muscle', 'Stay active', 'Eat better']);
    expect(formFields()).toHaveLength(0);
    expect(screen.queryByTestId('quiz-back')).toBeNull();
  });

  it('options carry icon components, never emoji', async () => {
    await renderQuiz();
    for (const option of screen.getAllByRole('button')) expect(option.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it('five taps store the answers under fc_funnel_v1 and open the reveal, with nothing in the URL', async () => {
    await renderQuiz();
    tap('eat_healthier');
    expect(screen.getByTestId('quiz-progress').textContent).toBe('2 of 5');
    expect(screen.getByTestId('quiz-question').textContent).toBe('What usually gets in the way?');
    tap('schedule');
    expect(screen.getByTestId('quiz-question').textContent).toBe('Where will you train?');
    tap('home_dumbbells');
    expect(screen.getByTestId('quiz-question').textContent).toBe('How many days a week?');
    expect(screen.getAllByRole('button', { name: /days a week$/ }).map((b) => b.getAttribute('aria-label'))).toEqual([
      '2 days a week',
      '3 days a week',
      '4 days a week',
      '5 days a week',
      '6 days a week',
    ]);
    tap(5);
    expect(screen.getByTestId('quiz-progress').textContent).toBe('5 of 5');
    expect(screen.getByTestId('quiz-question').textContent).toBe('How active are you day to day?');
    expect(h.router.push).not.toHaveBeenCalled();
    tap('moderate');

    expect(stored()).toEqual({ v: 1, goal: 'eat_healthier', obstacle: 'schedule', equipment: 'home_dumbbells', daysPerWeek: 5, activity: 'moderate', landing: null, tagged: false });
    expect(h.router.push).toHaveBeenCalledTimes(1);
    expect(h.router.push).toHaveBeenCalledWith('/start/plan');
    expect(window.location.search).toBe('');
  });

  it('Back shows the earlier question with the answer already given', async () => {
    await renderQuiz();
    tap('build_muscle');
    tap('alone');
    fireEvent.click(screen.getByTestId('quiz-back'));
    expect(screen.getByTestId('quiz-progress').textContent).toBe('2 of 5');
    expect(screen.getByTestId('quiz-option-alone').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('quiz-option-logging').getAttribute('aria-pressed')).toBe('false');
    tap('workouts');
    expect(stored()).toMatchObject({ goal: 'build_muscle', obstacle: 'workouts' });
  });

  it('keeps the landing page key and the tagged flag of the visit, and nothing else from the query', async () => {
    await renderQuiz('/start?lp=food_log&lpt=1&utm_campaign=winter&email=someone%40example.test');
    tap('stay_active');
    expect(stored()).toMatchObject({ goal: 'stay_active', landing: 'food_log', tagged: true });
    expect(JSON.stringify(stored())).not.toMatch(/winter|someone/);
  });

  it('an unknown landing key is ignored', async () => {
    await renderQuiz('/start?lp=not_a_page&lpt=1');
    tap('stay_active');
    expect(stored()).toMatchObject({ landing: null, tagged: false });
  });

  it('reports each screen once and the completed quiz with product enums only', async () => {
    await renderQuiz('/start?lp=workouts');
    tap('lose_weight');
    tap('logging');
    tap('bodyweight');
    tap(2);
    tap('very_active');

    expect(events('Web Funnel Step Viewed').map((e) => e.properties)).toEqual(
      ['quiz_goal', 'quiz_obstacle', 'quiz_place', 'quiz_days', 'quiz_activity'].map((step) => ({ step, tagged: false, landing: 'workouts' }))
    );
    expect(events('Web Funnel Quiz Completed').map((e) => e.properties)).toEqual([{ goal: 'lose_weight', obstacle: 'logging', equipment: 'bodyweight', days_per_week: 2 }]);
    // The activity answer is not sent, and nothing else is.
    expect(h.track).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(h.track.mock.calls)).not.toContain('very_active');
    expect(Object.keys(events('Web Funnel Quiz Completed')[0].properties).sort()).toEqual(['days_per_week', 'equipment', 'goal', 'obstacle']);
  });

  it('a visit that did not begin on a landing page reports no landing', async () => {
    await renderQuiz();
    expect(events('Web Funnel Step Viewed').map((e) => e.properties)).toEqual([{ step: 'quiz_goal', tagged: false }]);
  });

  it('loads no pixel, even with marketing consent, a pixel id and a pending sign-up note', async () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', 'trial_started');
    cookieConsent({ analytics: true, marketing: true });
    window.sessionStorage.setItem(SIGNUP_HANDOFF_KEY, JSON.stringify({ page: 'food_log', at: Date.now() }));
    await renderQuiz('/start?lp=food_log&lpt=1');
    tap('stay_active');
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
    expect(pixelCalls()).toEqual([]);
    // The note is left for the page that reports it.
    expect(window.sessionStorage.getItem(SIGNUP_HANDOFF_KEY)).not.toBeNull();
  });
});

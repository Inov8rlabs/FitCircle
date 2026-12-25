/**
 * /start/plan: the Blueprint reveal (docs/CONVERSION_SPRINT_SPEC.md §5.3). The plan engines, the
 * quiz storage and the highlight rules are the real ones; remote config and the one feature gate
 * the highlight reads are doubles.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rc: { values: {} as Record<string, unknown>, calls: [] as Array<{ key: string; ctx: unknown }> },
  gateTier: null as string | null,
  router: { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() },
  track: vi.fn(),
  fetch: vi.fn((input: unknown) => Promise.reject(new Error(`unexpected request ${String(input)}`))),
}));

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/navigation', async () => {
  const { redirectDouble } = await import('./funnel-test-kit');
  return { useRouter: () => h.router, usePathname: () => '/start/plan', useSearchParams: () => new URLSearchParams(), redirect: redirectDouble };
});
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock('@/lib/supabase-server', () => ({ createServerSupabase: () => Promise.reject(new Error('the reveal reads no session')) }));
vi.mock('@/lib/supabase-admin', () => ({
  createAdminSupabase: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: h.gateTier ? { required_tier: h.gateTier } : null, error: null }) }) }),
    }),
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
import { clearFunnelDraft, funnelPlan, type FunnelObstacle } from '@/lib/funnel/answers';
import type * as RemoteConfigModule from '@/lib/remote-config';

import StartPlanPage from '../plan/page';

import { ANSWERS, cookieConsent, formFields, FUNNEL_ON, links, pixelScripts, resetPixel, storeDraft } from './funnel-test-kit';

const renderPlan = async () => render(await StartPlanPage({ searchParams: Promise.resolve({}) }));
const block = () => screen.getByTestId('reveal-feature');

beforeEach(() => {
  h.rc.values = { ...FUNNEL_ON };
  h.rc.calls.length = 0;
  h.gateTier = 'premium';
  h.router.push.mockClear();
  h.router.replace.mockClear();
  h.track.mockClear();
  h.fetch.mockClear();
  window.sessionStorage.clear();
  clearFunnelDraft();
  cookieConsent(null);
  resetPixel(OPENAI_PIXEL_SRC);
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => {
  expect(h.fetch).not.toHaveBeenCalled(); // the reveal is computed in the browser
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cookieConsent(null);
});

describe('the reveal', () => {
  it('shows the Blueprint of the answers: workout, days, minutes, workouts in 21 days, steps', async () => {
    storeDraft();
    await renderPlan();
    const { blueprint } = funnelPlan(ANSWERS);
    expect(screen.getByTestId('reveal-title').textContent).toBe('Your 21-day Blueprint');
    expect(document.body.textContent).toContain(blueprint.headline);
    expect(screen.getByTestId('blueprint-workout').textContent).toContain(blueprint.workout.name);
    // A workout plan stays out of session replay.
    expect(screen.getByTestId('blueprint-rows').className).toContain('amp-block');
    expect(screen.getByTestId('blueprint-workout').textContent).toContain(`4 days a week, ${blueprint.workout.sessionMinutes} minutes a session`);
    expect(screen.getByTestId('blueprint-workouts-total').textContent).toBe(`${blueprint.targets.workoutsIn21Days} workouts in 21 days`);
    expect(screen.getByTestId('blueprint-steps').textContent).toContain(blueprint.targets.dailySteps.toLocaleString('en-US'));
  });

  it('calories and protein are locked: the engine’s reference-body numbers appear nowhere', async () => {
    storeDraft();
    await renderPlan();
    const { targets, personal } = funnelPlan(ANSWERS);
    expect(personal).toBe(false);
    for (const [id, label] of [
      ['blueprint-calories', 'Daily calories'],
      ['blueprint-protein', 'Daily protein'],
    ]) {
      const row = screen.getByTestId(id);
      expect(row.getAttribute('data-locked')).toBe('true');
      expect(row.textContent).toBe(`${label}Add your height and weight after sign-up to see your number.`);
      expect(row.textContent).not.toMatch(/\d/);
    }
    const text = document.body.textContent ?? '';
    expect(text).not.toContain(targets.calories.toLocaleString('en-US'));
    expect(text).not.toContain(String(targets.calories));
    expect(text).not.toMatch(/\d\s?(?:kcal|g)\b/);
  });

  it.each([
    ['logging', 'Snap a photo. Calories and macros are counted for you.'],
    ['workouts', 'Every session is planned, with video demos to follow.'],
    ['alone', 'Join a 21-day Circle and keep each other going.'],
    ['schedule', 'Tell Fitzy what changed and your plan is rebuilt around it.'],
  ] as Array<[FunnelObstacle, string]>)('answer %s gets its one feature block', async (obstacle, text) => {
    storeDraft({ ...ANSWERS, obstacle });
    await renderPlan();
    expect(screen.getAllByTestId('reveal-feature')).toHaveLength(1);
    expect(block().textContent).toBe(text);
  });

  it.each([
    ['the Fitzy tile switch is off', () => void (h.rc.values = { ...FUNNEL_ON, paywall_fitzy_tile: 'off' })],
    ['the Fitzy plans gate is not live', () => void (h.gateTier = 'free')],
    ['the gate row is missing', () => void (h.gateTier = null)],
    ['Fitzy plans are switched off', () => vi.stubEnv('WORKOUTS_AI_ENABLED', 'false')],
  ])('the schedule block falls back to the workouts block when %s', async (_why, arrange) => {
    arrange();
    storeDraft({ ...ANSWERS, obstacle: 'schedule' });
    await renderPlan();
    expect(block().getAttribute('data-block')).toBe('workouts');
    expect(document.body.textContent).not.toMatch(/fitzy/i);
  });

  it('the highlight is resolved for a signed-out web visitor', async () => {
    storeDraft();
    await renderPlan();
    const reads = h.rc.calls.filter((c) => c.key === 'paywall_fitzy_tile');
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read.ctx).toMatchObject({ userId: null, platform: 'web' });
  });

  it('"Save my Blueprint" carries the page key and the funnel flag, never an answer', async () => {
    storeDraft({ ...ANSWERS, landing: 'food_log', tagged: true });
    await renderPlan();
    const save = screen.getByTestId('reveal-save');
    expect(save.textContent).toBe('Save my Blueprint');
    expect(save.getAttribute('href')).toBe('/register?lp=food_log&lpt=1&flow=funnel');
    expect(document.body.textContent).toContain('Free account. No card needed to save your plan.');
    expect(links().join(' ')).not.toMatch(/build_muscle|full_gym|moderate|logging/);
  });

  it('a visit without a landing page still carries the funnel flag', async () => {
    storeDraft();
    await renderPlan();
    expect(screen.getByTestId('reveal-save').getAttribute('href')).toBe('/register?flow=funnel');
  });

  it.each([
    ['no answers', null],
    ['one answer missing', { ...ANSWERS, activity: null }],
    ['a value that is not an option', { ...ANSWERS, goal: 'get_rich' as never }],
  ])('with %s the visitor is sent to the quiz and nothing is shown', async (_what, draft) => {
    if (draft) storeDraft(draft);
    await renderPlan();
    expect(h.router.replace).toHaveBeenCalledTimes(1);
    expect(h.router.replace).toHaveBeenCalledWith('/start');
    expect(screen.queryByTestId('reveal-title')).toBeNull();
    expect(h.track).not.toHaveBeenCalled();
  });

  it('reports the step once, with no answer in it', async () => {
    storeDraft({ ...ANSWERS, landing: 'workouts' });
    await renderPlan();
    expect(h.track.mock.calls.map(([e]) => e as unknown)).toEqual([expect.objectContaining({ name: 'Web Funnel Step Viewed', properties: { step: 'reveal', tagged: false, landing: 'workouts' } })]);
  });

  it('has no form field and loads no pixel, even with marketing consent and a pending sign-up note', async () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', 'trial_started');
    cookieConsent({ analytics: true, marketing: true });
    window.sessionStorage.setItem(SIGNUP_HANDOFF_KEY, JSON.stringify({ page: 'food_log', at: Date.now() }));
    storeDraft();
    await renderPlan();
    expect(formFields()).toHaveLength(0);
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
    expect(window.sessionStorage.getItem(SIGNUP_HANDOFF_KEY)).not.toBeNull();
  });
});

/**
 * /start/finish: health-data consent, commitment, optional body details
 * (docs/CONVERSION_SPRINT_SPEC.md §5.4). The entitlements store, the consent client and the
 * commitment client are the real ones over a `fetch` double, and every body sent is parsed by the
 * schema of the route that receives it.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rc: { values: {} as Record<string, unknown>, calls: [] as Array<{ key: string; ctx: unknown }> },
  track: vi.fn(),
}));

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}));
vi.mock('next/navigation', async () => {
  const { redirectDouble } = await import('./funnel-test-kit');
  return { useRouter: () => ({}), usePathname: () => '/start/finish', useSearchParams: () => new URLSearchParams(), redirect: redirectDouble };
});
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock('@/lib/supabase-server', () => ({ createServerSupabase: () => Promise.reject(new Error('not read here')) }));
vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@/stores/auth-store', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: { id: 'user-a' }, token: 'tok' })) };
});
vi.mock('@/lib/remote-config', async (original) => {
  const { remoteConfigDouble } = await import('./funnel-test-kit');
  return remoteConfigDouble(await original<typeof RemoteConfigModule>(), h.rc);
});
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track: h.track, setUserProperties: vi.fn() },
}));

import { resetEntitlementsStoreForTests } from '@/hooks/useEntitlements';
import { OPENAI_PIXEL_SRC } from '@/lib/ad-landing/openai-pixel';
import { SIGNUP_HANDOFF_KEY } from '@/lib/ad-landing/signup-handoff';
import type * as AnalyticsModule from '@/lib/analytics';
import { clearFunnelDraft, funnelPlan, FUNNEL_STORAGE_KEY } from '@/lib/funnel/answers';
import { commitmentSaveSchema } from '@/lib/onboarding/blueprint';
import type * as RemoteConfigModule from '@/lib/remote-config';
import { updateProfileSchema } from '@/lib/validation/profile-validation';

import StartFinishPage from '../finish/page';

import {
  ANSWERS,
  commitmentView,
  consentsBody,
  cookieConsent,
  entitlementsOf,
  envelope,
  fakeServer,
  fetchOver,
  FUNNEL_ON,
  json,
  links,
  pixelScripts,
  resetPixel,
  restoreLocation,
  settle,
  storeDraft,
  stubLocation,
  type FakeServer,
} from './funnel-test-kit';

let server: FakeServer;
let fetchMock: ReturnType<typeof fetchOver>;
let nav: ReturnType<typeof stubLocation>;
/** What the server holds. */
let consent: boolean | null;
let saved: ReturnType<typeof commitmentView> | null;

const writes = () =>
  fetchMock.mock.calls
    .filter(([, init]) => init?.method && init.method !== 'GET')
    .map(([url, init]) => ({ url: url as string, method: init?.method, body: JSON.parse(init?.body as string) as Record<string, unknown> }));
const writesTo = (url: string) => writes().filter((w) => w.url === url);
const COMMITMENT = '/api/mobile/onboarding/commitment';
const PROFILE = '/api/mobile/profile';

async function open() {
  render(await StartFinishPage({ searchParams: Promise.resolve({}) }));
  await settle();
}
const click = async (id: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(id));
    await Promise.resolve();
  });
  await settle();
};
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const agree = async () => {
  fireEvent.click(screen.getByTestId('finish-consent-checkbox'));
  await click('finish-consent-agree');
};

beforeEach(() => {
  resetEntitlementsStoreForTests();
  h.rc.values = { ...FUNNEL_ON };
  h.track.mockClear();
  window.sessionStorage.clear();
  clearFunnelDraft();
  cookieConsent(null);
  resetPixel(OPENAI_PIXEL_SRC);
  consent = null;
  saved = null;
  server = fakeServer();
  server.routes['/api/consents'] = (_url, init) => {
    if (init?.method === 'POST') consent = true;
    return json(200, consentsBody(consent));
  };
  server.routes[COMMITMENT] = (_url, init) => {
    if (init?.method === 'POST') saved = commitmentView();
    return envelope({ commitment: saved });
  };
  server.routes[PROFILE] = () => envelope({ user: {} });
  fetchMock = fetchOver(server);
  vi.stubGlobal('fetch', fetchMock);
  nav = stubLocation('/start/finish');
});
afterEach(() => {
  restoreLocation();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cookieConsent(null);
});

describe('the health-data consent comes first', () => {
  it('asks with an unchecked box and saves nothing on opening', async () => {
    storeDraft();
    await open();
    expect(screen.getByTestId('funnel-finish-consent')).toBeInTheDocument();
    expect(screen.getByTestId('finish-consent-checkbox')).not.toBeChecked();
    expect(writes()).toEqual([]);
    expect(screen.queryByTestId('finish-height')).toBeNull();
  });

  it('agreeing without ticking the box saves nothing and says what to do', async () => {
    storeDraft();
    await open();
    await click('finish-consent-agree');
    expect(screen.getByTestId('finish-message').textContent).toBe('Tick the box to agree, or choose Not now.');
    expect(writes()).toEqual([]);
  });

  it('"Not now" is a link on to the plan choice: no commitment, no consent record', async () => {
    storeDraft();
    await open();
    const notNow = screen.getByTestId('finish-consent-not-now');
    expect(notNow.textContent).toBe('Not now');
    expect(notNow.getAttribute('href')).toBe('/start/checkout');
    // Equal weight beside "Agree and continue".
    expect(notNow.className).toBe(screen.getByTestId('finish-consent-agree').className);
    fireEvent.click(notNow);
    await settle();
    expect(writes()).toEqual([]);
  });

  it('the consent is recorded first, then the commitment', async () => {
    storeDraft();
    await open();
    await agree();
    expect(writes().map((w) => w.url)).toEqual(['/api/consents', COMMITMENT]);
    expect(writes()[0].body).toMatchObject({ consents: [{ type: 'health_data', granted: true }] });
    expect(screen.getByTestId('funnel-finish-details')).toBeInTheDocument();
  });

  it.each([
    ['the write fails', () => json(500, { success: false, error: { message: 'Could not save' } })],
    ['the server does not confirm it', () => json(200, consentsBody(false))],
  ])('when %s nothing else is saved', async (_why, answer) => {
    storeDraft();
    server.routes['/api/consents'] = (_url, init) => (init?.method === 'POST' ? answer() : json(200, consentsBody(null)));
    await open();
    await agree();
    expect(writes().map((w) => w.url)).toEqual(['/api/consents']);
    expect(screen.getByTestId('funnel-finish-consent')).toBeInTheDocument();
    expect(screen.getByTestId('finish-message').textContent).not.toBe('');
  });

  it('a consent that cannot be read is asked for, never assumed', async () => {
    storeDraft();
    server.routes['/api/consents'] = () => json(500, { success: false });
    await open();
    expect(screen.getByTestId('funnel-finish-consent')).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('a consent already recorded is not asked again', async () => {
    consent = true;
    storeDraft();
    await open();
    expect(writes().map((w) => w.url)).toEqual([COMMITMENT]);
    expect(screen.getByTestId('funnel-finish-details')).toBeInTheDocument();
  });
});

describe('the commitment', () => {
  it('holds the three plan answers and the matched template, as the route takes them', async () => {
    consent = true;
    storeDraft();
    await open();
    const [{ body }] = writesTo(COMMITMENT);
    expect(body).toEqual({ goal: 'build_muscle', equipment: 'full_gym', daysPerWeek: 4, templateKey: funnelPlan(ANSWERS).blueprint.workout.templateKey });
    expect(commitmentSaveSchema.parse(body)).toMatchObject(body);
  });

  it('a failed save says so, offers the way on, and can be tried again', async () => {
    consent = true;
    storeDraft();
    let fail = true;
    server.routes[COMMITMENT] = () => (fail ? json(500, { success: false, error: { message: 'x' } }) : envelope({ commitment: commitmentView() }));
    await open();
    expect(screen.getByTestId('finish-title').textContent).toBe('We could not save your plan');
    expect(screen.getByTestId('finish-save-continue').getAttribute('href')).toBe('/start/checkout');
    fail = false;
    await click('finish-save-retry');
    expect(writesTo(COMMITMENT)).toHaveLength(2);
    expect(screen.getByTestId('funnel-finish-details')).toBeInTheDocument();
  });
});

describe('answers that are not on this device', () => {
  it('asks questions 1, 3 and 4 again and saves the plan from them', async () => {
    await open();
    await agree();
    expect(document.body.textContent).toContain('We could not find your answers on this device.');
    expect(screen.getAllByRole('group').map((g) => g.querySelector('legend')?.textContent)).toEqual([
      'What do you want most from the next 21 days?',
      'Where will you train?',
      'How many days a week?',
    ]);
    expect(writesTo(COMMITMENT)).toEqual([]);
    expect(screen.getByTestId('finish-answers-continue')).toBeDisabled();
    fireEvent.click(screen.getByTestId('finish-goal-stay_active'));
    fireEvent.click(screen.getByTestId('finish-equipment-bodyweight'));
    expect(screen.getByTestId('finish-answers-continue')).toBeDisabled();
    fireEvent.click(screen.getByTestId('finish-days-3'));
    await click('finish-answers-continue');
    expect(writesTo(COMMITMENT)[0].body).toMatchObject({ goal: 'stay_active', equipment: 'bodyweight', daysPerWeek: 3 });
    expect(screen.getByTestId('funnel-finish-details')).toBeInTheDocument();
  });

  it('a commitment saved earlier names the plan: nothing is asked or saved again', async () => {
    consent = true;
    saved = commitmentView({ goal: 'stay_active', equipment: 'bodyweight', daysPerWeek: 3 });
    await open();
    expect(screen.getByTestId('funnel-finish-details')).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });
});

describe('the optional body details', () => {
  beforeEach(() => {
    consent = true;
    storeDraft();
  });

  it('"Skip for now" has the weight of "Save", saves nothing, and the rows stay locked', async () => {
    await open();
    expect(screen.getByTestId('finish-title').textContent).toBe('Two answers to finish your Blueprint');
    const skip = screen.getByTestId('finish-details-skip');
    expect(skip.textContent).toBe('Skip for now');
    expect(skip.getAttribute('href')).toBe('/start/checkout');
    expect(skip.className).toBe(screen.getByTestId('finish-details-save').className);
    for (const id of ['blueprint-calories', 'blueprint-protein']) expect(screen.getByTestId(id).getAttribute('data-locked')).toBe('true');
    expect(writesTo(PROFILE)).toEqual([]);
  });

  it('saved details unlock the person’s own numbers, and the body is only height, weight and sex', async () => {
    await open();
    fireEvent.click(screen.getByTestId('finish-units-metric'));
    type('finish-height', '181');
    type('finish-weight', '83.5');
    type('finish-sex', 'non_binary');
    await click('finish-details-save');
    const [{ body, method }] = writesTo(PROFILE);
    expect(method).toBe('PUT');
    expect(body).toEqual({ heightCm: 181, weightKg: 83.5, gender: 'non_binary' });
    expect(updateProfileSchema.parse(body)).toEqual(body);

    const plan = funnelPlan(ANSWERS, { heightCm: 181, weightKg: 83.5, sex: 'non_binary' });
    expect(plan.targets.basis).toBe('personal');
    expect(screen.getByTestId('blueprint-calories').textContent).toContain(`${plan.targets.calories.toLocaleString('en-US')} kcal`);
    expect(screen.getByTestId('blueprint-protein').textContent).toContain(`${plan.targets.proteinG} g`);
    // Health numbers are kept out of session replay.
    expect(screen.getByTestId('blueprint-calories').closest('.amp-block')).not.toBeNull();
    expect(screen.getByTestId('finish-continue').getAttribute('href')).toBe('/start/checkout');
  });

  it('feet, inches and pounds are saved in metric units', async () => {
    await open();
    fireEvent.click(screen.getByTestId('finish-units-imperial'));
    type('finish-height', '5');
    type('finish-height-inches', '11');
    type('finish-weight', '180');
    await click('finish-details-save');
    expect(writesTo(PROFILE)[0].body).toEqual({ heightCm: 180, weightKg: 81.6 });
  });

  it('a value out of range is not sent', async () => {
    await open();
    fireEvent.click(screen.getByTestId('finish-units-metric'));
    type('finish-height', '18');
    type('finish-weight', '80');
    await click('finish-details-save');
    expect(screen.getByTestId('finish-message').textContent).toBe('Check the height you entered.');
    expect(writesTo(PROFILE)).toEqual([]);
  });

  it('a failed save keeps the rows locked and says so', async () => {
    server.routes[PROFILE] = () => json(500, { success: false });
    await open();
    fireEvent.click(screen.getByTestId('finish-units-metric'));
    type('finish-height', '181');
    type('finish-weight', '80');
    await click('finish-details-save');
    expect(screen.getByTestId('finish-message').textContent).toContain('We could not save your details.');
    expect(screen.getByTestId('blueprint-calories').getAttribute('data-locked')).toBe('true');
  });

  it('height, weight and sex reach neither analytics nor the browser’s storage nor a link', async () => {
    await open();
    fireEvent.click(screen.getByTestId('finish-units-metric'));
    type('finish-height', '181');
    type('finish-weight', '83.5');
    type('finish-sex', 'female');
    await click('finish-details-save');
    const sent = h.track.mock.calls.map(([e]) => e as { name: string; properties: Record<string, unknown> });
    expect(sent.map((e) => [e.name, e.properties])).toEqual([['Web Funnel Step Viewed', { step: 'finish', tagged: false }]]);
    const kept = JSON.stringify([window.sessionStorage.getItem(FUNNEL_STORAGE_KEY), links(), document.cookie]);
    expect(kept).not.toMatch(/181|83\.5|female|height|weight"/);
  });
});

describe('what the page never does', () => {
  it('writes no onboarding progress and no onboarding_completed', async () => {
    storeDraft();
    await open();
    await agree();
    fireEvent.click(screen.getByTestId('finish-units-metric'));
    type('finish-height', '181');
    type('finish-weight', '80');
    await click('finish-details-save');
    expect(writes().map((w) => w.url)).toEqual(['/api/consents', COMMITMENT, PROFILE]);
    expect(JSON.stringify(writes())).not.toMatch(/onboarding_?completed|onboardingCompleted|"step"/i);
  });

  it('loads no pixel, whatever is configured and pending', async () => {
    vi.stubEnv('NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID', 'px_test');
    vi.stubEnv('NEXT_PUBLIC_OPENAI_TRIAL_EVENT', 'trial_started');
    cookieConsent({ analytics: true, marketing: true });
    window.sessionStorage.setItem(SIGNUP_HANDOFF_KEY, JSON.stringify({ page: 'food_log', at: Date.now() }));
    consent = true;
    storeDraft();
    await open();
    expect(pixelScripts(OPENAI_PIXEL_SRC)).toHaveLength(0);
  });
});

describe('already Pro', () => {
  const pro = (source: string) => () => envelope(entitlementsOf({ tier: 'premium', subscription: { status: 'active', source: source as never } }));

  it.each([
    [true, '/welcome/app?next=%2Fdashboard'],
    [null, '/welcome/app?next=%2Fonboarding'],
  ])('goes to /welcome/app and saves nothing (consent recorded: %s)', async (recorded, target) => {
    consent = recorded;
    server.entitlements = pro('web');
    storeDraft();
    await open();
    expect(nav.replace).toHaveBeenCalledTimes(1);
    expect(nav.replace).toHaveBeenCalledWith(target);
    expect(writes()).toEqual([]);
  });

  it('Pro from a rewarded pass does not end the funnel', async () => {
    server.entitlements = pro('rewarded_pass');
    storeDraft();
    await open();
    expect(nav.replace).not.toHaveBeenCalled();
    expect(screen.getByTestId('funnel-finish-consent')).toBeInTheDocument();
  });
});

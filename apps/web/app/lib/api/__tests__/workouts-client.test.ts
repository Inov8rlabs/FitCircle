/**
 * Web workouts client: the "something changed" calls (docs/WORKOUTS_SPEC.md §3.11, §3.13, §8.10) and
 * the error shapes the Workouts hub tells apart. `fetch` is stubbed: nothing leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FITZY_PLAN_UPDATE_TIMEOUT_MS, WorkoutApiError, WorkoutPremiumError, workoutsClient } from '@/lib/api/workouts-client';

const fetchMock = vi.fn();

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown, status = 200) => jsonResponse(status, { success: true, data, error: null, meta: {} });
const fail = (status: number, error: Record<string, unknown>) => jsonResponse(status, { success: false, data: null, error, meta: null });

const lastCall = () => {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit & { headers: Record<string, string> }];
  return { url, init };
};

/** The thrown error, or a failure when the call resolves. */
async function errorOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to fail');
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('workoutsClient: something changed', () => {
  it('fitzyPlanUpdate posts the message and returns the proposal', async () => {
    const data = { proposal: { id: 'p1', profile_changes: [] }, fallback: false };
    fetchMock.mockResolvedValue(ok(data, 201));

    await expect(workoutsClient.fitzyPlanUpdate('I joined a gym')).resolves.toEqual(data);

    const { url, init } = lastCall();
    expect(url).toBe('/api/mobile/workouts/fitzy/plan/update');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ message: 'I joined a gym' });
    expect(init.credentials).toBe('include');
    expect(init.headers['X-App-Platform']).toBe('web');
    expect(init.headers['Content-Type']).toBe('application/json');
    // The slow call carries its own timeout signal.
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('acceptProposal and declineProposal post to the proposal routes', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(ok({ proposal: { id: 'a b' }, plan: { id: 'plan-1' } })));

    await workoutsClient.acceptProposal('a b');
    expect(lastCall().url).toBe('/api/mobile/workouts/proposals/a%20b/accept');
    expect(lastCall().init.method).toBe('POST');
    expect(JSON.parse(lastCall().init.body as string)).toEqual({ activate: true });

    await workoutsClient.declineProposal('a b');
    expect(lastCall().url).toBe('/api/mobile/workouts/proposals/a%20b/decline');
    expect(JSON.parse(lastCall().init.body as string)).toEqual({ reason: 'not_now' });
    // Ordinary calls have no timeout of their own.
    expect(lastCall().init.signal).toBeUndefined();
  });

  it('403 PREMIUM_REQUIRED keeps the paywall', async () => {
    const paywall = { trigger: 'workout_plan_ai', headline: 'Get a plan built for you', bullets: ['a', 'b', 'c'], cta: 'Unlock Fitzy Pro' };
    fetchMock.mockResolvedValue(fail(403, { code: 'PREMIUM_REQUIRED', message: 'Fitzy plans are part of FitCircle Pro', details: {}, paywall }));

    const err = await errorOf(workoutsClient.fitzyPlanUpdate('x'));
    expect(err).toBeInstanceOf(WorkoutPremiumError);
    expect((err as WorkoutPremiumError).paywall).toEqual(paywall);
    expect((err as Error).message).toBe('Fitzy plans are part of FitCircle Pro');
  });

  it.each([
    [403, { code: 'AI_CONSENT_REQUIRED', message: 'To use AI features, allow it.', details: { consentType: 'ai_processing' } }, { status: 403, code: 'AI_CONSENT_REQUIRED', detailCode: null }],
    [400, { code: 'VALIDATION_ERROR', message: 'Set up your training profile first', details: { code: 'PROFILE_REQUIRED' } }, { status: 400, code: 'VALIDATION_ERROR', detailCode: 'PROFILE_REQUIRED' }],
    [429, { code: 'RATE_LIMITED', message: 'Fitzy has built a lot of plans today. Try again tomorrow.', details: { limit: 10 } }, { status: 429, code: 'RATE_LIMITED', detailCode: null }],
    [503, { code: 'AI_UNAVAILABLE', message: 'Fitzy is taking a break right now. Templates are still available.', details: {} }, { status: 503, code: 'AI_UNAVAILABLE', detailCode: null }],
    [409, { code: 'PROPOSAL_NOT_PENDING', message: 'This suggestion was already handled', details: { status: 'accepted' } }, { status: 409, code: 'PROPOSAL_NOT_PENDING', detailCode: null }],
  ])('%i carries status, code and details.code', async (status, error, expected) => {
    fetchMock.mockResolvedValue(fail(status, error));

    const err = await errorOf(workoutsClient.fitzyPlanUpdate('x'));
    expect(err).toBeInstanceOf(WorkoutApiError);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject(expected);
    // Existing call sites show `e.message`: the server's message is kept.
    expect((err as Error).message).toBe(error.message);
  });

  it('an answer that is not JSON (a gateway timeout page) is still a typed failure', async () => {
    fetchMock.mockResolvedValue(new Response('<html>504</html>', { status: 504 }));

    const err = await errorOf(workoutsClient.fitzyPlanUpdate('x'));
    expect(err).toMatchObject({ status: 504, code: null, detailCode: null, message: 'Workouts request failed (504)' });
  });

  it('no answer at all → NETWORK_ERROR, with the original message', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const err = await errorOf(workoutsClient.getToday());
    expect(err).toBeInstanceOf(WorkoutApiError);
    expect(err).toMatchObject({ status: 0, code: 'NETWORK_ERROR', message: 'Failed to fetch' });
  });

  it('fitzyPlanUpdate gives up after its timeout → TIMEOUT', async () => {
    vi.useFakeTimers();
    // Never answers; rejects only when the client aborts.
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
        })
    );

    const pending = errorOf(workoutsClient.fitzyPlanUpdate('I joined a gym'));
    await vi.advanceTimersByTimeAsync(FITZY_PLAN_UPDATE_TIMEOUT_MS - 1);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toMatchObject({ status: 0, code: 'TIMEOUT' });
    // Longer than the route's own limit (120 s), so the server's answer wins when there is one.
    expect(FITZY_PLAN_UPDATE_TIMEOUT_MS).toBeGreaterThan(120_000);
  });
});

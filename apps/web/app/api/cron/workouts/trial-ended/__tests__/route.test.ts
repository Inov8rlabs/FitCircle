/**
 * GET /api/cron/workouts/trial-ended — CRON_SECRET (fail closed), ops params, passthrough.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workouts/services/trial-ended-push-service', () => ({ WorkoutTrialEndedPushService: { run } }));

import { GET } from '../route';

const U = '11111111-1111-4111-8111-111111111111';
const get = (qs = '', auth = 'Bearer s3cret') => GET(new NextRequest(`https://www.fitcircle.ai/api/cron/workouts/trial-ended${qs}`, { headers: { authorization: auth } }));

beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 's3cret');
  run.mockReset().mockResolvedValue({ enabled: false, candidates: 0, sent: 0, outcomes: {} });
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/cron/workouts/trial-ended', () => {
  it('401 without the secret, or when CRON_SECRET is unset (fail closed)', async () => {
    expect((await get('', 'Bearer nope')).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await get()).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });
  it('runs and returns the summary; ?userId / ?dryRun pass through; a bad userId → 400', async () => {
    expect(await (await get()).json()).toEqual({ success: true, enabled: false, candidates: 0, sent: 0, outcomes: {} });
    await get(`?userId=${U}&dryRun=true`);
    expect(run).toHaveBeenLastCalledWith({ userId: U, dryRun: true });
    expect((await get('?userId=nope')).status).toBe(400);
  });
});

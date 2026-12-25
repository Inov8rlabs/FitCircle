/**
 * GET /api/cron/trial-comeback — CRON_SECRET (fail closed), ops params, passthrough, failure body.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('@/lib/conversion/comeback-push-service', () => ({ ComebackPushService: { run } }));

import { GET } from '../route';

const U = '11111111-1111-4111-8111-111111111111';
const SUMMARY = { dryRun: false, sweep: null, sweepFailed: false, candidates: 0, created: 0, sent: 0, skipped_no_capable_device: 0, outcomes: {}, decisions: [] };
const get = (qs = '', auth = 'Bearer s3cret') => GET(new NextRequest(`https://www.fitcircle.ai/api/cron/trial-comeback${qs}`, { headers: { authorization: auth } }));

beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 's3cret');
  run.mockReset().mockResolvedValue(SUMMARY);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('GET /api/cron/trial-comeback', () => {
  it('401 without the secret, or when CRON_SECRET is unset (fail closed)', async () => {
    expect((await get('', 'Bearer nope')).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await get()).status).toBe(401);
    expect((await get('', 'Bearer ')).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs and returns the summary, with the count of people who have no capable device', async () => {
    run.mockResolvedValue({ ...SUMMARY, candidates: 3, skipped_no_capable_device: 2, outcomes: { skipped_no_capable_device: 2, sent: 1 }, sent: 1 });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, candidates: 3, sent: 1, skipped_no_capable_device: 2 });
    expect(run).toHaveBeenLastCalledWith({ userId: undefined, dryRun: false });
  });

  it('?dryRun=1 (and =true) and ?userId pass through; a bad userId is a 400', async () => {
    await get('?dryRun=1');
    expect(run).toHaveBeenLastCalledWith({ userId: undefined, dryRun: true });
    await get(`?userId=${U}&dryRun=true`);
    expect(run).toHaveBeenLastCalledWith({ userId: U, dryRun: true });
    await get('?dryRun=0');
    expect(run).toHaveBeenLastCalledWith({ userId: undefined, dryRun: false });
    expect((await get('?userId=nope')).status).toBe(400);
  });

  it('a failed run is a 500 that does not repeat the error text', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    run.mockRejectedValue(new Error('profiles read failed: secret detail'));
    const res = await get();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: 'trial-comeback cron failed' });
    expect(error).toHaveBeenCalled();
  });
});

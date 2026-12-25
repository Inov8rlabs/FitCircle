/**
 * GET /api/cron/trial-recap — CRON_SECRET (fail closed), ops params, passthrough, failure body.
 * The run itself is covered by app/lib/conversion/trial-recap/__tests__/push-service.test.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('@/lib/conversion/trial-recap/push-service', () => ({ TrialRecapPushService: { run } }));

import { GET, dynamic, maxDuration } from '../route';

const U = '11111111-1111-4111-8111-111111111111';
const SUMMARY = { dryRun: false, candidates: 0, sent: 0, skipped_no_capable_device: 0, outcomes: {}, decisions: [] };
const get = (qs = '', auth: string | null = 'Bearer s3cret') =>
  GET(new NextRequest(`https://www.fitcircle.ai/api/cron/trial-recap${qs}`, { headers: auth === null ? {} : { authorization: auth } }));

beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 's3cret');
  run.mockReset().mockResolvedValue(SUMMARY);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('GET /api/cron/trial-recap', () => {
  it('401 without the secret, or when CRON_SECRET is unset (fail closed)', async () => {
    expect((await get('', 'Bearer nope')).status).toBe(401);
    expect((await get('', null)).status).toBe(401);
    expect((await get('?dryRun=1', null)).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await get()).status).toBe(401);
    expect((await get('', 'Bearer ')).status).toBe(401);
    expect((await get('', 'Bearer undefined')).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs and returns the summary, with the count of people who have no capable device', async () => {
    run.mockResolvedValue({
      ...SUMMARY,
      candidates: 4,
      sent: 1,
      skipped_no_capable_device: 2,
      outcomes: { skipped_no_capable_device: 2, sent: 1, renewal_off: 1 },
      decisions: [
        { userId: U, outcome: 'sent', variant: 'active', dayNumber: 5 },
        { userId: U, outcome: 'renewal_off', variant: 'renewal_off' },
      ],
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      dryRun: false,
      candidates: 4,
      sent: 1,
      skipped_no_capable_device: 2,
      outcomes: { skipped_no_capable_device: 2, sent: 1, renewal_off: 1 },
      decisions: [
        { userId: U, outcome: 'sent', variant: 'active', dayNumber: 5 },
        { userId: U, outcome: 'renewal_off', variant: 'renewal_off' },
      ],
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenLastCalledWith({ userId: undefined, dryRun: false });
  });

  it('?dryRun=1 (and =true) and ?userId pass through; a bad userId is a 400 and runs nothing', async () => {
    await get('?dryRun=1');
    expect(run).toHaveBeenLastCalledWith({ userId: undefined, dryRun: true });
    await get(`?userId=${U}&dryRun=true`);
    expect(run).toHaveBeenLastCalledWith({ userId: U, dryRun: true });
    await get('?dryRun=0');
    expect(run).toHaveBeenLastCalledWith({ userId: undefined, dryRun: false });
    await get('?dryRun=yes');
    expect(run).toHaveBeenLastCalledWith({ userId: undefined, dryRun: false });
    run.mockClear();
    const bad = await get('?userId=nope');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'userId must be a uuid' });
    expect(run).not.toHaveBeenCalled();
  });

  it('a failed run is a 500 that does not repeat the error text', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    run.mockRejectedValue(new Error('trial recap candidates read failed: secret detail'));
    const res = await get();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: 'trial-recap cron failed' });
    expect(error).toHaveBeenCalled();
  });

  it('is never cached, and is scheduled hourly in vercel.json', () => {
    expect(dynamic).toBe('force-dynamic');
    expect(maxDuration).toBeGreaterThanOrEqual(60);
    const vercel = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', '..', 'vercel.json'), 'utf8')) as { crons: Array<{ path: string; schedule: string }> };
    const entries = vercel.crons.filter((c) => c.path === '/api/cron/trial-recap');
    expect(entries).toEqual([{ path: '/api/cron/trial-recap', schedule: '35 * * * *' }]);
  });
});

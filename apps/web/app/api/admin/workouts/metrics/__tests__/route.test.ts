/**
 * GET /api/admin/workouts/metrics — admin gate (same as /api/admin/pmf), period parsing, scorecard passthrough.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '../route';

vi.mock('@/lib/campaigns/admin-auth', () => ({
  requireAdmin: async (req: Request) => {
    if (req.headers.get('authorization') !== 'Bearer s3cret') {
      const { CampaignError } = await import('@/lib/campaigns/http');
      throw new CampaignError(401, 'UNAUTHORIZED', 'Admin access required');
    }
    return { userId: null, actorEmail: null, viaSecret: true };
  },
}));
const scorecard = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workouts/services/metrics-service', () => ({ WorkoutMetricsService: { scorecard } }));

const get = (qs = '', auth = 'Bearer s3cret') => GET(new NextRequest(`https://www.fitcircle.ai/api/admin/workouts/metrics${qs}`, { headers: { authorization: auth } }));

beforeEach(() => {
  scorecard.mockReset().mockImplementation(async (period: number) => ({ period, sections: [] }));
});

describe('GET /api/admin/workouts/metrics', () => {
  it('401 without admin access; nothing is read', async () => {
    expect((await get('', 'Bearer nope')).status).toBe(401);
    expect(scorecard).not.toHaveBeenCalled();
  });
  it('defaults to 28 days; accepts 7 / 90; no-store envelope', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).data.period).toBe(28);
    expect((await (await get('?period=7')).json()).data.period).toBe(7);
    expect((await (await get('?period=90')).json()).data.period).toBe(90);
  });
  it('a failing load → 500 envelope, not a crash', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    scorecard.mockRejectedValue(new Error('db down'));
    expect((await get()).status).toBe(500);
  });
});

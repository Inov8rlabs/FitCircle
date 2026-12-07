/** Request context + error mapping for the rewarded routes (docs/REWARDED_PRO_SPEC.md §3). */
import { type NextResponse } from 'next/server';
import { z } from 'zod';

import { reportRouteError } from '../api/route-errors';
import { readExperimentRequestInfo } from '../experiments/request-info';
import { hasClientFeature } from '../integrity/contract';
import { fail, ok } from '../referrals/http';
import type { RewardRequestContext } from '../services/rewarded-pro-service';

import { REWARDED_CLIENT_FEATURE, RewardNotFoundError, RewardUnavailableError } from './types';

export { ok, fail };

type HeaderSource = { headers: { get(name: string): string | null } };

export function rewardContext(request: HeaderSource): RewardRequestContext {
  const info = readExperimentRequestInfo(request);
  return { platform: info.platform, appVersion: info.appVersion, timezone: request.headers.get('x-client-timezone') };
}

/** The client declared `X-Client-Features: …,rewarded@1`. */
export function declaresRewarded(request: HeaderSource): boolean {
  return hasClientFeature(request.headers.get('x-client-features'), REWARDED_CLIENT_FEATURE);
}

/** POST /rewards/claims body. `offer` is checked by the service (409-free 400 on an unknown offer). */
export const createClaimBodySchema = z.object({
  offer: z.string().max(40),
  placement: z.string().max(60).optional(),
});

/** POST /rewards/claims/{id}/complete body (all optional: an empty body = rewarded). */
export const completeClaimBodySchema = z.object({
  adRewarded: z.boolean().optional(),
  adNetwork: z.string().max(80).optional(),
  adUnitId: z.string().max(200).optional(),
});

/** The JSON body, or {} when absent / unparseable (then validated by the caller's schema). */
export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch (err) {
    console.warn('[rewards] unparseable JSON body:', err instanceof Error ? err.message : String(err));
    return {};
  }
}

export function rewardFailFrom(error: unknown, label: string): NextResponse {
  if (error instanceof RewardUnavailableError) {
    return fail(409, 'REWARD_UNAVAILABLE', 'This reward is not available right now', null, { reason: error.reason });
  }
  if (error instanceof RewardNotFoundError) return fail(404, 'NOT_FOUND', 'Claim not found');
  const e = error as any;
  if (e?.message === 'Unauthorized') return fail(401, 'UNAUTHORIZED', 'Invalid or expired token');
  if (e?.code === 'VALIDATION_ERROR') return fail(400, 'VALIDATION_ERROR', e.message ?? 'Invalid request body');
  reportRouteError(`rewards/${label}`, error, { code: 'INTERNAL_SERVER_ERROR' });
  return fail(500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred');
}

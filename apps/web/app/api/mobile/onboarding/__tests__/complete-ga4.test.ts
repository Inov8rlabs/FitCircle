/**
 * POST /api/mobile/onboarding/complete schedules the GA4 `tutorial_complete` send
 * after the response (docs/GA4_SERVER_CONVERSIONS.md); never when GA4 sending is
 * off, and a failing send never changes the response.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tasks: [] as Array<{ label: string; task: () => unknown }>,
  enabled: true,
  sent: [] as string[],
  fail: false,
}));
vi.mock('@/lib/utils/after-response', () => ({
  runAfterResponse: (task: () => unknown, label: string) => void h.tasks.push({ label, task }),
}));
vi.mock('@/lib/ads/services/ga4-conversion-service', () => ({
  Ga4ConversionService: {
    enabled: () => h.enabled,
    sendOnboardingForUser: async (id: string) => {
      if (h.fail) throw new Error('ga4 down');
      h.sent.push(id);
      return { eventId: `onboarding:${id}`, outcome: 'sent' };
    },
  },
}));
vi.mock('@/lib/fitzy/plan-warmup', () => ({ warmFitzyPlanPreview: async () => undefined }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: async () => ({ id: 'user-1' }) }));
vi.mock('@/lib/services/assessment-service', () => ({ AssessmentService: { completeOnboarding: async () => ({ success: true, xpAwarded: 250 }) } }));
vi.mock('@/lib/services/mobile-api-service', () => ({ MobileAPIService: { getUserProfileWithStats: async () => ({ id: 'user-1' }) } }));
vi.mock('@/lib/services/onboarding-flow-service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  OnboardingFlowService: { saveBirthDate: async () => undefined },
}));

import { POST } from '../complete/route';

const call = () => POST(new NextRequest('https://www.fitcircle.ai/api/mobile/onboarding/complete', { method: 'POST' }));

beforeEach(() => {
  h.tasks.length = 0;
  h.sent.length = 0;
  h.enabled = true;
  h.fail = false;
});

describe('onboarding complete → GA4 tutorial_complete', () => {
  it('sends after the response, for the authenticated user', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(h.sent).toEqual([]); // not before the response
    const ga4 = h.tasks.filter((t) => t.label === 'ga4-onboarding');
    expect(ga4).toHaveLength(1);
    await ga4[0].task();
    expect(h.sent).toEqual(['user-1']);
  });

  it('schedules nothing when GA4 sending is off', async () => {
    h.enabled = false;
    expect((await call()).status).toBe(200);
    expect(h.tasks.map((t) => t.label)).not.toContain('ga4-onboarding');
  });

  it('a failing send does not change the response', async () => {
    h.fail = true;
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    await expect(h.tasks.find((t) => t.label === 'ga4-onboarding')!.task()).rejects.toThrow('ga4 down'); // runAfterResponse logs it
  });
});

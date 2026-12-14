/**
 * shouldResumeOnboarding (docs/ONBOARDING_V2_EXPERIMENT_SPEC.md R2 detail): the
 * saved-step rule (< 30 days) plus the never-started rule (no resume point,
 * onboarding_flow null, < 7 days) added 2026-12-14 for new Android accounts that
 * were relaunched before the first onboarding step saved progress.
 */
import { describe, expect, it } from 'vitest';

import { NEVER_STARTED_MAX_ACCOUNT_AGE_MS, RESUME_MAX_ACCOUNT_AGE_MS, shouldResumeOnboarding } from '../onboarding-flow-service';

const NOW = new Date('2026-12-14T12:00:00Z');
const DAY = 86_400_000;
const createdAgo = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const fresh = (over: Record<string, unknown> = {}) => ({ created_at: createdAgo(10 * 60_000), onboarding_completed: false, onboarding_flow: null, ...over });

describe('shouldResumeOnboarding', () => {
  it('the never-started window is 7 days and the saved-step window stays 30 days', () => {
    expect(NEVER_STARTED_MAX_ACCOUNT_AGE_MS).toBe(7 * DAY);
    expect(RESUME_MAX_ACCOUNT_AGE_MS).toBe(30 * DAY);
  });

  describe('no resume point (never-started rule)', () => {
    it('new account, not completed, onboarding_flow null → true', () => {
      expect(shouldResumeOnboarding(fresh(), false, NOW)).toBe(true);
      expect(shouldResumeOnboarding(fresh({ created_at: createdAgo(6 * DAY) }), false, NOW)).toBe(true);
      // onboarding_completed null / missing counts as "not completed"; a missing onboarding_flow as null.
      expect(shouldResumeOnboarding({ created_at: createdAgo(DAY), onboarding_completed: null }, false, NOW)).toBe(true);
    });

    it('8-day-old account → false (legacy "not completed" users keep the app)', () => {
      expect(shouldResumeOnboarding(fresh({ created_at: createdAgo(8 * DAY) }), false, NOW)).toBe(false);
      // Boundary: exactly 7 days is no longer "new".
      expect(shouldResumeOnboarding(fresh({ created_at: createdAgo(7 * DAY) }), false, NOW)).toBe(false);
      expect(shouldResumeOnboarding(fresh({ created_at: createdAgo(7 * DAY - 1) }), false, NOW)).toBe(true);
    });

    it('onboarding_flow set (a step was saved once) → false', () => {
      for (const flow of ['v1', 'v2', 'v3']) expect(shouldResumeOnboarding(fresh({ onboarding_flow: flow }), false, NOW)).toBe(false);
    });

    it('completed → false', () => {
      expect(shouldResumeOnboarding(fresh({ onboarding_completed: true }), false, NOW)).toBe(false);
    });

    it('unknown account age → false', () => {
      expect(shouldResumeOnboarding(fresh({ created_at: null }), false, NOW)).toBe(false);
      expect(shouldResumeOnboarding(fresh({ created_at: 'not a date' }), false, NOW)).toBe(false);
    });
  });

  describe('with a resume point (unchanged rule)', () => {
    it('not completed and < 30 days → true, whatever onboarding_flow says', () => {
      expect(shouldResumeOnboarding(fresh({ onboarding_flow: 'v3' }), true, NOW)).toBe(true);
      expect(shouldResumeOnboarding(fresh({ onboarding_flow: 'v3', created_at: createdAgo(29 * DAY) }), true, NOW)).toBe(true);
      expect(shouldResumeOnboarding(fresh({ created_at: createdAgo(10 * DAY) }), true, NOW)).toBe(true);
    });

    it('≥ 30 days, completed or unknown age → false', () => {
      expect(shouldResumeOnboarding(fresh({ onboarding_flow: 'v3', created_at: createdAgo(30 * DAY) }), true, NOW)).toBe(false);
      expect(shouldResumeOnboarding(fresh({ onboarding_flow: 'v3', created_at: createdAgo(31 * DAY) }), true, NOW)).toBe(false);
      expect(shouldResumeOnboarding(fresh({ onboarding_flow: 'v3', onboarding_completed: true }), true, NOW)).toBe(false);
      expect(shouldResumeOnboarding(fresh({ onboarding_flow: 'v3', created_at: null }), true, NOW)).toBe(false);
    });
  });
});

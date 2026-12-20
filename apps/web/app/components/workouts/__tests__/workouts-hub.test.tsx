import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn() }),
}));

vi.mock('@/hooks/useEntitlements', () => ({
  useEntitlements: () => ({
    isPro: false,
    isLoading: false,
    entitlements: {
      tier: 'free',
      features: { workouts_training: { allowed: false, requiredTier: 'premium' } },
      workouts_access: {
        state: 'free',
        trial_eligible: true,
        trial_days: 7,
        has_plan: false,
        ended_sheet_seen: true,
      },
    },
  }),
}));

vi.mock('@/lib/api/workouts-client', () => ({
  WorkoutPremiumError: class extends Error {},
  workoutsClient: {
    getToday: vi.fn().mockResolvedValue({
      date: '2026-12-26',
      kind: 'no_plan',
      plan: null,
      day: null,
      exercises: [],
      next: null,
      active_session: null,
      recovery: null,
      auto_targets: { enabled: false, locked: true },
      actions: { can_shorten: false, can_swap: false, can_skip: false },
      locked: true,
      paywall: {
        trigger: 'workout_start',
        headline: 'Start training with Pro',
        bullets: ['Guided sessions', 'Adapted plans', 'Auto-progression'],
        cta: 'Start 7-day free trial',
      },
    }),
    getPlans: vi.fn().mockResolvedValue({ items: [], limits: { max_saved: 3, saved: 0 } }),
    getTemplates: vi.fn().mockResolvedValue({
      items: [
        {
          key: 'home_dumbbell_3x',
          version: 1,
          name: 'Home Dumbbell 3x',
          tagline: 'Full-body strength at home',
          days_per_week: 3,
          schedule_mode: 'rotation',
          level: 'beginner',
          goal_fit: ['general_fitness'],
          equipment_fit: 'home',
          estimated_minutes: 35,
          fits_profile: true,
          adaptations_needed: 0,
        },
      ],
    }),
    getProfile: vi.fn().mockResolvedValue({ profile: null, prefill: null }),
    getHistory: vi.fn().mockResolvedValue({ items: [] }),
    getPrs: vi.fn().mockResolvedValue({ items: [] }),
    getLibrary: vi.fn().mockResolvedValue({
      items: [
        {
          id: 'ex-1',
          slug: 'goblet-squat',
          name: 'Goblet Squat',
          tracking_type: 'weight_reps',
          movement_pattern: 'squat',
          primary_muscle_groups: ['quads', 'glutes'],
          secondary_muscle_groups: [],
          equipment_needed: ['dumbbell'],
          level: 'beginner',
          mechanic: 'compound',
          laterality: 'bilateral',
          is_core: true,
          is_custom: false,
          has_media: true,
          has_animation: true,
          thumbnail_url: 'https://cdn.example/goblet.png',
          animation_url: 'https://cdn.example/goblet.webp',
          available: true,
          contraindicated: false,
        },
      ],
      next_cursor: null,
    }),
    markEndedSheetSeen: vi.fn().mockResolvedValue({ seen: true }),
  },
}));

import { WorkoutsHub } from '@/components/workouts/WorkoutsHub';

describe('Authenticated Web Workouts v1.2.0 Hub', () => {
  it('shows the Workouts Pro gate card to free users while letting them browse demos free', async () => {
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('workouts-pro-gate-card')).toBeInTheDocument());
    expect(screen.getByText('Start 7-day free trial')).toBeInTheDocument();

    // Free user lands on Library and sees the exercise with Demo tag
    await waitFor(() => expect(screen.getByText('Goblet Squat')).toBeInTheDocument());
    expect(screen.getByText('Demo')).toBeInTheDocument();

    // Tapping the Pro CTA opens the contextual Workouts Pro modal
    await user.click(screen.getByRole('button', { name: 'Start 7-day free trial' }));
    expect(screen.getByText('Start training with Pro')).toBeInTheDocument();
  });
});

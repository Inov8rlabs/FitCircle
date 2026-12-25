import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn() }),
}));

/** What the page knows about the person; tests change the parts they are about. */
const person = vi.hoisted(() => ({
  /** `clientConfig.conversion`; null = the server left it out. */
  conversion: null as null | { triggerHeroes: boolean },
  trialEligible: true,
}));
vi.mock('@/hooks/useEntitlements', () => ({
  useEntitlements: () => ({
    isPro: false,
    isLoading: false,
    conversion: person.conversion,
    entitlements: {
      tier: 'free',
      features: { workouts_training: { allowed: false, requiredTier: 'premium' } },
      workouts_access: {
        state: 'free',
        trial_eligible: person.trialEligible,
        trial_days: 7,
        has_plan: false,
        ended_sheet_seen: true,
      },
    },
  }),
}));

const getCommitment = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/wave0-client', () => ({ wave0Client: { getCommitment } }));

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
    getTemplateDetail: vi.fn(),
  },
}));

import { WORKOUTS_SEE_PLANS_LABEL, WorkoutsHub, workoutsGatePlanOf, workoutsUpgradeLabel } from '@/components/workouts/WorkoutsHub';
import { workoutsClient } from '@/lib/api/workouts-client';
import type { TemplateDetailResponse } from '@/lib/workouts/types';

// --- the web quote (GET /api/billing/offer) and the committed plan ---------------------

/** What the web quote answers. Amounts are fixture numbers in minor units. */
const quote = (trialDays: number) => ({
  currency: 'usd',
  defaultPlan: 'annual',
  plans: {
    monthly: { amount: 999, interval: 'month', trialDays },
    annual: { amount: 3999, interval: 'year', trialDays, perMonthAmount: 333, launchDiscount: false },
  },
  anchor: null,
});
let quoteAnswer: () => Response;
const fetchMock = vi.fn((input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === 'string' ? input : input.toString();
  if (url === '/api/billing/offer') return Promise.resolve(quoteAnswer());
  return Promise.reject(new Error(`unexpected request ${url}`));
});
const quoteOf = (trialDays: number) => () => new Response(JSON.stringify(quote(trialDays)), { status: 200, headers: { 'content-type': 'application/json' } });

const exercise = (position: number, name: string) => ({ position, target_sets: 3, exercise: { name } });
const templateDetail = (key = 'home_dumbbell_3x', name = 'Home Dumbbell 3x') =>
  ({
    template: { key, name, tagline: 'Full-body strength at home' },
    preview: {
      days: [
        // Out of order on purpose: day 1 and its first three exercises are picked by position.
        { position: 2, name: 'Day B', estimated_minutes: 35, exercises: [exercise(1, 'Romanian Deadlift'), exercise(2, 'Push-Up')] },
        {
          position: 1,
          name: 'Day A',
          estimated_minutes: 35,
          exercises: [exercise(3, 'Plank'), exercise(1, 'Goblet Squat Hold'), exercise(4, 'Glute Bridge'), exercise(2, 'Dumbbell Row')],
        },
      ],
    },
    adaptations: [],
  }) as unknown as TemplateDetailResponse;
const commitment = (over: Record<string, unknown> = {}) => ({ commitment: { status: 'active', templateKey: 'home_dumbbell_3x', templateName: 'Home Dumbbell 3x', ...over } });

beforeEach(() => {
  person.conversion = null;
  person.trialEligible = true;
  quoteAnswer = quoteOf(7);
  fetchMock.mockClear();
  getCommitment.mockReset().mockResolvedValue({ commitment: null });
  vi.mocked(workoutsClient.getTemplateDetail).mockReset().mockResolvedValue(templateDetail());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Authenticated Web Workouts v1.2.0 Hub', () => {
  it('shows the Workouts Pro gate card to free users while letting them browse demos free', async () => {
    // The web quote confirms a 7-day trial for this person (the default of this file).
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('workouts-pro-gate-card')).toBeInTheDocument());

    await waitFor(() => expect(screen.getByText('Start 7-day free trial')).toBeInTheDocument());

    // Free user lands on Library and sees the exercise with Demo tag
    await waitFor(() => expect(screen.getByText('Goblet Squat')).toBeInTheDocument());
    expect(screen.getByText('Demo')).toBeInTheDocument();

    // Tapping the Pro CTA opens the contextual Workouts Pro modal
    await user.click(screen.getByRole('button', { name: 'Start 7-day free trial' }));
    expect(screen.getByText('Start training with Pro')).toBeInTheDocument();
  });
});

describe('Workouts gate: trial wording comes from the web quote only (CONVERSION_SPRINT_SPEC 8.4)', () => {
  const gateCard = () => screen.getByTestId('workouts-pro-gate-card');
  const dialogButton = async (name: string) => within(await screen.findByRole('dialog')).getByRole('button', { name });

  it('says "See plans" when the quote has no trial, although workouts_access and the server paywall offer one', async () => {
    quoteAnswer = quoteOf(0);
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    await waitFor(() => expect(gateCard()).toBeInTheDocument());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/billing/offer', expect.anything()));

    expect(within(gateCard()).getByRole('button', { name: 'See plans' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/free trial/i);

    // The dialog's button: the server paywall says "Start 7-day free trial"; the web shows "See plans".
    await user.click(within(gateCard()).getByRole('button', { name: 'See plans' }));
    expect(await dialogButton('See plans')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/free trial/i);
  });

  it('makes no trial promise before the quote answers, or when it cannot be read', async () => {
    let answer: (r: Response) => void = () => {};
    quoteAnswer = () => new Response('{}', { status: 500 });
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    await waitFor(() => expect(gateCard()).toBeInTheDocument());
    // Pending: nothing about a trial yet.
    expect(within(gateCard()).getByRole('button', { name: 'See plans' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/free trial/i);

    answer(new Response('{}', { status: 500 }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(within(gateCard()).getByRole('button', { name: 'See plans' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/free trial/i);
  });

  it('uses the trial length of the quote, not the one of workouts_access or the server paywall', async () => {
    quoteAnswer = quoteOf(3);
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    const button = await screen.findByRole('button', { name: 'Start 3-day free trial' });
    expect(screen.queryByText(/7-day/)).toBeNull();

    await user.click(button);
    expect(await dialogButton('Start 3-day free trial')).toBeInTheDocument();
    expect(screen.queryByText(/7-day/)).toBeNull();
  });

  it('keeps a label that promises no trial when the quote has none', async () => {
    quoteAnswer = quoteOf(0);
    person.trialEligible = false;
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    await waitFor(() => expect(gateCard()).toBeInTheDocument());
    expect(within(gateCard()).getByRole('button', { name: 'Unlock guided workouts' })).toBeInTheDocument();
  });

  it('workoutsUpgradeLabel: the rule on its own', () => {
    expect(WORKOUTS_SEE_PLANS_LABEL).toBe('See plans');
    expect(workoutsUpgradeLabel('Start 7-day free trial', 0)).toBe('See plans');
    expect(workoutsUpgradeLabel('Start your free trial', 0)).toBe('See plans');
    expect(workoutsUpgradeLabel('Subscribe to Pro', 0)).toBe('Subscribe to Pro');
    expect(workoutsUpgradeLabel('Unlock Fitzy Pro', 0)).toBe('Unlock Fitzy Pro');
    expect(workoutsUpgradeLabel('Start 7-day free trial', 3)).toBe('Start 3-day free trial');
    expect(workoutsUpgradeLabel('Subscribe to Pro', 7)).toBe('Start 7-day free trial');
  });
});

describe('Workouts gate dialog: the committed plan (CONVERSION_SPRINT_SPEC 8.2, 8.4)', () => {
  const openGate = async (user: ReturnType<typeof userEvent.setup>) => {
    await waitFor(() => expect(screen.getByTestId('workouts-pro-gate-card')).toBeInTheDocument());
    await user.click(await screen.findByRole('button', { name: 'Start 7-day free trial' }));
    return screen.findByRole('dialog');
  };

  it('lists the first three exercises of day 1 when a commitment exists', async () => {
    person.conversion = { triggerHeroes: true };
    getCommitment.mockResolvedValue(commitment());
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    await waitFor(() => expect(workoutsClient.getTemplateDetail).toHaveBeenCalledWith('home_dumbbell_3x'));

    const dialog = await openGate(user);
    const plan = await within(dialog).findByTestId('workouts-gate-plan');
    expect(plan).toHaveTextContent('Home Dumbbell 3x');
    expect(plan).toHaveTextContent('Day 1');
    expect(within(plan).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Goblet Squat Hold', 'Dumbbell Row', 'Plank']);
    // Names only: no load target, no sets, no demo video; and kept out of session replay.
    expect(plan.textContent).not.toMatch(/sets|kg|lb|reps/i);
    expect(plan.querySelector('video, img')).toBeNull();
    expect(plan).toHaveClass('amp-block');
  });

  it.each([
    ['triggerHeroes is false', { triggerHeroes: false }, commitment()],
    ['clientConfig.conversion is absent', null, commitment()],
  ])('lists nothing, and reads no commitment, when %s', async (_label, conversion, answer) => {
    person.conversion = conversion;
    getCommitment.mockResolvedValue(answer);
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    const dialog = await openGate(user);

    expect(within(dialog).queryByTestId('workouts-gate-plan')).toBeNull();
    expect(getCommitment).not.toHaveBeenCalled();
    expect(workoutsClient.getTemplateDetail).not.toHaveBeenCalled();
  });

  it.each([
    ['there is no commitment', { commitment: null }],
    ['the commitment is not active', commitment({ status: 'completed' })],
    ['the commitment has no template', commitment({ templateKey: null })],
  ])('lists nothing when %s', async (_label, answer) => {
    person.conversion = { triggerHeroes: true };
    getCommitment.mockResolvedValue(answer);
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    await waitFor(() => expect(getCommitment).toHaveBeenCalledTimes(1));
    const dialog = await openGate(user);

    expect(within(dialog).queryByTestId('workouts-gate-plan')).toBeNull();
    expect(workoutsClient.getTemplateDetail).not.toHaveBeenCalled();
  });

  it('lists nothing when the commitment or the preview cannot be read', async () => {
    person.conversion = { triggerHeroes: true };
    getCommitment.mockResolvedValue(commitment());
    vi.mocked(workoutsClient.getTemplateDetail).mockRejectedValue(new Error('offline'));
    const user = userEvent.setup();
    render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
    await waitFor(() => expect(workoutsClient.getTemplateDetail).toHaveBeenCalled());
    const dialog = await openGate(user);
    expect(within(dialog).queryByTestId('workouts-gate-plan')).toBeNull();
  });

  it('workoutsGatePlanOf: day 1 by position, three names at most, nothing invented', () => {
    expect(workoutsGatePlanOf(templateDetail())).toEqual({
      templateKey: 'home_dumbbell_3x',
      name: 'Home Dumbbell 3x',
      exercises: ['Goblet Squat Hold', 'Dumbbell Row', 'Plank'],
    });
    expect(workoutsGatePlanOf(null)).toBeNull();
    expect(workoutsGatePlanOf({ ...templateDetail(), preview: { days: [] } } as unknown as TemplateDetailResponse)).toBeNull();
    const unnamed = { ...templateDetail(), preview: { days: [{ position: 1, name: 'Day A', exercises: [exercise(1, '  ')] }] } } as unknown as TemplateDetailResponse;
    expect(workoutsGatePlanOf(unnamed)).toBeNull();
  });
});

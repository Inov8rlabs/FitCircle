/**
 * "Something changed" on the web Workouts hub (docs/WORKOUTS_SPEC.md §3.13, §8.10): tell Fitzy what is
 * different, get the plan rebuilt, and save nothing until "Use this plan".
 *
 * The hub is rendered for real; the API client, entitlements, AI consent, analytics and toasts are
 * stubbed, so nothing leaves the test.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  entitlements: { current: null as unknown },
  client: {
    getToday: vi.fn(),
    getPlans: vi.fn(),
    getPlan: vi.fn(),
    getTemplates: vi.fn(),
    getProfile: vi.fn(),
    saveProfile: vi.fn(),
    getHistory: vi.fn(),
    getPrs: vi.fn(),
    getLibrary: vi.fn(),
    markEndedSheetSeen: vi.fn(),
    fitzyPlanUpdate: vi.fn(),
    acceptProposal: vi.fn(),
    declineProposal: vi.fn(),
  },
  ensureConsent: vi.fn(),
  invalidateConsent: vi.fn(),
  track: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push, replace: vi.fn() }) }));
vi.mock('@/hooks/useEntitlements', () => ({ useEntitlements: () => h.entitlements.current }));
vi.mock('@/hooks/useAiConsent', () => ({
  useAiConsent: () => ({ ensure: h.ensureConsent, invalidate: h.invalidateConsent, dialog: null }),
}));
vi.mock('sonner', () => ({ toast: h.toast }));
// The real event builders (so the payload is the generated one); only the sender is replaced.
vi.mock('@/lib/analytics', async (original) => ({
  ...(await original<typeof AnalyticsModule>()),
  analytics: { track: h.track, setUserProperties: vi.fn() },
}));
// The real error classes; only the network calls are replaced.
vi.mock('@/lib/api/workouts-client', async (original) => ({
  ...(await original<typeof WorkoutsClientModule>()),
  workoutsClient: h.client,
}));

import { FITZY_UPDATE_COPY, exerciseTarget, submitFailureOf } from '@/components/workouts/FitzyPlanUpdateDialog';
import { WorkoutsHub } from '@/components/workouts/WorkoutsHub';
import type * as AnalyticsModule from '@/lib/analytics';
import { WorkoutApiError, WorkoutPremiumError } from '@/lib/api/workouts-client';
import type * as WorkoutsClientModule from '@/lib/api/workouts-client';
import type {
  ExerciseRef,
  FitzyPlanResponse,
  Plan,
  PlanDraft,
  PlanDraftExercise,
  ProfileChange,
  TrainingProfileDto,
  WorkoutPaywall,
} from '@/lib/workouts/types';

// ---------------------------------------------------------------------------------------- fixtures

const MESSAGE = 'I joined a gym near work and my knee has been sore';

const PRO = {
  isPro: true,
  isLoading: false,
  entitlements: {
    tier: 'premium',
    features: { workouts_training: { allowed: true } },
    workouts_access: { state: 'pro', trial_eligible: false, trial_days: 7, has_plan: true, ended_sheet_seen: true },
  },
};
const FREE = {
  isPro: false,
  isLoading: false,
  entitlements: {
    tier: 'free',
    features: { workouts_training: { allowed: false, requiredTier: 'premium' } },
    workouts_access: { state: 'lapsed', trial_eligible: false, trial_days: 7, has_plan: true, plan_name: 'Home Dumbbell 3x', ended_sheet_seen: true },
  },
};

const profileDto = (over: Partial<TrainingProfileDto> = {}): TrainingProfileDto => ({
  goal: 'general_fitness',
  experience: 'beginner',
  days_per_week: 3,
  schedule_mode: 'rotation',
  weekdays: [],
  session_minutes: 45,
  preferred_time: null,
  reminders_enabled: false,
  timezone: 'America/Los_Angeles',
  equipment_profiles: [],
  active_equipment_profile: 'home',
  limitations: [],
  parq: null,
  clearance_acknowledged_at: null,
  unit: 'kg',
  completed_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  ...over,
});

const exerciseRef = (name: string): ExerciseRef => ({
  id: `ex-${name}`,
  slug: name.toLowerCase().replace(/\s+/g, '-'),
  name,
  tracking_type: 'weight_reps',
  movement_pattern: 'squat',
  primary_muscle_groups: ['quads'],
  secondary_muscle_groups: [],
  equipment_needed: ['barbell'],
  level: 'beginner',
  mechanic: 'compound',
  laterality: 'bilateral',
  is_core: true,
  is_custom: false,
  has_media: false,
  has_animation: false,
  thumbnail_url: null,
  animation_url: null,
});

const draftExercise = (position: number, name: string, over: Partial<PlanDraftExercise> = {}): PlanDraftExercise => ({
  position,
  exercise: exerciseRef(name),
  superset_group: null,
  target_sets: 3,
  rep_min: 6,
  rep_max: 8,
  target_seconds: null,
  target_rir: 2,
  rest_seconds: 150,
  progression_rule: 'double',
  is_main: position === 0,
  substituted_from: null,
  ...over,
});

const GYM_DRAFT: PlanDraft = {
  name: 'Gym Strength',
  goal: 'general_fitness',
  schedule_mode: 'rotation',
  weekdays: [],
  block_weeks: 6,
  deload_every_weeks: 6,
  days: [
    {
      position: 0,
      name: 'Lower A',
      weekday: null,
      estimated_minutes: 45,
      focus_muscles: ['quads'],
      exercises: [
        draftExercise(0, 'Barbell Back Squat'),
        draftExercise(1, 'Leg Press', { rep_min: 10, rep_max: 10 }),
        draftExercise(2, 'Plank', { rep_min: null, rep_max: null, target_seconds: 45 }),
      ],
    },
    {
      position: 1,
      name: 'Upper A',
      weekday: null,
      estimated_minutes: 40,
      focus_muscles: ['chest'],
      exercises: [draftExercise(0, 'Barbell Bench Press'), draftExercise(1, 'Mystery Carry', { rep_min: null, rep_max: null })],
    },
  ],
};

const planFrom = (draft: PlanDraft, id: string): Plan => ({
  ...draft,
  id,
  source: 'fitzy',
  template_key: null,
  template_version: null,
  status: 'active',
  rotation_index: 0,
  started_on: '2026-12-22',
  week_number: 1,
  version: 1,
  created_at: '2026-12-22T00:00:00Z',
  updated_at: '2026-12-22T00:00:00Z',
  days: draft.days.map((d) => ({
    ...d,
    id: `${id}-day-${d.position}`,
    notes: null,
    exercises: d.exercises.map((e) => ({ ...e, id: `${id}-ex-${d.position}-${e.position}`, set_type_defaults: null, notes: null })),
  })),
});

const HOME_PLAN = planFrom(
  { ...GYM_DRAFT, name: 'Home Dumbbell 3x', days: [{ ...GYM_DRAFT.days[0], name: 'Full Body A', exercises: [draftExercise(0, 'Goblet Squat')] }] },
  'plan-home'
);
const GYM_PLAN = planFrom(GYM_DRAFT, 'plan-gym');

const listItem = (plan: Plan) => {
  const { days, ...rest } = plan;
  return { ...rest, day_count: days.length, exercise_count: days.reduce((n, d) => n + d.exercises.length, 0) };
};

const todayFor = (plan: Plan) => ({
  date: '2026-12-22',
  kind: 'workout',
  plan: { id: plan.id, name: plan.name, source: plan.source, week_number: null, is_deload_week: false },
  day: { id: plan.days[0].id, name: plan.days[0].name, position: 0, focus_muscles: ['quads'], estimated_minutes: 45, shortened_to_minutes: null },
  exercises: [],
  next: null,
  active_session: null,
  recovery: null,
  auto_targets: { enabled: true, locked: false },
  actions: { can_shorten: false, can_swap: false, can_skip: false },
});

const CHANGES: ProfileChange[] = [
  { key: 'location', title: 'Where you train', detail: 'Home → Gym' },
  { key: 'limitations', title: 'Taking care with', detail: 'Knee' },
];

const proposalResponse = (over: { profile_changes?: ProfileChange[]; fallback?: boolean; rationale?: string } = {}): FitzyPlanResponse => ({
  fallback: over.fallback ?? false,
  proposal: {
    id: 'proposal-1',
    kind: 'new_plan',
    source: 'fitzy_plan',
    status: 'pending',
    plan_id: null,
    week_of: null,
    title: 'Gym Strength',
    rationale: over.rationale ?? 'Two gym days built around the big lifts, with your knee in mind.',
    ops: [],
    preview: GYM_DRAFT,
    profile_changes: over.profile_changes ?? CHANGES,
    expires_at: '2026-12-29T00:00:00Z',
    created_at: '2026-12-22T00:00:00Z',
  },
});

const AI_PAYWALL: WorkoutPaywall = {
  trigger: 'workout_plan_ai',
  headline: 'Get a plan built for you',
  bullets: ['Fitzy builds plans around your equipment and schedule', 'Automatic weight targets and deload weeks', 'Weekly coaching and muscle volume insights'],
  cta: 'Unlock Fitzy Pro',
};
const LIMIT_PAYWALL: WorkoutPaywall = { ...AI_PAYWALL, trigger: 'workout_plan_limit', headline: 'Save as many plans as you like' };

const apiError = (status: number, code: string | null, detailCode: string | null = null, message = 'server message') =>
  new WorkoutApiError(message, { status, code, detailCode });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------------------- helpers

function setReducedMotion(reduce: boolean) {
  (window.matchMedia as unknown as ReturnType<typeof vi.fn>).mockImplementation((query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  setReducedMotion(false);
  h.entitlements.current = PRO;
  h.ensureConsent.mockResolvedValue(true);
  const c = h.client;
  c.getToday.mockResolvedValue(todayFor(HOME_PLAN));
  c.getPlans.mockResolvedValue({ items: [listItem(HOME_PLAN)], limits: { max_saved: null, saved: 1 } });
  c.getPlan.mockResolvedValue({ plan: HOME_PLAN });
  c.getTemplates.mockResolvedValue({ items: [] });
  c.getProfile.mockResolvedValue({ profile: profileDto(), prefill: null });
  c.getHistory.mockResolvedValue({ items: [] });
  c.getPrs.mockResolvedValue({ items: [] });
  c.getLibrary.mockResolvedValue({ items: [], next_cursor: null });
  c.markEndedSheetSeen.mockResolvedValue({ seen: true });
  c.fitzyPlanUpdate.mockResolvedValue(proposalResponse());
  c.acceptProposal.mockResolvedValue({ proposal: { ...proposalResponse().proposal, status: 'accepted' }, plan: GYM_PLAN });
  c.declineProposal.mockResolvedValue({ proposal: { ...proposalResponse().proposal, status: 'declined' } });
});

/** The hub on its Plan view, once the plan and the profile have loaded. */
async function renderPlanView() {
  const user = userEvent.setup();
  render(<WorkoutsHub onOpenManualLog={vi.fn()} />);
  await waitFor(() => expect(h.client.getPlans).toHaveBeenCalled());
  await user.click(await screen.findByRole('button', { name: 'Plan' }));
  return user;
}

const card = () => screen.getByTestId('fitzy-plan-update-card');
const messageBox = () => screen.getByLabelText('Your message to Fitzy');
const rebuildButton = () => screen.getByRole('button', { name: 'Rebuild my plan' });
const fitzyDialog = () => screen.queryByTestId('fitzy-plan-update-dialog');

async function openCompose() {
  const user = await renderPlanView();
  await user.click(within(await screen.findByTestId('fitzy-plan-update-card')).getByRole('button', { name: 'Tell Fitzy' }));
  await screen.findByRole('heading', { name: "What's changed?" });
  return user;
}

/** Type the message and send it. */
async function sendMessage(user: ReturnType<typeof userEvent.setup>, text = MESSAGE) {
  fireEvent.change(messageBox(), { target: { value: text } });
  await user.click(rebuildButton());
}

/** Send the message, see the waiting state, then let the request fail (as a real, slow request would). */
async function sendAndFail(user: ReturnType<typeof userEvent.setup>, error: unknown) {
  const pending = deferred<FitzyPlanResponse>();
  h.client.fitzyPlanUpdate.mockReturnValueOnce(pending.promise);
  await sendMessage(user);
  await screen.findByTestId('fitzy-plan-update-working');
  pending.reject(error);
}

async function openResult(response: FitzyPlanResponse = proposalResponse()) {
  h.client.fitzyPlanUpdate.mockResolvedValue(response);
  const user = await openCompose();
  await sendMessage(user);
  await screen.findByRole('button', { name: 'Use this plan' });
  return user;
}

const trackedEvents = () => h.track.mock.calls.map(([payload]) => payload as { name: string; properties: Record<string, unknown> });

// ---------------------------------------------------------------------------------------- tests

describe('entry point', () => {
  it('shows "Something changed?" under the active plan for a person with a profile and a plan', async () => {
    await renderPlanView();

    const entry = await screen.findByTestId('fitzy-plan-update-card');
    expect(within(entry).getByRole('heading', { name: 'Something changed?' })).toBeInTheDocument();
    expect(within(entry).getByText('New gym, new equipment or a different schedule? Tell Fitzy and it will rebuild your plan.')).toBeInTheDocument();
    expect(within(entry).getByRole('button', { name: 'Tell Fitzy' })).toBeInTheDocument();
  });

  it('is not offered without an active plan', async () => {
    h.client.getPlans.mockResolvedValue({ items: [], limits: { max_saved: null, saved: 0 } });
    await renderPlanView();

    await waitFor(() => expect(h.client.getProfile).toHaveBeenCalled());
    await screen.findByText('Starter workout templates');
    expect(screen.queryByTestId('fitzy-plan-update-card')).not.toBeInTheDocument();
    expect(screen.queryByText('Something changed?')).not.toBeInTheDocument();
  });

  it('is not offered without a training profile', async () => {
    h.client.getProfile.mockResolvedValue({ profile: null, prefill: null });
    await renderPlanView();

    await screen.findByRole('heading', { name: 'Home Dumbbell 3x' });
    expect(screen.queryByTestId('fitzy-plan-update-card')).not.toBeInTheDocument();
  });

  it('opens the dialog on its compose step with the message box focused', async () => {
    await openCompose();

    expect(fitzyDialog()).toHaveAttribute('data-phase', 'compose');
    expect(messageBox()).toHaveFocus();
    expect(h.client.fitzyPlanUpdate).not.toHaveBeenCalled();
  });

  it('free account: the button opens the hub paywall, not the dialog, and nothing is requested or tracked', async () => {
    h.entitlements.current = FREE;
    const user = await renderPlanView();

    const button = within(await screen.findByTestId('fitzy-plan-update-card')).getByRole('button', { name: 'Tell Fitzy' });
    await user.click(button);

    // The hub's own paywall modal, with the copy of the Fitzy plan gate.
    expect(await screen.findByRole('heading', { name: 'Get a plan built for you' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Subscribe to Pro' })).toBeInTheDocument();
    expect(fitzyDialog()).not.toBeInTheDocument();
    expect(h.client.fitzyPlanUpdate).not.toHaveBeenCalled();
    expect(h.track).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Subscribe to Pro' }));
    expect(h.push).toHaveBeenCalledWith('/upgrade?source=workout_plan_ai');
  });
});

describe('compose', () => {
  it('"Rebuild my plan" needs a message of 1 to 500 characters; the counter shows near the limit', async () => {
    await openCompose();

    expect(rebuildButton()).toBeDisabled();

    fireEvent.change(messageBox(), { target: { value: '   \n ' } });
    expect(rebuildButton()).toBeDisabled();

    fireEvent.change(messageBox(), { target: { value: 'I joined a gym' } });
    expect(rebuildButton()).toBeEnabled();
    expect(screen.queryByText(/\/ 500/)).not.toBeInTheDocument();

    fireEvent.change(messageBox(), { target: { value: 'a'.repeat(400) } });
    expect(screen.getByText(/400 \/ 500/)).toBeInTheDocument();
    expect(rebuildButton()).toBeEnabled();

    fireEvent.change(messageBox(), { target: { value: 'a'.repeat(500) } });
    expect(screen.getByText(/500 \/ 500/)).toBeInTheDocument();
    expect(rebuildButton()).toBeEnabled();
    expect(messageBox()).not.toHaveAttribute('aria-invalid');

    fireEvent.change(messageBox(), { target: { value: 'a'.repeat(501) } });
    expect(screen.getByText(/501 \/ 500/)).toBeInTheDocument();
    expect(rebuildButton()).toBeDisabled();
    expect(messageBox()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Your message is over the 500 character limit.');
    // The counter is read with the field.
    expect(messageBox()).toHaveAccessibleDescription(/501 \/ 500/);

    // Surrounding spaces are not counted: they are not sent.
    fireEvent.change(messageBox(), { target: { value: `  ${'a'.repeat(500)}  ` } });
    expect(rebuildButton()).toBeEnabled();
  });

  it('an over-long message cannot be sent with the keyboard either', async () => {
    const user = await openCompose();
    fireEvent.change(messageBox(), { target: { value: 'a'.repeat(501) } });

    fireEvent.submit(messageBox().closest('form') as HTMLFormElement);
    await user.click(rebuildButton());

    expect(h.client.fitzyPlanUpdate).not.toHaveBeenCalled();
  });

  it('quick starts fill the message box and leave it editable', async () => {
    const user = await openCompose();

    const group = screen.getByRole('group', { name: 'Quick starts' });
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'I joined a gym',
      'I got new equipment',
      'I can train fewer days',
      'I need shorter sessions',
      'I train at home now',
    ]);

    await user.click(within(group).getByRole('button', { name: 'I joined a gym' }));
    expect(messageBox()).toHaveValue('I joined a gym');
    expect(messageBox()).toHaveFocus();
    expect(rebuildButton()).toBeEnabled();

    // Still an ordinary text box.
    await user.type(messageBox(), ' near work');
    expect(messageBox()).toHaveValue('I joined a gym near work');

    // A second quick start adds to what is there instead of replacing it; the same one twice adds nothing.
    await user.click(within(group).getByRole('button', { name: 'I can train fewer days' }));
    expect(messageBox()).toHaveValue('I joined a gym near work. I can train fewer days');
    await user.click(within(group).getByRole('button', { name: 'I can train fewer days' }));
    expect(messageBox()).toHaveValue('I joined a gym near work. I can train fewer days');
    expect(h.client.fitzyPlanUpdate).not.toHaveBeenCalled();
  });
});

describe('working', () => {
  it('shows an honest waiting state, sends the trimmed message once, and cannot be sent twice', async () => {
    const pending = deferred<FitzyPlanResponse>();
    h.client.fitzyPlanUpdate.mockReturnValue(pending.promise);
    const user = await openCompose();

    fireEvent.change(messageBox(), { target: { value: `  ${MESSAGE}  ` } });
    // Two submits before React can re-render (a double click, Enter plus a click).
    const form = messageBox().closest('form') as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(await screen.findByText('Fitzy is rebuilding your plan. This can take a minute.')).toBeInTheDocument();
    expect(fitzyDialog()).toHaveAttribute('data-phase', 'working');
    expect(fitzyDialog()).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('heading', { name: 'Rebuilding your plan' })).toHaveFocus();
    // No way to send again, and no invented progress.
    expect(screen.queryByRole('button', { name: 'Rebuild my plan' })).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(fitzyDialog()?.textContent).not.toMatch(/\d\s?%/);
    expect(h.ensureConsent).toHaveBeenCalledTimes(1);
    expect(h.client.fitzyPlanUpdate).toHaveBeenCalledTimes(1);
    expect(h.client.fitzyPlanUpdate).toHaveBeenCalledWith(MESSAGE);
    // Nothing is tracked until the answer is in.
    expect(h.track).not.toHaveBeenCalled();

    pending.resolve(proposalResponse());
    expect(await screen.findByRole('heading', { name: 'Gym Strength' })).toHaveFocus();
    expect(h.client.fitzyPlanUpdate).toHaveBeenCalledTimes(1);
    await user.keyboard('{Tab}');
    expect(screen.getByRole('button', { name: 'Use this plan' })).toHaveFocus();
  });

  it('closing the dialog keeps the request: the card follows it and the plan is there when it lands', async () => {
    const pending = deferred<FitzyPlanResponse>();
    h.client.fitzyPlanUpdate.mockReturnValue(pending.promise);
    const user = await openCompose();
    await sendMessage(user);

    await user.click(await screen.findByRole('button', { name: 'Keep browsing' }));
    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());
    expect(within(card()).getByRole('heading', { name: 'Fitzy is rebuilding your plan' })).toBeInTheDocument();

    // Looking in again shows the same wait, not a second request.
    await user.click(within(card()).getByRole('button', { name: 'See progress' }));
    expect(await screen.findByText('Fitzy is rebuilding your plan. This can take a minute.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());

    pending.resolve(proposalResponse());
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('Your new plan from Fitzy is ready to review.'));
    expect(within(card()).getByRole('heading', { name: 'Your new plan is ready' })).toBeInTheDocument();
    expect(h.client.fitzyPlanUpdate).toHaveBeenCalledTimes(1);
    expect(h.client.acceptProposal).not.toHaveBeenCalled();

    await user.click(within(card()).getByRole('button', { name: 'Review plan' }));
    expect(await screen.findByRole('heading', { name: 'Gym Strength' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Use this plan' })).toBeInTheDocument();
  });

  it('a failure while the dialog is closed is said in a toast and waits in the dialog with the message kept', async () => {
    const pending = deferred<FitzyPlanResponse>();
    h.client.fitzyPlanUpdate.mockReturnValue(pending.promise);
    const user = await openCompose();
    await sendMessage(user);
    await user.click(await screen.findByRole('button', { name: 'Keep browsing' }));
    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());

    pending.reject(apiError(503, 'AI_UNAVAILABLE'));
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith(FITZY_UPDATE_COPY.unavailable));

    await user.click(within(card()).getByRole('button', { name: 'Tell Fitzy' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(FITZY_UPDATE_COPY.unavailable);
    expect(messageBox()).toHaveValue(MESSAGE);
  });

  it('moves while waiting, unless the person asked for reduced motion', async () => {
    h.client.fitzyPlanUpdate.mockReturnValue(new Promise(() => {}));
    const user = await openCompose();
    await sendMessage(user);

    await screen.findByTestId('fitzy-plan-update-working');
    expect(screen.getByTestId('fitzy-plan-update-sweep')).toBeInTheDocument();
  });

  it('reduced motion: the same words, nothing moving', async () => {
    setReducedMotion(true);
    h.client.fitzyPlanUpdate.mockReturnValue(new Promise(() => {}));
    const user = await openCompose();
    await sendMessage(user);

    const working = await screen.findByTestId('fitzy-plan-update-working');
    expect(within(working).getByText('Fitzy is rebuilding your plan. This can take a minute.')).toBeInTheDocument();
    expect(screen.queryByTestId('fitzy-plan-update-sweep')).not.toBeInTheDocument();
    expect(working.querySelector('[class*="animate-"]')).toBeNull();
  });
});

describe('result', () => {
  it('shows the plan, why, every day with its exercises, and what else the accept saves', async () => {
    await openResult();

    expect(fitzyDialog()).toHaveAttribute('data-phase', 'result');
    expect(screen.getByRole('heading', { name: 'Gym Strength' })).toBeInTheDocument();
    expect(screen.getByText('Two gym days built around the big lifts, with your knee in mind.')).toBeInTheDocument();

    const days = within(screen.getByRole('list', { name: 'Training days' }));
    expect(days.getByRole('heading', { name: 'Lower A' })).toBeInTheDocument();
    expect(days.getByRole('heading', { name: 'Upper A' })).toBeInTheDocument();
    for (const name of ['Barbell Back Squat', 'Leg Press', 'Plank', 'Barbell Bench Press', 'Mystery Carry']) {
      expect(days.getByText(name)).toBeInTheDocument();
    }
    // Sets × reps where the preview has them (a range, one number, a hold, sets only).
    expect(days.getAllByText('3 × 6–8')).toHaveLength(2);
    expect(days.getByText('3 × 10')).toBeInTheDocument();
    expect(days.getByText('3 × 45s')).toBeInTheDocument();
    expect(days.getAllByText('3 sets').length).toBeGreaterThan(0);
    expect(days.getAllByText('3 sets of 6 to 8 reps')).toHaveLength(2);

    const block = within(screen.getByTestId('fitzy-plan-update-profile-changes'));
    expect(block.getByRole('heading', { name: 'Using this plan also updates your training profile' })).toBeInTheDocument();
    expect(block.getByText('Where you train')).toBeInTheDocument();
    expect(block.getByText('Home → Gym')).toBeInTheDocument();
    expect(block.getByText('Taking care with')).toBeInTheDocument();
    expect(block.getByText('Knee')).toBeInTheDocument();
    expect(screen.queryByTestId('fitzy-plan-update-profile-unchanged')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fitzy-plan-update-fallback')).not.toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'Use this plan' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled();
    // Nothing has been saved by showing it.
    expect(h.client.acceptProposal).not.toHaveBeenCalled();
    expect(h.client.getPlans).toHaveBeenCalledTimes(1);
  });

  it('no profile changes: no "also updates" block, and it says the profile stays as it is', async () => {
    await openResult(proposalResponse({ profile_changes: [] }));

    expect(screen.getByRole('heading', { name: 'Gym Strength' })).toBeInTheDocument();
    expect(screen.queryByTestId('fitzy-plan-update-profile-changes')).not.toBeInTheDocument();
    expect(screen.queryByText('Using this plan also updates your training profile')).not.toBeInTheDocument();
    expect(screen.getByText('Your training profile stays as it is.')).toBeInTheDocument();
  });

  it('fallback: a quiet note that this is a proven plan, not a custom one', async () => {
    await openResult(proposalResponse({ fallback: true, rationale: "Here's a proven plan that fits your schedule and equipment." }));

    expect(screen.getByTestId('fitzy-plan-update-fallback')).toHaveTextContent(
      'This time Fitzy matched you with one of our proven plans that fits your schedule and equipment, rather than writing a custom one.'
    );
    // Still the same decision, with the same profile changes.
    expect(screen.getByTestId('fitzy-plan-update-profile-changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use this plan' })).toBeEnabled();
  });

  it('a change with a key this client does not know is shown like any other', async () => {
    const unknown = { key: 'preferred_time', title: 'When you train', detail: 'Mornings' } as unknown as ProfileChange;
    await openResult(proposalResponse({ profile_changes: [CHANGES[0], unknown] }));

    const block = within(screen.getByTestId('fitzy-plan-update-profile-changes'));
    expect(block.getByText('When you train')).toBeInTheDocument();
    expect(block.getByText('Mornings')).toBeInTheDocument();
    expect(block.getByText('Home → Gym')).toBeInTheDocument();
    expect(block.getAllByRole('term')).toHaveLength(2);
  });
});

describe('use this plan', () => {
  it('saves, closes, says so, and reloads today, plans, the active plan and the profile', async () => {
    const saving = deferred<{ proposal: unknown; plan: Plan }>();
    h.client.acceptProposal.mockReturnValue(saving.promise);
    const user = await openResult();

    // What the server returns once the plan and the profile are saved.
    h.client.getToday.mockResolvedValue(todayFor(GYM_PLAN));
    h.client.getPlans.mockResolvedValue({ items: [listItem(GYM_PLAN), { ...listItem(HOME_PLAN), status: 'inactive' }], limits: { max_saved: null, saved: 2 } });
    h.client.getPlan.mockResolvedValue({ plan: GYM_PLAN });
    h.client.getProfile.mockResolvedValue({ profile: profileDto({ active_equipment_profile: 'gym', limitations: ['knee'] }), prefill: null });

    const use = screen.getByRole('button', { name: 'Use this plan' });
    await user.click(use);
    await user.click(use);

    // Its own busy state; no second accept, no way to decline mid-save.
    const busy = await screen.findByRole('button', { name: 'Saving your plan...' });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    // Still holding focus, and a third press does nothing.
    expect(busy).toHaveFocus();
    await user.click(busy);
    expect(screen.getByRole('button', { name: 'Not now' })).toBeDisabled();
    expect(h.client.acceptProposal).toHaveBeenCalledTimes(1);
    expect(h.client.acceptProposal).toHaveBeenCalledWith('proposal-1', { activate: true });
    expect(h.client.getPlans).toHaveBeenCalledTimes(1);

    saving.resolve({ proposal: {}, plan: GYM_PLAN });

    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());
    expect(h.toast.success).toHaveBeenCalledWith('Gym Strength is now your active plan');
    // The page shows the new plan and the new profile.
    expect(await screen.findByRole('heading', { name: 'Gym Strength' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Profile (gym)' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('workouts-today-hero')).toHaveTextContent('Gym Strength'));
    expect(h.client.getToday).toHaveBeenCalledTimes(2);
    expect(h.client.getPlans).toHaveBeenCalledTimes(2);
    expect(h.client.getProfile).toHaveBeenCalledTimes(2);
    expect(h.client.getPlan).toHaveBeenLastCalledWith('plan-gym');
    expect(h.client.declineProposal).not.toHaveBeenCalled();

    // The entry point is ready for the next change, with an empty message box.
    await user.click(within(card()).getByRole('button', { name: 'Tell Fitzy' }));
    expect(await screen.findByLabelText('Your message to Fitzy')).toHaveValue('');
  });

  it('plan limit: the reason is shown in place, the plan stays, and Pro is one tap away', async () => {
    h.client.acceptProposal.mockRejectedValue(new WorkoutPremiumError('Free accounts can keep 3 saved plans', LIMIT_PAYWALL));
    const user = await openResult();

    await user.click(screen.getByRole('button', { name: 'Use this plan' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Free accounts can keep 3 saved plans');
    // Keyboard focus is still on the button that was pressed.
    expect(screen.getByRole('button', { name: 'Use this plan' })).toHaveFocus();
    // The suggestion is still there, complete, and can be tried again.
    expect(screen.getByRole('heading', { name: 'Gym Strength' })).toBeInTheDocument();
    expect(screen.getByTestId('fitzy-plan-update-profile-changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use this plan' })).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled();
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.client.getPlans).toHaveBeenCalledTimes(1);

    await user.click(within(alert).getByRole('button', { name: 'See FitCircle Pro' }));
    expect(await screen.findByRole('heading', { name: 'Save as many plans as you like' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Back on the page the plan is still waiting.
    await user.click(await within(card()).findByRole('button', { name: 'Review plan' }));
    expect(await screen.findByRole('heading', { name: 'Gym Strength' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Free accounts can keep 3 saved plans');
  });

  it('any other failure is shown in place and a second try can succeed', async () => {
    h.client.acceptProposal.mockRejectedValueOnce(apiError(500, 'INTERNAL_SERVER_ERROR'));
    const user = await openResult();

    await user.click(screen.getByRole('button', { name: 'Use this plan' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't save this plan. Try again in a moment.");
    expect(screen.queryByRole('button', { name: 'See FitCircle Pro' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Gym Strength' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Use this plan' }));
    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());
    expect(h.client.acceptProposal).toHaveBeenCalledTimes(2);
    expect(h.toast.success).toHaveBeenCalledWith('Gym Strength is now your active plan');
  });

  it.each([
    [apiError(0, 'NETWORK_ERROR'), FITZY_UPDATE_COPY.network],
    [apiError(409, 'PROPOSAL_NOT_PENDING'), FITZY_UPDATE_COPY.acceptGone],
    [apiError(422, 'PLAN_INVALID'), FITZY_UPDATE_COPY.acceptStale],
  ])('accept failure %#: its own words', async (error, copy) => {
    h.client.acceptProposal.mockRejectedValue(error);
    const user = await openResult();

    await user.click(screen.getByRole('button', { name: 'Use this plan' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(copy);
    expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled();
  });
});

describe('not now', () => {
  it('declines, closes, and changes nothing', async () => {
    const user = await openResult();

    await user.click(screen.getByRole('button', { name: 'Not now' }));

    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());
    expect(h.client.declineProposal).toHaveBeenCalledTimes(1);
    expect(h.client.declineProposal).toHaveBeenCalledWith('proposal-1', 'not_now');
    expect(h.client.acceptProposal).not.toHaveBeenCalled();
    // No reload, no success message, the old plan is still the plan.
    expect(h.client.getPlans).toHaveBeenCalledTimes(1);
    expect(h.client.getProfile).toHaveBeenCalledTimes(1);
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Home Dumbbell 3x' })).toBeInTheDocument();
    expect(within(card()).getByRole('heading', { name: 'Something changed?' })).toBeInTheDocument();

    await user.click(within(card()).getByRole('button', { name: 'Tell Fitzy' }));
    expect(await screen.findByLabelText('Your message to Fitzy')).toHaveValue('');
  });

  it('a decline that does not reach the server is not the person’s problem', async () => {
    h.client.declineProposal.mockRejectedValue(apiError(0, 'NETWORK_ERROR'));
    const user = await openResult();

    await user.click(screen.getByRole('button', { name: 'Not now' }));

    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(within(card()).getByRole('heading', { name: 'Something changed?' })).toBeInTheDocument();
  });
});

describe('when the rebuild does not come back', () => {
  it('Pro gate: the hub paywall opens with the server’s copy and the message is kept', async () => {
    h.client.fitzyPlanUpdate.mockRejectedValue(new WorkoutPremiumError('Fitzy plans are part of FitCircle Pro', AI_PAYWALL));
    const user = await openCompose();
    await sendMessage(user);

    expect(await screen.findByRole('heading', { name: 'Get a plan built for you' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unlock Fitzy Pro' })).toBeInTheDocument();
    expect(fitzyDialog()).not.toBeInTheDocument();
    expect(trackedEvents()).toEqual([{ name: 'Workout Fitzy Plan Requested', properties: { has_request: true, mode: 'update', outcome: 'paywall' } }]);

    await user.keyboard('{Escape}');
    await user.click(await within(card()).findByRole('button', { name: 'Tell Fitzy' }));
    expect(await screen.findByLabelText('Your message to Fitzy')).toHaveValue(MESSAGE);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('AI consent missing on the server: says what is needed and links to privacy settings', async () => {
    const user = await openCompose();
    await sendAndFail(user, apiError(403, 'AI_CONSENT_REQUIRED'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Fitzy needs AI features turned on before it can rebuild your plan. You can turn them on in your privacy settings.');
    const link = within(alert).getByRole('link', { name: /Open privacy settings/ });
    expect(link).toHaveAttribute('href', '/settings/privacy');
    // A new tab, so the typed message is not lost.
    expect(link).toHaveAttribute('target', '_blank');
    expect(h.invalidateConsent).toHaveBeenCalledTimes(1);
    expect(fitzyDialog()).toHaveAttribute('data-phase', 'compose');
    expect(messageBox()).toHaveValue(MESSAGE);
    expect(messageBox()).toHaveFocus();
    expect(trackedEvents()).toEqual([{ name: 'Workout Fitzy Plan Requested', properties: { has_request: true, mode: 'update', outcome: 'error' } }]);
  });

  it('AI consent declined at the prompt: nothing is sent or tracked, and the same explanation shows', async () => {
    h.ensureConsent.mockResolvedValue(false);
    const user = await openCompose();
    await sendMessage(user);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(FITZY_UPDATE_COPY.consent);
    expect(within(alert).getByRole('link', { name: /Open privacy settings/ })).toHaveAttribute('href', '/settings/privacy');
    expect(h.client.fitzyPlanUpdate).not.toHaveBeenCalled();
    expect(h.track).not.toHaveBeenCalled();
    expect(messageBox()).toHaveValue(MESSAGE);

    // Asking again asks for consent again; allowing it sends the same message.
    h.ensureConsent.mockResolvedValue(true);
    await user.click(rebuildButton());
    expect(await screen.findByRole('button', { name: 'Use this plan' })).toBeInTheDocument();
    expect(h.client.fitzyPlanUpdate).toHaveBeenCalledWith(MESSAGE);
  });

  it('training profile incomplete: the training-profile dialog opens and the message is kept', async () => {
    h.client.fitzyPlanUpdate.mockRejectedValue(apiError(400, 'VALIDATION_ERROR', 'PROFILE_REQUIRED', 'Set up your training profile first'));
    const user = await openCompose();
    await sendMessage(user);

    // The hub's existing dialog, on top; ours steps aside.
    expect(await screen.findByRole('heading', { name: 'Training profile' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeInTheDocument();
    expect(fitzyDialog()).not.toBeInTheDocument();
    expect(h.toast.message).toHaveBeenCalledWith(FITZY_UPDATE_COPY.profile);

    await user.keyboard('{Escape}');
    await user.click(await within(card()).findByRole('button', { name: 'Tell Fitzy' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Fitzy needs your training days and session length first. Add them to your training profile, then tell Fitzy again.'
    );
    expect(messageBox()).toHaveValue(MESSAGE);
  });

  it.each([
    ['daily limit (429)', apiError(429, 'RATE_LIMITED'), "You've reached today's limit for new Fitzy plans. Try again tomorrow."],
    ['Fitzy unavailable or the message could not be read (503)', apiError(503, 'AI_UNAVAILABLE'), "Fitzy couldn't rebuild your plan right now. Try again in a bit."],
    ['no connection', apiError(0, 'NETWORK_ERROR', null, 'Failed to fetch'), "We couldn't reach FitCircle. Check your connection and try again."],
    ['timeout', apiError(0, 'TIMEOUT'), 'Rebuilding took longer than expected, so we stopped waiting. Try again in a bit.'],
    ['a gateway timeout page (504, no code)', apiError(504, null), "Fitzy couldn't rebuild your plan right now. Try again in a bit."],
    ['something that is not an API error', new Error('boom'), "Fitzy couldn't rebuild your plan right now. Try again in a bit."],
  ])('%s: its own words, announced, back on the message with nothing lost', async (_label, error, copy) => {
    const user = await openCompose();
    await sendAndFail(user, error);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(copy);
    // The server's or the browser's raw message is never shown.
    expect(alert).not.toHaveTextContent(/server message|Failed to fetch|boom/);
    expect(fitzyDialog()).toHaveAttribute('data-phase', 'compose');
    expect(messageBox()).toHaveValue(MESSAGE);
    expect(messageBox()).toHaveFocus();
    // Never dressed up as "nothing changed", and nothing was saved or reloaded.
    expect(fitzyDialog()?.textContent).not.toMatch(/nothing changed|stays as it is/i);
    expect(screen.queryByRole('button', { name: 'Use this plan' })).not.toBeInTheDocument();
    expect(h.client.acceptProposal).not.toHaveBeenCalled();
    expect(h.client.getPlans).toHaveBeenCalledTimes(1);
    expect(trackedEvents()).toEqual([{ name: 'Workout Fitzy Plan Requested', properties: { has_request: true, mode: 'update', outcome: 'error' } }]);

    // Editing clears the alert; sending again works.
    fireEvent.change(messageBox(), { target: { value: `${MESSAGE}.` } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(rebuildButton());
    expect(await screen.findByRole('button', { name: 'Use this plan' })).toBeInTheDocument();
    expect(h.client.fitzyPlanUpdate).toHaveBeenCalledTimes(2);
  });

  it('maps the server answers the way the screen words them', () => {
    expect(submitFailureOf(apiError(403, 'AI_CONSENT_REQUIRED')).kind).toBe('consent');
    expect(submitFailureOf(apiError(400, 'VALIDATION_ERROR', 'PROFILE_REQUIRED')).kind).toBe('profile');
    expect(submitFailureOf(apiError(400, 'VALIDATION_ERROR')).kind).toBe('invalid');
    expect(submitFailureOf(apiError(401, 'UNAUTHORIZED')).kind).toBe('signedOut');
    expect(submitFailureOf(apiError(429, null)).kind).toBe('limit');
    expect(submitFailureOf(apiError(503, 'FEATURE_DISABLED')).kind).toBe('unavailable');
    expect(submitFailureOf(apiError(500, 'INTERNAL_SERVER_ERROR')).kind).toBe('unavailable');
  });
});

describe('analytics', () => {
  it('a plan with profile changes: outcome and a count, never the message or what changed', async () => {
    await openResult();

    expect(trackedEvents()).toEqual([
      { name: 'Workout Fitzy Plan Requested', properties: { has_request: true, mode: 'update', outcome: 'proposal', profile_changes: 2 } },
    ]);
    const sent = JSON.stringify(h.track.mock.calls);
    for (const secret of [MESSAGE, 'gym', 'knee', 'Knee', 'Home → Gym', 'Where you train', 'Taking care with', 'location', 'limitations', 'Gym Strength']) {
      expect(sent).not.toContain(secret);
    }
  });

  it('a wish only: a count of 0', async () => {
    await openResult(proposalResponse({ profile_changes: [] }));

    expect(trackedEvents()).toEqual([
      { name: 'Workout Fitzy Plan Requested', properties: { has_request: true, mode: 'update', outcome: 'proposal', profile_changes: 0 } },
    ]);
  });

  it('a template fallback is its own outcome', async () => {
    await openResult(proposalResponse({ fallback: true }));

    expect(trackedEvents()).toEqual([
      { name: 'Workout Fitzy Plan Requested', properties: { has_request: true, mode: 'update', outcome: 'fallback', profile_changes: 2 } },
    ]);
  });

  it('accepting and declining send no further events', async () => {
    const user = await openResult();
    await user.click(screen.getByRole('button', { name: 'Use this plan' }));
    await waitFor(() => expect(h.toast.success).toHaveBeenCalled());

    expect(h.track).toHaveBeenCalledTimes(1);
  });
});

describe('keyboard only', () => {
  it('open, write, send, review and accept without a pointer', async () => {
    const user = await renderPlanView();
    const entry = within(await screen.findByTestId('fitzy-plan-update-card')).getByRole('button', { name: 'Tell Fitzy' });

    entry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(messageBox()).toHaveFocus());

    await user.keyboard('I got a kettlebell');
    // Message box → five quick starts → Rebuild my plan.
    for (let i = 0; i < 6; i += 1) await user.tab();
    expect(rebuildButton()).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('heading', { name: 'Gym Strength' })).toHaveFocus();
    expect(h.client.fitzyPlanUpdate).toHaveBeenCalledWith('I got a kettlebell');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Use this plan' })).toHaveFocus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(fitzyDialog()).not.toBeInTheDocument());
    expect(h.client.acceptProposal).toHaveBeenCalledWith('proposal-1', { activate: true });
  });
});

describe('exerciseTarget', () => {
  const target = (over: Partial<PlanDraftExercise>) => exerciseTarget(draftExercise(0, 'x', over));

  it('writes what the preview holds and invents nothing', () => {
    expect(target({ target_sets: 3, rep_min: 8, rep_max: 12 })).toEqual({ text: '3 × 8–12', spoken: '3 sets of 8 to 12 reps' });
    expect(target({ target_sets: 5, rep_min: 5, rep_max: 5 })).toEqual({ text: '5 × 5', spoken: '5 sets of 5 reps' });
    expect(target({ target_sets: 1, rep_min: null, rep_max: 15 })).toEqual({ text: '1 × 15', spoken: '1 set of 15 reps' });
    expect(target({ target_sets: 2, rep_min: null, rep_max: null, target_seconds: 30 })).toEqual({ text: '2 × 30s', spoken: '2 sets of 30 seconds' });
    expect(target({ target_sets: 4, rep_min: null, rep_max: null, target_seconds: null })).toEqual({ text: '4 sets', spoken: '4 sets' });
    expect(target({ target_sets: 0 })).toBeNull();
  });
});

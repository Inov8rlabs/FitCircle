import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn() }),
}));

vi.mock('@/lib/analytics', () => ({
  analytics: { track: vi.fn() },
  AnalyticsEvents: {
    quickSaveActionTapped: (p: unknown) => ({ name: 'Quick Save Action Tapped', props: p }),
    quickSaveCompleted: (p: unknown) => ({ name: 'Quick Save Completed', props: p }),
    starterSquadJoined: (p: unknown) => ({ name: 'Starter Squad Joined', props: p }),
  },
}));

const completeQuickSaveMock = vi.fn().mockResolvedValue({
  saved: true,
  actionKind: 'express_move',
  streakClaimed: true,
  currentStreak: 5,
  commitmentDay: 9,
});
const joinStarterSquadMock = vi.fn().mockResolvedValue({
  circle_id: 'c-squad-1',
  circle_name: '21-Day Strength Circle #1',
  member_count: 6,
  max_members: 8,
  first_day: '2027-01-01',
  last_day: '2027-01-21',
  track: 'strength_starter',
  already_member: false,
});

vi.mock('@/lib/api/wave0-client', () => ({
  wave0Client: {
    completeQuickSave: (...args: unknown[]) => completeQuickSaveMock(...args),
    joinStarterSquad: (...args: unknown[]) => joinStarterSquadMock(...args),
  },
}));

import { QuickSaveFeedCard, StarterSquadFeedCard } from '@/components/home/Wave0FeedCards';

describe('Wave 0 Web Home Feed cards', () => {
  it('renders QuickSaveFeedCard and completes a 5-minute express reset', async () => {
    const user = userEvent.setup();
    const onCompleted = vi.fn();
    render(
      <QuickSaveFeedCard
        props={{
          reason: 'missed_yesterday',
          eyebrow: '5-MINUTE SAVE',
          title: 'Keep the chain alive today',
          body: 'A 5-minute win counts today.',
          commitment_day: 9,
          commitment_total_days: 21,
          actions: [
            { kind: 'express_move', label: '5-min move', sublabel: 'Quick bodyweight reset', icon: 'bolt' },
            { kind: 'meal_snap', label: 'Snap 1 meal', sublabel: 'Photo or voice log', icon: 'camera' },
            { kind: 'quick_checkin', label: '10-sec check-in', sublabel: 'Mood and energy', icon: 'checkmark' },
          ],
        }}
        onDismiss={vi.fn()}
        onCompleted={onCompleted}
        onOpenCheckIn={vi.fn()}
      />
    );

    expect(screen.getByText('Keep the chain alive today')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /5-min move/i }));
    expect(screen.getByText('5-minute express reset')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Mark done and claim today/i }));

    await waitFor(() => expect(completeQuickSaveMock).toHaveBeenCalledWith({ actionKind: 'express_move', source: 'web_dashboard' }));
    expect(onCompleted).toHaveBeenCalled();
  });

  it('renders StarterSquadFeedCard and joins matched 21-day squad in one tap', async () => {
    const user = userEvent.setup();
    render(
      <StarterSquadFeedCard
        props={{
          track: 'strength_starter',
          title: '21-Day Strength Circle',
          subtitle: 'Guided workouts and protein goals with a small training crew.',
          cohort_label: '21-day round · active now',
          spots_filled: 5,
          max_members: 8,
          cta_label: 'Join a 21-day circle',
        }}
        onDismiss={vi.fn()}
      />
    );

    expect(screen.getByText('5 of 8 spots filled')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Join a 21-day circle' }));
    await waitFor(() => expect(joinStarterSquadMock).toHaveBeenCalledWith({ track: 'strength_starter', source: 'home_feed' }));
    expect(pushMock).toHaveBeenCalledWith('/fitcircles/c-squad-1');
  });
});

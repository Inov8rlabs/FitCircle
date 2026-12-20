import { beforeEach, describe, expect, it, vi } from 'vitest';

const { enumValueMock } = vi.hoisted(() => ({
  enumValueMock: vi.fn(),
}));

vi.mock('@/lib/remote-config', () => ({
  RemoteConfigService: {
    enumValue: enumValueMock,
  },
}));

import { Wave0Flags } from '@/lib/wave0/flags';

const CTX = { userId: 'u-1', platform: 'ios' as const, appVersion: '1.2.0', country: 'US' };

describe('Wave0Flags.resolve', () => {
  beforeEach(() => {
    enumValueMock.mockReset();
  });

  it('enables all surfaces when master and pillar switches are on', async () => {
    enumValueMock.mockResolvedValue('on');
    const flags = await Wave0Flags.resolve(CTX);
    expect(flags).toEqual({
      master: true,
      onboardingBlueprint: true,
      starterSquad: true,
      quickSave: true,
      webWorkouts: true,
    });
  });

  it('instantly disables EVERY Wave 0 + Web Workouts surface when wave0_q5_enabled is off', async () => {
    enumValueMock.mockImplementation(async (key: string) =>
      key === 'wave0_q5_enabled' ? 'off' : 'on'
    );
    const flags = await Wave0Flags.resolve(CTX);
    expect(flags).toEqual({
      master: false,
      onboardingBlueprint: false,
      starterSquad: false,
      quickSave: false,
      webWorkouts: false,
    });
  });

  it('allows individual pillar switches to revert independently while master is on', async () => {
    enumValueMock.mockImplementation(async (key: string) => {
      if (key === 'starter_squad_enabled' || key === 'web_workouts_enabled') return 'off';
      return 'on';
    });
    const flags = await Wave0Flags.resolve(CTX);
    expect(flags).toEqual({
      master: true,
      onboardingBlueprint: true,
      starterSquad: false,
      quickSave: true,
      webWorkouts: false,
    });
  });

  it('fails open to on if Remote Config throws', async () => {
    enumValueMock.mockRejectedValue(new Error('db unavailable'));
    const flags = await Wave0Flags.resolve(CTX);
    expect(flags).toEqual({
      master: true,
      onboardingBlueprint: true,
      starterSquad: true,
      quickSave: true,
      webWorkouts: true,
    });
  });
});

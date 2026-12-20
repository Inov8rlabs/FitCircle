/**
 * Wave 0 Master & Per-Pillar Feature Flags (docs/WAVE0_Q5_SPRINT_SPEC.md §7).
 *
 * Flipping `wave0_q5_enabled` to 'off' in Admin Tools → Remote Config immediately
 * reverts EVERY Wave 0 user-facing surface across Backend, Web, iOS, and Android
 * without an app release or deploy. Individual pillar switches allow granular rollback.
 */
import { RemoteConfigService, type RemoteConfigContext } from '@/lib/remote-config';

export interface ResolvedWave0Flags {
  /** Master kill switch (`wave0_q5_enabled`). */
  master: boolean;
  /** P1: Day-0 21-day Blueprint & commitment CTA (`onboarding_blueprint_enabled`). */
  onboardingBlueprint: boolean;
  /** P2: Auto-matched 21-day starter circles (`starter_squad_enabled`). */
  starterSquad: boolean;
  /** P3: 5-Minute Save anti-quitter card & push copy (`quick_save_enabled`). */
  quickSave: boolean;
  /** Authenticated Web Workouts v1.2.0 UI (`web_workouts_enabled`). */
  webWorkouts: boolean;
}

export class Wave0Flags {
  static async resolve(ctx: RemoteConfigContext): Promise<ResolvedWave0Flags> {
    const [master, blueprint, squad, quickSave, webWorkouts] = await Promise.all([
      RemoteConfigService.enumValue('wave0_q5_enabled', ctx).catch(() => 'on'),
      RemoteConfigService.enumValue('onboarding_blueprint_enabled', ctx).catch(() => 'on'),
      RemoteConfigService.enumValue('starter_squad_enabled', ctx).catch(() => 'on'),
      RemoteConfigService.enumValue('quick_save_enabled', ctx).catch(() => 'on'),
      RemoteConfigService.enumValue('web_workouts_enabled', ctx).catch(() => 'on'),
    ]);
    const isMasterOn = master !== 'off';
    return {
      master: isMasterOn,
      onboardingBlueprint: isMasterOn && blueprint !== 'off',
      starterSquad: isMasterOn && squad !== 'off',
      quickSave: isMasterOn && quickSave !== 'off',
      webWorkouts: isMasterOn && webWorkouts !== 'off',
    };
  }
}

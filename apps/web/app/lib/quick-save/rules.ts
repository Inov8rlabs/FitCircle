/**
 * Pure eligibility & card builder for quick_save@1 (docs/WAVE0_Q5_SPRINT_SPEC.md §5.1–5.2).
 * Zero emoji in all copy (DESIGN_LANGUAGE.md §6).
 */
import type { QuickSaveCardProps, QuickSaveReason } from './types';

export const QUICK_SAVE_EVENING_HOUR = 17;

export interface QuickSaveEligibilityInput {
  enabled: boolean;
  checkedInToday: boolean;
  alreadySavedToday: boolean;
  dismissedToday: boolean;
  missedYesterday: boolean;
  hasPriorActivity: boolean;
  localHour: number;
  currentStreak: number;
  commitmentDay: number | null;
  commitmentTotalDays: number | null;
}

/** Pure decision: returns card props when a slip-risk trigger fires, else null. */
export function buildQuickSaveCard(input: QuickSaveEligibilityInput): QuickSaveCardProps | null {
  if (!input.enabled) return null;
  if (input.checkedInToday || input.alreadySavedToday || input.dismissedToday) return null;

  let reason: QuickSaveReason | null = null;
  if (input.missedYesterday && input.hasPriorActivity) {
    reason = 'missed_yesterday';
  } else if (input.localHour >= QUICK_SAVE_EVENING_HOUR && (input.commitmentDay != null || input.currentStreak >= 2)) {
    reason = 'evening_save';
  }
  if (!reason) return null;

  const hasCommitment = input.commitmentDay != null && input.commitmentTotalDays != null;
  const title =
    reason === 'missed_yesterday'
      ? 'Keep the chain alive today'
      : hasCommitment
        ? `Save day ${input.commitmentDay} of ${input.commitmentTotalDays}`
        : 'Lock in today in 5 minutes';

  const body =
    reason === 'missed_yesterday'
      ? hasCommitment
        ? `Missed yesterday? A 5-minute win counts today and keeps day ${input.commitmentDay} of your ${input.commitmentTotalDays}-day plan moving.`
        : 'Missed yesterday? One 5-minute win counts today so one off day never becomes two.'
      : 'Short on time tonight? Pick one quick win to claim today before midnight.';

  return {
    reason,
    eyebrow: '5-MINUTE SAVE',
    title,
    body,
    commitment_day: hasCommitment ? input.commitmentDay : null,
    commitment_total_days: hasCommitment ? input.commitmentTotalDays : null,
    actions: [
      { kind: 'express_move', label: '5-min move', sublabel: 'Quick bodyweight reset', icon: 'bolt' },
      { kind: 'meal_snap', label: 'Snap 1 meal', sublabel: 'Photo or voice log', icon: 'camera' },
      { kind: 'quick_checkin', label: '10-sec check-in', sublabel: 'Mood and energy', icon: 'checkmark' },
    ],
  };
}

export function commitmentDayBand(day: number | null | undefined): 'none' | 'd1_7' | 'd8_14' | 'd15_21' | 'd22_plus' {
  if (day == null || day < 1) return 'none';
  if (day <= 7) return 'd1_7';
  if (day <= 14) return 'd8_14';
  if (day <= 21) return 'd15_21';
  return 'd22_plus';
}

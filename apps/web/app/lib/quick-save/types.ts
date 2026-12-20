/**
 * Wave 0 Pillar 3: "5-Minute Save" Anti-Quitter card & micro-action (docs/WAVE0_Q5_SPRINT_SPEC.md §5).
 */
export const QUICK_SAVE_ACTION_KINDS = ['express_move', 'walk_10', 'meal_snap', 'quick_checkin'] as const;
export type QuickSaveActionKind = (typeof QUICK_SAVE_ACTION_KINDS)[number];

export const QUICK_SAVE_SOURCES = ['home_feed', 'push_dmt', 'web_dashboard'] as const;
export type QuickSaveSource = (typeof QUICK_SAVE_SOURCES)[number];

export type QuickSaveReason = 'missed_yesterday' | 'evening_save';

export interface QuickSaveActionOption {
  kind: QuickSaveActionKind;
  label: string;
  sublabel: string;
  icon: 'bolt' | 'camera' | 'checkmark';
}

export interface QuickSaveCardProps {
  reason: QuickSaveReason;
  eyebrow: string;
  title: string;
  body: string;
  commitment_day: number | null;
  commitment_total_days: number | null;
  actions: QuickSaveActionOption[];
}

export interface QuickSaveCompleteResult {
  saved: boolean;
  actionKind: QuickSaveActionKind;
  streakClaimed: boolean;
  currentStreak: number;
  commitmentDay: number | null;
}

export interface ExpressMoveStep {
  id: string;
  name: string;
  durationSeconds: number;
  cue: string;
}

/** Deterministic 5-minute zero-equipment bodyweight reset (3 moves + transition). */
export const EXPRESS_MOVE_ROUTINE: readonly ExpressMoveStep[] = Object.freeze([
  { id: 'bodyweight_squats', name: 'Bodyweight squats', durationSeconds: 90, cue: 'Steady pace, chest tall, knees tracking over toes.' },
  { id: 'incline_pushups', name: 'Wall or floor push-ups', durationSeconds: 90, cue: 'Control the lowering phase and brace your core.' },
  { id: 'march_and_stretch', name: 'Brisk march and shoulder rolls', durationSeconds: 120, cue: 'Keep moving lightly to raise heart rate and loosen up.' },
]);

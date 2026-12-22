/**
 * Wave 0 Pillar 2: Auto-matched 21-day Starter Squads (docs/WAVE0_Q5_SPRINT_SPEC.md §4).
 */
import type { CircleType } from '../types/circle';

export const SQUAD_TRACKS = [
  'weight_loss_reset',
  'strength_starter',
  'steps_and_protein',
  'consistency_habit',
] as const;

export type SquadTrack = (typeof SQUAD_TRACKS)[number];

export const SQUAD_MAX_MEMBERS = 8;
export const SQUAD_DURATION_DAYS = 21;
export const SQUAD_MIN_ACTIVE_MEMBERS = 3;

export interface SquadTrackDefinition {
  track: SquadTrack;
  title: string;
  subtitle: string;
  /** Written to `fitcircles.type` (DB enum challenge_type), so it must be a real CircleType. */
  circleType: CircleType;
  dailyGoalSteps: number | null;
}

export interface SquadMatchPreview {
  eligible: boolean;
  already_in_squad_id: string | null;
  already_in_squad_name: string | null;
  track: SquadTrack;
  title: string;
  subtitle: string;
  cohort_label: string;
  spots_filled: number;
  max_members: number;
  first_day: string;
  last_day: string;
}

export interface SquadJoinResult {
  circle_id: string;
  circle_name: string;
  member_count: number;
  max_members: number;
  first_day: string;
  last_day: string;
  track: SquadTrack;
  already_member: boolean;
}

export interface StarterSquadCardProps {
  track: SquadTrack;
  title: string;
  subtitle: string;
  cohort_label: string;
  spots_filled: number;
  max_members: number;
  cta_label: string;
}

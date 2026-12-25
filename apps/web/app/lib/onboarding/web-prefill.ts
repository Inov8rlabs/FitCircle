/**
 * Carrying the web answers into the app (docs/CONVERSION_SPRINT_SPEC.md §5.11): the pure decision
 * behind `prefill` on GET /api/mobile/onboarding/status.
 *
 * A person who answered the quiz and saved a plan on the web has an active `user_commitments` row
 * before app onboarding ever began. That can only come from the web: the apps save the commitment
 * at step 5, after progress is stored. For that person, 1.2.2 onboarding opens with the goal, the
 * training place and the days already chosen, and shows the commitment as made.
 *
 * `prefill` is sent only when ALL hold:
 *   1. the caller declared `conversion@1` (older apps never see the field);
 *   2. `conversion_sprint_enabled` and `onboarding_web_prefill` are on;
 *   3. `profiles.onboarding_completed` is not true;
 *   4. there is no saved onboarding step (no `onboarding_progress` row with a `step`);
 *   5. an active commitment exists: status `active` and its last day has not passed in the
 *      commitment's own time zone. A row whose 21 days are over reads `completed` everywhere else
 *      (CommitmentService.hydrate), and "Day 21 of 21" would not be true for it.
 *
 * Anything else: null, and the caller omits the field. Clients then run today's onboarding and
 * never build a prefill from anything else. A row that is unusable (no goal, a bad date, days per
 * week outside 1 to 7) is also null: nothing is guessed.
 *
 * The payload carries what the commitment row holds and nothing more. No body measurement and no
 * activity level: the web stores no activity level, and body details are entered behind the app's
 * own privacy gate.
 *
 * No I/O here. The reads live beside the route (api/mobile/onboarding/status/prefill-facts.ts).
 */
import { isValidTimezone } from '../streaks/streak-calculator';

import { BLUEPRINT_EQUIPMENT, commitmentDayBounds, DEFAULT_COMMITMENT_DURATION_DAYS, localDateIn, type BlueprintEquipment } from './blueprint';

/** `user_commitments.timezone` column default (migration 150), used when the stored zone is unusable. */
const COMMITMENT_DEFAULT_TIMEZONE = 'America/New_York';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The `prefill` object of GET /api/mobile/onboarding/status. */
export interface OnboardingPrefill {
  /** Where the answers come from. Version 1 has one source. */
  source: 'commitment';
  goal: string;
  /** null when the row has none (or a value the Blueprint does not know). */
  equipment: BlueprintEquipment | null;
  daysPerWeek: number;
  templateKey: string | null;
  /** Local calendar date the 21 days started (YYYY-MM-DD). */
  startDate: string;
  /** 1-based day of the commitment today, in the commitment's time zone. */
  dayNumber: number;
}

/**
 * The columns of `user_commitments` the decision reads (all exist in migration 150 and in the
 * schema snapshot; a test checks the list against the snapshot).
 */
export const WEB_PREFILL_COMMITMENT_COLUMNS = [
  'goal',
  'equipment',
  'days_per_week',
  'template_key',
  'start_date',
  'end_date',
  'duration_days',
  'timezone',
  'status',
] as const;

export type WebPrefillCommitmentRow = Partial<Record<(typeof WEB_PREFILL_COMMITMENT_COLUMNS)[number], unknown>>;

export interface WebPrefillFacts {
  /** The caller declared `conversion@1`. */
  conversion: boolean;
  /** `conversion_sprint_enabled` and `onboarding_web_prefill` are both on. */
  enabled: boolean;
  /** `profiles.onboarding_completed`. */
  onboardingCompleted: boolean | null | undefined;
  /** `onboarding_progress.step` (null / undefined / '' = no saved step, or no row). */
  savedStep: string | null | undefined;
  /** The person's newest `user_commitments` row with status `active`, or null. */
  commitment: WebPrefillCommitmentRow | null | undefined;
  now: Date;
}

const dateOnly = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.slice(0, 10) : '';
  return DATE_RE.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) ? text : null;
};

/** A number column as PostgREST returns it (a JSON number; a numeric string is tolerated). Anything else is NaN. */
const wholeNumber = (value: unknown): number =>
  typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;

/** The prefill for one caller, or null (omit the field). */
export function decideWebPrefill(facts: WebPrefillFacts): OnboardingPrefill | null {
  if (!facts.conversion || !facts.enabled) return null;
  if (facts.onboardingCompleted === true) return null;
  if (typeof facts.savedStep === 'string' && facts.savedStep.trim().length > 0) return null;

  const row = facts.commitment;
  if (!row || row.status !== 'active') return null;

  const goal = typeof row.goal === 'string' ? row.goal.trim() : '';
  const startDate = dateOnly(row.start_date);
  const endDate = dateOnly(row.end_date);
  const daysPerWeek = wholeNumber(row.days_per_week);
  if (!goal || !startDate || !endDate) return null;
  if (!Number.isInteger(daysPerWeek) || daysPerWeek < 1 || daysPerWeek > 7) return null;

  const timezone = typeof row.timezone === 'string' && isValidTimezone(row.timezone) ? row.timezone : COMMITMENT_DEFAULT_TIMEZONE;
  const today = localDateIn(timezone, facts.now);
  // Its last day has passed: the commitment is over, whatever the stored status says.
  if (today > endDate) return null;

  const storedDuration = wholeNumber(row.duration_days);
  const durationDays = Number.isInteger(storedDuration) && storedDuration > 0 ? storedDuration : DEFAULT_COMMITMENT_DURATION_DAYS;
  const equipment = (BLUEPRINT_EQUIPMENT as readonly unknown[]).includes(row.equipment) ? (row.equipment as BlueprintEquipment) : null;
  const templateKey = typeof row.template_key === 'string' && row.template_key.trim() ? row.template_key.trim() : null;

  return {
    source: 'commitment',
    goal,
    equipment,
    daysPerWeek,
    templateKey,
    startDate,
    dayNumber: commitmentDayBounds(startDate, endDate, durationDays, today).dayNumber,
  };
}

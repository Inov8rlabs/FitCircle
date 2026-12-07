/**
 * Circle wrap-up — the pure part (docs/CIRCLE_WRAPUP_SPEC.md §2): ranking, labels,
 * the stored snapshot and the per-viewer response. No I/O.
 */
import { finishMessage } from '@/lib/email/circle-wrapup-email';

export interface WrapupStanding {
  rank: number;
  user_id: string;
  display_name: string;
  avatar_url: string | null;
  value: number | null;
  value_label: string;
  days_goal_met: number | null;
}

export interface WrapupSnapshot {
  version: 1;
  finalized_at: string;
  first_day: string;
  last_day: string;
  total_days: number;
  metric: { key: string; label: string; unit: string };
  daily_goal_label: string | null;
  member_count: number;
  combined_value: number | null;
  combined_label: string;
  combined_goal_days: number | null;
  standings: WrapupStanding[];
  /** Which round of the circle this was (docs/CIRCLE_ROUNDS_SPEC.md); absent = round 1. */
  round?: { number: number; name: string };
  delivery?: { at: string; emails: number; pushes: number; skipped: number };
  /**
   * Rewarded Pro (docs/REWARDED_PRO_SPEC.md §3.5): Pro days per round winner (user id → result),
   * written when the round is finalized. granted false = a subscriber (badge only).
   */
  winner_rewards?: Record<string, { days: number; granted: boolean }>;
}

export interface WrapupResponse {
  circle_id: string;
  circle_name: string;
  circle_type: string;
  first_day: string;
  last_day: string;
  total_days: number;
  metric: WrapupSnapshot['metric'];
  standings: Array<WrapupStanding & { is_me: boolean }>;
  me: {
    rank: number;
    of: number;
    value_label: string;
    days_goal_met: number | null;
    total_days: number;
    headline: string;
    message: string;
  } | null;
  group: { members: number; combined_label: string };
  finalized_at: string;
  seen: boolean;
  round_number: number;
  round_name: string | null;
  /** The viewer won and earned Pro days (REWARDED_PRO_SPEC §3.5). Absent otherwise. */
  winnerReward?: { type: 'pro_days'; days: number; granted: boolean };
}

export const fmtInt = (n: number): string => Math.round(n).toLocaleString('en-US');

/** 2,034,512 → "2.0M", 458,982 → "459K", 9,999 → "9,999". */
export function compactNumber(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${Math.round(n / 1000)}K`;
  return fmtInt(n);
}

/**
 * Best first; nulls last. Ties share a rank (1, 2, 2, 4). Members with no value
 * share the last rank after everyone with a value.
 */
export function rankStandings<T extends { value: number | null; display_name: string }>(rows: T[]): Array<T & { rank: number }> {
  const sorted = [...rows].sort((a, b) => {
    if (a.value === null && b.value === null) return a.display_name.localeCompare(b.display_name);
    if (a.value === null) return 1;
    if (b.value === null) return -1;
    return b.value - a.value || a.display_name.localeCompare(b.display_name);
  });
  const out: Array<T & { rank: number }> = [];
  sorted.forEach((row, i) => {
    const prev = out[i - 1];
    const tied = prev && prev.value === row.value;
    out.push({ ...row, rank: tied ? prev.rank : i + 1 });
  });
  return out;
}

/** "Nov 2 – Nov 30, 2026" (calendar days, no timezone conversion). */
export function dateRangeLabel(firstDay: string, lastDay: string): string {
  const d = (day: string, withYear: boolean) =>
    new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
  const sameYear = firstDay.slice(0, 4) === lastDay.slice(0, 4);
  return `${d(firstDay, !sameYear)} – ${d(lastDay, true)}`;
}

export function firstNameOf(displayName: string | null | undefined): string {
  return (displayName ?? '').trim().split(/\s+/)[0] ?? '';
}

/** "Nov steps challenge" for round 1, "Nov steps challenge · December round" after. */
export function roundTitle(circleName: string, snap: Pick<WrapupSnapshot, 'round'>): string {
  return snap.round && snap.round.number >= 2 ? `${circleName} · ${snap.round.name}` : circleName;
}

export function wrapupFor(
  circle: { id: string; name: string; type: string },
  snap: WrapupSnapshot,
  viewerId: string,
  seen: boolean
): WrapupResponse {
  const viewer = viewerId.toLowerCase();
  const standings = snap.standings.map((s) => ({ ...s, is_me: s.user_id.toLowerCase() === viewer }));
  const mine = standings.find((s) => s.is_me) ?? null;
  const of = snap.member_count;
  const finish = mine ? finishMessage(mine.rank, of, mine.days_goal_met, snap.total_days) : null;
  return {
    circle_id: circle.id,
    circle_name: circle.name,
    circle_type: circle.type,
    first_day: snap.first_day,
    last_day: snap.last_day,
    total_days: snap.total_days,
    metric: snap.metric,
    standings,
    me: mine && finish
      ? {
          rank: mine.rank,
          of,
          value_label: mine.value_label,
          days_goal_met: mine.days_goal_met,
          total_days: snap.total_days,
          headline: finish.headline,
          message: finish.message,
        }
      : null,
    group: { members: of, combined_label: `${snap.combined_label} together` },
    finalized_at: snap.finalized_at,
    seen,
    round_number: snap.round?.number ?? 1,
    // Only named for circles that have run more than one round.
    round_name: snap.round && snap.round.number >= 2 ? snap.round.name : null,
    ...winnerRewardFor(snap, viewer),
  };
}

function winnerRewardFor(snap: WrapupSnapshot, viewer: string): { winnerReward?: WrapupResponse['winnerReward'] } {
  const rewards = snap.winner_rewards;
  if (!rewards) return {};
  const hit = Object.entries(rewards).find(([id]) => id.toLowerCase() === viewer)?.[1];
  return hit && hit.days > 0 ? { winnerReward: { type: 'pro_days', days: hit.days, granted: hit.granted === true } } : {};
}

/**
 * Round winners for Pro days: everyone at rank 1 with a real, positive result (ties all win;
 * a round where nobody moved has no winner).
 */
export function roundWinners(snap: Pick<WrapupSnapshot, 'standings'>): string[] {
  return snap.standings.filter((s) => s.rank === 1 && typeof s.value === 'number' && s.value > 0).map((s) => s.user_id);
}

export function isSnapshot(v: unknown): v is WrapupSnapshot {
  return !!v && typeof v === 'object' && (v as any).version === 1 && Array.isArray((v as any).standings);
}

import crypto from 'crypto';

import { logIgnoredQueryError } from '@/lib/api/route-errors';

import { circleViewFor, daysBetween as circleDaysBetween, circleDays } from '../circles/circle-days';
import { isStarterSquadCircle } from '../squads/matching';
import { createAdminSupabase } from '../supabase-admin';
import {
  type Circle,
  type CircleInvite,
  type CircleMember,
  CircleCheckIn,
  CircleEncouragement,
  type CreateCircleInput,
  type GoalInput,
  type CheckInInput,
  type SendEncouragementInput,
  type InviteDetails,
  type CheckInResponse,
  type LeaderboardEntry,
  type CircleStats,
  type CircleWithDetails,
  type MyCirclesResponse,
  type EncouragementWithUser,
  GoalType,
  type MilestoneType,
  MAX_HIGH_FIVES_PER_DAY,
  MAX_WEIGHT_LOSS_PER_WEEK_LBS,
  MAX_DAILY_STEPS,
  MAX_WEEKLY_WORKOUTS,
} from '../types/circle';

import { CircleLobbyService } from './circle-lobby-service';
import { LeaderboardService } from './leaderboard-service';


/** Alphabet without look-alikes (no 0/O, 1/I/L). */
const INVITE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function randomInviteSuffix(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += INVITE_CODE_ALPHABET[crypto.randomInt(0, INVITE_CODE_ALPHABET.length)];
  }
  return out;
}

export const INVITE_CODE_PATTERN = /^FIT-?[A-Z0-9]{6}$/;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The spellings of an invite code worth looking up: what the user typed
 * (upper-cased, no spaces) plus, for well-formed codes, the same code with and
 * without the hyphen, because both `FITABC123` and `FIT-ABC123` are valid stored
 * formats.
 */
export function inviteCodeCandidates(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const code = raw.toUpperCase().replace(/\s+/g, '');
  if (!code) return [];

  const candidates = new Set<string>([code]);
  if (INVITE_CODE_PATTERN.test(code)) {
    const suffix = code.replace(/^FIT-?/, '');
    candidates.add(`FIT${suffix}`);
    candidates.add(`FIT-${suffix}`);
  }
  return [...candidates];
}

/** A join that was refused for a reason the user can act on (not a server fault). */
export class CircleJoinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CircleJoinError';
  }
}

export type InviteJoinFailureCode =
  | 'INVALID_CODE'
  | 'WRONG_CIRCLE'
  | 'CIRCLE_ENDED'
  | 'NOT_ACCEPTING'
  | 'CIRCLE_FULL';

/** `joinViaInvite` refusal. `message` is the user-facing sentence the routes have always sent. */
export class InviteJoinError extends CircleJoinError {
  constructor(
    public readonly code: InviteJoinFailureCode,
    message: string
  ) {
    super(message);
    this.name = 'InviteJoinError';
  }
}

export interface InviteJoinResult {
  status: 'joined' | 'rejoined' | 'already_member';
  circleId: string;
  circleName: string;
  inviteCode: string;
  /** The caller created this circle (always `already_member` in practice). */
  isCreator: boolean;
}

export type RemoveParticipantFailure =
  | 'CIRCLE_NOT_FOUND'
  | 'NOT_CREATOR'
  | 'CANNOT_REMOVE_CREATOR'
  | 'CANNOT_REMOVE_SELF'
  | 'NOT_A_MEMBER';

export type RemoveParticipantResult =
  | { ok: true; circleId: string; userId: string }
  | { ok: false; reason: RemoveParticipantFailure };

/** The part of a Supabase client removeParticipant needs to read a circle. */
export interface CircleReader {
  from(table: string): any;
}

export class CircleService {
  // ============================================================================
  // CIRCLE MANAGEMENT
  // ============================================================================

  /**
   * Create a new FitCircle
   */
  static async createCircle(userId: string, data: CreateCircleInput, timezone?: string | null): Promise<Circle> {
    const supabaseAdmin = createAdminSupabase();

    // Sanitize user inputs
    const { sanitizeCircleName, sanitizeDescription } = await import('../utils/sanitize');
    const sanitizedName = sanitizeCircleName(data.name);
    const sanitizedDescription = data.description ? sanitizeDescription(data.description) : null;

    if (!sanitizedName || sanitizedName.length === 0) {
      throw new Error('Circle name cannot be empty');
    }

    // Generate unique invite code
    const inviteCode = await this.generateInviteCode();

    // Create the circle (challenge)
    const { data: circle, error } = await supabaseAdmin
      .from('fitcircles')
      .insert({
        name: sanitizedName,
        description: sanitizedDescription,
        creator_id: userId,
        type: data.type ?? 'custom',
        start_date: data.start_date,
        end_date: data.end_date,
        invite_code: inviteCode,
        privacy_mode: true,
        auto_accept_invites: true,
        allow_late_join: data.allow_late_join ?? true,
        late_join_deadline: data.late_join_deadline ?? 3,
        participant_count: 1,
        status: circleViewFor(data.start_date, data.end_date, timezone).status,
        // The creator's zone: circle-scoped jobs (streaks, summaries) run on it.
        ...(timezone ? { timezone } : {}),
        ...(data.metadata ? { metadata: data.metadata } : {}),
        // Only written when the caller chose one; otherwise the column default
        // applies, exactly as before `visibility` was read at all.
        ...(data.visibility ? { visibility: data.visibility } : {}),
      })
      .select()
      .single();

    if (error) throw error;

    // Add creator as first member
    await this.addMemberToCircle(userId, circle.id, userId);

    return circle;
  }

  /**
   * Get circle details
   */
  /**
   * Circle details. Status and day counts are for `timezone`'s local today
   * (the viewer's device zone; circle-days.ts) — never the stored instants.
   */
  static async getCircle(circleId: string, timezone?: string | null, viewerId?: string | null): Promise<CircleWithDetails> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.getCircle] Fetching circle: ${circleId}`);

    // Get circle data
    const { data: circle, error } = await supabaseAdmin
      .from('fitcircles')
      .select('*')
      .eq('id', circleId)
      .single();

    if (error) throw error;
    console.log(`[CircleService.getCircle] Circle found: ${circle.name}, stored participant_count: ${circle.participant_count}`);

    // Get actual member count from challenge_participants table (the actual table used)
    console.log(`[CircleService.getCircle] Querying challenge_participants for challenge_id: ${circleId}`);
    const { count: memberCount, error: countError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('*', { count: 'exact', head: true })
      .eq('fitcircle_id', circleId)
      .eq('status', 'active');

    if (countError) {
      console.error(`[CircleService.getCircle] Error counting members:`, countError);
      throw countError;
    }

    console.log(`[CircleService.getCircle] Member count query result: ${memberCount} active members`);

    // Also query without status filter to see total
    const { count: totalMembers, error: totalMembersError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('*', { count: 'exact', head: true })
      .eq('fitcircle_id', circleId);
    logIgnoredQueryError('CircleService.getCircle', totalMembersError);

    console.log(`[CircleService.getCircle] Total members (all statuses): ${totalMembers}`);

    const view = circleViewFor(circle.start_date, circle.end_date, timezone ?? circle.timezone);

    return {
      ...circle,
      first_day: view.first_day,
      last_day: view.last_day,
      total_days: view.total_days,
      // Cancelled stays cancelled; otherwise the viewer's day decides.
      status: circle.status === 'cancelled' ? circle.status : view.status,
      participant_count: memberCount || 0, // Update the stored count field
      member_count: memberCount || 0,
      days_remaining: view.days_remaining,
      lobby: CircleLobbyService.view(circle, memberCount || 0),
      // Rounds (docs/CIRCLE_ROUNDS_SPEC.md): current round, history, next-round prefill.
      ...(await CircleService.roundFields(circle, viewerId ?? null, timezone ?? circle.timezone)),
    };
  }

  /**
   * Get all circles for a user
   */
  /** Round fields for a circle payload; a failure leaves them out (older payload shape). */
  private static async roundFields(circle: any, viewerId: string | null, timezone: string | null | undefined): Promise<Record<string, unknown>> {
    try {
      const { CircleRoundService } = await import('./circle-round-service');
      return { ...(await CircleRoundService.fieldsFor(circle, viewerId, timezone)) };
    } catch (err: any) {
      console.warn('[CircleService] round fields skipped:', circle?.id, err?.message);
      return {};
    }
  }

  static async getUserCircles(userId: string, timezone?: string | null): Promise<MyCirclesResponse> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.getUserCircles] Fetching circles for user: ${userId}`);

    // Get all circles where user is a participant (using challenge_participants table)
    const { data: memberships, error } = await supabaseAdmin
      .from('fitcircle_members')
      .select(`
        fitcircle_id,
        progress_percentage,
        fitcircles!inner (
          id,
          name,
          description,
          start_date,
          end_date,
          status,
          participant_count,
          invite_code,
          creator_id,
          type,
          timezone,
          metadata
        )
      `)
      .eq('user_id', userId)
      .eq('status', 'active');

    if (error) {
      console.error(`[CircleService.getUserCircles] Error querying challenge_participants:`, error);
      throw error;
    }

    console.log(`[CircleService.getUserCircles] Found ${memberships?.length || 0} memberships`);

    let viewerTz = timezone ?? null;
    if (!viewerTz) {
      const { data: me } = await supabaseAdmin.from('profiles').select('timezone').eq('id', userId).maybeSingle();
      viewerTz = me?.timezone ?? null;
    }
    const active: CircleWithDetails[] = [];
    const upcoming: CircleWithDetails[] = [];
    const completed: CircleWithDetails[] = [];

    for (const membership of memberships || []) {
      const circle = membership.fitcircles as any;
      const view = circleViewFor(circle.start_date, circle.end_date, viewerTz);
      const status = view.status;

      console.log(`[CircleService.getUserCircles] Processing circle: ${circle.name} (${circle.id})`);

      // Get actual member count for this circle from challenge_participants
      const { count: actualMemberCount, error: countError } = await supabaseAdmin
        .from('fitcircle_members')
        .select('*', { count: 'exact', head: true })
        .eq('fitcircle_id', circle.id)
        .eq('status', 'active');

      if (countError) {
        console.error(`[CircleService.getUserCircles] Error counting members for circle ${circle.id}:`, countError);
      }

      console.log(`[CircleService.getUserCircles] Circle ${circle.name} has ${actualMemberCount} active participants`);

      const circleWithDetails: CircleWithDetails = {
        ...circle,
        status,
        participant_count: actualMemberCount || 0,
        member_count: actualMemberCount || 0,
        first_day: view.first_day,
        last_day: view.last_day,
        total_days: view.total_days,
        days_remaining: view.days_remaining,
        is_member: true,
        user_progress: membership.progress_percentage,
        lobby: CircleLobbyService.view(circle, actualMemberCount || 0),
        ...(await CircleService.roundFields(circle, userId, viewerTz)),
      };

      if (status === 'active') active.push(circleWithDetails);
      else if (status === 'upcoming') upcoming.push(circleWithDetails);
      else if (status === 'completed') completed.push(circleWithDetails);
    }

    console.log(`[CircleService.getUserCircles] Returning: ${active.length} active, ${upcoming.length} upcoming, ${completed.length} completed`);

    return { active, upcoming, completed };
  }

  // ============================================================================
  // INVITE SYSTEM
  // ============================================================================

  /**
   * Generate a unique invite code in the format the database enforces:
   * `FIT` + 6 unambiguous alphanumerics (CHECK invite_code_format
   * `^FIT-?[A-Z0-9]{6}$`, varchar(10)). Uses a CSPRNG so codes cannot be
   * enumerated.
   */
  static async generateInviteCode(): Promise<string> {
    const supabaseAdmin = createAdminSupabase();
    let attempts = 0;
    while (attempts < 10) {
      const code = 'FIT' + randomInviteSuffix(6);

      // Check uniqueness
      const { data: existing, error: existingError } = await supabaseAdmin
        .from('fitcircles')
        .select('id')
        .eq('invite_code', code)
        .single();
      logIgnoredQueryError('CircleService.generateInviteCode', existingError);

      if (!existing) {
        return code;
      }

      attempts++;
    }

    throw new Error('Failed to generate unique invite code');
  }

  /**
   * Create an invite for a circle
   */
  static async createInvite(
    circleId: string,
    inviterId: string,
    email?: string
  ): Promise<CircleInvite> {
    const supabaseAdmin = createAdminSupabase();

    // Get circle's invite code
    const { data: circle, error: circleError } = await supabaseAdmin
      .from('fitcircles')
      .select('invite_code')
      .eq('id', circleId)
      .single();

    if (circleError) throw circleError;

    // Create invite record
    const { data: invite, error } = await supabaseAdmin
      .from('circle_invites')
      .insert({
        circle_id: circleId,
        inviter_id: inviterId,
        invite_code: circle.invite_code,
        email: email || null,
        status: 'pending',
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), // 30 days
      })
      .select()
      .single();

    if (error) throw error;

    return invite;
  }

  /**
   * Get invite details by code
   */
  static async getInviteByCode(code: string, timezone?: string | null): Promise<InviteDetails> {
    const supabaseAdmin = createAdminSupabase();

    // Normalize code (uppercase, trim)
    const normalizedCode = code.toUpperCase().trim();

    // Find circle with this invite code
    const { data: circle, error } = await supabaseAdmin
      .from('fitcircles')
      .select(`
        id,
        name,
        description,
        start_date,
        end_date,
        status,
        participant_count,
        allow_late_join,
        late_join_deadline,
        creator_id,
        profiles!challenges_creator_id_fkey (display_name)
      `)
      .eq('invite_code', normalizedCode)
      .single();

    if (error || !circle) {
      return {
        valid: false,
        error_reason: 'Invalid invite code',
      };
    }

    // Check if circle is still accepting members
    // No device zone: the last zone on Earth, so a circle never closes to joins early.
    const view = circleViewFor(circle.start_date, circle.end_date, timezone ?? 'Etc/GMT+12');
    const status = view.status;

    if (status === 'completed') {
      return {
        valid: false,
        error_reason: 'This circle has already ended',
      };
    }

    if (status === 'active' && !circle.allow_late_join) {
      return {
        valid: false,
        error_reason: 'This circle has already started and is not accepting new members',
      };
    }

    if (status === 'active' && circle.allow_late_join) {
      const daysSinceStart = circleDaysBetween(view.first_day, view.today);
      if (daysSinceStart > circle.late_join_deadline) {
        return {
          valid: false,
          error_reason: `The late join period has ended (was ${circle.late_join_deadline} days)`,
        };
      }
    }

    const startsInDays = status === 'upcoming'
      ? view.days_until_start
      : 0;

    return {
      valid: true,
      circle_name: circle.name,
      circle_description: circle.description,
      starts_in_days: startsInDays,
      member_count: circle.participant_count || 0,
      inviter_name: (circle.profiles as any)?.display_name,
    };
  }

  /**
   * Accept an invite and join the circle
   */
  static async acceptInvite(inviteCode: string, userId: string): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    // Get invite details
    const inviteDetails = await this.getInviteByCode(inviteCode);

    if (!inviteDetails.valid) {
      throw new Error(inviteDetails.error_reason || 'Invalid invite');
    }

    // Find the circle
    const { data: circle, error: circleError } = await supabaseAdmin
      .from('fitcircles')
      .select('id, creator_id')
      .eq('invite_code', inviteCode.toUpperCase().trim())
      .single();

    if (circleError) throw circleError;

    // Update any pending invites for this user
    await supabaseAdmin
      .from('circle_invites')
      .update({
        status: 'accepted',
        accepted_at: new Date().toISOString(),
        accepted_by: userId,
      })
      .eq('invite_code', inviteCode.toUpperCase().trim())
      .eq('status', 'pending');
  }

  // ============================================================================
  // MEMBER MANAGEMENT
  // ============================================================================

  /**
   * Join a circle with a personal goal
   */
  static async joinCircle(
    userId: string,
    circleId: string,
    inviteCode: string,
    goal: GoalInput
  ): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.joinCircle] User ${userId} attempting to join circle ${circleId}`);

    // Verify invite code matches circle
    const { data: circle, error: circleError } = await supabaseAdmin
      .from('fitcircles')
      .select('invite_code, creator_id, start_date')
      .eq('id', circleId)
      .single();

    if (circleError) {
      console.error(`[CircleService.joinCircle] Error fetching circle:`, circleError);
      throw circleError;
    }

    if (circle.invite_code !== inviteCode.toUpperCase().trim()) {
      console.error(`[CircleService.joinCircle] Invalid invite code`);
      throw new Error('Invalid invite code for this circle');
    }

    // Check if already a member (using challenge_participants table)
    const { data: existing, error: existingError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id, status')
      .eq('fitcircle_id', circleId)
      .eq('user_id', userId)
      .single();
    logIgnoredQueryError('CircleService.joinCircle', existingError);

    // Someone who left (status 'dropped') may join again: their old row is
    // reactivated instead of treated as a current membership.
    const rejoining = existing?.status === 'dropped';
    if (existing && !rejoining) {
      console.log(`[CircleService.joinCircle] User is already a member`);
      throw new Error('You are already a member of this circle');
    }

    // Validate goal
    this.validateGoal(goal, circle.start_date);

    // Accept the invite
    await this.acceptInvite(inviteCode, userId);

    if (rejoining) {
      await this.reactivateDroppedMember(existing.id);
    } else {
      // Add member with goal
      await this.addMemberToCircle(userId, circleId, circle.creator_id, goal);
    }

    // Update participant count - using direct update instead of RPC
    const { data: circleData, error: circleDataError } = await supabaseAdmin
      .from('fitcircles')
      .select('participant_count')
      .eq('id', circleId)
      .single();
    logIgnoredQueryError('CircleService.joinCircle', circleDataError);
    
    await supabaseAdmin
      .from('fitcircles')
      .update({ participant_count: (circleData?.participant_count || 0) + 1 })
      .eq('id', circleId);

    console.log(`[CircleService.joinCircle] Successfully added user to circle`);
  }

  /**
   * List public, joinable circles the user is not already in.
   * Two buckets are returned together, ordered by recency:
   *   - is_official=true circles (platform-curated; visible even if the
   *     viewer is the creator — the creator is just whoever happens to
   *     own the row in DB, not a meaningful authorship signal)
   *   - other public circles created by anyone except the viewer
   */
  static async getJoinablePublicCircles(
    userId: string,
    limit: number = 50
  ): Promise<unknown[]> {
    const supabaseAdmin = createAdminSupabase();

    // Pull the IDs the user is already a member of so we can exclude them.
    const { data: memberships, error: membershipsError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('fitcircle_id')
      .eq('user_id', userId);
    logIgnoredQueryError('CircleService.getJoinablePublicCircles', membershipsError);

    const memberCircleIds = (memberships ?? []).map(m => m.fitcircle_id);

    // Build the public-circles query.
    // Either is_official=true OR the caller isn't the creator. Supabase
    // expresses OR via `.or()` with PostgREST filter syntax.
    let query = supabaseAdmin
      .from('fitcircles')
      .select('*')
      .eq('visibility', 'public')
      .in('status', ['upcoming', 'active'])
      .or(`is_official.eq.true,creator_id.neq.${userId}`)
      .order('is_official', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(limit);

    if (memberCircleIds.length > 0) {
      // Postgres `not.in` requires the comma-joined list form.
      query = query.not('id', 'in', `(${memberCircleIds.join(',')})`);
    }

    const { data, error } = await query;
    if (error) {
      console.error('[CircleService.getJoinablePublicCircles] Error:', error);
      throw error;
    }
    return data ?? [];
  }

  /**
   * Join a public circle without an invite code. Errors if the circle is
   * not public or the user is already a member.
   */
  static async joinPublicCircle(userId: string, circleId: string): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.joinPublicCircle] User ${userId} joining circle ${circleId}`);

    // Confirm the circle is public.
    const { data: circle, error: circleError } = await supabaseAdmin
      .from('fitcircles')
      .select('id, creator_id, visibility, status, participant_count')
      .eq('id', circleId)
      .single();

    if (circleError || !circle) {
      throw new Error('Circle not found');
    }
    if (circle.visibility !== 'public') {
      throw new Error('Circle is not public — invite code required');
    }
    if (circle.status === 'completed' || circle.status === 'cancelled') {
      throw new Error('Circle is no longer joinable');
    }

    // Already a member?
    const { data: existing, error: existingError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id, status')
      .eq('fitcircle_id', circleId)
      .eq('user_id', userId)
      .maybeSingle();
    logIgnoredQueryError('CircleService.joinPublicCircle', existingError);

    if (existing && existing.status !== 'dropped') {
      throw new Error('You are already a member of this circle');
    }

    if (existing) {
      // They left earlier; bring the same membership back.
      await this.reactivateDroppedMember(existing.id);
    } else {
      // Add membership without a personal goal — v1 of public-join keeps it
      // simple. The user can set a goal later from the circle's detail screen.
      await this.addMemberToCircle(userId, circleId, circle.creator_id);
    }

    // Bump participant count.
    await supabaseAdmin
      .from('fitcircles')
      .update({ participant_count: (circle.participant_count ?? 0) + 1 })
      .eq('id', circleId);

    console.log(`[CircleService.joinPublicCircle] Done.`);
  }

  /**
   * Reactivate the membership row of someone who left (status 'dropped').
   */
  private static async reactivateDroppedMember(memberId: string): Promise<void> {
    const supabaseAdmin = createAdminSupabase();
    const now = new Date().toISOString();
    const { error } = await supabaseAdmin
      .from('fitcircle_members')
      .update({ status: 'active', dropped_at: null, joined_at: now, updated_at: now })
      .eq('id', memberId);
    if (error) throw error;
  }

  /**
   * THE invite join (one shared, idempotent implementation). Every path that
   * puts someone into a circle because of an invite goes through here:
   * `POST /api/mobile/circles/join`, `POST /api/mobile/circles/[id]/join`
   * (invite body), the referral claims (web signup, `/api/referrals/claim`,
   * `/api/mobile/referrals/claim`) and the signed-in web `/join/{code}` page.
   *
   * - Already a member (or the creator) → `already_member`, nothing written.
   * - Left earlier (`dropped`) → the same row is reactivated (`rejoined`).
   * - Otherwise a member row is inserted (`joined`); a concurrent insert that
   *   hits the (fitcircle_id, user_id) unique key resolves as `already_member`.
   * - Ended / late-join closed / full / unknown code → `InviteJoinError`.
   * - The joiner's profile row is created first if it is missing (web signups
   *   only get one at the end of web onboarding; members FK to profiles).
   * - `attribute` (default true): a brand-new account joining through an
   *   invite becomes a referral (`source: circle_join`); never fails the join.
   *
   * `pathCircleId` is only a cross-check (iOS 1.0 posts a random uuid): when it
   * names a real circle, the code must belong to that circle.
   */
  static async joinViaInvite(
    userId: string,
    rawCode: string,
    options: {
      goal?: GoalInput | null;
      pathCircleId?: string | null;
      ref?: string | null;
      attribute?: boolean;
    } = {}
  ): Promise<InviteJoinResult> {
    const supabaseAdmin = createAdminSupabase();

    const candidates = inviteCodeCandidates(rawCode);
    if (candidates.length === 0) {
      throw new InviteJoinError('INVALID_CODE', 'Invalid invite code');
    }

    const { data: matches, error: lookupError } = await supabaseAdmin
      .from('fitcircles')
      .select('id, name, creator_id, invite_code, start_date, max_participants')
      .in('invite_code', candidates)
      .limit(1);

    if (lookupError) throw lookupError;
    const circle = matches?.[0] ?? null;

    const pathCircleId = options.pathCircleId?.trim().toLowerCase() || null;
    if (pathCircleId && UUID_PATTERN.test(pathCircleId) && circle?.id !== pathCircleId) {
      const { data: pathCircle, error: pathCircleError } = await supabaseAdmin
        .from('fitcircles')
        .select('id')
        .eq('id', pathCircleId)
        .maybeSingle();
      logIgnoredQueryError('CircleService.joinViaInvite', pathCircleError);

      if (pathCircle) {
        throw new InviteJoinError('WRONG_CIRCLE', 'Invalid invite code for this circle');
      }
    }

    if (!circle) {
      throw new InviteJoinError('INVALID_CODE', 'Invalid invite code');
    }

    const base = {
      circleId: circle.id as string,
      circleName: (circle.name as string) ?? '',
      inviteCode: circle.invite_code as string,
      isCreator: circle.creator_id === userId,
    };

    const { data: existingRows, error: existingRowsError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id, status')
      .eq('fitcircle_id', circle.id)
      .eq('user_id', userId)
      .limit(1);
    logIgnoredQueryError('CircleService.joinViaInvite', existingRowsError);

    const previous = existingRows?.[0] ?? null;
    if (previous && previous.status !== 'dropped') {
      return { ...base, status: 'already_member' };
    }

    // Joinability (ended circles, late-join window).
    const invite = await this.getInviteByCode(circle.invite_code);
    if (!invite.valid) {
      const reason = invite.error_reason || 'Invalid invite code';
      const code: InviteJoinFailureCode = /ended/i.test(reason)
        ? 'CIRCLE_ENDED'
        : /invalid/i.test(reason)
          ? 'INVALID_CODE'
          : 'NOT_ACCEPTING';
      throw new InviteJoinError(code, reason);
    }

    if (options.goal) this.validateGoal(options.goal, circle.start_date);

    if (circle.max_participants) {
      const { count, error: countError } = await supabaseAdmin
        .from('fitcircle_members')
        .select('id', { count: 'exact', head: true })
        .eq('fitcircle_id', circle.id)
        .eq('status', 'active');
      logIgnoredQueryError('CircleService.joinViaInvite', countError);
      if ((count ?? 0) >= circle.max_participants) {
        throw new InviteJoinError('CIRCLE_FULL', 'This circle is full');
      }
    }

    // Members FK to profiles; a web signup may not have its row yet.
    const { ensureProfileRow } = await import('./profile-bootstrap');
    await ensureProfileRow(userId);

    await this.acceptInvite(circle.invite_code, userId);

    let status: InviteJoinResult['status'];
    if (previous) {
      await this.reactivateDroppedMember(previous.id);
      status = 'rejoined';
      if (!base.isCreator) {
        const { ChatActivityHooks } = await import('./chat-activity-hooks');
        ChatActivityHooks.onMemberJoined(circle.id, userId).catch(() => {});
        void CircleLobbyService.onMemberJoined(circle.id);
      }
    } else {
      try {
        await this.addMemberToCircle(userId, circle.id, circle.creator_id, options.goal ?? undefined);
      } catch (error: any) {
        // Two joins raced (e.g. the claim and the app's own join call).
        if (error?.code === '23505') return { ...base, status: 'already_member' };
        throw error;
      }
      status = 'joined';
    }

    await this.refreshParticipantCount(circle.id);

    try {
      const { DailyGoalService } = await import('./daily-goals');
      await DailyGoalService.createDailyGoalsForChallenge(userId, circle.id, supabaseAdmin);
    } catch (goalError) {
      console.error('[CircleService.joinViaInvite] Failed to create daily goals:', goalError);
    }

    if (options.attribute !== false) {
      const { ReferralService } = await import('./referral-service');
      await ReferralService.attributeCircleJoin(userId, circle.invite_code, options.ref ?? null);
    }

    return { ...base, status };
  }

  /** `participant_count` = active member rows (a recount, so retries never drift it). */
  private static async refreshParticipantCount(circleId: string): Promise<void> {
    const supabaseAdmin = createAdminSupabase();
    const { count, error } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id', { count: 'exact', head: true })
      .eq('fitcircle_id', circleId)
      .eq('status', 'active');
    if (error || count === null || count === undefined) {
      if (error) console.error('[CircleService] participant recount failed:', error);
      return;
    }
    const { error: updateError } = await supabaseAdmin
      .from('fitcircles')
      .update({ participant_count: count })
      .eq('id', circleId);
    if (updateError) {
      // The member row exists; a stale cached count must not fail the join.
      console.error('[CircleService] Failed to update participant count:', updateError);
    }
  }

  /**
   * Join from an invite code alone, refusing an existing member. Kept for
   * callers that want the old "already a member" error; new code calls
   * `joinViaInvite`, which treats that as success. Never attributes.
   */
  static async joinByInviteCode(
    userId: string,
    inviteCode: string,
    options: { pathCircleId?: string | null } = {}
  ): Promise<CircleWithDetails> {
    let result: InviteJoinResult;
    try {
      result = await this.joinViaInvite(userId, inviteCode, {
        pathCircleId: options.pathCircleId,
        attribute: false,
      });
    } catch (error) {
      if (error instanceof InviteJoinError) throw new CircleJoinError(error.message);
      throw error;
    }
    if (result.status === 'already_member') {
      throw new CircleJoinError('You are already a member of this circle');
    }
    return this.getCircle(result.circleId);
  }

  /**
   * Remove a member from a circle. Shared by the cookie-auth web route
   * (`POST /api/fitcircles/[id]/participants/[userId]/remove`) and the
   * bearer-auth mobile route
   * (`DELETE /api/mobile/circles/[id]/participants/[userId]`).
   *
   * Rules: only the circle creator may remove; the creator can never be removed
   * (so nobody removes themselves here; members use "leave").
   *
   * Options:
   * - `requireMembership` (mobile): "the target is not in this circle" is a
   *   failure. Without it (web) that case stays what it always was there, a
   *   delete that matches nothing and still answers success.
   * - `circleClient` (web): the client that reads the circle. The web route
   *   passes its cookie (RLS) client, as it always has; by default the
   *   service-role client is used.
   *
   * The caller must have authenticated `requesterId`; it is never read from a
   * request body. Database errors are thrown.
   */
  static async removeParticipant(
    requesterId: string,
    circleId: string,
    targetUserId: string,
    options: { requireMembership?: boolean; circleClient?: CircleReader } = {}
  ): Promise<RemoveParticipantResult> {
    const supabaseAdmin = createAdminSupabase();

    // Path ids from iOS are uppercase (UUID.uuidString); compare in one case.
    const requester = requesterId.trim().toLowerCase();
    const circle_id = circleId.trim().toLowerCase();
    const target = targetUserId.trim().toLowerCase();

    const reader: CircleReader = options.circleClient ?? supabaseAdmin;
    const { data: circle, error: circleError } = await reader
      .from('fitcircles')
      .select('creator_id, is_official, metadata')
      .eq('id', circle_id)
      .single();

    if (circleError || !circle) {
      // "No row" is PGRST116. Any other error is a fault, except through a
      // caller-supplied client, where the web route has always said "not found".
      if (circleError && circleError.code !== 'PGRST116' && !options.circleClient) {
        throw circleError;
      }
      return { ok: false, reason: 'CIRCLE_NOT_FOUND' };
    }

    const creator = String(circle.creator_id ?? '').toLowerCase();

    // A starter squad has no real owner (creator_id is just the first person matched in),
    // so nobody removes anybody from one.
    if (creator !== requester || isStarterSquadCircle(circle)) {
      return { ok: false, reason: 'NOT_CREATOR' };
    }
    if (target === creator) {
      return { ok: false, reason: 'CANNOT_REMOVE_CREATOR' };
    }
    if (target === requester) {
      return { ok: false, reason: 'CANNOT_REMOVE_SELF' };
    }

    if (options.requireMembership) {
      const { data: memberships, error: memberError } = await supabaseAdmin
        .from('fitcircle_members')
        .select('id')
        .eq('fitcircle_id', circle_id)
        .eq('user_id', target)
        .limit(1);

      if (memberError) throw memberError;
      if (!memberships || memberships.length === 0) {
        return { ok: false, reason: 'NOT_A_MEMBER' };
      }
    }

    const { error: deleteError } = await supabaseAdmin
      .from('fitcircle_members')
      .delete()
      .eq('fitcircle_id', circle_id)
      .eq('user_id', target);

    if (deleteError) throw deleteError;

    // Keep the cached count in step with the real roster. Best effort: the read
    // paths recount active members themselves.
    try {
      const { count, error: countQueryError } = await supabaseAdmin
        .from('fitcircle_members')
        .select('*', { count: 'exact', head: true })
        .eq('fitcircle_id', circle_id)
        .eq('status', 'active');
      logIgnoredQueryError('CircleService.removeParticipant', countQueryError);

      if (typeof count === 'number') {
        await supabaseAdmin
          .from('fitcircles')
          .update({ participant_count: count })
          .eq('id', circle_id);
      }
    } catch (countError) {
      console.error(
        '[CircleService.removeParticipant] Failed to update participant count:',
        countError instanceof Error ? countError.message : countError
      );
    }

    console.log(`[CircleService.removeParticipant] Creator ${requester} removed a member from circle ${circle_id}`);

    return { ok: true, circleId: circle_id, userId: target };
  }

  /**
   * Set or update personal goal
   */
  static async setPersonalGoal(
    userId: string,
    circleId: string,
    goal: GoalInput
  ): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.setPersonalGoal] Setting goal for user ${userId} in circle ${circleId}`);

    // Get member record (using challenge_participants table)
    const { data: member, error: memberError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id, goal_locked_at')
      .eq('fitcircle_id', circleId)
      .eq('user_id', userId)
      .single();

    if (memberError) {
      console.error(`[CircleService.setPersonalGoal] Error fetching participant:`, memberError);
      throw memberError;
    }

    // Check if goal is locked
    if (member.goal_locked_at) {
      console.log(`[CircleService.setPersonalGoal] Goal is locked for this participant`);
      throw new Error('Goal is locked and cannot be changed after circle starts');
    }

    // Get circle start date
    const { data: circle, error: circleError } = await supabaseAdmin
      .from('fitcircles')
      .select('start_date')
      .eq('id', circleId)
      .single();

    if (circleError) {
      console.error(`[CircleService.setPersonalGoal] Error fetching circle:`, circleError);
      throw circleError;
    }

    // Validate goal
    this.validateGoal(goal, circle.start_date);

    // Update goal in challenge_participants table
    const { error: updateError } = await supabaseAdmin
      .from('fitcircle_members')
      .update({
        goal_type: goal.goal_type,
        goal_start_value: goal.goal_start_value,
        goal_target_value: goal.goal_target_value,
        goal_unit: goal.goal_unit,
        goal_description: goal.goal_description,
        current_value: goal.goal_start_value,
        updated_at: new Date().toISOString(),
      })
      .eq('id', member.id);

    if (updateError) {
      console.error(`[CircleService.setPersonalGoal] Error updating goal:`, updateError);
      throw updateError;
    }

    console.log(`[CircleService.setPersonalGoal] Successfully updated goal`);
  }

  /**
   * Get circle members
   */
  static async getCircleMembers(circleId: string): Promise<CircleMember[]> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.getCircleMembers] Fetching members for circle: ${circleId}`);

    const { data: members, error } = await supabaseAdmin
      .from('fitcircle_members')
      .select('*')
      .eq('fitcircle_id', circleId)
      .eq('status', 'active')
      .order('joined_at', { ascending: true });

    if (error) {
      console.error(`[CircleService.getCircleMembers] Error querying challenge_participants:`, error);
      throw error;
    }

    console.log(`[CircleService.getCircleMembers] Found ${members?.length || 0} active members`);

    return members || [];
  }

  // ============================================================================
  // PROGRESS TRACKING
  // ============================================================================

  /**
   * Submit a daily check-in
   */
  static async submitCheckIn(
    userId: string,
    circleId: string,
    input: CheckInInput
  ): Promise<CheckInResponse> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.submitCheckIn] User ${userId} checking in for circle ${circleId}`);

    // Get member record (using challenge_participants table)
    const { data: member, error: memberError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('*')
      .eq('fitcircle_id', circleId)
      .eq('user_id', userId)
      .single();

    if (memberError) {
      console.error(`[CircleService.submitCheckIn] Error fetching participant:`, memberError);
      throw memberError;
    }

    // Check if already checked in today
    const today = new Date().toISOString().split('T')[0];
    const { data: existingCheckIn, error: existingCheckInError } = await supabaseAdmin
      .from('circle_check_ins')
      .select('id')
      .eq('member_id', member.id)
      .eq('check_in_date', today)
      .single();
    logIgnoredQueryError('CircleService.submitCheckIn', existingCheckInError);

    if (existingCheckIn) {
      throw new Error('You have already checked in today');
    }

    // Calculate new progress
    const newProgress = this.calculateProgress(member, input.value);

    // Get previous rank
    const previousRank = await this.getUserRank(userId, circleId);

    // Create check-in
    const { error: checkInError } = await supabaseAdmin
      .from('circle_check_ins')
      .insert({
        member_id: member.id,
        circle_id: circleId,
        user_id: userId,
        check_in_date: today,
        check_in_value: input.value,
        progress_percentage: newProgress,
        mood_score: input.mood_score,
        energy_level: input.energy_level,
        note: input.note,
      });

    if (checkInError) throw checkInError;

    // Update member stats in challenge_participants table
    const newStreak = await this.calculateStreak(member.id);
    console.log(`[CircleService.submitCheckIn] Updating participant stats: progress=${newProgress}%, streak=${newStreak}`);

    const { error: updateError } = await supabaseAdmin
      .from('fitcircle_members')
      .update({
        current_value: input.value,
        progress_percentage: newProgress,
        check_ins_count: member.check_ins_count + 1,
        streak_days: newStreak,
        longest_streak: Math.max(newStreak, member.longest_streak),
        last_check_in_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', member.id);

    if (updateError) {
      console.error(`[CircleService.submitCheckIn] Error updating participant:`, updateError);
      throw updateError;
    }

    console.log(`[CircleService.submitCheckIn] Successfully updated participant stats`);

    // Update circle streak tracking (team collective streak)
    await this.updateCircleStreak(userId, circleId);

    // Get new rank
    const newRank = await this.getUserRank(userId, circleId);
    const rankChange = previousRank - newRank;

    // Check for milestones
    const milestone = this.checkMilestone(newProgress, member.progress_percentage, newStreak, member.streak_days);

    // Create milestone encouragement if reached
    if (milestone) {
      await this.createMilestoneEncouragement(circleId, userId, milestone);
    }

    return {
      progress_percentage: newProgress,
      rank_change: rankChange,
      streak_days: newStreak,
      milestone_reached: milestone,
      new_rank: newRank,
    };
  }

  /**
   * Calculate progress percentage
   * Uses LeaderboardService for consistent calculation across all platforms
   */
  static calculateProgress(member: CircleMember, currentValue: number): number {
    if (!member.goal_type || !member.goal_target_value) {
      return 0;
    }

    // Use LeaderboardService for consistent calculation
    const startValue = member.goal_start_value || 0;
    const targetValue = member.goal_target_value;

    console.log(`[CircleService.calculateProgress] Calculating progress:`, {
      userId: member.user_id,
      goalType: member.goal_type,
      startValue,
      currentValue,
      targetValue,
    });

    const progress = LeaderboardService.calculateProgress(
      startValue,
      currentValue,
      targetValue,
      member.goal_type
    );

    console.log(`[CircleService.calculateProgress] Result: ${progress}%`);

    return Math.round(progress * 10) / 10; // Round to 1 decimal place
  }

  /**
   * Update member progress
   */
  static async updateMemberProgress(userId: string, circleId: string): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.updateMemberProgress] Updating progress for user ${userId} in circle ${circleId}`);

    // Get member with latest check-in (using challenge_participants table)
    const { data: member, error: memberError } = await supabaseAdmin
      .from('fitcircle_members')
      .select(`
        *,
        circle_check_ins (
          check_in_value,
          check_in_date
        )
      `)
      .eq('fitcircle_id', circleId)
      .eq('user_id', userId)
      .order('circle_check_ins.check_in_date', { ascending: false })
      .limit(1)
      .single();

    if (memberError) {
      console.error(`[CircleService.updateMemberProgress] Error fetching participant:`, memberError);
      throw memberError;
    }

    if (member.circle_check_ins && member.circle_check_ins.length > 0) {
      const latestValue = member.circle_check_ins[0].check_in_value;
      const newProgress = this.calculateProgress(member, latestValue);

      console.log(`[CircleService.updateMemberProgress] Calculated progress: ${newProgress}%`);

      await supabaseAdmin
        .from('fitcircle_members')
        .update({
          current_value: latestValue,
          progress_percentage: newProgress,
          updated_at: new Date().toISOString(),
        })
        .eq('id', member.id);

      console.log(`[CircleService.updateMemberProgress] Successfully updated participant progress`);
    }
  }

  // ============================================================================
  // LEADERBOARD
  // ============================================================================

  /**
   * Get privacy-safe leaderboard
   */
  static async getLeaderboard(circleId: string): Promise<LeaderboardEntry[]> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.getLeaderboard] Fetching leaderboard for circle: ${circleId}`);

    // Get all active members with their profiles (using challenge_participants table)
    const { data: members, error} = await supabaseAdmin
      .from('fitcircle_members')
      .select(`
        user_id,
        progress_percentage,
        streak_days,
        last_check_in_at,
        check_ins_count,
        joined_at,
        current_value,
        goal_start_value,
        goal_target_value,
        goal_type,
        goal_unit,
        profiles!challenge_participants_user_id_fkey (
          display_name,
          avatar_url
        )
      `)
      .eq('fitcircle_id', circleId)
      .eq('status', 'active');

    if (error) {
      console.error(`[CircleService.getLeaderboard] Error querying challenge_participants:`, error);
      throw error;
    }

    console.log(`[CircleService.getLeaderboard] Found ${members?.length || 0} active participants`);

    // Get latest check-in values for each member
    for (const member of members || []) {
      // Try circle_check_ins first
      const { data: latestCircleCheckIn, error: latestCircleCheckInError } = await supabaseAdmin
        .from('circle_check_ins')
        .select('check_in_value')
        .eq('user_id', member.user_id)
        .eq('circle_id', circleId)
        .order('check_in_date', { ascending: false })
        .limit(1)
        .single();
      logIgnoredQueryError('CircleService.getLeaderboard', latestCircleCheckInError);

      if (latestCircleCheckIn) {
        member.current_value = latestCircleCheckIn.check_in_value;
        continue;
      }

      // Fall back to daily_tracking
      const { data: latestTracking, error: latestTrackingError } = await supabaseAdmin
        .from('daily_tracking')
        .select('weight_kg')
        .eq('user_id', member.user_id)
        .not('weight_kg', 'is', null)
        .order('tracking_date', { ascending: false })
        .limit(1)
        .single();
      logIgnoredQueryError('CircleService.getLeaderboard', latestTrackingError);

      if (latestTracking && latestTracking.weight_kg) {
        member.current_value = latestTracking.weight_kg;
      }
    }

    // Recalculate progress for all members before sorting
    const membersWithRecalculatedProgress = (members || []).map(member => ({
      ...member,
      recalculated_progress: LeaderboardService.calculateProgress(
        member.goal_start_value || 0,
        member.current_value || 0,
        member.goal_target_value || 0,
        member.goal_type || 'weight_loss'
      ),
    }));

    // Sort by recalculated progress, then by consistency, then by total check-ins, then by join date
    const sorted = membersWithRecalculatedProgress.sort((a, b) => {
      // Primary: Recalculated progress percentage (not cached value)
      if (a.recalculated_progress !== b.recalculated_progress) {
        return b.recalculated_progress - a.recalculated_progress;
      }

      // Secondary: Total check-ins (consistency)
      if (a.check_ins_count !== b.check_ins_count) {
        return b.check_ins_count - a.check_ins_count;
      }

      // Tertiary: Streak days
      if (a.streak_days !== b.streak_days) {
        return b.streak_days - a.streak_days;
      }

      // Quaternary: Join date (earlier is better)
      return new Date(a.joined_at).getTime() - new Date(b.joined_at).getTime();
    });

    // Check if checked in today
    const today = new Date().toISOString().split('T')[0];

    return sorted.map((member, index) => {
      console.log(`[CircleService.getLeaderboard] User ${member.user_id} progress:`, {
        storedProgress: member.progress_percentage,
        recalculatedProgress: member.recalculated_progress,
        startValue: member.goal_start_value,
        currentValue: member.current_value,
        targetValue: member.goal_target_value,
      });

      return {
        rank: index + 1,
        user_id: member.user_id,
        display_name: (member.profiles as any).display_name,
        avatar_url: (member.profiles as any).avatar_url,
        progress_percentage: member.recalculated_progress, // Use recalculated value from sorting
        streak_days: member.streak_days,
        last_check_in_at: member.last_check_in_at,
        checked_in_today: member.last_check_in_at
          ? new Date(member.last_check_in_at).toISOString().split('T')[0] === today
          : false,
        high_fives_received: 0, // TODO: Calculate from circle_encouragements table
        current_value: member.current_value,
        starting_value: member.goal_start_value,
        target_value: member.goal_target_value,
        goal_type: member.goal_type,
        goal_unit: member.goal_unit,
      };
    });
  }

  /**
   * Get user's rank in a circle
   */
  static async getMyRank(userId: string, circleId: string): Promise<number> {
    const leaderboard = await this.getLeaderboard(circleId);
    const entry = leaderboard.find(e => e.user_id === userId);
    return entry?.rank || 0;
  }

  /**
   * Internal helper to get user rank
   */
  private static async getUserRank(userId: string, circleId: string): Promise<number> {
    return this.getMyRank(userId, circleId);
  }

  // ============================================================================
  // SOCIAL FEATURES
  // ============================================================================

  /**
   * Send encouragement (high-five, message, cheer)
   */
  static async sendEncouragement(
    fromUserId: string,
    circleId: string,
    input: SendEncouragementInput
  ): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.sendEncouragement] User ${fromUserId} sending encouragement in circle ${circleId}`);

    // Check if sender is a member (using challenge_participants table)
    const { data: sender, error: senderError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id')
      .eq('fitcircle_id', circleId)
      .eq('user_id', fromUserId)
      .single();
    logIgnoredQueryError('CircleService.sendEncouragement', senderError);

    if (!sender) {
      console.log(`[CircleService.sendEncouragement] User is not a member of this circle`);
      throw new Error('You must be a member of this circle to send encouragement');
    }

    // Check high-five daily limit
    if (input.type === 'high_five') {
      const today = new Date().toISOString().split('T')[0];

      // Get or create daily limit record
      const { data: limit, error: limitError } = await supabaseAdmin
        .from('daily_high_five_limits')
        .select('count')
        .eq('user_id', fromUserId)
        .eq('circle_id', circleId)
        .eq('date', today)
        .single();

      if (limitError && limitError.code !== 'PGRST116') throw limitError; // PGRST116 = not found

      const currentCount = limit?.count || 0;

      if (currentCount >= MAX_HIGH_FIVES_PER_DAY) {
        throw new Error(`You've reached your daily limit of ${MAX_HIGH_FIVES_PER_DAY} high-fives`);
      }

      // Update or insert limit record
      if (limit) {
        await supabaseAdmin
          .from('daily_high_five_limits')
          .update({ count: currentCount + 1 })
          .eq('user_id', fromUserId)
          .eq('circle_id', circleId)
          .eq('date', today);
      } else {
        await supabaseAdmin
          .from('daily_high_five_limits')
          .insert({
            user_id: fromUserId,
            circle_id: circleId,
            date: today,
            count: 1,
          });
      }

      // Update recipient's high-five count if specified - using direct update instead of RPC
      if (input.to_user_id) {
        console.log(`[CircleService.sendEncouragement] Incrementing high-fives for user ${input.to_user_id}`);
        
        const { data: recipient, error: recipientError } = await supabaseAdmin
          .from('fitcircle_members')
          .select('total_high_fives_received')
          .eq('fitcircle_id', circleId)
          .eq('user_id', input.to_user_id)
          .single();
        logIgnoredQueryError('CircleService.sendEncouragement', recipientError);
        
        if (recipient) {
          await supabaseAdmin
            .from('fitcircle_members')
            .update({ total_high_fives_received: (recipient.total_high_fives_received || 0) + 1 })
            .eq('fitcircle_id', circleId)
            .eq('user_id', input.to_user_id);
        }
      }
    }

    // Create encouragement
    const { error } = await supabaseAdmin
      .from('circle_encouragements')
      .insert({
        circle_id: circleId,
        from_user_id: fromUserId,
        to_user_id: input.to_user_id,
        type: input.type,
        content: input.content,
        milestone_type: input.milestone_type,
      });

    if (error) throw error;
  }

  /**
   * Get encouragements for a circle
   */
  static async getEncouragements(
    circleId: string,
    userId?: string
  ): Promise<EncouragementWithUser[]> {
    const supabaseAdmin = createAdminSupabase();

    let query = supabaseAdmin
      .from('circle_encouragements')
      .select(`
        *,
        from_user:profiles!circle_encouragements_from_user_id_fkey (
          id,
          display_name,
          avatar_url
        ),
        to_user:profiles!circle_encouragements_to_user_id_fkey (
          id,
          display_name,
          avatar_url
        )
      `)
      .eq('circle_id', circleId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (userId) {
      query = query.or(`to_user_id.eq.${userId},to_user_id.is.null`);
    }

    const { data, error } = await query;

    if (error) throw error;

    return data || [];
  }

  // ============================================================================
  // HELPER METHODS
  // ============================================================================

  /**
   * Add a member to a circle
   */
  private static async addMemberToCircle(
    userId: string,
    circleId: string,
    invitedBy: string,
    goal?: GoalInput
  ): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.addMemberToCircle] Adding user ${userId} to circle ${circleId}`);

    const { error } = await supabaseAdmin
      .from('fitcircle_members')
      .insert({
        fitcircle_id: circleId,
        user_id: userId,
        invited_by: invitedBy,
        goal_type: goal?.goal_type,
        goal_start_value: goal?.goal_start_value,
        goal_target_value: goal?.goal_target_value,
        goal_unit: goal?.goal_unit,
        goal_description: goal?.goal_description,
        current_value: goal?.goal_start_value,
        progress_percentage: 0,
        status: 'active',
      });

    if (error) {
      console.error(`[CircleService.addMemberToCircle] Error inserting into challenge_participants:`, error);
      throw error;
    }

    console.log(`[CircleService.addMemberToCircle] Successfully added user to challenge_participants`);

    // Surface a friendly circle-chat update for genuine joins (fire-and-forget;
    // never throws). Skip the creator's self-join at circle creation, which
    // would post "say hi" into an otherwise empty circle.
    if (invitedBy !== userId) {
      const { ChatActivityHooks } = await import('./chat-activity-hooks');
      ChatActivityHooks.onMemberJoined(circleId, userId).catch(() => {});
      // A lobby circle kicks off the moment the crew is big enough.
      void CircleLobbyService.onMemberJoined(circleId);
    }
  }

  /**
   * Calculate streak days
   */
  private static async calculateStreak(memberId: string): Promise<number> {
    const supabaseAdmin = createAdminSupabase();

    // Get last 30 check-ins
    const { data: checkIns, error } = await supabaseAdmin
      .from('circle_check_ins')
      .select('check_in_date')
      .eq('member_id', memberId)
      .order('check_in_date', { ascending: false })
      .limit(30);

    if (error || !checkIns || checkIns.length === 0) return 0;

    let streak = 0;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 0; i < 30; i++) {
      const targetDate = new Date(today);
      targetDate.setDate(targetDate.getDate() - i);
      const targetDateStr = targetDate.toISOString().split('T')[0];

      const hasCheckIn = checkIns.some(c => c.check_in_date === targetDateStr);

      if (hasCheckIn) {
        streak++;
      } else if (i > 0) {
        break; // Streak broken
      }
    }

    return streak;
  }

  /**
   * Check for milestone achievements
   */
  private static checkMilestone(
    newProgress: number,
    oldProgress: number,
    newStreak: number,
    oldStreak: number
  ): MilestoneType | undefined {
    // Check progress milestones
    if (oldProgress < 100 && newProgress >= 100) return 'progress_100';
    if (oldProgress < 75 && newProgress >= 75) return 'progress_75';
    if (oldProgress < 50 && newProgress >= 50) return 'progress_50';
    if (oldProgress < 25 && newProgress >= 25) return 'progress_25';

    // Check streak milestones
    if (oldStreak < 30 && newStreak >= 30) return 'streak_30';
    if (oldStreak < 14 && newStreak >= 14) return 'streak_14';
    if (oldStreak < 7 && newStreak >= 7) return 'streak_7';

    return undefined;
  }

  /**
   * Create milestone encouragement
   */
  private static async createMilestoneEncouragement(
    circleId: string,
    userId: string,
    milestone: MilestoneType
  ): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    await supabaseAdmin
      .from('circle_encouragements')
      .insert({
        circle_id: circleId,
        from_user_id: userId,
        to_user_id: null, // Circle-wide celebration
        type: 'milestone',
        milestone_type: milestone,
      });
  }

  /**
   * Validate goal input
   */
  private static validateGoal(goal: GoalInput, startDate: string): void {
    if (!goal.goal_type || !goal.goal_target_value) {
      throw new Error('Goal type and target value are required');
    }

    // Calculate challenge duration in weeks
    const start = new Date(startDate);
    const endEstimate = new Date(start);
    endEstimate.setDate(endEstimate.getDate() + 30); // Assume 30-day challenge
    const weeks = Math.ceil((endEstimate.getTime() - start.getTime()) / (7 * 24 * 60 * 60 * 1000));

    if (goal.goal_type === 'weight_loss') {
      if (goal.goal_start_value && goal.goal_target_value) {
        const totalLoss = goal.goal_start_value - goal.goal_target_value;
        const weeklyLoss = totalLoss / weeks;

        if (weeklyLoss > MAX_WEIGHT_LOSS_PER_WEEK_LBS) {
          throw new Error(`For healthy weight loss, aim for maximum ${MAX_WEIGHT_LOSS_PER_WEEK_LBS} lbs per week`);
        }
      }
    }

    if (goal.goal_type === 'step_count') {
      if (goal.goal_target_value > MAX_DAILY_STEPS) {
        throw new Error(`Daily step goal cannot exceed ${MAX_DAILY_STEPS} steps`);
      }
    }

    if (goal.goal_type === 'workout_frequency') {
      if (goal.goal_target_value > MAX_WEEKLY_WORKOUTS) {
        throw new Error(`Weekly workout goal cannot exceed ${MAX_WEEKLY_WORKOUTS} sessions`);
      }
    }
  }


  /**
   * Get circle statistics
   */
  static async getCircleStats(circleId: string): Promise<CircleStats> {
    const members = await this.getCircleMembers(circleId);

    if (members.length === 0) {
      return {
        average_progress: 0,
        check_ins_count: 0,
        completion_rate: 0,
        average_streak: 0,
      };
    }

    const totalProgress = members.reduce((sum, m) => sum + m.progress_percentage, 0);
    const totalCheckIns = members.reduce((sum, m) => sum + m.check_ins_count, 0);
    const completedMembers = members.filter(m => m.progress_percentage >= 100).length;
    const totalStreak = members.reduce((sum, m) => sum + m.streak_days, 0);

    const mostConsistent = members.sort((a, b) => b.check_ins_count - a.check_ins_count)[0];

    return {
      average_progress: Math.round((totalProgress / members.length) * 10) / 10,
      check_ins_count: totalCheckIns,
      completion_rate: Math.round((completedMembers / members.length) * 100) / 100,
      average_streak: Math.round((totalStreak / members.length) * 10) / 10,
      most_consistent_member_id: mostConsistent?.user_id,
    };
  }

  // ============================================================================
  // CIRCLE STREAK TRACKING (TIER 3)
  // ============================================================================

  /**
   * Update circle-specific streak when user checks in
   * Streaks are per-circle, grace varies by challenge duration
   */
  static async updateCircleStreak(
    userId: string,
    circleId: string
  ): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.updateCircleStreak] Updating circle streak for user ${userId} in circle ${circleId}`);

    // Get member record
    const { data: member, error: memberError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id, longest_streak')
      .eq('fitcircle_id', circleId)
      .eq('user_id', userId)
      .single();

    if (memberError || !member) {
      console.error(`[CircleService.updateCircleStreak] Member not found:`, memberError);
      throw new Error('Member not found in circle');
    }

    // Calculate streak based on circle check-ins
    const newStreak = await this.calculateStreak(member.id);

    // Update member's circle streak
    const { error: updateError } = await supabaseAdmin
      .from('fitcircle_members')
      .update({
        streak_days: newStreak,
        longest_streak: Math.max(newStreak, member.longest_streak || 0),
      })
      .eq('id', member.id);

    if (updateError) {
      console.error(`[CircleService.updateCircleStreak] Error updating streak:`, updateError);
      throw updateError;
    }

    console.log(`[CircleService.updateCircleStreak] Updated circle streak to ${newStreak} days`);

    // Update team collective streak
    await this.updateTeamCollectiveStreak(circleId);
  }

  /**
   * Get team collective streak (days entire team has checked in)
   */
  static async getTeamCollectiveStreak(circleId: string): Promise<number> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.getTeamCollectiveStreak] Fetching team streak for circle ${circleId}`);

    // Get or create circle streak tracking record
    let { data: streakTracking, error: fetchError } = await supabaseAdmin
      .from('circle_streak_tracking')
      .select('*')
      .eq('circle_id', circleId)
      .single();

    if (fetchError && fetchError.code === 'PGRST116') {
      // No record exists, create one
      console.log(`[CircleService.getTeamCollectiveStreak] Creating new streak tracking record`);

      // Calculate grace days based on challenge duration
      const { data: circle, error: circleError } = await supabaseAdmin
        .from('fitcircles')
        .select('start_date, end_date')
        .eq('id', circleId)
        .single();
      logIgnoredQueryError('CircleService.getTeamCollectiveStreak', circleError);

      const graceDays = circle
        ? this.calculateCircleGraceDays(circle.start_date, circle.end_date)
        : 1;

      const { data: newRecord, error: createError } = await supabaseAdmin
        .from('circle_streak_tracking')
        .insert({
          circle_id: circleId,
          team_collective_streak: 0,
          longest_team_streak: 0,
          grace_days_available: graceDays,
        })
        .select()
        .single();

      if (createError) throw createError;
      streakTracking = newRecord;
    } else if (fetchError) {
      throw fetchError;
    }

    if (!streakTracking) {
      throw new Error('Failed to get or create circle streak tracking');
    }

    return streakTracking.team_collective_streak;
  }

  /**
   * Update team collective streak
   * Team streak = consecutive days where ALL members checked in
   */
  private static async updateTeamCollectiveStreak(circleId: string): Promise<void> {
    const supabaseAdmin = createAdminSupabase();

    console.log(`[CircleService.updateTeamCollectiveStreak] Updating team streak for circle ${circleId}`);

    // Get all active members
    const { data: members, error: membersError } = await supabaseAdmin
      .from('fitcircle_members')
      .select('id, user_id')
      .eq('fitcircle_id', circleId)
      .eq('status', 'active');
    logIgnoredQueryError('CircleService.updateTeamCollectiveStreak', membersError);

    if (!members || members.length === 0) {
      console.log(`[CircleService.updateTeamCollectiveStreak] No active members found`);
      return;
    }

    // Calculate team streak: count consecutive days where ALL members checked in
    let teamStreak = 0;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 0; i < 90; i++) {
      const checkDate = new Date(today);
      checkDate.setDate(checkDate.getDate() - i);
      const checkDateStr = checkDate.toISOString().split('T')[0];

      // Check if ALL members checked in on this date
      let allCheckedIn = true;

      for (const member of members) {
        const { data: checkIn, error: checkInError } = await supabaseAdmin
          .from('circle_check_ins')
          .select('id')
          .eq('member_id', member.id)
          .eq('check_in_date', checkDateStr)
          .single();
        logIgnoredQueryError('CircleService.updateTeamCollectiveStreak', checkInError);

        if (!checkIn) {
          allCheckedIn = false;
          break;
        }
      }

      if (allCheckedIn) {
        teamStreak++;
      } else if (i > 0) {
        // Team streak broken (day 0 doesn't count)
        break;
      }
    }

    console.log(`[CircleService.updateTeamCollectiveStreak] Team streak calculated: ${teamStreak} days`);

    // Update circle streak tracking
    const { data: currentTracking, error: currentTrackingError } = await supabaseAdmin
      .from('circle_streak_tracking')
      .select('longest_team_streak')
      .eq('circle_id', circleId)
      .single();
    logIgnoredQueryError('CircleService.updateTeamCollectiveStreak', currentTrackingError);

    const longestStreak = Math.max(teamStreak, currentTracking?.longest_team_streak || 0);

    await supabaseAdmin
      .from('circle_streak_tracking')
      .update({
        team_collective_streak: teamStreak,
        longest_team_streak: longestStreak,
        last_full_team_checkin_date: teamStreak > 0 ? new Date().toISOString().split('T')[0] : null,
      })
      .eq('circle_id', circleId);

    console.log(`[CircleService.updateTeamCollectiveStreak] Updated team streak: current=${teamStreak}, longest=${longestStreak}`);
  }

  /**
   * Calculate grace days for circle based on challenge duration
   */
  private static calculateCircleGraceDays(startDate: string, endDate: string): number {
    const durationDays = circleDays(startDate, endDate).total_days;

    // Minimum 2 weeks for grace days
    if (durationDays < 14) {
      return 0;
    }

    // 1 grace day per week of challenge
    const weeks = Math.floor(durationDays / 7);
    return Math.max(1, weeks);
  }
}
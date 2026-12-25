/**
 * Comeback offers for Admin Tools (docs/CONVERSION_SPRINT_SPEC.md §12.3).
 *
 *  - list        GET  /api/admin/conversion/offers            summary, exit-price share, rows
 *  - forUser     GET  /api/admin/conversion/offers/{userId}   one person's rows and events
 *  - testIssue   POST /api/admin/conversion/offers/test-issue a `ready` offer for an admin or reviewer account
 *
 * The reads never write: a row whose window passed is SHOWN as `expired` (effectiveStatus) while the
 * offers service or the comeback cron persists it. The stored `facts` are never selected, so no
 * payload holds a plan label, a count, meal contents, a measurement or message text.
 */
import { z } from 'zod';

import { chunk, db, selectAll } from '@/lib/ads/services/db';
import { CampaignError } from '@/lib/campaigns/http';
import { matchesReviewerList } from '@/lib/integrity/enforcement';
import { isExitSaveOffering } from '@/lib/paywall/exit-save';
import { RemoteConfigService } from '@/lib/remote-config';
import { eventEnvironment, isStripeNative, planOf, rangeStart, testFlags, type SubEventRow } from '@/lib/trials/classify';
import { TRIAL_RANGES, type TrialRange } from '@/lib/trials/types';
import { canonicalEmail } from '@/lib/validation/email-canonical';

import { effectiveStatus, isUuid, presentedOffering } from './offers/rules';
import { ConversionOfferService } from './offers/service';
import { COMEBACK_OFFER_KIND, OFFER_STATUSES, type OfferEventName, type OfferRow, type OfferStatus } from './offers/types';

/** Above this share the "discount" is what most buyers pay (decision D12). */
export const EXIT_PRICE_SHARE_WARN = 0.5;

const ID_CHUNK = 150;
const APP_STORES = ['APP_STORE', 'MAC_APP_STORE', 'PLAY_STORE'];

/** An offer row without its frozen facts. */
type AdminOfferRow = Omit<OfferRow, 'facts' | 'claimed_platform' | 'opened_surface' | 'opened_platform'>;

interface PersonRow {
  id: string;
  email: string | null;
  email_canonical: string | null;
  is_admin: boolean | null;
  metadata: Record<string, unknown> | null;
}

interface OfferEventRow {
  id: number;
  offer_id: string;
  event: OfferEventName;
  platform: string | null;
  app_version: string | null;
  surface: string | null;
  reason: string | null;
  created_at: string;
}

export interface AdminOfferDto {
  id: string;
  userId: string;
  variant: OfferRow['variant'];
  status: OfferStatus;
  createdVia: OfferRow['created_via'];
  anchorAt: string;
  openBy: string;
  openedAt: string | null;
  expiresAt: string | null;
  claimedAt: string | null;
  redeemedAt: string | null;
  redeemedMatch: string | null;
  lockoutUntil: string | null;
  deadlineShownAt: string | null;
  voidReason: string | null;
  pushSentAt: string | null;
  isTest: boolean;
  events: { viewed: number; dismissed: number; unavailable: number };
}

export interface AdminOffersQuery {
  range: TrialRange;
  status: OfferStatus | null;
  includeTest: boolean;
}

/** Unknown values fall back to the defaults (30 days, every status, real people only). */
export function parseAdminOffersQuery(params: URLSearchParams): AdminOffersQuery {
  const range = params.get('range');
  const status = params.get('status');
  const includeTest = params.get('includeTest');
  return {
    range: TRIAL_RANGES.find((r) => r === range) ?? '30d',
    status: OFFER_STATUSES.find((s) => s === status) ?? null,
    includeTest: includeTest === '1' || includeTest === 'true',
  };
}

export const testIssueBodySchema = z.object({ userId: z.string().uuid() }).strict();

/** A table of migration 153 / 154 that is not there yet reads as "no rows" in this view. */
async function rowsOrNone<T>(table: string, read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes(table) && /does not exist|schema cache/i.test(message)) return [];
    throw error;
  }
}

const readEvents = (offerIds: readonly string[]): Promise<OfferEventRow[]> =>
  rowsOrNone('conversion_offer_events', async () => {
    const out: OfferEventRow[] = [];
    for (const part of chunk([...offerIds], ID_CHUNK)) {
      out.push(
        ...(await selectAll<OfferEventRow>(() =>
          db().from('conversion_offer_events').select('id, offer_id, event, platform, app_version, surface, reason, created_at').in('offer_id', part).order('id', { ascending: true })
        ))
      );
    }
    return out;
  });

/** Which of these accounts are not real customers (the rules of the Trials page). */
async function testAccounts(userIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const admins = await selectAll<Pick<PersonRow, 'id' | 'email' | 'email_canonical'>>(() =>
    db().from('profiles').select('id, email, email_canonical').eq('is_admin', true).order('id', { ascending: true })
  );
  const adminCanonicals = new Set(admins.map((a) => a.email_canonical ?? canonicalEmail(a.email)).filter((c): c is string => !!c));
  for (const part of chunk(ids, ID_CHUNK)) {
    const [people, attribution] = await Promise.all([
      selectAll<PersonRow>(() => db().from('profiles').select('id, email, email_canonical, is_admin, metadata').in('id', part).order('id', { ascending: true })),
      selectAll<{ user_id: string; is_test: boolean | null }>(() => db().from('user_attribution').select('user_id, is_test').in('user_id', part).order('user_id', { ascending: true })),
    ]);
    const mock = new Set(attribution.filter((a) => a.is_test === true).map((a) => a.user_id));
    for (const p of people) {
      if (testFlags({ profile: p, attributionIsTest: mock.has(p.id), adminCanonicals }).length > 0) out.add(p.id);
    }
  }
  return out;
}

function toDto(row: AdminOfferRow, events: readonly OfferEventRow[], isTest: boolean, now: Date): AdminOfferDto {
  const count = (name: OfferEventName) => events.filter((e) => e.offer_id === row.id && e.event === name).length;
  return {
    id: row.id,
    userId: row.user_id,
    variant: row.variant,
    status: effectiveStatus(row, now),
    createdVia: row.created_via,
    anchorAt: row.anchor_at,
    openBy: row.open_by,
    openedAt: row.opened_at,
    expiresAt: row.expires_at,
    claimedAt: row.claimed_at,
    redeemedAt: row.redeemed_at,
    redeemedMatch: row.redeemed_match,
    lockoutUntil: row.lockout_until,
    deadlineShownAt: row.deadline_shown_at,
    voidReason: row.void_reason,
    pushSentAt: row.push_sent_at,
    isTest,
    events: { viewed: count('viewed'), dismissed: count('dismissed'), unavailable: count('unavailable') },
  };
}

export interface ExitPriceShare {
  annualStarts: number;
  atExitPrice: number;
  /** null when there was no annual start in the range. */
  share: number | null;
  warn: boolean;
}

export function exitPriceShareOf(annualStarts: number, atExitPrice: number): ExitPriceShare {
  const share = annualStarts > 0 ? atExitPrice / annualStarts : null;
  return { annualStarts, atExitPrice, share, warn: share !== null && share > EXIT_PRICE_SHARE_WARN };
}

const EVENT_COLUMNS = 'id, user_id, type, store, environment, event_timestamp, raw';

const isProductionAnnual = (e: SubEventRow): boolean =>
  !isStripeNative(e) && eventEnvironment(e) === 'production' && planOf(typeof e.raw?.product_id === 'string' ? e.raw.product_id : null) === 'annual';

/**
 * The renewals that started a plan again after a lapse, which is how a lapsed person's purchase can
 * arrive (spec §2). Either the comeback offer was redeemed by the event, or the person's nearest
 * earlier purchase or expiration event in the same store is an EXPIRATION. A trial that converts
 * and an ordinary yearly renewal are neither: they were counted when the plan started.
 */
async function resubscriptions(renewals: SubEventRow[]): Promise<SubEventRow[]> {
  if (renewals.length === 0) return [];
  const redeemed = new Set<string>();
  for (const ids of chunk(renewals.map((e) => e.id), ID_CHUNK)) {
    const rows = await rowsOrNone('conversion_offers', () =>
      selectAll<{ id: string; redeemed_event_id: string | null }>(() =>
        db().from('conversion_offers').select('id, redeemed_event_id').in('redeemed_event_id', ids).order('id', { ascending: true })
      )
    );
    for (const r of rows) if (r.redeemed_event_id) redeemed.add(r.redeemed_event_id);
  }

  // The lapse can lie before the range, so the history is read without its lower bound.
  const history = new Map<string, SubEventRow[]>();
  const userIds = [...new Set(renewals.flatMap((e) => (e.user_id && !redeemed.has(e.id) ? [e.user_id] : [])))];
  for (const ids of chunk(userIds, ID_CHUNK)) {
    const rows = await selectAll<SubEventRow>(() =>
      db()
        .from('subscription_events')
        .select(EVENT_COLUMNS)
        .in('user_id', ids)
        .in('type', ['INITIAL_PURCHASE', 'RENEWAL', 'EXPIRATION'])
        .in('store', APP_STORES)
        .order('id', { ascending: true })
    );
    for (const e of rows) {
      if (!e.user_id || eventEnvironment(e) !== 'production') continue;
      history.set(e.user_id, [...(history.get(e.user_id) ?? []), e]);
    }
  }
  const timeOf = (e: SubEventRow) => Date.parse(e.event_timestamp ?? '');
  return renewals.filter((e) => {
    if (redeemed.has(e.id)) return true;
    const at = timeOf(e);
    const before = (history.get(e.user_id ?? '') ?? []).filter((h) => h.id !== e.id && h.store === e.store && timeOf(h) < at);
    const nearest = before.reduce<SubEventRow | null>((best, h) => (best === null || timeOf(h) > timeOf(best) ? h : best), null);
    return nearest?.type === 'EXPIRATION';
  });
}

/**
 * Annual plans started in the range, one entry each, and whether the exit price was paid.
 *  - Apps: production purchase events of an annual product that started a plan: every
 *    INITIAL_PURCHASE, and a RENEWAL that brought a lapsed person back (`resubscriptions`). The
 *    offering the purchase was presented in says which price it was.
 *  - Web: completed rows of the checkout ledger. A Stripe purchase event names an opaque Stripe
 *    product and no presented offering, so it can say neither.
 */
async function annualStarts(from: string | null): Promise<Array<{ userId: string | null; atExitPrice: boolean }>> {
  const purchases = (type: 'INITIAL_PURCHASE' | 'RENEWAL') =>
    selectAll<SubEventRow>(() => {
      let q = db().from('subscription_events').select(EVENT_COLUMNS).eq('type', type).in('store', APP_STORES);
      if (from) q = q.gte('event_timestamp', from);
      return q.order('id', { ascending: true });
    });
  const [initial, renewals, sessions] = await Promise.all([
    purchases('INITIAL_PURCHASE'),
    purchases('RENEWAL'),
    rowsOrNone('web_checkout_sessions', () =>
      selectAll<{ id: string; user_id: string | null; plan: string }>(() => {
        let q = db().from('web_checkout_sessions').select('id, user_id, plan').eq('status', 'completed').in('plan', ['annual', 'annual_save']);
        if (from) q = q.gte('completed_at', from);
        return q.order('id', { ascending: true });
      })
    ),
  ]);
  const restarted = await resubscriptions(renewals.filter(isProductionAnnual));
  return [
    ...[...initial.filter(isProductionAnnual), ...restarted]
      .map((e) => ({ userId: e.user_id, atExitPrice: isExitSaveOffering(presentedOffering(e)) })),
    ...sessions.map((s) => ({ userId: s.user_id, atExitPrice: s.plan === 'annual_save' })),
  ];
}

export class ConversionAdminOffers {
  /** GET /api/admin/conversion/offers. `status` filters the rows; the summary counts every status of the range. */
  static async list(query: AdminOffersQuery, now: Date = new Date()) {
    const from = rangeStart(query.range, now)?.toISOString() ?? null;
    const [rows, starts] = await Promise.all([
      rowsOrNone('conversion_offers', () =>
        selectAll<AdminOfferRow>(() => {
          let q = db()
            .from('conversion_offers')
            .select(
              'id, user_id, kind, anchor_at, variant, status, created_via, open_by, window_hours, opened_at, deadline_shown_at, expires_at, claimed_at, redeemed_at, redeemed_event_id, redeemed_match, lockout_until, void_reason, push_sent_at, created_at'
            )
            .eq('kind', COMEBACK_OFFER_KIND);
          if (from) q = q.gte('created_at', from);
          return q.order('id', { ascending: true });
        })
      ),
      annualStarts(from),
    ]);
    const tests = await testAccounts([...rows.map((r) => r.user_id), ...starts.flatMap((s) => (s.userId ? [s.userId] : []))]);
    const kept = query.includeTest ? rows : rows.filter((r) => !tests.has(r.user_id));
    const counted = query.includeTest ? starts : starts.filter((s) => !s.userId || !tests.has(s.userId));

    const byStatus: Record<OfferStatus, number> = { ready: 0, open: 0, redeemed: 0, expired: 0, void: 0 };
    for (const r of kept) byStatus[effectiveStatus(r, now)] += 1;

    const shown = kept
      .filter((r) => !query.status || effectiveStatus(r, now) === query.status)
      .sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? '') || a.id.localeCompare(b.id));
    const events = await readEvents(shown.map((r) => r.id));
    return {
      generatedAt: now.toISOString(),
      range: query.range,
      summary: { ...byStatus, exitPriceShare: exitPriceShareOf(counted.length, counted.filter((s) => s.atExitPrice).length) },
      offers: shown.map((r) => toDto(r, events, tests.has(r.user_id), now)),
    };
  }

  /** GET /api/admin/conversion/offers/{userId}: every row and event of one person. */
  static async forUser(userId: string, now: Date = new Date()) {
    if (!isUuid(userId)) throw new CampaignError(400, 'INVALID_USER_ID', 'userId must be a UUID');
    const { data, error } = await db().from('profiles').select('id').eq('id', userId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new CampaignError(404, 'NOT_FOUND', 'User not found');
    const rows = await rowsOrNone('conversion_offers', () =>
      selectAll<AdminOfferRow>(() =>
        db()
          .from('conversion_offers')
          .select(
            'id, user_id, kind, anchor_at, variant, status, created_via, open_by, window_hours, opened_at, deadline_shown_at, expires_at, claimed_at, redeemed_at, redeemed_event_id, redeemed_match, lockout_until, void_reason, push_sent_at, created_at'
          )
          .eq('user_id', userId)
          .eq('kind', COMEBACK_OFFER_KIND)
          .order('id', { ascending: true })
      )
    );
    const [tests, events] = await Promise.all([testAccounts([userId]), readEvents(rows.map((r) => r.id))]);
    const isTest = tests.has(userId);
    return {
      generatedAt: now.toISOString(),
      userId,
      isTest,
      offers: [...rows].sort((a, b) => Date.parse(b.anchor_at) - Date.parse(a.anchor_at)).map((r) => toDto(r, events, isTest, now)),
      events: events.map((e) => ({
        offerId: e.offer_id,
        event: e.event,
        platform: e.platform,
        appVersion: e.app_version,
        surface: e.surface,
        reason: e.reason,
        createdAt: e.created_at,
      })),
    };
  }

  /**
   * POST /api/admin/conversion/offers/test-issue, for device QA and store review: an admin account,
   * or an account whose exact email is on `integrity_reviewer_emails` (an `@domain` entry covers no
   * account here), and nobody else.
   */
  static async testIssue(userId: string, now: Date = new Date()): Promise<AdminOfferDto> {
    const { data, error } = await db().from('profiles').select('id, email, is_admin').eq('id', userId).maybeSingle();
    if (error) throw new Error(error.message);
    const target = data as Pick<PersonRow, 'id' | 'email' | 'is_admin'> | null;
    if (!target) throw new CampaignError(404, 'NOT_FOUND', 'User not found');
    if (target.is_admin !== true) {
      const listed = await RemoteConfigService.listValue('integrity_reviewer_emails', { userId, platform: null, appVersion: null, country: null });
      if (!matchesReviewerList(target.email, listed)) {
        throw new CampaignError(403, 'NOT_A_TEST_ACCOUNT', 'Test offers can only be issued to an admin account or a listed store-review account');
      }
    }
    const row = await ConversionOfferService.issueAdminOffer(userId, { now });
    return toDto(row, [], true, now);
  }
}

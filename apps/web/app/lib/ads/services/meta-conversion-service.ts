/**
 * MetaConversionService — the outbox that delivers subscription conversions (StartTrial,
 * Subscribe) to Meta's Conversions API for App Events. The rules (what is a conversion,
 * who may be sent, when it is too late) are pure: ../meta/conversions.ts.
 *
 * One row per RevenueCat event in meta_conversion_sends (migrations 151 + 152):
 *
 *   pending ──claim──▶ sending ──▶ sent
 *      ▲                  │  ├───▶ failed    Meta refused it, or no attempts left
 *      └──────────────────┘  (worth another try: back to pending with next_attempt_at)
 *   pending ──▶ skipped | expired            never to be sent
 *
 *  - At most once. The row is the idempotency record: its primary key is the RevenueCat
 *    event id and (event_name, event_id) — Meta's own deduplication key — is unique. Only
 *    the caller whose fenced update moves the row to `sending` talks to Meta. A repeat after
 *    a request Meta never confirmed carries the same event_id and is made only inside
 *    Meta's 48 h deduplication window.
 *  - Eventually. Three drivers run the same `process`: the RevenueCat webhook (after the
 *    response), a device report that allows tracking (after the response), and the cron
 *    GET /api/cron/ads/meta-conversions, which also queues events the after-response task
 *    lost and reclaims attempts that died mid-flight (the lease in locked_until).
 *  - Never late with a changed time: past Meta's limits the row ends `expired`.
 *
 * Off — no database access, no request — unless META_CAPI_ENABLED=true (the kill switch)
 * with META_DATASET_ID and META_CAPI_ACCESS_TOKEN set. Until migration 152 is applied
 * nothing is queued or sent.
 */
import {
  META_CONFIG_ERROR_RECHECK_MS,
  META_CONVERSION_RC_TYPES,
  META_EVENT_ID_FEATURE,
  META_LEASE_MS,
  META_MAX_EVENT_AGE_MS,
  META_REQUEST_TIMEOUT_MS,
  META_WAIT_REASONS,
  META_WAIT_RECHECK_MS,
  buildMetaCapiPayload,
  classifyMetaResponse,
  decideMetaSend,
  mapRevenueCatToMeta,
  metaCapiConfig,
  metaCapiUrl,
  metaRetryDelayMs,
  type MetaCapiConfig,
  type MetaConversion,
  type MetaSendFacts,
  type MetaSendInput,
  type MetaSendOutcome,
  type MetaSkipReason,
  type MetaTrackingState,
} from '../meta/conversions';
import type { RevenueEvent } from '../metrics';

import { db } from './db';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MetaSendStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped' | 'expired';

export interface MetaSendRow {
  subscription_event_id: string;
  user_id: string | null;
  event_name: string;
  event_id: string | null;
  event_at: string | null;
  status: MetaSendStatus;
  skip_reason: string | null;
  attempts: number;
  next_attempt_at: string | null;
  locked_until: string | null;
  first_attempt_at: string | null;
  updated_at: string | null;
}

/** Columns one write may set (created_at / value / currency are set once, on insert). */
type SendPatch = Partial<Pick<MetaSendRow, 'status' | 'skip_reason' | 'attempts' | 'next_attempt_at' | 'locked_until' | 'first_attempt_at'>> & {
  http_status?: number | null;
  error?: string | null;
  sent_at?: string | null;
};

export type MetaProcessResult =
  /** Kill switch off, or not configured. Nothing was read or written. */
  | 'disabled'
  /** Migration 152 (or 151) is not applied. */
  | 'unavailable'
  | 'not_found'
  /** The RevenueCat event is not a conversion the server sends. */
  | 'no_conversion'
  | 'sent'
  /** Meta did not confirm; scheduled again. */
  | 'retry'
  /** May be sent later (waits for the device's report). */
  | 'waiting'
  | 'skipped'
  | 'expired'
  | 'failed'
  /** Meta refused our credentials: nothing was stored, the attempt is not counted. */
  | 'config_error'
  /** Another caller owns the row, or it is not due yet. */
  | 'busy'
  /** Already final. */
  | 'done'
  /** Unexpected error; the row keeps its state and the cron tries again. */
  | 'error';

export interface MetaBatchReport {
  status: 'disabled' | 'not_configured' | 'unavailable' | 'ok';
  /** Outbox rows created for events the webhook's after-response task did not queue. */
  discovered: number;
  processed: number;
  results: Partial<Record<MetaProcessResult, number>>;
  /** Why the run ended: everything due was handled, or the time budget / a credentials error stopped it. */
  stopped: 'done' | 'budget' | 'config_error' | 'unavailable';
  elapsedMs: number;
}

export interface MetaDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

interface Ctx {
  config: MetaCapiConfig;
  fetchImpl: typeof fetch;
  env: Record<string, string | undefined>;
  now: () => number;
}

/** Cron defaults. No new row is started after the budget; one row needs at most one request (8 s) plus a few queries. */
export const META_BATCH_BUDGET_MS = 20_000;
export const META_BATCH_LIMIT = 20;
/** Recent RevenueCat events the cron checks for a missing outbox row. */
export const META_DISCOVERY_LIMIT = 200;
/** Rows a device report may flush for its user, and the time it may take. */
const USER_FLUSH_LIMIT = 5;
const USER_FLUSH_BUDGET_MS = 12_000;
/** How long a row that threw is left alone, so one bad row cannot hold the head of the queue. */
const ERROR_RECHECK_MS = 15 * 60_000;

const FINAL = new Set<MetaSendStatus>(['sent', 'failed', 'skipped', 'expired']);
const iso = (ms: number) => new Date(ms).toISOString();
const parseMs = (v: string | null | undefined): number | null => {
  const t = v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};
const isWaiting = (row: Pick<MetaSendRow, 'status' | 'skip_reason'>) =>
  row.status === 'pending' && (META_WAIT_REASONS as readonly string[]).includes(row.skip_reason ?? '');

// ---------------------------------------------------------------------------
// Schema not ready (fail soft)
// ---------------------------------------------------------------------------

type DbError = { code?: string; message?: string } | null | undefined;

/**
 * Table missing (151 not applied), column missing (152 not applied), or the status check
 * still rejects `pending` (152 not applied). In all three the answer is: send nothing.
 */
const SCHEMA_NOT_READY = (e: DbError) =>
  !!e && (e.code === '42P01' || e.code === 'PGRST205' || e.code === '42703' || e.code === 'PGRST204' || e.code === '23514');

class SchemaNotReady extends Error {}

function check(error: DbError, what: string): void {
  if (!error) return;
  if (SCHEMA_NOT_READY(error)) throw new SchemaNotReady(what);
  throw new Error(`${what}: ${error.message ?? 'failed'}`);
}

let lastSchemaLog = 0;
function logSchemaNotReady() {
  const now = Date.now();
  if (now - lastSchemaLog < 10 * 60_000) return;
  lastSchemaLog = now;
  console.warn('[meta-capi] meta_conversion_sends / user_attribution lack migration 152; nothing is queued or sent');
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const selectSends = () =>
  db()
    .from('meta_conversion_sends')
    .select('subscription_event_id, user_id, event_name, event_id, event_at, status, skip_reason, attempts, next_attempt_at, locked_until, first_attempt_at, updated_at');

async function loadSend(id: string): Promise<MetaSendRow | null> {
  const { data, error } = await selectSends().eq('subscription_event_id', id).maybeSingle();
  check(error, 'meta_conversion_sends read');
  return (data as MetaSendRow | null) ?? null;
}

async function loadEvent(id: string): Promise<RevenueEvent | null> {
  const { data, error } = await db()
    .from('subscription_events')
    .select('id, user_id, type, store, environment, event_timestamp, raw')
    .eq('id', id)
    .maybeSingle();
  check(error, 'subscription_events read');
  return (data as RevenueEvent | null) ?? null;
}

/**
 * One write, fenced on the state the caller read (status + attempts, plus the lease for a
 * row that is `sending`). False when the row moved on in the meantime: the caller lost the
 * race and must not act on what it read.
 */
async function transition(
  read: Pick<MetaSendRow, 'subscription_event_id' | 'status' | 'attempts' | 'locked_until'>,
  patch: SendPatch,
  nowIso: string,
  fenced = true
): Promise<boolean> {
  let q = db()
    .from('meta_conversion_sends')
    .update({ ...patch, updated_at: nowIso })
    .eq('subscription_event_id', read.subscription_event_id);
  if (fenced) {
    q = q.eq('status', read.status).eq('attempts', read.attempts);
    if (read.status === 'sending') q = read.locked_until ? q.eq('locked_until', read.locked_until) : q.is('locked_until', null);
  }
  const { data, error } = await q.select('subscription_event_id');
  check(error, 'meta_conversion_sends update');
  return (data ?? []).length > 0;
}

type Facts = Omit<MetaSendFacts, 'conversion' | 'eventAtMs' | 'attempts' | 'firstAttemptAtMs' | 'dedupEvents' | 'nowMs' | 'env'>;

/** Everything the decision needs to know about the user, read fresh for every attempt. */
async function loadFacts(userId: string | null, event: RevenueEvent, conversion: MetaConversion, ctx: Ctx): Promise<Facts> {
  const none: Facts = { user: null, countries: [], doNotSell: false, tracking: null, legacyDevice: false };
  if (!userId) return none;
  const [profile, attribution, privacy] = await Promise.all([
    db().from('profiles').select('id, email, is_admin, country_code').eq('id', userId).maybeSingle(),
    db()
      .from('user_attribution')
      .select(
        'country, is_test, fb_anon_id, meta_advertiser_tracking, meta_application_tracking, meta_install_platform, meta_os_version, meta_app_version, meta_app_build, meta_event_ids_since, meta_reported_at, meta_consent_floor'
      )
      .eq('user_id', userId)
      .maybeSingle(),
    // Fail closed: an opt-out that cannot be read is an error, never "not opted out".
    db().from('privacy_settings').select('do_not_sell, gpc_honored').eq('user_id', userId).limit(5),
  ]);
  check(profile.error, 'profiles read');
  check(attribution.error, 'user_attribution read');
  check(privacy.error, 'privacy_settings read');
  if (!profile.data) return none;
  const p = profile.data as { email?: string | null; is_admin?: boolean | null; country_code?: string | null };
  const a = (attribution.data ?? null) as (Partial<MetaTrackingState> & { country?: string | null; is_test?: boolean | null }) | null;

  let legacyDevice = false;
  if (conversion.deviceAlsoLogs && ctx.config.dedupEvents) {
    // A device of this user, on the purchase's platform, running a build that logs the same
    // event without an event id. Which device made the purchase is unknown, so any counts.
    const tokens = await db()
      .from('push_tokens')
      .select('platform, is_active, client_features')
      .eq('user_id', userId)
      .eq('platform', conversion.platform)
      .eq('is_active', true)
      .limit(50);
    check(tokens.error, 'push_tokens read');
    legacyDevice = ((tokens.data ?? []) as Array<{ client_features?: string[] | null }>).some(
      (t) => !(t.client_features ?? []).some((f) => String(f).toLowerCase() === META_EVENT_ID_FEATURE)
    );
  }

  return {
    user: { email: p.email ?? null, isAdmin: p.is_admin ?? null, mockAttribution: a?.is_test === true },
    countries: [a?.country, p.country_code, event.raw?.country_code],
    doNotSell: ((privacy.data ?? []) as Array<{ do_not_sell?: boolean | null; gpc_honored?: boolean | null }>).some(
      (s) => s.do_not_sell === true || s.gpc_honored === true
    ),
    tracking: a,
    legacyDevice,
  };
}

/** One request. Never throws; the access token never reaches a log or the database. */
async function postToMeta(conversion: MetaConversion, input: MetaSendInput, ctx: Ctx): Promise<MetaSendOutcome> {
  const payload = buildMetaCapiPayload(conversion, input, ctx.config.testEventCode);
  try {
    const res = await ctx.fetchImpl(`${metaCapiUrl(ctx.config)}?access_token=${encodeURIComponent(ctx.config.accessToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null);
    const outcome = classifyMetaResponse(res.status, body);
    if (outcome.kind === 'sent') return outcome;
    return { ...outcome, error: outcome.error.split(ctx.config.accessToken).join('[redacted]') };
  } catch (err: any) {
    // The request URL carries the token: record the kind of failure only, never the message.
    return { kind: 'transient', httpStatus: null, error: `network ${String(err?.name ?? 'Error').slice(0, 40)}` };
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function context(deps: MetaDeps): Ctx | { off: 'disabled' | 'not_configured' } {
  const env = deps.env ?? process.env;
  const state = metaCapiConfig(env);
  if (!state.enabled) return { off: state.reason };
  return { config: state.config, env, now: deps.now ?? Date.now, fetchImpl: deps.fetchImpl ?? fetch };
}

export class MetaConversionService {
  /** The kill switch is on and the integration is configured. */
  static enabled(env: Record<string, string | undefined> = process.env): boolean {
    return metaCapiConfig(env).enabled;
  }

  /**
   * RevenueCat webhook: queue the event's conversion (if it is one) and try it once.
   * Runs after the response, so it never throws.
   */
  static async sendForEventId(eventId: string, deps: MetaDeps = {}): Promise<MetaProcessResult> {
    const ctx = context(deps);
    if ('off' in ctx) return 'disabled';
    try {
      const event = await loadEvent(eventId);
      if (!event) return 'not_found';
      const mapped = mapRevenueCatToMeta(event);
      if (!mapped.send) return 'no_conversion';
      const queued = await this.enqueue(event, mapped.conversion, ctx.now());
      // The same store transaction already has a row under another RevenueCat event id.
      if (queued === 'duplicate') return 'done';
      return await this.process(eventId, ctx);
    } catch (err: any) {
      return this.failed(err, `event ${eventId}`);
    }
  }

  /**
   * The user's device just reported that Meta tracking is allowed: try the conversions that
   * were waiting for it. Runs after the response; never throws.
   */
  static async flushUser(userId: string, deps: MetaDeps = {}): Promise<Partial<Record<MetaProcessResult, number>>> {
    const ctx = context(deps);
    if ('off' in ctx) return { disabled: 1 };
    const results: Partial<Record<MetaProcessResult, number>> = {};
    const count = (r: MetaProcessResult) => {
      results[r] = (results[r] ?? 0) + 1;
    };
    const deadline = ctx.now() + USER_FLUSH_BUDGET_MS;
    try {
      const { data, error } = await selectSends().eq('user_id', userId).eq('status', 'pending').order('event_at', { ascending: false }).limit(USER_FLUSH_LIMIT);
      check(error, 'meta_conversion_sends read');
      for (const row of (data ?? []) as MetaSendRow[]) {
        if (ctx.now() > deadline) break;
        const result = await this.process(row.subscription_event_id, ctx, { kick: true }).catch((err) => this.failed(err, `row ${row.subscription_event_id}`));
        count(result);
        if (result === 'config_error' || result === 'unavailable') break;
      }
    } catch (err: any) {
      count(this.failed(err, 'user flush'));
    }
    return results;
  }

  /**
   * The person said no (device report, or the web "do not sell or share" switch): every
   * conversion of theirs that is still unsent ends here. A request already in flight is
   * not recalled; whatever it leaves behind is ended by the next look at the row.
   * Works whether or not sending is switched on. Never throws.
   */
  static async endPendingForUser(userId: string, reason: Extract<MetaSkipReason, 'tracking_denied' | 'do_not_sell'>, nowMs = Date.now()): Promise<number> {
    try {
      const { data, error } = await db()
        .from('meta_conversion_sends')
        .update({ status: 'skipped', skip_reason: reason, next_attempt_at: null, updated_at: iso(nowMs) })
        .eq('user_id', userId)
        .eq('status', 'pending')
        .select('subscription_event_id');
      check(error, 'meta_conversion_sends update');
      return (data ?? []).length;
    } catch (err: any) {
      this.failed(err, 'end pending');
      return 0;
    }
  }

  /**
   * Cron: queue recent conversions that have no row yet, then work through what is due
   * (retries, waiting rows whose check time came, crashed attempts), oldest first.
   * No new row is started after `budgetMs`.
   */
  static async runBatch(opts: { budgetMs?: number; limit?: number } = {}, deps: MetaDeps = {}): Promise<MetaBatchReport> {
    const ctx = context(deps);
    const report: MetaBatchReport = { status: 'ok', discovered: 0, processed: 0, results: {}, stopped: 'done', elapsedMs: 0 };
    if ('off' in ctx) return { ...report, status: ctx.off };

    const startedAt = ctx.now();
    const budgetMs = Math.min(Math.max(opts.budgetMs ?? META_BATCH_BUDGET_MS, 0), META_BATCH_BUDGET_MS);
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? META_BATCH_LIMIT), 1), 100);
    const outOfTime = () => ctx.now() - startedAt >= budgetMs;
    const finish = (stopped: MetaBatchReport['stopped']): MetaBatchReport => ({
      ...report,
      status: stopped === 'unavailable' ? 'unavailable' : 'ok',
      stopped,
      elapsedMs: ctx.now() - startedAt,
    });

    try {
      report.discovered = await this.discover(ctx);

      const nowIso = iso(ctx.now());
      const [stale, due] = await Promise.all([
        selectSends().eq('status', 'sending').lt('locked_until', nowIso).order('locked_until', { ascending: true }).limit(limit),
        selectSends().eq('status', 'pending').lte('next_attempt_at', nowIso).order('next_attempt_at', { ascending: true }).limit(limit),
      ]);
      check(stale.error, 'meta_conversion_sends read');
      check(due.error, 'meta_conversion_sends read');
      const rows = [...((stale.data ?? []) as MetaSendRow[]), ...((due.data ?? []) as MetaSendRow[])].slice(0, limit);

      for (const row of rows) {
        if (outOfTime()) return finish('budget');
        let result: MetaProcessResult;
        try {
          result = await this.process(row.subscription_event_id, ctx);
        } catch (err: any) {
          result = this.failed(err, `row ${row.subscription_event_id}`);
          if (result === 'error') await this.postpone(row, ctx.now());
        }
        report.processed += 1;
        report.results[result] = (report.results[result] ?? 0) + 1;
        // Every other row would fail the same way: stop rather than burn through the queue.
        if (result === 'config_error') return finish('config_error');
        if (result === 'unavailable') return finish('unavailable');
      }
      return finish('done');
    } catch (err: any) {
      if (this.failed(err, 'batch') === 'unavailable') return finish('unavailable');
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Create the outbox row. `event_at` is fixed here and never changes, whatever happens later. */
  private static async enqueue(event: RevenueEvent, conversion: MetaConversion, nowMs: number): Promise<'created' | 'exists' | 'duplicate'> {
    const id = String(event.id);
    const nowIso = iso(nowMs);
    const { error } = await db()
      .from('meta_conversion_sends')
      .insert({
        subscription_event_id: id,
        user_id: event.user_id ?? null,
        event_name: conversion.name,
        event_id: conversion.eventId,
        event_at: iso(conversion.atMs ?? nowMs),
        status: 'pending',
        attempts: 0,
        value: conversion.value,
        currency: conversion.currency,
        next_attempt_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      });
    if (!error) return 'created';
    if (error.code !== '23505') check(error, 'meta_conversion_sends insert');
    // Unique violation: this event's own row (redelivery), or the (event_name, event_id) of another row.
    return (await loadSend(id)) ? 'exists' : 'duplicate';
  }

  /** Recent PRODUCTION conversions with no outbox row (the webhook's after-response task was lost). */
  private static async discover(ctx: Ctx): Promise<number> {
    const nowMs = ctx.now();
    const { data, error } = await db()
      .from('subscription_events')
      .select('id, user_id, type, store, environment, event_timestamp, raw')
      .eq('environment', 'PRODUCTION')
      .in('type', [...META_CONVERSION_RC_TYPES])
      .gte('event_timestamp', iso(nowMs - META_MAX_EVENT_AGE_MS))
      .order('event_timestamp', { ascending: false })
      .limit(META_DISCOVERY_LIMIT);
    check(error, 'subscription_events read');
    const candidates = ((data ?? []) as RevenueEvent[]).flatMap((event) => {
      const mapped = mapRevenueCatToMeta(event);
      return mapped.send ? [{ event, conversion: mapped.conversion }] : [];
    });
    if (candidates.length === 0) return 0;

    const known = new Set<string>();
    for (let i = 0; i < candidates.length; i += 100) {
      const ids = candidates.slice(i, i + 100).map((c) => String(c.event.id));
      const existing = await db().from('meta_conversion_sends').select('subscription_event_id').in('subscription_event_id', ids);
      check(existing.error, 'meta_conversion_sends read');
      for (const r of (existing.data ?? []) as Array<{ subscription_event_id: string }>) known.add(r.subscription_event_id);
    }
    let created = 0;
    for (const c of candidates) {
      if (known.has(String(c.event.id))) continue;
      if ((await this.enqueue(c.event, c.conversion, nowMs)) === 'created') created += 1;
    }
    return created;
  }

  /**
   * Look at one row and move it one step. `kick`: a device report just arrived, so a row
   * that was waiting for one is looked at now instead of at its next check time.
   */
  private static async process(id: string, ctx: Ctx, opts: { kick?: boolean } = {}): Promise<MetaProcessResult> {
    const nowMs = ctx.now();
    const nowIso = iso(nowMs);
    const row = await loadSend(id);
    if (!row) return 'not_found';
    if (FINAL.has(row.status)) return 'done';
    if (row.status === 'sending') {
      // A request is in flight until the lease ends. After that the attempt is dead (the
      // function was killed) and the row is decided again.
      const leaseEnd = parseMs(row.locked_until) ?? (parseMs(row.updated_at) ?? 0) + META_LEASE_MS;
      if (leaseEnd > nowMs) return 'busy';
    } else {
      const dueAt = parseMs(row.next_attempt_at);
      if (dueAt !== null && dueAt > nowMs && !(opts.kick && isWaiting(row))) return 'busy';
    }

    const end = async (status: 'skipped' | 'expired' | 'failed', reason: string): Promise<MetaProcessResult> => {
      const won = await transition(row, { status, skip_reason: reason, next_attempt_at: null, locked_until: null }, nowIso);
      return won ? status : 'busy';
    };

    const event = await loadEvent(id);
    const mapped = event ? mapRevenueCatToMeta(event) : null;
    if (!event || !mapped?.send || mapped.conversion.name !== row.event_name) return end('skipped', 'not_a_conversion');
    // The id Meta deduplicates on is the one stored with the row: every attempt repeats it exactly.
    const conversion: MetaConversion = { ...mapped.conversion, eventId: row.event_id ?? mapped.conversion.eventId };

    const facts = await loadFacts(row.user_id, event, conversion, ctx);
    const decision = decideMetaSend({
      ...facts,
      conversion,
      eventAtMs: parseMs(row.event_at) ?? NaN,
      attempts: row.attempts,
      firstAttemptAtMs: parseMs(row.first_attempt_at),
      dedupEvents: ctx.config.dedupEvents,
      nowMs,
      env: ctx.env,
    });

    if (decision.action === 'skip') return end('skipped', decision.reason);
    if (decision.action === 'expire') return end('expired', decision.reason);
    if (decision.action === 'fail') return end('failed', decision.reason);
    if (decision.action === 'wait') {
      const won = await transition(row, { status: 'pending', skip_reason: decision.reason, next_attempt_at: iso(nowMs + META_WAIT_RECHECK_MS), locked_until: null }, nowIso);
      return won ? 'waiting' : 'busy';
    }

    // Claim: only the caller whose update lands may talk to Meta.
    const claim = {
      subscription_event_id: id,
      status: 'sending' as const,
      attempts: row.attempts + 1,
      locked_until: iso(nowMs + META_LEASE_MS),
    };
    const claimed = await transition(
      row,
      { status: claim.status, attempts: claim.attempts, locked_until: claim.locked_until, first_attempt_at: row.first_attempt_at ?? nowIso, skip_reason: null, next_attempt_at: null },
      nowIso
    );
    if (!claimed) return 'busy';

    const outcome = await postToMeta(conversion, decision.input, ctx);
    const doneMs = ctx.now();
    const doneIso = iso(doneMs);

    if (outcome.kind === 'sent') {
      // Meta has it: recorded whatever happened to the row meanwhile (not fenced).
      await transition(claim, { status: 'sent', sent_at: doneIso, http_status: outcome.httpStatus, error: null, skip_reason: null, locked_until: null, next_attempt_at: null }, doneIso, false);
      return 'sent';
    }
    if (outcome.kind === 'permanent') {
      await transition(claim, { status: 'failed', skip_reason: 'rejected', http_status: outcome.httpStatus, error: outcome.error, locked_until: null, next_attempt_at: null }, doneIso);
      console.warn(`[meta-capi] ${conversion.name} rejected: ${outcome.error}`);
      return 'failed';
    }
    if (outcome.kind === 'config') {
      // Meta answered before looking at the event, so nothing was stored: the attempt does not count.
      await transition(
        claim,
        {
          status: 'pending',
          attempts: row.attempts,
          first_attempt_at: row.first_attempt_at ?? null,
          http_status: outcome.httpStatus,
          error: outcome.error,
          locked_until: null,
          next_attempt_at: iso(doneMs + META_CONFIG_ERROR_RECHECK_MS),
        },
        doneIso
      );
      console.error(`[meta-capi] Meta refused the credentials or dataset: ${outcome.error}`);
      return 'config_error';
    }
    const delay = metaRetryDelayMs(claim.attempts);
    if (delay === null) {
      await transition(claim, { status: 'failed', skip_reason: 'max_attempts', http_status: outcome.httpStatus, error: outcome.error, locked_until: null, next_attempt_at: null }, doneIso);
      console.warn(`[meta-capi] ${conversion.name} gave up after ${claim.attempts} attempts: ${outcome.error}`);
      return 'failed';
    }
    await transition(claim, { status: 'pending', http_status: outcome.httpStatus, error: outcome.error, locked_until: null, next_attempt_at: iso(doneMs + delay) }, doneIso);
    return 'retry';
  }

  /** A row that threw is looked at again later (best effort), so it cannot block the rows behind it. */
  private static async postpone(row: MetaSendRow, nowMs: number): Promise<void> {
    const later = iso(nowMs + ERROR_RECHECK_MS);
    try {
      await transition(row, row.status === 'sending' ? { locked_until: later } : { next_attempt_at: later }, iso(nowMs));
    } catch {
      // The database is the problem; the next run starts from the same state.
    }
  }

  private static failed(err: unknown, what: string): 'unavailable' | 'error' {
    if (err instanceof SchemaNotReady) {
      logSchemaNotReady();
      return 'unavailable';
    }
    console.warn(`[meta-capi] ${what} failed:`, (err as any)?.message ?? err);
    return 'error';
  }
}

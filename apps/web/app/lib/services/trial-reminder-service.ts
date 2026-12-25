/**
 * "Your trial ends tomorrow / on Friday" push (docs/ONBOARDING_V2_EXPERIMENT_SPEC.md §3.2,
 * §5.7). Hourly cron: /api/cron/trial-reminders. Any trial length (3-day, 7-day, …): it only
 * uses trial_ends_at, the store's expiry from the RevenueCat webhook.
 *
 * Candidates: trialing + will_renew + not yet reminded + trial_ends_at within
 * the next 50 h. Timing is pure (lib/trials/reminder.ts): 10:00 local, 24–48 h
 * before the trial ends, or right away when that moment has passed. Quiet
 * hours defer to the next run. The push goes through NotificationOrchestrator
 * as `trial_ending_reminder` — cap-exempt and never blocked by a category
 * toggle (transactional), still subject to the push master switch, quiet
 * hours and the dedupe guard.
 *
 * profiles.trial_reminder_sent_at is stamped once the attempt is final
 * (delivered, or nothing that a retry would fix) so each trial gets one
 * reminder; a new trial clears it (SubscriptionService.trialPatchFor).
 *
 * Email fallback (docs/ENGAGEMENT_115_SPEC.md §14.1): when the push cannot be delivered
 * (no active token / every send failed = `no_delivery`, push master switch off =
 * `category_disabled`, or any other suppression except quiet hours / deferral / an
 * already-delivered duplicate) the same reminder goes out by email (Resend, transactional,
 * lib/email/trial-reminder-email.ts). Quiet hours still defer the push; the email is only
 * decided once the push attempt is final. Robot / QA test accounts get no email; internal and
 * review accounts do (the team tests transactional mail on them, as with push). The
 * marketing opt-out does not apply (billing notice); the bounce/complaint suppression list does.
 * `Trial Reminder Sent {channel, trial_days}` goes to Amplitude for real users only.
 *
 * People billed through Stripe (docs/CONVERSION_SPRINT_SPEC.md §5.8), while remote-config key
 * `web_billing_emails` is on (default on): the email is ALWAYS sent, not only when the push fails,
 * because the web is where they pay and where they cancel. It adds the first charge and its date
 * from the checkout ledger (web_checkout_sessions) when the ledger knows them, and the push says
 * "Manage it in Settings, Billing on fitcircle.ai" (the orchestrator's `stripeBilled` wording).
 * Quiet hours and a deferral still wait for a later run. With the key off, and for everyone billed
 * by the App Store or Google Play in either state, the reminder is exactly as described above.
 *
 * Kill switches: TRIAL_REMINDERS_ENABLED=false (everything, default ON);
 * TRIAL_REMINDER_EMAIL_ENABLED=false (every reminder email, default ON);
 * remote config web_billing_emails=off (the Stripe-billed changes only, no deploy).
 */
import { trackServerEventInBackground } from '../analytics/amplitude-server';
import { AnalyticsEvents } from '../analytics/events.generated';
import { CheckoutLedger, chargeFacts } from '../billing/checkout-ledger';
import { formatMinor } from '../config/pricing';
import { sendEmail } from '../email/email-service';
import { trialReminderEmail, type TrialReminderCharge, type TrialStore } from '../email/trial-reminder-email';
import { formatBillingDate } from '../email/trial-started-email';
import { testAccountReason, type AudienceTestReason } from '../notifications/audience';
import { endsPhrase } from '../pro-lifecycle/copy';
import { isValidTimezone } from '../streaks/streak-calculator';
import { createAdminSupabase } from '../supabase-admin';
import { planOf } from '../trials/classify';
import { decideTrialReminder, REMINDER_LAST_CALL_MS, REMINDER_LOOKAHEAD_MS, type TrialReminderSkip } from '../trials/reminder';
import type { TrialPlan } from '../trials/types';

import { webBillingSwitch } from './billing-service';
import { NotificationOrchestrator, isWithinQuietWindow } from './notification-orchestrator';
import { NotificationPreferencesService } from './notification-preferences-service';
import { UserAudienceService } from './user-audience-service';

const DEFAULT_TZ = 'America/New_York';
/** Orchestrator outcomes that end this trial's reminder (a retry wouldn't help). */
const FINAL_REASONS = new Set(['no_delivery', 'category_disabled', 'duplicate', 'unknown_type']);
/** Push outcomes that never trigger the email: wait for a later run, or a push already went out. */
const NO_EMAIL_REASONS = new Set(['quiet_hours', 'deferred', 'duplicate']);
/** Push outcomes a later run resolves; nothing is decided yet, for anyone. */
const WAIT_REASONS = new Set(['quiet_hours', 'deferred']);
/** Test-account kinds that still get the email (the team's own / review accounts; robots don't). */
const EMAILABLE_TEST_KINDS: ReadonlySet<AudienceTestReason> = new Set<AudienceTestReason>(['internal', 'review']);
/** sendEmail errorNames a retry won't fix (anything else, e.g. rate limit / network, is retried next run). */
const PERMANENT_EMAIL_ERRORS = new Set(['suppressed', 'validation_error', 'not_configured', 'compliance_blocked', 'invalid_to_address']);

const switchOn = (raw: string | undefined) => !['0', 'false', 'off', 'no'].includes((raw ?? '').trim().toLowerCase());

export function trialRemindersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return switchOn(env.TRIAL_REMINDERS_ENABLED);
}

export function trialReminderEmailEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return switchOn(env.TRIAL_REMINDER_EMAIL_ENABLED);
}

/** Should a push outcome fall back to email? Pure. */
export function needsEmailFallback(res: { sent: boolean; reason?: string }): boolean {
  return !res.sent && !NO_EMAIL_REASONS.has(res.reason ?? '');
}

/** Whole days between trial start and end, or undefined. */
export function trialDays(startedAt: string | null | undefined, endsAt: string): number | undefined {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  const end = Date.parse(endsAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return undefined;
  return Math.max(1, Math.round((end - start) / 86_400_000));
}

export const trialReminderDedupeKey = (userId: string, trialEndsAt: string) => `trial_reminder:${userId}:${trialEndsAt.slice(0, 16)}`;

export interface TrialReminderRunSummary {
  enabled: boolean;
  candidates: number;
  /** Reminders delivered on any channel. */
  sent: number;
  /** Of `sent`, those with an email: the fallback, and the email Stripe-billed people always get. */
  emailed: number;
  skipped: Record<string, number>;
}

export interface Candidate {
  id: string;
  timezone: string | null;
  trial_ends_at: string;
  trial_started_at?: string | null;
  email?: string | null;
  is_admin?: boolean | null;
  metadata?: Record<string, unknown> | null;
  subscription_platform?: string | null;
  subscription_product_id?: string | null;
}

type EmailOutcome = { sent: true } | { sent: false; reason: string; permanent: boolean };

/** What the checkout ledger adds to the email of a Stripe-billed trial. */
interface LedgerEmailFacts {
  charge: TrialReminderCharge | null;
  plan: TrialPlan | null;
}

/**
 * The first charge of a Stripe-billed trial, from its checkout ledger row. No row, or a row whose
 * first charge is not known (chargeFacts), gives no charge: the email then states no figure.
 * Never throws.
 */
async function ledgerEmailFacts(c: Candidate, tz: string): Promise<LedgerEmailFacts> {
  const row = await CheckoutLedger.trialRowFor(c.id, c.trial_ends_at);
  if (!row) return { charge: null, plan: null };
  const facts = chargeFacts(row);
  const plan: TrialPlan | null = facts.interval === 'year' ? 'annual' : facts.interval === 'month' ? 'monthly' : null;
  const chargeAt = facts.firstChargeAt ? new Date(facts.firstChargeAt) : null;
  const amount = facts.firstAmount !== undefined ? formatMinor(facts.firstAmount, facts.currency) : '';
  if (!amount || !chargeAt || Number.isNaN(chargeAt.getTime())) return { charge: null, plan };
  const renewAmount = facts.renewAmount !== undefined ? formatMinor(facts.renewAmount, facts.currency) || null : null;
  return { charge: { amount, date: formatBillingDate(chargeAt, tz), renewAmount }, plan };
}

/** Minutes past local midnight in `timezone`. */
function localMinutes(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return (get('hour') % 24) * 60 + get('minute');
}

/**
 * Workouts 1.2.0 (docs/WORKOUTS_SPEC.md §10.6): the saved workout plan's name, so the reminder can
 * say what the trial keeps — only while the `workouts_training` gate is live (with an open gate the
 * plan is not at stake). Never throws; null = say nothing about workouts.
 */
async function savedPlanName(userId: string, now: Date, tz: string): Promise<string | null> {
  try {
    const { WorkoutAccessService } = await import('../workouts/services/access-service');
    if (!(await WorkoutAccessService.gateLive())) return null;
    const { localDateOf } = await import('../workouts/engine');
    const plan = await WorkoutAccessService.planSnapshot(userId, localDateOf(now.toISOString(), tz));
    return plan.has_plan ? plan.plan_name : null;
  } catch {
    return null;
  }
}

export class TrialReminderService {
  static async run(opts: { now?: Date; userId?: string } = {}): Promise<TrialReminderRunSummary> {
    const now = opts.now ?? new Date();
    const summary: TrialReminderRunSummary = { enabled: trialRemindersEnabled(), candidates: 0, sent: 0, emailed: 0, skipped: {} };
    if (!summary.enabled) return summary;
    const bump = (k: string) => (summary.skipped[k] = (summary.skipped[k] ?? 0) + 1);

    const supabase = createAdminSupabase();
    let query = supabase
      .from('profiles')
      .select('id, timezone, trial_ends_at, trial_started_at, email, is_admin, metadata, subscription_platform, subscription_product_id')
      .eq('subscription_status', 'trialing')
      .eq('subscription_will_renew', true)
      .is('trial_reminder_sent_at', null)
      .gt('trial_ends_at', new Date(now.getTime() + REMINDER_LAST_CALL_MS).toISOString())
      .lte('trial_ends_at', new Date(now.getTime() + REMINDER_LOOKAHEAD_MS).toISOString());
    if (opts.userId) query = query.eq('id', opts.userId);
    const { data, error } = await query.limit(1000);
    if (error) throw new Error(`trial reminder candidates read failed: ${error.message}`);
    const candidates = (data ?? []) as Candidate[];
    summary.candidates = candidates.length;

    for (const c of candidates) {
      try {
        const outcome = await this.remindOne(c, now);
        if (outcome === 'sent') summary.sent++;
        else if (outcome === 'sent_email' || outcome === 'sent_push_email') {
          summary.sent++;
          summary.emailed++;
        } else bump(outcome);
      } catch (err: any) {
        console.error('[TrialReminderService] failed for', c.id, err?.message ?? err);
        bump('error');
      }
    }
    if (summary.sent || Object.keys(summary.skipped).length) console.log('[TrialReminderService] run', JSON.stringify(summary));
    return summary;
  }

  /**
   * One candidate → 'sent' (push), 'sent_email' (email only), 'sent_push_email' (both: a
   * Stripe-billed person) or the reason it wasn't (yet).
   */
  static async remindOne(c: Candidate, now: Date): Promise<'sent' | 'sent_email' | 'sent_push_email' | TrialReminderSkip | string> {
    const prefs = await NotificationPreferencesService.getPreferences(c.id).catch(() => null);
    const tz = [prefs?.quiet_hours_timezone, c.timezone].find((z) => isValidTimezone(z)) ?? DEFAULT_TZ;
    const inQuietHours =
      !!prefs?.quiet_hours_start && !!prefs?.quiet_hours_end && isWithinQuietWindow(localMinutes(now, tz), prefs.quiet_hours_start, prefs.quiet_hours_end);

    const decision = decideTrialReminder({ now, trialEndsAt: new Date(c.trial_ends_at), timezone: tz, inQuietHours });
    if (!decision.send) return decision.skip;

    const phrase = endsPhrase(new Date(c.trial_ends_at), now, tz); // 'tomorrow' | 'on Friday' in the user's zone
    const planName = await savedPlanName(c.id, now, tz);
    // Billed through Stripe while web_billing_emails is on. The key is read for those people only,
    // so nothing changes (not even a read) for a trial billed by the App Store or Google Play.
    const stripeBilled = c.subscription_platform === 'stripe' && (await webBillingSwitch('web_billing_emails', c.id));
    const res = await NotificationOrchestrator.send(c.id, 'trial_ending_reminder', {
      dedupeKey: trialReminderDedupeKey(c.id, c.trial_ends_at),
      trialEndsAt: c.trial_ends_at,
      endsPhrase: phrase,
      ...(planName ? { planName } : {}),
      ...(stripeBilled ? { stripeBilled: true } : {}),
    });
    // The orchestrator loaded the audience (incl. mock attribution) for this user.
    const testReason = UserAudienceService.cachedTestReason(c.id) ?? testAccountReason({ email: c.email, isAdmin: c.is_admin, metadata: c.metadata });

    if (stripeBilled) return this.finishStripeBilled(c, now, tz, phrase, res, testReason);

    if (res.sent) {
      await this.stamp(c.id, now);
      this.track(c, 'push', testReason);
      return 'sent';
    }

    let email: EmailOutcome | null = null;
    if (needsEmailFallback(res)) {
      email = await this.sendEmailFallback(c, now, tz, phrase, testReason);
      if (email.sent) {
        await this.stamp(c.id, now);
        this.track(c, 'email', testReason);
        return 'sent_email';
      }
    }
    // Neither channel delivered. A final push outcome still ends this trial's reminder,
    // unless the email failed transiently (then the next hourly run tries again).
    if (FINAL_REASONS.has(res.reason ?? '') && (email === null || email.permanent)) await this.stamp(c.id, now);
    const reason = res.reason ?? 'not_sent';
    return email ? `${reason}+email_${email.reason}` : reason;
  }

  /**
   * A Stripe-billed person (web_billing_emails on): the email goes out whatever the push did, once
   * the push attempt is final. Quiet hours and a deferral wait for a later run, as they do for
   * everyone. The reminder is stamped when the email went out, or when it never can (and the push
   * is final); an email that failed for a passing reason is tried again by the next hourly run,
   * where the push is a `duplicate` and is not sent twice.
   */
  private static async finishStripeBilled(
    c: Candidate,
    now: Date,
    tz: string,
    phrase: string,
    res: { sent: boolean; reason?: string },
    testReason: AudienceTestReason | null
  ): Promise<'sent' | 'sent_email' | 'sent_push_email' | string> {
    if (!res.sent && WAIT_REASONS.has(res.reason ?? '')) return res.reason ?? 'not_sent';

    const email = await this.sendEmailFallback(c, now, tz, phrase, testReason, await ledgerEmailFacts(c, tz));
    const pushFinal = res.sent || FINAL_REASONS.has(res.reason ?? '');
    if (email.sent || (email.permanent && pushFinal)) await this.stamp(c.id, now);
    // One event per reminder. A `duplicate` push means an earlier run delivered the push and
    // counted it then; this run only completes the email.
    if (res.sent || (email.sent && res.reason !== 'duplicate')) this.track(c, res.sent ? 'push' : 'email', testReason);

    if (res.sent) return email.sent ? 'sent_push_email' : 'sent';
    if (email.sent) return 'sent_email';
    return `${res.reason ?? 'not_sent'}+email_${email.reason}`;
  }

  private static async sendEmailFallback(
    c: Candidate,
    now: Date,
    tz: string,
    phrase: string,
    testReason: AudienceTestReason | null,
    ledger: LedgerEmailFacts | null = null
  ): Promise<EmailOutcome> {
    if (!trialReminderEmailEnabled()) return { sent: false, reason: 'disabled', permanent: true };
    if (testReason && !EMAILABLE_TEST_KINDS.has(testReason)) return { sent: false, reason: 'test_account', permanent: true };
    const to = typeof c.email === 'string' ? c.email.trim() : '';
    if (!to || !to.includes('@')) return { sent: false, reason: 'no_address', permanent: true };

    const rendered = trialReminderEmail({
      trialEndsAt: new Date(c.trial_ends_at),
      timezone: tz,
      endsPhrase: phrase,
      store: toTrialStore(c.subscription_platform),
      plan: ledger?.plan ?? planOf(c.subscription_product_id),
      // The server has no reliable post-trial price (the trial event carries price 0 and store
      // prices vary by territory), so the email never quotes one.
      price: null,
      // Stripe-billed trials: the first charge the checkout ledger holds, when it holds one.
      ...(ledger?.charge ? { charge: ledger.charge } : {}),
    });
    const result = await sendEmail({
      to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      category: 'trial_reminder',
      idempotencyKey: trialReminderDedupeKey(c.id, c.trial_ends_at),
      tags: { template: 'trial_reminder_1' },
    });
    if (result.success) return { sent: true };
    const name = result.errorName ?? 'error';
    console.warn('[TrialReminderService] email fallback not sent:', c.id, name);
    return { sent: false, reason: name, permanent: PERMANENT_EMAIL_ERRORS.has(name) };
  }

  private static async stamp(userId: string, now: Date): Promise<void> {
    const { error } = await createAdminSupabase()
      .from('profiles')
      .update({ trial_reminder_sent_at: now.toISOString() })
      .eq('id', userId)
      .is('trial_reminder_sent_at', null);
    if (error) console.error('[TrialReminderService] stamp failed:', userId, error.message);
  }

  /** `Trial Reminder Sent` (server event). Real users only, like Push Sent. Never throws. */
  private static track(c: Candidate, channel: 'push' | 'email', testReason: AudienceTestReason | null): void {
    if (testReason) return;
    try {
      const e = AnalyticsEvents.trialReminderSent({ channel, trial_days: trialDays(c.trial_started_at, c.trial_ends_at) });
      trackServerEventInBackground(
        { event_type: e.name, user_id: c.id, event_properties: { ...e.properties } as Record<string, string | number | boolean>, insert_id: `trial-reminder:${c.id}:${c.trial_ends_at.slice(0, 16)}` },
        'trial-reminder-sent'
      );
    } catch (err: any) {
      console.warn('[TrialReminderService] track failed:', err?.message ?? err);
    }
  }
}

function toTrialStore(platform: string | null | undefined): TrialStore {
  return platform === 'app_store' || platform === 'play_store' || platform === 'stripe' ? platform : null;
}

/**
 * "Your free trial has started" (trial_started@1; docs/CONVERSION_SPRINT_SPEC.md §5.8). Sent once,
 * by the Stripe webhook delivery that completes the checkout ledger row of a session with a free
 * trial. Transactional (a billing notice), so no marketing unsubscribe; the suppression list still
 * applies in sendEmail.
 *
 * Content rules: the trial end, the first charge date and amount, what it renews at, where to
 * cancel, how to get the app. Every amount is an argument that the caller read from the checkout
 * ledger (web_checkout_sessions), in the currency's minor unit; nothing here holds a price. When
 * the first charge is not known, the amount line is dropped and no figure is shown at all.
 * Pure: no I/O.
 */
import { formatMinor } from '../config/pricing';

import { EMAIL_FONT, EMAIL_TOKENS as T, P, cardRow, dividerRow, emailButton, emailButtonSecondary, emailShell, esc } from './brand-shell';

export const TRIAL_STARTED_EMAIL_TEMPLATE = 'trial_started@1';

/** Settings, Billing on the web: where a Stripe-billed plan is managed and cancelled. */
export const BILLING_SETTINGS_URL = 'https://www.fitcircle.ai/settings/billing';

function usableZone(timezone: string | null | undefined): string | null {
  if (typeof timezone !== 'string' || !timezone.trim()) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone.trim() });
    return timezone.trim();
  } catch {
    return null;
  }
}

/** "January 7, 2027" in `timezone`. Without a usable zone: the UTC date, labelled "(UTC)". */
export function formatBillingDate(at: Date, timezone: string | null | undefined): string {
  const zone = usableZone(timezone);
  const date = at.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: zone ?? 'UTC' });
  return zone ? date : `${date} (UTC)`;
}

/** "January 7, 2027 at 3:02 PM EST" in `timezone` (UTC without a usable zone; the zone is always named). */
export function formatBillingMoment(at: Date, timezone: string | null | undefined): string {
  const zone = usableZone(timezone) ?? 'UTC';
  const date = at.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: zone });
  const time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: zone });
  return `${date} at ${time}`;
}

const validDate = (d: Date | null | undefined): d is Date => d instanceof Date && !Number.isNaN(d.getTime());

/** A ledger amount as text, or null when there is none to show. */
export function billingAmount(amount: number | null | undefined, currency: string): string | null {
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) return null;
  return formatMinor(amount, currency) || null;
}

export interface TrialStartedEmailInput {
  /** When the free trial ends (ledger). */
  trialEndsAt: Date;
  /** IANA zone the dates are written in. Missing or unknown: UTC, and the text says so. */
  timezone?: string | null;
  /** How often the plan renews. */
  interval: 'month' | 'year';
  /** ISO 4217 code of the amounts. */
  currency: string;
  /** The first charge (ledger, minor units) and its date. Either missing: no amount line. */
  firstAmount?: number | null;
  firstChargeAt?: Date | null;
  /** What each renewal costs (ledger, minor units), when known. */
  renewAmount?: number | null;
  /** Absolute link that opens the right app store on a phone. */
  getAppUrl: string;
  billingUrl?: string;
  /** Omitted: the default compliance address; null: none. */
  postalAddress?: string | null;
}

export interface RenderedBillingEmail {
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

/** The shared closing block of the billing emails: how to get the app. */
export function getAppBlock(getAppUrl: string): { html: string; text: string[] } {
  const line = 'FitCircle is on iPhone and Android. Open this email on your phone, tap the button, and sign in with the account you created on fitcircle.ai.';
  return {
    html: [
      cardRow(
        `<p style="margin:0 0 6px 0;font-size:16px;line-height:22px;font-weight:700;color:${T.textPrimary};">Get the app</p>
${P(esc(line), T.textSecondary, 15)}`,
        '20px 28px 0 28px'
      ),
      cardRow(emailButton(getAppUrl, 'Get the app'), '4px 28px 20px 28px'),
    ].join('\n'),
    text: ['Get the app', line.replace('tap the button', 'open the link'), `Get the app: ${getAppUrl}`],
  };
}

export function trialStartedEmail(i: TrialStartedEmailInput): RenderedBillingEmail {
  const billingUrl = i.billingUrl ?? BILLING_SETTINGS_URL;
  const period = i.interval === 'year' ? 'year' : 'month';
  const endMoment = formatBillingMoment(i.trialEndsAt, i.timezone);
  const endDate = formatBillingDate(i.trialEndsAt, i.timezone);
  const first = validDate(i.firstChargeAt) ? billingAmount(i.firstAmount, i.currency) : null;
  const renew = billingAmount(i.renewAmount, i.currency);

  const subject = 'Your FitCircle Pro free trial has started';
  const preheader = `Your free trial ends on ${endDate}. Cancel anytime in Settings, Billing.`;
  const trialLine = `Your FitCircle Pro free trial has started. It ends on ${endMoment}.`;
  // The amount line exists only with a ledger amount and its date.
  const chargeLine = first && validDate(i.firstChargeAt) ? `On ${formatBillingDate(i.firstChargeAt, i.timezone)} your card will be charged ${first} unless you cancel before then.` : null;
  const renewLine = chargeLine
    ? renew
      ? `After that, your plan renews at ${renew} every ${period} until you cancel.`
      : `After that, your plan renews every ${period} until you cancel.`
    : `When the trial ends, your plan starts and then renews every ${period} until you cancel. Your first charge date and amount are in Settings, Billing.`;
  const cancelLine = 'Cancel anytime in Settings, Billing on fitcircle.ai.';
  const app = getAppBlock(i.getAppUrl);

  const body = [
    cardRow(
      `<p style="margin:0 0 8px 0;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;color:${T.textSecondary};">FREE TRIAL</p>
<h1 class="h1" style="margin:0 0 8px 0;font-size:26px;line-height:32px;font-weight:800;letter-spacing:-0.5px;color:${T.textPrimary};">Your free trial has started</h1>
${P(esc(trialLine), T.textSecondary, 16)}
${chargeLine ? P(esc(chargeLine), T.textSecondary, 16) : ''}
${P(esc(renewLine), T.textSecondary, 16)}
${P(esc(cancelLine), T.textSecondary, 16)}`,
      '28px 28px 4px 28px'
    ),
    cardRow(`<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td>${emailButtonSecondary(billingUrl, 'Manage billing')}</td></tr></table>`, '4px 28px 20px 28px'),
    dividerRow(),
    app.html,
    `${dividerRow()}<tr><td class="px" style="padding:20px 28px 24px 28px;font-family:${EMAIL_FONT};">${P('Questions? Just reply to this email.', T.textTertiary, 14).replace('margin:0 0 14px 0', 'margin:0')}</td></tr>`,
  ].join('\n');

  const reason = 'You’re getting this because you started a FitCircle Pro free trial on fitcircle.ai.';
  const html = emailShell({ title: subject, preheader, body, footer: { reason, postalAddress: i.postalAddress } });

  const text = [
    'Your free trial has started',
    '',
    trialLine,
    ...(chargeLine ? [chargeLine] : []),
    renewLine,
    `Cancel anytime at ${billingUrl}`,
    '',
    ...app.text,
    '',
    'Questions? Just reply to this email.',
    '',
    '--',
    reason,
    'FitCircle by Inov8r Labs',
    ...(i.postalAddress ? [i.postalAddress] : []),
  ].join('\n');

  return { subject, preheader, html, text };
}

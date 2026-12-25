/**
 * "FitCircle Pro is active" (plan_active@1; docs/CONVERSION_SPRINT_SPEC.md §5.8). Sent once, by the
 * Stripe webhook delivery that completes the checkout ledger row of a session without a free trial
 * (a plan charged at checkout, or the single lifetime payment). Transactional (a billing notice),
 * so no marketing unsubscribe; the suppression list still applies in sendEmail.
 *
 * Content rules: the amount charged, the renewal date and amount, where to manage or cancel, how to
 * get the app. Every amount is an argument that the caller read from the checkout ledger
 * (web_checkout_sessions), in the currency's minor unit; nothing here holds a price. A line whose
 * amount is not known is dropped or written without a figure. Pure: no I/O.
 */
import { EMAIL_FONT, EMAIL_TOKENS as T, P, cardRow, dividerRow, emailButtonSecondary, emailShell, esc } from './brand-shell';
import { BILLING_SETTINGS_URL, billingAmount, formatBillingDate, getAppBlock, type RenderedBillingEmail } from './trial-started-email';

export const PLAN_ACTIVE_EMAIL_TEMPLATE = 'plan_active@1';

export interface PlanActiveEmailInput {
  /** How often the plan renews; null for the single lifetime payment. */
  interval: 'month' | 'year' | null;
  /** ISO 4217 code of the amounts. */
  currency: string;
  /** IANA zone the dates are written in. Missing or unknown: UTC, and the text says so. */
  timezone?: string | null;
  /** The amount charged at checkout (ledger, minor units) and when. Either missing: no amount line. */
  chargedAmount?: number | null;
  chargedAt?: Date | null;
  /** What each renewal costs (ledger, minor units), when known. */
  renewAmount?: number | null;
  /** When the plan next renews (Stripe's date for the next invoice), when known. */
  renewsAt?: Date | null;
  /** Absolute link that opens the right app store on a phone. */
  getAppUrl: string;
  billingUrl?: string;
  /** Omitted: the default compliance address; null: none. */
  postalAddress?: string | null;
}

const validDate = (d: Date | null | undefined): d is Date => d instanceof Date && !Number.isNaN(d.getTime());

export function planActiveEmail(i: PlanActiveEmailInput): RenderedBillingEmail {
  const billingUrl = i.billingUrl ?? BILLING_SETTINGS_URL;
  const charged = validDate(i.chargedAt) ? billingAmount(i.chargedAmount, i.currency) : null;
  const renew = billingAmount(i.renewAmount, i.currency);
  const renewsOn = validDate(i.renewsAt) ? formatBillingDate(i.renewsAt, i.timezone) : null;

  const subject = 'FitCircle Pro is active';
  const preheader = 'Your plan is active. Manage it anytime in Settings, Billing.';
  const activeLine = 'Your FitCircle Pro plan is active.';
  // The amount line exists only with a ledger amount and its date.
  const chargedLine = charged && validDate(i.chargedAt) ? `You were charged ${charged} on ${formatBillingDate(i.chargedAt, i.timezone)}.` : null;

  let renewLine: string;
  let manageLine: string;
  if (i.interval === null) {
    renewLine = 'This is a single payment and it does not renew.';
    manageLine = 'Your billing details are in Settings, Billing on fitcircle.ai.';
  } else {
    const period = i.interval === 'year' ? 'year' : 'month';
    if (renew && renewsOn) renewLine = `Your plan renews at ${renew} on ${renewsOn}, and every ${period} after that, until you cancel.`;
    else if (renew) renewLine = `Your plan renews at ${renew} every ${period} until you cancel.`;
    else if (renewsOn) renewLine = `Your plan renews on ${renewsOn}, and every ${period} after that, until you cancel. The renewal amount is in Settings, Billing.`;
    else renewLine = `Your plan renews every ${period} until you cancel. The renewal date and amount are in Settings, Billing.`;
    manageLine = 'Manage or cancel anytime in Settings, Billing on fitcircle.ai.';
  }
  const app = getAppBlock(i.getAppUrl);

  const body = [
    cardRow(
      `<p style="margin:0 0 8px 0;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;color:${T.textSecondary};">FITCIRCLE PRO</p>
<h1 class="h1" style="margin:0 0 8px 0;font-size:26px;line-height:32px;font-weight:800;letter-spacing:-0.5px;color:${T.textPrimary};">FitCircle Pro is active</h1>
${P(esc(activeLine), T.textSecondary, 16)}
${chargedLine ? P(esc(chargedLine), T.textSecondary, 16) : ''}
${P(esc(renewLine), T.textSecondary, 16)}
${P(esc(manageLine), T.textSecondary, 16)}`,
      '28px 28px 4px 28px'
    ),
    cardRow(`<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td>${emailButtonSecondary(billingUrl, 'Manage billing')}</td></tr></table>`, '4px 28px 20px 28px'),
    dividerRow(),
    app.html,
    `${dividerRow()}<tr><td class="px" style="padding:20px 28px 24px 28px;font-family:${EMAIL_FONT};">${P('Questions? Just reply to this email.', T.textTertiary, 14).replace('margin:0 0 14px 0', 'margin:0')}</td></tr>`,
  ].join('\n');

  const reason = 'You’re getting this because you bought FitCircle Pro on fitcircle.ai.';
  const html = emailShell({ title: subject, preheader, body, footer: { reason, postalAddress: i.postalAddress } });

  const text = [
    'FitCircle Pro is active',
    '',
    activeLine,
    ...(chargedLine ? [chargedLine] : []),
    renewLine,
    `${i.interval === null ? 'Billing details' : 'Manage or cancel anytime'} at ${billingUrl}`,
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

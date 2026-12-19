/**
 * "Email me the link": a signed-in web user on a computer asks for the app download link so they
 * can open it on their phone (/welcome/app, POST /api/app-links/email). Transactional: sent once per
 * request, to the account's own address, nothing else in it.
 */
import type { GetAppParams } from '../app-links';

import { EMAIL_FONT, EMAIL_TOKENS as T, P, cardRow, dividerRow, emailButton, emailButtonSecondary, emailShell, esc } from './brand-shell';

export const APP_LINK_TEMPLATE = 'app_link@1';

/** Store links in this email: attributed to the email (utm), never to an ad campaign. */
export const APP_LINK_PARAMS: GetAppParams = {
  placement: 'email_link',
  utm: { utm_source: 'fitcircle', utm_medium: 'email', utm_campaign: 'app_link' },
};

export interface AppLinkEmailInput {
  /** App Store listing (iPhone). */
  appStoreUrl: string;
  /** Google Play listing (Android). */
  playStoreUrl: string;
  /** The account's email address, shown so they know which one to sign in with. */
  email: string;
  /** Omitted → the default compliance address; null → none. */
  postalAddress?: string | null;
}

export interface RenderedAppLinkEmail {
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

export function appLinkEmail(i: AppLinkEmailInput): RenderedAppLinkEmail {
  const subject = 'Your FitCircle app link';
  const preheader = 'Open this on your phone and tap the button for your phone. Sign in with the same email.';
  const signIn = `Then sign in with ${i.email}: your account is ready, so everything you set up on the web is there.`;

  const body = [
    cardRow(
      `<p style="margin:0 0 8px 0;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;color:${T.textSecondary};">GET THE APP</p>
<h1 class="h1" style="margin:0 0 8px 0;font-size:26px;line-height:32px;font-weight:800;letter-spacing:-0.5px;color:${T.textPrimary};">FitCircle is better in your pocket</h1>
${P('Open this email on your phone and tap the button for your phone. FitCircle is free on iPhone and Android.', T.textSecondary, 16)}
${P(esc(signIn), T.textSecondary, 16)}`,
      '28px 28px 4px 28px'
    ),
    cardRow(emailButton(i.appStoreUrl, 'Get it on the App Store'), '8px 28px 12px 28px'),
    cardRow(`<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td>${emailButtonSecondary(i.playStoreUrl, 'Get it on Google Play')}</td></tr></table>`, '4px 28px 20px 28px'),
    `${dividerRow()}<tr><td class="px" style="padding:20px 28px 24px 28px;font-family:${EMAIL_FONT};">${P('Didn’t ask for this? You can ignore it; nothing changes on your account.', T.textTertiary, 14).replace('margin:0 0 14px 0', 'margin:0')}</td></tr>`,
  ].join('\n');

  const reason = 'You’re getting this because you asked for the FitCircle app link on fitcircle.ai.';
  const html = emailShell({ title: subject, preheader, body, footer: { reason, postalAddress: i.postalAddress } });

  const text = [
    'FitCircle is better in your pocket',
    '',
    'Open this email on your phone and tap the link for your phone. FitCircle is free on iPhone and Android.',
    signIn,
    '',
    `iPhone (App Store): ${i.appStoreUrl}`,
    `Android (Google Play): ${i.playStoreUrl}`,
    '',
    'Didn’t ask for this? You can ignore it; nothing changes on your account.',
    '',
    '--',
    reason,
    'FitCircle by Inov8r Labs',
    ...(i.postalAddress ? [i.postalAddress] : []),
  ].join('\n');

  return { subject, preheader, html, text };
}

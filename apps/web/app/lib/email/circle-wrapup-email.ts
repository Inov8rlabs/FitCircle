/**
 * "Circle complete" email (docs/CIRCLE_WRAPUP_SPEC.md §2): sent to every member once a
 * circle's last day has ended for everyone. Dark FitCircle shell (brand-shell.ts):
 * hero, a 2-1-3 podium, group stats, the recipient's own finish, the full standings
 * and an invitation to start the next circle.
 *
 * Email-client safe: table layout, inline styles, no images required (initials in
 * medal-coloured circles), no emoji as icons. Pure: no I/O.
 */
import { EMAIL_FONT, EMAIL_TOKENS as T, P, cardRow, dividerRow, emailButton, emailShell, esc, gmailText, solidBg } from './brand-shell';

export const CIRCLE_WRAPUP_EMAIL_TEMPLATE = 'circle_wrapup@1';

export interface WrapupEmailStanding {
  rank: number;
  user_id: string;
  display_name: string;
  value_label: string;
  days_goal_met: number | null;
}

export interface CircleWrapupEmailInput {
  recipientUserId: string;
  recipientFirstName: string;
  circleName: string;
  /** "Nov 2 – Nov 30" */
  dateRange: string;
  totalDays: number;
  memberCount: number;
  /** e.g. "8,000 steps a day"; null when members had their own goals. */
  dailyGoalLabel: string | null;
  /** "1.9M steps" */
  combinedLabel: string;
  /** Sum of goal days hit by everyone; null when not a goal-day circle. */
  combinedGoalDays: number | null;
  metricLabel: string;
  standings: WrapupEmailStanding[];
  ctaUrl: string;
  unsubscribeUrl?: string | null;
  postalAddress?: string | null;
}

export interface RenderedWrapupEmail {
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

const MEDAL = { 1: T.gold, 2: '#C7CEDB', 3: T.orange } as Record<number, string>;
const MEDAL_TEXT = { 1: '#1A1204', 2: '#0F1426', 3: '#1F0E02' } as Record<number, string>;
const PLACE = ['', '1st', '2nd', '3rd'];

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const s = parts.length >= 2 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? '?').slice(0, 2);
  return s.toUpperCase();
}

export function ordinal(n: number): string {
  const v = n % 100;
  const suf = v >= 11 && v <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${suf}`;
}

/** Encouragement for the recipient's finish (rank of N, goal days of total days). */
export function finishMessage(rank: number, of: number, goalDays: number | null, totalDays: number): { headline: string; message: string } {
  const headline = rank === 1 ? `You won the circle` : `You finished ${ordinal(rank)} of ${of}`;
  const share = goalDays !== null && totalDays > 0 ? goalDays / totalDays : null;
  let message: string;
  if (rank === 1) message = 'First place. You set the pace for everyone, and they felt it.';
  else if (rank <= 3) message = 'A podium finish. You were in the race to the very last day.';
  else if (share !== null && share >= 0.5) message = `${goalDays} days at your goal. That's not a streak anymore, it's a habit.`;
  else if (goalDays !== null && goalDays > 0) message = `${goalDays} ${goalDays === 1 ? 'day' : 'days'} at your goal, and every step counted toward the group. Next circle, aim for one more.`;
  else message = 'Showing up is the hardest part, and you did it. The next circle is a fresh start.';
  return { headline, message };
}

function medalBadge(rank: number, name: string, size: number): string {
  const bg = MEDAL[rank] ?? T.surface2;
  const fg = MEDAL_TEXT[rank] ?? T.textPrimary;
  const font = Math.round(size * 0.36);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td width="${size}" height="${size}" align="center" valign="middle" bgcolor="${bg}" style="width:${size}px;height:${size}px;border-radius:${size / 2}px;${solidBg(bg)}font-family:${EMAIL_FONT};font-size:${font}px;line-height:${size}px;font-weight:800;color:${fg};text-align:center;">${gmailText(esc(initials(name)))}</td></tr></table>`;
}

function podiumColumn(s: WrapupEmailStanding | undefined, place: 1 | 2 | 3): string {
  if (!s) return `<td class="col" width="33%" valign="bottom" style="width:33%;"></td>`;
  const tall = { 1: 150, 2: 116, 3: 96 }[place];
  const size = place === 1 ? 64 : 52;
  const color = MEDAL[s.rank] ?? T.violet;
  return `<td class="col colpad" width="33%" valign="bottom" style="width:33%;padding:0 4px;">
${medalBadge(s.rank, s.display_name, size)}
<p style="margin:10px 0 2px 0;font-size:15px;line-height:20px;font-weight:700;color:${T.textPrimary};text-align:center;">${esc(s.display_name)}</p>
<p style="margin:0 0 10px 0;font-size:13px;line-height:18px;color:${T.textSecondary};text-align:center;">${esc(s.value_label)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="${tall}" valign="top" align="center" bgcolor="${T.surface2}" style="height:${tall}px;border-radius:14px 14px 0 0;${solidBg(T.surface2)}border-top:3px solid ${color};padding-top:14px;font-family:${EMAIL_FONT};font-size:${place === 1 ? 30 : 24}px;line-height:32px;font-weight:800;color:${color};text-align:center;">${gmailText(PLACE[s.rank] ?? ordinal(s.rank))}</td></tr></table>
</td>`;
}

function statTile(value: string, label: string): string {
  return `<td class="col colpad" width="50%" valign="top" style="width:50%;padding:0 6px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="tile fc-s2" bgcolor="${T.surface2}" style="padding:16px 16px;border-radius:16px;${solidBg(T.surface2)}font-family:${EMAIL_FONT};">
<p class="tilev" style="margin:0 0 4px 0;font-size:24px;line-height:30px;font-weight:800;color:${T.textPrimary};">${esc(value)}</p>
<p style="margin:0;font-size:13px;line-height:18px;color:${T.textSecondary};">${esc(label)}</p>
</td></tr></table></td>`;
}

export function circleWrapupEmail(i: CircleWrapupEmailInput): RenderedWrapupEmail {
  const ranked = [...i.standings].sort((a, b) => a.rank - b.rank);
  const winners = ranked.filter((s) => s.rank === 1);
  const winnerNames = winners.map((w) => w.display_name);
  const winnerText = winnerNames.length > 1 ? `${winnerNames.slice(0, -1).join(', ')} and ${winnerNames.at(-1)}` : winnerNames[0] ?? '';
  const me = ranked.find((s) => s.user_id.toLowerCase() === i.recipientUserId.toLowerCase()) ?? null;
  const finish = me ? finishMessage(me.rank, i.memberCount, me.days_goal_met, i.totalDays) : null;

  const subject = `${i.circleName} is complete. See the final standings`;
  const preheader = winnerText
    ? `${winnerText} took 1st. ${finish ? `${finish.headline}.` : ''} ${i.combinedLabel} together.`.replace(/\s+/g, ' ').trim()
    : `${i.combinedLabel} together over ${i.totalDays} days.`;

  const podium = [2, 1, 3].map((p) => podiumColumn(ranked[p - 1] && ranked[p - 1].rank <= 3 ? ranked[p - 1] : undefined, p as 1 | 2 | 3)).join('');

  const standingsRows = ranked
    .map((s) => {
      const isMe = me && s.user_id === me.user_id;
      const bg = isMe ? '#251C4A' : T.surface1;
      const rankColor = MEDAL[s.rank] ?? T.textTertiary;
      const goal = s.days_goal_met !== null ? `${s.days_goal_met}/${i.totalDays} days` : '';
      return `<tr><td bgcolor="${bg}" style="${solidBg(bg)}border-radius:12px;padding:0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="40" style="width:40px;padding:12px 0 12px 14px;font-family:${EMAIL_FONT};font-size:15px;line-height:20px;font-weight:800;color:${rankColor};">${gmailText(String(s.rank))}</td>
<td style="padding:12px 8px;font-family:${EMAIL_FONT};font-size:15px;line-height:20px;font-weight:${isMe ? 800 : 600};color:${T.textPrimary};">${gmailText(esc(s.display_name) + (isMe ? ` <span style="font-weight:600;color:${T.violet};">(you)</span>` : ''))}${goal ? `<br><span style="font-size:12px;line-height:16px;font-weight:500;color:${T.textTertiary};">${gmailText(esc(goal) + ' at goal')}</span>` : ''}</td>
<td align="right" style="padding:12px 14px 12px 8px;font-family:${EMAIL_FONT};font-size:14px;line-height:20px;font-weight:700;color:${T.textSecondary};text-align:right;white-space:nowrap;">${gmailText(esc(s.value_label))}</td>
</tr></table></td></tr><tr><td height="6" style="height:6px;line-height:6px;font-size:6px;">&nbsp;</td></tr>`;
    })
    .join('');

  const firstName = i.recipientFirstName.trim() || 'there';
  const goalLine = i.dailyGoalLabel ? ` Daily goal: ${i.dailyGoalLabel}.` : '';

  const meCard = me && finish
    ? cardRow(
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="fc-s2" bgcolor="${T.surface2}" style="padding:20px 20px;border-radius:18px;${solidBg(T.surface2)}border:1px solid ${T.violetBorder};font-family:${EMAIL_FONT};">
<p style="margin:0 0 6px 0;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;color:${T.violet};">YOUR FINISH</p>
<p style="margin:0 0 6px 0;font-size:22px;line-height:28px;font-weight:800;color:${T.textPrimary};">${esc(finish.headline)}</p>
<p style="margin:0 0 10px 0;font-size:15px;line-height:22px;font-weight:600;color:${T.textPrimary};">${esc(me.value_label)}${me.days_goal_met !== null ? ` &middot; ${me.days_goal_met} of ${i.totalDays} days at goal` : ''}</p>
<p style="margin:0;font-size:15px;line-height:22px;color:${T.textSecondary};">${esc(finish.message)}</p>
</td></tr></table>`,
        '20px 28px 0 28px'
      )
    : '';

  const body = [
    cardRow(
      `<p style="margin:0 0 8px 0;font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.4px;color:${T.gold};">CIRCLE COMPLETE</p>
<h1 class="h1" style="margin:0 0 10px 0;font-size:28px;line-height:34px;font-weight:800;letter-spacing:-0.5px;color:${T.textPrimary};">${esc(i.circleName)} is a wrap</h1>
${P(esc(`Hi ${firstName}, ${i.totalDays} days, ${i.memberCount} people, one circle.${goalLine} Here's how it finished.`), T.textSecondary, 16)}
<p style="margin:0;font-size:13px;line-height:18px;font-weight:600;color:${T.textTertiary};">${esc(i.dateRange)}</p>`,
      '28px 28px 8px 28px'
    ),
    cardRow(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${podium}</tr></table>`,
      '20px 22px 0 22px'
    ),
    dividerRow(),
    cardRow(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${statTile(i.combinedLabel, 'moved together')}${statTile(
        i.combinedGoalDays !== null ? `${i.combinedGoalDays}` : `${i.totalDays}`,
        i.combinedGoalDays !== null ? 'goal days hit as a group' : 'days of showing up'
      )}</tr></table>`,
      '20px 22px 0 22px'
    ),
    meCard,
    cardRow(
      `<p style="margin:0 0 12px 0;font-size:16px;line-height:22px;font-weight:700;color:${T.textPrimary};">Final standings &middot; ${esc(i.metricLabel)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${standingsRows}</table>`,
      '24px 28px 0 28px'
    ),
    cardRow(
      `${P(esc(winnerText ? `Congratulations to ${winnerText} on taking first place, and to everyone who kept moving through the month. The habit you built doesn't end with the circle.` : `Congratulations to everyone who kept moving through the month. The habit you built doesn't end with the circle.`), T.textSecondary, 16)}
${P('Keep the momentum going: start a new circle and bring the same crew back.', T.textSecondary, 16)}
${emailButton(i.ctaUrl, 'Start your next circle')}`,
      '16px 28px 28px 28px'
    ),
  ].join('\n');

  const reason = `You're getting this because you were a member of the FitCircle circle "${i.circleName}".`;
  const html = emailShell({
    title: subject,
    preheader,
    body,
    footer: {
      reason,
      links: i.unsubscribeUrl ? [{ label: 'Unsubscribe', url: i.unsubscribeUrl }] : undefined,
      postalAddress: i.postalAddress,
    },
  });

  const text = [
    `${i.circleName} is a wrap`,
    i.dateRange,
    '',
    `Hi ${firstName}, ${i.totalDays} days, ${i.memberCount} people, one circle.${goalLine}`,
    '',
    winnerText ? `1st place: ${winnerText}` : '',
    `Together: ${i.combinedLabel}${i.combinedGoalDays !== null ? `, ${i.combinedGoalDays} goal days` : ''}`,
    ...(me && finish ? ['', finish.headline, `${me.value_label}${me.days_goal_met !== null ? `, ${me.days_goal_met} of ${i.totalDays} days at goal` : ''}`, finish.message] : []),
    '',
    `Final standings (${i.metricLabel})`,
    ...ranked.map((s) => `${s.rank}. ${s.display_name}: ${s.value_label}${s.days_goal_met !== null ? ` (${s.days_goal_met}/${i.totalDays} days at goal)` : ''}`),
    '',
    'Keep the momentum going: start your next circle.',
    i.ctaUrl,
    '',
    '--',
    reason,
    ...(i.unsubscribeUrl ? [`Unsubscribe: ${i.unsubscribeUrl}`] : []),
    'FitCircle by Inov8r Labs',
    ...(i.postalAddress ? [i.postalAddress] : []),
  ]
    .filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''))
    .join('\n');

  return { subject, preheader, html, text };
}

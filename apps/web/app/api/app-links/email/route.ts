import { type NextRequest, NextResponse } from 'next/server';

import { reportRouteError } from '@/lib/api/route-errors';
import { appStoreUrl, playStoreUrl } from '@/lib/app-links';
import { appLinkEmail, APP_LINK_PARAMS, APP_LINK_TEMPLATE } from '@/lib/email/app-link-email';
import { sendEmail } from '@/lib/email/email-service';
import { verifyMobileAuth } from '@/lib/middleware/mobile-auth';
import { applyRateLimit, createRateLimiter, getIdentifier } from '@/lib/middleware/rate-limit';
import { createAdminSupabase } from '@/lib/supabase-admin';

export const dynamic = 'force-dynamic';

/** A few per hour per account: enough for "didn't arrive, send again", never a mail cannon. */
const limiter = createRateLimiter({ name: 'app-link-email', interval: 60 * 60_000, uniqueTokenPerInterval: 5000, maxRequests: 3 });
/** Repeat taps inside this window are one email (Resend idempotency key). */
const DEDUPE_WINDOW_MS = 10 * 60_000;
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * POST /api/app-links/email: email the signed-in account its own app download links
 * ("Email me the link" on /welcome/app, for people on a computer). The recipient is always the
 * account's own address, read server-side; the request body is ignored. Signed-out → 401.
 */
export async function POST(request: NextRequest) {
  try {
    const user = await verifyMobileAuth(request);
    if (!user?.id) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401, headers: NO_STORE });

    const limited = await applyRateLimit(request, limiter, getIdentifier(request, user.id));
    if (limited) return limited;

    const { data, error } = await createAdminSupabase().auth.admin.getUserById(user.id);
    if (error) console.warn('[app-links/email] getUserById failed:', error.message);
    const email = (data?.user?.email ?? user.email ?? '').trim();
    if (!email) return NextResponse.json({ success: false, error: 'No email address on this account' }, { status: 400, headers: NO_STORE });

    const rendered = appLinkEmail({
      email,
      appStoreUrl: appStoreUrl(APP_LINK_PARAMS, process.env.NEXT_PUBLIC_ASC_PROVIDER_TOKEN),
      playStoreUrl: playStoreUrl(APP_LINK_PARAMS),
    });
    const result = await sendEmail({
      to: email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      category: 'other',
      tags: { kind: 'app_link', template: APP_LINK_TEMPLATE },
      idempotencyKey: `app-link:${user.id}:${Math.floor(Date.now() / DEDUPE_WINDOW_MS)}`,
    });

    if (!result.success) {
      // Suppressed (bounced / complained address): nothing can be delivered; say so plainly.
      const status = result.errorName === 'suppressed' ? 422 : 502;
      return NextResponse.json({ success: false, error: 'Could not send the email', code: result.errorName ?? 'send_failed' }, { status, headers: NO_STORE });
    }
    return NextResponse.json({ success: true, data: { sent: true } }, { headers: NO_STORE });
  } catch (error) {
    reportRouteError('app-links/email', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500, headers: NO_STORE });
  }
}

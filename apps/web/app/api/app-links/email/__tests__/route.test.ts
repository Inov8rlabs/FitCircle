/**
 * POST /api/app-links/email ("Email me the link" on /welcome/app): only for a signed-in account,
 * only to that account's own address (read server-side; the body is ignored), rate-limited per
 * account and deduplicated by an idempotency key. No real email is sent: sendEmail is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string },
  adminEmail: 'owner@example.test' as string | null,
  adminError: null as null | { message: string },
  limited: false,
  limiterKeys: [] as string[],
  sends: [] as any[],
  sendResult: { success: true } as { success: boolean; errorName?: string; error?: string },
}));

vi.mock('@/lib/middleware/mobile-auth', () => ({ verifyMobileAuth: async () => h.user }));
vi.mock('@/lib/middleware/rate-limit', () => ({
  createRateLimiter: () => ({}),
  getIdentifier: (_req: unknown, userId?: string) => (userId ? `user:${userId}` : 'ip'),
  applyRateLimit: async (_req: unknown, _l: unknown, key: string) => {
    h.limiterKeys.push(key);
    return h.limited ? new Response(JSON.stringify({ success: false, error: { code: 'RATE_LIMIT_EXCEEDED' } }), { status: 429 }) : null;
  },
}));
vi.mock('@/lib/supabase-admin', () => ({
  createAdminSupabase: () => ({
    auth: {
      admin: {
        getUserById: async (id: string) => ({
          data: { user: h.adminEmail ? { id, email: h.adminEmail } : { id } },
          error: h.adminError,
        }),
      },
    },
  }),
}));
vi.mock('@/lib/email/email-service', () => ({
  sendEmail: async (msg: unknown) => {
    h.sends.push(msg);
    return h.sendResult;
  },
}));
vi.mock('@/lib/api/route-errors', () => ({ reportRouteError: () => undefined }));

import { POST } from '../route';

const req = (body: unknown = {}) =>
  new Request('http://localhost/api/app-links/email', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) as any;

beforeEach(() => {
  h.user = { id: 'u-1', email: 'stale@example.test' };
  h.adminEmail = 'owner@example.test';
  h.adminError = null;
  h.limited = false;
  h.limiterKeys = [];
  h.sends = [];
  h.sendResult = { success: true };
  vi.stubEnv('NEXT_PUBLIC_ASC_PROVIDER_TOKEN', '128939460');
});

describe('POST /api/app-links/email', () => {
  it('401 when signed out, and sends nothing', async () => {
    h.user = null;
    const res = await POST(req());
    expect(res.status).toBe(401);
    expect(h.sends).toHaveLength(0);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('sends to the account’s own address, ignoring any address in the body', async () => {
    const res = await POST(req({ to: 'someone-else@example.test', email: 'attacker@example.test' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { sent: true } });
    expect(h.sends).toHaveLength(1);
    const mail = h.sends[0];
    expect(mail.to).toBe('owner@example.test');
    expect(JSON.stringify(mail)).not.toContain('attacker@');
    expect(JSON.stringify(mail)).not.toContain('someone-else@');
    expect(mail.category).toBe('other');
    expect(mail.tags).toEqual({ kind: 'app_link', template: 'app_link@1' });
  });

  it('rate-limits per account', async () => {
    h.limited = true;
    const res = await POST(req());
    expect(res.status).toBe(429);
    expect(h.limiterKeys).toEqual(['user:u-1']);
    expect(h.sends).toHaveLength(0);
  });

  it('deduplicates repeat taps with a per-account, 10-minute idempotency key', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-18T12:01:00Z'));
      await POST(req());
      vi.setSystemTime(new Date('2026-12-18T12:09:59Z'));
      await POST(req());
      vi.setSystemTime(new Date('2026-12-18T12:10:00Z'));
      await POST(req());
    } finally {
      vi.useRealTimers();
    }
    const keys = h.sends.map((m) => m.idempotencyKey);
    expect(keys[0]).toMatch(/^app-link:u-1:\d+$/);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  it('falls back to the session’s address when the admin lookup fails', async () => {
    h.adminEmail = null;
    h.adminError = { message: 'boom' };
    await POST(req());
    expect(h.sends[0].to).toBe('stale@example.test');
  });

  it('400 when the account has no email address', async () => {
    h.adminEmail = null;
    h.user = { id: 'u-2' };
    const res = await POST(req());
    expect(res.status).toBe(400);
    expect(h.sends).toHaveLength(0);
  });

  it('422 for a suppressed address, 502 for other send failures', async () => {
    h.sendResult = { success: false, errorName: 'suppressed', error: 'suppressed' };
    expect((await POST(req())).status).toBe(422);
    h.sendResult = { success: false, errorName: 'application_error', error: 'down' };
    expect((await POST(req())).status).toBe(502);
  });

  it('links to both stores, attributed to this email, never to an ad campaign', async () => {
    await POST(req());
    const { html, text } = h.sends[0];
    const appStore = text.match(/https:\/\/apps\.apple\.com\/\S+/)![0];
    const play = text.match(/https:\/\/play\.google\.com\/\S+/)![0];
    expect(new URL(appStore).searchParams.get('ct')).toBe('app_link');
    expect(new URL(appStore).searchParams.get('pt')).toBe('128939460');
    const referrer = new URLSearchParams(new URL(play).searchParams.get('referrer')!);
    expect(referrer.get('utm_source')).toBe('fitcircle');
    expect(referrer.get('utm_medium')).toBe('email');
    expect(html + text).not.toMatch(/chatgpt/i);
    expect(html).toContain('owner@example.test');
  });
});

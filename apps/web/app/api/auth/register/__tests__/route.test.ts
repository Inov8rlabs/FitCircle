/**
 * POST /api/auth/register, the optional `flow` field (docs/CONVERSION_SPRINT_SPEC.md §5.4): the
 * exact value 'funnel' sends the email-confirmation link to /start/ready; anything else keeps
 * /onboarding, and no value can fail a sign-up or choose another destination.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface LinkArgs {
  type: string;
  email: string;
  options?: { redirectTo?: string; emailRedirectTo?: string };
}
const state = vi.hoisted(() => ({
  created: [] as Array<Record<string, unknown>>,
  links: [] as unknown[],
  resends: [] as unknown[],
  linkFails: false,
  signIns: 0,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ ilike: () => ({ limit: () => ({ maybeSingle: () => Promise.resolve({ data: null }) }) }) }),
      insert: () => Promise.resolve({ error: null }),
      update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    }),
    auth: {
      signInWithPassword: () => {
        state.signIns += 1;
        return Promise.resolve({ data: { session: { access_token: 'a', refresh_token: 'r' } }, error: null });
      },
      resend: (args: unknown) => {
        state.resends.push(args);
        return Promise.resolve({ error: null });
      },
      admin: {
        createUser: (args: Record<string, unknown>) => {
          state.created.push(args);
          return Promise.resolve({ data: { user: { id: 'user-1', email: args.email } }, error: null });
        },
        generateLink: (args: unknown) => {
          state.links.push(args);
          return Promise.resolve(
            state.linkFails
              ? { data: null, error: { message: 'no link' } }
              : { data: { properties: { action_link: 'https://auth.example.test/verify?token=t' } }, error: null }
          );
        },
      },
    },
  }),
}));
vi.mock('@/lib/security/abuse-limits', () => ({ enforceAbuseLimits: () => Promise.resolve(null) }));
vi.mock('@/lib/security/security-events', () => ({ recordSecurityEvent: () => Promise.resolve() }));
vi.mock('@/lib/services/welcome-email-service', () => ({ triggerWelcomeEmail: vi.fn() }));
vi.mock('@/lib/email/email-service', () => ({ sendEmail: () => Promise.resolve({ success: true, id: 're_1' }) }));

import { POST } from '../route';

const APP = 'https://app.example.test';
const post = (extra: Record<string, unknown> = {}) =>
  POST(
    new NextRequest('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'new.person@example.com', password: 'correct-horse-9', fullName: 'New Person', birthYear: 1990, ...extra }),
    })
  );
const redirects = () => (state.links as LinkArgs[]).map((l) => l.options?.redirectTo);

beforeEach(() => {
  state.created.length = 0;
  state.links.length = 0;
  state.resends.length = 0;
  state.linkFails = false;
  state.signIns = 0;
  vi.stubEnv('NEXT_PUBLIC_APP_URL', APP);
  vi.stubEnv('AUTH_SIGNUP_CONFIRM_EMAIL', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('confirmation link destination', () => {
  it("flow: 'funnel' leads to /start/ready", async () => {
    const res = await post({ flow: 'funnel' });
    expect(res.status).toBe(200);
    expect(redirects()).toEqual([`${APP}/start/ready`]);
    expect(((await res.json()) as { session: unknown }).session).toBeNull();
  });

  it('without flow it stays /onboarding', async () => {
    expect((await post()).status).toBe(200);
    expect(redirects()).toEqual([`${APP}/onboarding`]);
  });

  it.each([['Funnel'], ['funnel '], ['upgrade'], [''], ['https://elsewhere.test'], ['//elsewhere.test'], [null], [1], [true], [['funnel']], [{ flow: 'funnel' }]])(
    'flow: %j is accepted and keeps /onboarding',
    async (flow) => {
      expect((await post({ flow })).status).toBe(200);
      expect(redirects()).toEqual([`${APP}/onboarding`]);
    }
  );

  it("Supabase's own confirmation email (the fallback) uses the same destination", async () => {
    state.linkFails = true;
    await post({ flow: 'funnel' });
    expect((state.resends as LinkArgs[]).map((r) => r.options?.emailRedirectTo)).toEqual([`${APP}/start/ready`]);
  });

  it('the flow is not stored on the account', async () => {
    await post({ flow: 'funnel' });
    expect(JSON.stringify(state.created)).not.toContain('funnel');
  });

  it('without email confirmation no link is made and the session is returned, with or without flow', async () => {
    vi.stubEnv('AUTH_SIGNUP_CONFIRM_EMAIL', 'false');
    for (const extra of [{}, { flow: 'funnel' }]) {
      const res = await post(extra);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { session: unknown }).session).not.toBeNull();
    }
    expect(state.links).toEqual([]);
  });
});

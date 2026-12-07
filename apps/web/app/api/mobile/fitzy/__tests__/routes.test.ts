import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetRemoteConfigCache } from '@/lib/remote-config/service';
import { ReferralFakeDb, getReferralDb, setReferralDb } from '@/lib/services/__tests__/referral-fake-db';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => getReferralDb().client() }));
vi.mock('@/lib/services/entitlement-service', () => ({ EntitlementService: { isFeatureAllowed: async () => false } }));
vi.mock('@/lib/services/dietary-preferences-service', () => ({ DietaryPreferencesService: { getPrefs: async () => ({ diet: 'none', allergens: [] }) } }));
vi.mock('@/lib/middleware/mobile-auth', () => ({
  requireMobileAuth: async (request: Request) => {
    const auth = request.headers.get('authorization') ?? '';
    const id = auth.startsWith('Bearer user:') ? auth.slice('Bearer user:'.length) : null;
    const profile = id ? getReferralDb().profile(id) : null;
    if (!profile) throw new Error('Unauthorized');
    return { ...profile };
  },
}));
const ai = vi.hoisted(() => ({ generate: [] as string[], stream: [] as string[][], calls: [] as any[] }));
vi.mock('@/lib/fitzy/meta-recovery', () => ({ recoverMeta: async () => null }));
vi.mock('ai', () => ({
  generateText: async (o: any) => {
    ai.calls.push(o);
    return { text: ai.generate.shift() ?? 'ok.', usage: { inputTokens: 10, outputTokens: 5 } };
  },
  streamText: (o: any) => {
    ai.calls.push(o);
    const chunks = ai.stream.shift() ?? ['ok.'];
    async function* gen() {
      for (const c of chunks) yield c;
    }
    return { textStream: gen(), usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }) };
  },
}));

import { POST as legacyChat } from '../chat/route';
import { POST as streamChat } from '../chat/stream/route';
import { GET as listConversations } from '../conversations/route';
import { GET as getMemory } from '../memory/route';
import { GET as getPlan, POST as postPlan } from '../plan/route';
import { GET as today } from '../today/route';

const FREE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PRO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
let db: ReferralFakeDb;

const req = (url: string, o: { as?: string; method?: string; body?: unknown } = {}) =>
  new NextRequest(`https://www.fitcircle.ai${url}`, {
    method: o.method ?? 'GET',
    headers: { ...(o.as ? { authorization: `Bearer user:${o.as}` } : {}), 'content-type': 'application/json', 'x-client-timezone': 'UTC' },
    body: o.body ? JSON.stringify(o.body) : undefined,
  });

/** Parse an SSE body into [{event, data}] (+ comment lines). */
async function sse(res: Response) {
  const text = await res.text();
  return {
    text,
    events: text
      .split('\n\n')
      .filter((b) => b.startsWith('event:'))
      .map((b) => {
        const [e, d] = b.split('\n');
        return { event: e.slice(7), data: JSON.parse(d.slice(6)) };
      }),
  };
}

beforeEach(() => {
  db = new ReferralFakeDb();
  setReferralDb(db);
  ai.generate.length = 0;
  ai.stream.length = 0;
  ai.calls.length = 0;
  db.addProfile({ id: FREE, display_name: 'Sam', subscription_tier: 'free' });
  db.addProfile({ id: PRO, display_name: 'Ani', subscription_tier: 'premium' });
  db.rows('feature_gates').push({ feature_key: 'fitzy_unlimited', required_tier: 'premium' });
  // Model-path tests run FREE at a 5/day remote-config default; trial-first (0/day) has its own block.
  db.rows('remote_config_defaults').push({ config_key: 'free_fitzy_messages_per_day', value: 5, updated_by: null, updated_at: '2026-11-01T00:00:00Z' });
  resetRemoteConfigCache();
});

describe('POST /api/mobile/fitzy/chat/stream', () => {
  it('streams meta → delta → done with SSE headers', async () => {
    ai.stream.push(['Nice work today! ', 'A 15-minute walk after dinner ', 'is a lovely habit.', '\n<<<FITZY_META>>>{"suggestions":["Walk ideas?"],"actions":[]}']);
    const res = await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'Evening routine idea?' } }));
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const { events, text } = await sse(res);
    expect(events.map((e) => e.event)).toEqual(['meta', 'delta', 'delta', 'done']);
    expect(events[0].data).toMatchObject({ tier: 'free', remaining: 4, conversationId: expect.any(String) });
    expect(events[3].data).toMatchObject({ answer: 'Nice work today! A 15-minute walk after dinner is a lovely habit.', suggestions: ['Walk ideas?'], remaining: 4 });
    expect(text).not.toContain('FITZY_META');
  });

  it('quota → single error event with the paywall; bad body → VALIDATION_ERROR; no auth → UNAUTHORIZED', async () => {
    for (let i = 0; i < 5; i++) db.rows('fitzy_message_log').push({ user_id: FREE, created_at: new Date().toISOString() });
    const { events } = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'hi' } })));
    expect(events).toEqual([
      {
        event: 'error',
        data: {
          code: 'UPGRADE_REQUIRED',
          message: expect.any(String),
          // Trial-aware (this profile has no trial_started_at column → not eligible → non-trial copy).
          paywall: { trigger: 'fitzy_quota', headline: 'Unlock Fitzy Pro', bullets: expect.arrayContaining([expect.any(String)]), cta: 'Continue with Pro', trialDays: 7, trialEligible: false },
        },
      },
    ]);
    expect(events[0].data.paywall.bullets).toHaveLength(3);
    expect(events[0].data.message).toMatch(/used today's free Fitzy messages/); // limit 5 > 0: the old wording
    // Auth + validation fail as plain JSON before the stream opens (clients refresh on HTTP 401).
    let res = await streamChat(req('/api/mobile/fitzy/chat/stream', { as: PRO, method: 'POST', body: { message: '' } }));
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(JSON.stringify(await res.json())).toContain('VALIDATION_ERROR');
    res = await streamChat(req('/api/mobile/fitzy/chat/stream', { method: 'POST', body: { message: 'hi' } }));
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).toContain('UNAUTHORIZED');
  });
});

describe('POST /api/mobile/fitzy/chat (old route)', () => {
  it('old request shape still works and gains the v2 fields', async () => {
    ai.generate.push('Try oats with berries.\n<<<FITZY_META>>>{"suggestions":["More breakfasts?"],"actions":[{"type":"log_meal","label":"Log breakfast"}]}');
    const res = await legacyChat(req('/api/mobile/fitzy/chat', { as: FREE, method: 'POST', body: { messages: [{ role: 'user', content: 'Breakfast idea?' }] } }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      answer: 'Try oats with berries.',
      disclaimer: expect.stringContaining('not medical'),
      conversationId: expect.any(String),
      messageId: expect.any(String),
      suggestions: ['More breakfasts?'],
      actions: [{ type: 'log_meal', label: 'Log breakfast' }],
      remaining: 4,
      tier: 'free',
    });
  });

  it('429 UPGRADE_REQUIRED keeps its old shape and adds the paywall', async () => {
    for (let i = 0; i < 5; i++) db.rows('fitzy_message_log').push({ user_id: FREE, created_at: new Date().toISOString() });
    const res = await legacyChat(req('/api/mobile/fitzy/chat', { as: FREE, method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatchObject({ code: 'UPGRADE_REQUIRED', details: { feature: 'fitzy_unlimited', used: 5, limit: 5, paywall: { trigger: 'fitzy_quota' } } });
  });
});

describe('trial-first: free chat = 0/day (TRIAL_FIRST_SPEC §1)', () => {
  beforeEach(() => {
    db.rows('remote_config_defaults').length = 0; // code default: 0/day
    resetRemoteConfigCache();
    db.profile(FREE)!.trial_started_at = null;
    db.profile(FREE)!.subscription_platform = null;
  });

  it('stream: first message → single error frame, trial copy, no model call, nothing persisted', async () => {
    const { events } = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'hi' } })));
    expect(events).toEqual([
      {
        event: 'error',
        data: {
          code: 'UPGRADE_REQUIRED',
          message: 'Start your free trial to chat with Fitzy.',
          paywall: {
            trigger: 'fitzy_quota',
            headline: 'Try Pro free for 7 days',
            bullets: ['Unlimited coaching with Fitzy, every day', 'A weekly plan built around your goals', 'Fitzy remembers your routines and preferences', 'Cancel anytime'],
            cta: 'Start free trial',
            trialDays: 7,
            trialEligible: true,
          },
        },
      },
    ]);
    expect(ai.calls).toEqual([]);
    expect(db.rows('fitzy_messages')).toEqual([]);
    expect(db.rows('fitzy_message_log')).toEqual([]);
  });

  it('old /chat: same 429 envelope + trigger, used 0 / limit 0, non-trial copy when the trial was used', async () => {
    db.profile(FREE)!.trial_started_at = '2026-09-01T00:00:00Z';
    const res = await legacyChat(req('/api/mobile/fitzy/chat', { as: FREE, method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatchObject({
      code: 'UPGRADE_REQUIRED',
      message: 'Upgrade to Pro to chat with Fitzy.',
      details: { feature: 'fitzy_unlimited', used: 0, limit: 0, paywall: { trigger: 'fitzy_quota', headline: 'Unlock Fitzy Pro', cta: 'Continue with Pro', trialDays: 7, trialEligible: false } },
    });
    expect(ai.calls).toEqual([]);
  });

  it('Pro (incl. trial) chats normally', async () => {
    ai.stream.push(['Hello!']);
    const { events } = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: PRO, method: 'POST', body: { message: 'hi' } })));
    expect(events.at(-1)?.event).toBe('done');
  });

  it("onboarding tour's Ask Fitzy stays answerable before onboarding is complete (3/day), then gates", async () => {
    db.profile(FREE)!.onboarding_completed = false;
    for (let i = 0; i < 3; i++) {
      ai.stream.push(['Greek yogurt.']);
      const { events } = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'Breakfast?', context: 'onboarding' } })));
      expect(events.at(-1)?.event).toBe('done');
    }
    const { events } = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'More?', context: 'onboarding' } })));
    expect(events[0]).toMatchObject({ event: 'error', data: { code: 'UPGRADE_REQUIRED' } });
    // Finished onboarding → the context no longer unlocks anything.
    db.rows('fitzy_message_log').length = 0;
    db.profile(FREE)!.onboarding_completed = true;
    const after = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'Hi', context: 'onboarding' } })));
    expect(after.events[0]).toMatchObject({ event: 'error', data: { code: 'UPGRADE_REQUIRED' } });
  });
});

describe('locked Pro surfaces for free users', () => {
  it('plan preview, memory, history and today', async () => {
    // No AI consent evidence yet: static teaser, uncached, and no model call (server-initiated AI).
    const noConsent = await (await getPlan(req('/api/mobile/fitzy/plan', { as: FREE }))).json();
    expect(noConsent.data).toMatchObject({ plan: null, locked: true, preview: { goal: 'Feel good and stay consistent this week', firstCommitment: { title: '3 walks of 15 minutes' }, moreCount: 2 } });
    expect(ai.calls).toHaveLength(0);
    expect(getReferralDb().rows('fitzy_plans')).toHaveLength(0);

    // Once they have chatted with Fitzy (consent sheet accepted in the app), the teaser is AI.
    getReferralDb().rows('fitzy_conversations').push({ id: 'cv-free', user_id: FREE, title: 'hi', created_at: '', updated_at: '', archived_at: null });
    ai.generate.push(JSON.stringify({ goal: 'Move a little every day', commitments: [{ kind: 'move', title: '3 walks', detail: 'Any pace.', count: 3 }, { kind: 'sleep', title: 'Bed by 11, 3 nights', detail: 'Wind down.', count: 3 }, { kind: 'hydrate', title: 'Water with lunch 5 days', detail: 'A glass.', count: 5 }] }));
    const plan = await (await getPlan(req('/api/mobile/fitzy/plan', { as: FREE }))).json();
    expect(plan.data).toMatchObject({ plan: null, locked: true, preview: { goal: 'Move a little every day', firstCommitment: { title: '3 walks' }, moreCount: 2 }, paywall: { trigger: 'weekly_plan', headline: 'Your plan is ready' } });
    const posted = await (await postPlan(req('/api/mobile/fitzy/plan', { as: FREE, method: 'POST', body: { goal: 'run' } }))).json();
    expect(posted.data.locked).toBe(true);

    const mem = await (await getMemory(req('/api/mobile/fitzy/memory', { as: FREE }))).json();
    expect(mem.data).toMatchObject({ items: [], locked: true, paywall: { trigger: 'memory', headline: 'Fitzy can remember what matters to you' } });
    const proMem = await (await getMemory(req('/api/mobile/fitzy/memory', { as: PRO }))).json();
    expect(proMem.data).toEqual({ items: [], locked: false });

    const conv = await (await listConversations(req('/api/mobile/fitzy/conversations', { as: FREE }))).json();
    expect(conv.data).toMatchObject({ historyLocked: true, paywall: { trigger: 'history' } });

    const focus = await (await today(req('/api/mobile/fitzy/today', { as: FREE }))).json();
    expect(focus.data).toMatchObject({ kind: 'welcome', tier: 'free', cta: { label: 'Make this my plan', action: { type: 'start_plan' } } });
  });
});

/** Gateway reporting tags are off by default (billed per write; lib/ai/usage.ts) — the ledger attributes the call. */
const ATTRIBUTION = {};

describe('context: "onboarding" (ONBOARDING_V2 §5.3 step 6)', () => {
  const systemText = (call: any) => call.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');

  it('stream: adds the onboarding addendum and the lower token cap', async () => {
    ai.stream.push(['Try Greek yogurt with berries.', '\n<<<FITZY_META>>>{"suggestions":[],"actions":[]}']);
    const res = await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'High-protein breakfast ideas?', context: 'onboarding' } }));
    const { events } = await sse(res);
    expect(events.at(-1)?.event).toBe('done');
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0].maxOutputTokens).toBe(500);
    // Thinking off: in the live eval adaptive thinking ate the whole 450-token cap.
    expect(ai.calls[0].providerOptions).toEqual({ anthropic: { thinking: { type: 'disabled' } }, gateway: { zeroDataRetention: true, ...ATTRIBUTION } });
    expect(systemText(ai.calls[0])).toContain('ONBOARDING MODE');
    // The cached base prompt stays the first system message (prompt caching unchanged).
    expect(ai.calls[0].messages[0].content).toMatch(/^You are Fitzy/);
  });

  it('absent or unknown context → normal chat (no addendum, model default cap)', async () => {
    for (const context of [undefined, 'settings', 'ONBOARDINGX']) {
      ai.calls.length = 0;
      const res = await streamChat(req('/api/mobile/fitzy/chat/stream', { as: PRO, method: 'POST', body: { message: 'Breakfast?', ...(context ? { context } : {}) } }));
      expect(res.status).toBe(200);
      await sse(res);
      expect(ai.calls[0].maxOutputTokens).toBeUndefined();
      expect(ai.calls[0].providerOptions).toEqual({ gateway: { zeroDataRetention: true, ...ATTRIBUTION } }); // ZDR only, thinking left on
      expect(systemText(ai.calls[0])).not.toContain('ONBOARDING MODE');
    }
  });

  it('old /chat route honours it too', async () => {
    ai.generate.push('Oats with berries.\n<<<FITZY_META>>>{"suggestions":[],"actions":[]}');
    const res = await legacyChat(req('/api/mobile/fitzy/chat', { as: FREE, method: 'POST', body: { messages: [{ role: 'user', content: 'Breakfast?' }], context: 'onboarding' } }));
    expect(res.status).toBe(200);
    expect(ai.calls[0].maxOutputTokens).toBe(500);
    expect(ai.calls[0].providerOptions).toEqual({ anthropic: { thinking: { type: 'disabled' } }, gateway: { zeroDataRetention: true, ...ATTRIBUTION } });
    expect(systemText(ai.calls[0])).toContain('ONBOARDING MODE');
  });
});

describe('1.1.5 weekly free Fitzy (ENGAGEMENT_115_SPEC §3)', () => {
  // The deploy uses `appVersionGte: '1.1.5'` rules; a default stands in for them here (these
  // requests carry no version). Weekly mode ignores the 5/day daily default above.
  beforeEach(() => {
    db.rows('remote_config_defaults').push({ config_key: 'free_fitzy_messages_per_week', value: 3, updated_by: null, updated_at: '2026-11-13T00:00:00Z' });
    resetRemoteConfigCache();
  });

  it('chat: remaining counts down the week and the response adds limit / window / resetsAt', async () => {
    ai.generate.push('Hi!');
    const body = await (await legacyChat(req('/api/mobile/fitzy/chat', { as: FREE, method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }))).json();
    expect(body.data).toMatchObject({ remaining: 2, limit: 3, window: 'week', resetsAt: expect.stringMatching(/T\d\d:00:00\.000Z$/) });
    expect(db.rows('fitzy_message_log')).toEqual([expect.objectContaining({ user_id: FREE, tier: 'free', context: null })]);
  });

  it('stream: meta + done carry the weekly fields', async () => {
    ai.stream.push(['Hello!']);
    const { events } = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'hi' } })));
    const meta = events.find((e) => e.event === 'meta')!.data;
    const done = events.find((e) => e.event === 'done')!.data;
    for (const d of [meta, done]) expect(d).toMatchObject({ remaining: 2, limit: 3, window: 'week', resetsAt: expect.any(String) });
  });

  it('refusal at 3/3: 429 envelope with window + resetsAt, weekly copy; stream gets one error frame; no model call', async () => {
    for (let i = 0; i < 3; i++) db.rows('fitzy_message_log').push({ user_id: FREE, created_at: new Date().toISOString(), tier: 'free', context: null });
    const res = await legacyChat(req('/api/mobile/fitzy/chat', { as: FREE, method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatchObject({
      code: 'UPGRADE_REQUIRED',
      message: "You've used this week's 3 free Fitzy messages. They reset Monday.",
      details: { feature: 'fitzy_unlimited', used: 3, limit: 3, window: 'week', resetsAt: expect.any(String), paywall: { trigger: 'fitzy_quota' } },
    });
    const { events } = await sse(await streamChat(req('/api/mobile/fitzy/chat/stream', { as: FREE, method: 'POST', body: { message: 'hi' } })));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'error', data: { code: 'UPGRADE_REQUIRED', details: { window: 'week', used: 3, limit: 3 }, paywall: { trigger: 'fitzy_quota' } } });
    expect(ai.calls).toEqual([]);
    expect(db.rows('fitzy_message_log')).toHaveLength(3);
  });

  it('Pro: weekly fields are null, as today', async () => {
    ai.generate.push('Hi!');
    const body = await (await legacyChat(req('/api/mobile/fitzy/chat', { as: PRO, method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }))).json();
    expect(body.data).toMatchObject({ remaining: null, limit: null, window: null, resetsAt: null, tier: 'pro' });
    expect(db.rows('fitzy_message_log')).toEqual([expect.objectContaining({ tier: 'pro' })]);
  });
});

describe('Rewarded Pro: details.rewarded on the Fitzy limit (REWARDED_PRO_SPEC §3.6)', () => {
  const withFeatures = (url: string, features: string | null, body: unknown) =>
    new NextRequest(`https://www.fitcircle.ai${url}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer user:${FREE}`,
        'content-type': 'application/json',
        'x-client-timezone': 'UTC',
        ...(features ? { 'x-client-features': features } : {}),
      },
      body: JSON.stringify(body),
    });
  const REWARDED = { offer: 'fitzy_messages', count: 10, available: true, cta: 'Watch a video for 10 more messages' };

  beforeEach(() => {
    db.rows('remote_config_defaults').length = 0; // 0/day: first message is refused
    resetRemoteConfigCache();
  });

  it('old /chat: rewarded@1 clients get details.rewarded; others keep the old details', async () => {
    const rewarded = await legacyChat(withFeatures('/api/mobile/fitzy/chat', 'icon_keys,rewarded@1', { messages: [{ role: 'user', content: 'hi' }] }));
    expect(rewarded.status).toBe(429);
    const body = await rewarded.json();
    expect(body.error.code).toBe('UPGRADE_REQUIRED');
    expect(body.error.details).toMatchObject({ feature: 'fitzy_unlimited', used: 0, limit: 0, rewarded: REWARDED });

    const old = await (await legacyChat(withFeatures('/api/mobile/fitzy/chat', 'icon_keys', { messages: [{ role: 'user', content: 'hi' }] }))).json();
    expect(old.error.details).not.toHaveProperty('rewarded');
    expect(Object.keys(old.error.details).sort()).toEqual(['feature', 'limit', 'paywall', 'used']);
  });

  it('stream: rewarded@1 → error frame carries details.rewarded; old clients get the unchanged frame', async () => {
    const { events } = await sse(await streamChat(withFeatures('/api/mobile/fitzy/chat/stream', 'rewarded@1', { message: 'hi' })));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'error', data: { code: 'UPGRADE_REQUIRED', details: { rewarded: REWARDED } } });

    const old = await sse(await streamChat(withFeatures('/api/mobile/fitzy/chat/stream', null, { message: 'hi' })));
    expect(Object.keys(old.events[0].data).sort()).toEqual(['code', 'message', 'paywall']);
  });

  it('no unlock left today → details.rewarded absent even for rewarded@1', async () => {
    db.rows('remote_config_defaults').push({ config_key: 'rewarded_fitzy_max_per_day', value: 0, updated_by: null, updated_at: '2026-11-01T00:00:00Z' });
    resetRemoteConfigCache();
    const body = await (await legacyChat(withFeatures('/api/mobile/fitzy/chat', 'rewarded@1', { messages: [{ role: 'user', content: 'hi' }] }))).json();
    expect(body.error.code).toBe('UPGRADE_REQUIRED');
    expect(body.error.details).not.toHaveProperty('rewarded');
  });
});

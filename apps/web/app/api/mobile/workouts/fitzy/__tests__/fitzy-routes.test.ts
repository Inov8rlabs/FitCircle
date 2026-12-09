/**
 * Route tests for the Fitzy workout endpoints and proposals (docs/WORKOUTS_SPEC.md §3.11, §3.13, §6.11,
 * §8) with an in-memory Supabase and the real library seed. Auth, entitlements, AI consent and the
 * model are stubbed; the pipeline (parse, repair, validate, retry, fallback), proposal storage and
 * accept (ops applied to the real plan service) run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: FakeSupabase;
const requireMobileAuth = vi.fn();
const pro: Record<string, boolean> = {};
const consent: { allowed: boolean; basis?: string } = { allowed: true };
const model = { replies: [] as string[], calls: [] as any[] };

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => db }));
vi.mock('@/lib/middleware/mobile-auth', () => ({ requireMobileAuth: (...a: unknown[]) => requireMobileAuth(...a) }));
vi.mock('@/lib/api/route-errors', () => ({ reportRouteError: vi.fn() }));
vi.mock('@/lib/services/entitlement-service', () => ({
  EntitlementService: { isFeatureAllowed: async (_u: string, key: string) => pro[key] ?? true },
}));
vi.mock('@/lib/remote-config/service', () => ({ RemoteConfigService: { value: async () => 3 } }));
vi.mock('@/lib/fitzy/ai-consent', () => ({
  hasAiConsentEvidence: async () => consent.allowed,
  aiConsentBasis: async () => (consent.allowed ? (consent.basis ?? 'record') : 'missing'),
}));
vi.mock('@/lib/security/abuse-limits', () => ({ enforceAbuseLimits: async () => null }));
vi.mock('@/lib/fitzy/models', async (orig) => {
  const actual = await orig<typeof Models>();
  return {
    ...actual,
    generateWithFallback: async (call: any) => {
      model.calls.push(call);
      const text = model.replies.shift();
      if (text === undefined) throw new Error('no scripted reply');
      return { text, model: call.primary, inputTokens: 1, outputTokens: 1 };
    },
  };
});

import type * as Models from '@/lib/fitzy/models';
import { VALID_PLAN_JSON } from '@/lib/workouts/fitzy/__tests__/fitzy-fixtures';
import { USER, bySlug, makeWorkoutsDb, profileRow, uuidFor } from '@/lib/workouts/services/__tests__/planning-fixtures';
import { WorkoutFitzyService } from '@/lib/workouts/services/fitzy-workout-service';
import { resetLibraryCache } from '@/lib/workouts/services/library-service';

import type { FakeSupabase } from '../../../../../../__tests__/helpers/fake-supabase';
import { POST as acceptProposal } from '../../proposals/[id]/accept/route';
import { POST as declineProposal } from '../../proposals/[id]/decline/route';
import { GET as listProposals } from '../../proposals/route';
import { POST as explain } from '../explain/route';
import { POST as revisePlan } from '../plan/[proposalId]/revise/route';
import { POST as fitzyPlan } from '../plan/route';
import { POST as editPlan } from '../proposals/route';
import { GET as starters } from '../starters/route';

const BASE = 'http://localhost/api/mobile/workouts';
const req = (path: string, method = 'GET', body?: unknown) =>
  new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-client-timezone': 'America/Los_Angeles' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as any;
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

beforeEach(() => {
  db = makeWorkoutsDb({ profile: profileRow() });
  resetLibraryCache();
  requireMobileAuth.mockResolvedValue({ id: USER });
  for (const k of Object.keys(pro)) delete pro[k];
  consent.allowed = true;
  delete consent.basis;
  model.replies = [];
  model.calls = [];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.WORKOUTS_AI_ENABLED;
  vi.restoreAllMocks();
});

async function newPlanProposal() {
  model.replies.push(VALID_PLAN_JSON);
  const res = await json(await fitzyPlan(req('/fitzy/plan', 'POST', { request: 'full body please' })));
  expect(res.status).toBe(201);
  return res.body.data.proposal;
}

describe('POST /fitzy/plan (§3.13, §8.3–§8.5)', () => {
  it('free → 403 PREMIUM_REQUIRED with the workout_plan_ai paywall; no model call', async () => {
    pro.workouts_ai_plans = false;
    const { status, body } = await json(await fitzyPlan(req('/fitzy/plan', 'POST', {})));
    expect(status).toBe(403);
    expect(body.error).toMatchObject({ code: 'PREMIUM_REQUIRED', paywall: { trigger: 'workout_plan_ai', headline: 'Get a plan built for you', cta: 'Unlock Fitzy Pro' } });
    expect(model.calls).toHaveLength(0);
  });

  it('no AI consent → 403 AI_CONSENT_REQUIRED (consent details)', async () => {
    consent.allowed = false;
    const { status, body } = await json(await fitzyPlan(req('/fitzy/plan', 'POST', {})));
    expect(status).toBe(403);
    expect(body.error).toMatchObject({ code: 'AI_CONSENT_REQUIRED', details: { consentType: 'ai_processing' } });
  });

  it('WORKOUTS_AI_ENABLED=false → 503 AI_UNAVAILABLE', async () => {
    process.env.WORKOUTS_AI_ENABLED = 'false';
    const { status, body } = await json(await fitzyPlan(req('/fitzy/plan', 'POST', {})));
    expect(status).toBe(503);
    expect(body.error.code).toBe('AI_UNAVAILABLE');
  });

  it('profile without days/session → 400 PROFILE_REQUIRED', async () => {
    db = makeWorkoutsDb({ profile: profileRow({ days_per_week: null }) });
    const { status, body } = await json(await fitzyPlan(req('/fitzy/plan', 'POST', {})));
    expect(status).toBe(400);
    expect(body.error.details.code).toBe('PROFILE_REQUIRED');
  });

  it('Pro → pending new_plan proposal with a PlanDraft preview (engine numbers) and the training context in the prompt', async () => {
    const proposal = await newPlanProposal();
    expect(proposal).toMatchObject({ kind: 'new_plan', source: 'fitzy_plan', status: 'pending', title: 'Full Body Builder', ops: [] });
    expect(proposal.preview.days).toHaveLength(3);
    expect(proposal.preview.days[0].exercises[0]).toMatchObject({ exercise: { slug: 'barbell-back-squat' }, target_sets: 3, rep_min: 6, rep_max: 12, is_main: true });
    const grounding = model.calls[0].system.map((m: any) => m.content).join('\n');
    expect(grounding).toContain('TRAINING CONTEXT');
    expect(grounding).toContain('profile: goal=build_muscle experience=intermediate days_per_week=3');
    expect(model.calls[0].messages[0].content).toContain('full body please');
    const row = db.getRows('fitzy_training_proposals')[0];
    expect(row.diff.plan.days[0].exercises[0].exerciseId).toBe(bySlug('barbell-back-squat').id);
    expect(row.validation).toEqual({ attempts: 1, errors: [], fallback_template: null });
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(7 * 86_400_000);
    expect(grounding).toContain('limitations:');
    expect(grounding).toContain('pain flags (14 days)');
  });

  it('consent from legacy chat evidence only → no limitations / pain flags in the prompt (§17 2026-12-08)', async () => {
    consent.basis = 'chat_evidence';
    await newPlanProposal();
    const grounding = model.calls[0].system.map((m: any) => m.content).join('\n');
    expect(grounding).toContain('TRAINING CONTEXT');
    expect(grounding).not.toContain('limitations:');
    expect(grounding).not.toContain('pain flags');
  });

  it('two invalid answers → fallback: true (closest template)', async () => {
    model.replies.push('nope', '{"name":"x"}');
    const { status, body } = await json(await fitzyPlan(req('/fitzy/plan', 'POST', {})));
    expect(status).toBe(201);
    expect(body.data.fallback).toBe(true);
    expect(body.data.proposal.rationale).toBe("Here's a proven plan that fits your schedule and equipment.");
    expect(db.getRows('fitzy_training_proposals')[0].validation.fallback_template).toBe('full_body_3x');
  });

  it('rewarded pass: one plan per pass → 403 reason rewarded_plan_used', async () => {
    const expires = new Date(Date.now() + 12 * 3600_000).toISOString();
    Object.assign(db.getRows('profiles')[0], {
      subscription_tier: 'premium',
      subscription_status: 'active',
      subscription_platform: 'promotional',
      subscription_product_id: 'rewarded_pass',
      subscription_expires_at: expires,
    });
    await newPlanProposal();
    const { status, body } = await json(await fitzyPlan(req('/fitzy/plan', 'POST', {})));
    expect(status).toBe(403);
    expect(body.error).toMatchObject({ code: 'PREMIUM_REQUIRED', details: { reason: 'rewarded_plan_used' } });
  });
});

describe('proposals list / accept / decline (§3.11)', () => {
  it('accept new_plan → plan (source fitzy, active, origin stamped); a second accept → 409', async () => {
    const p = await newPlanProposal();
    const list = await json(await listProposals(req('/proposals?status=pending')));
    expect(list.body.data.items.map((x: any) => x.id)).toEqual([p.id]);

    const res = await json(await acceptProposal(req(`/proposals/${p.id}/accept`, 'POST', { name: 'My Fitzy Plan' }), params({ id: p.id })));
    expect(res.status).toBe(200);
    expect(res.body.data.proposal.status).toBe('accepted');
    expect(res.body.data.plan).toMatchObject({ name: 'My Fitzy Plan', source: 'fitzy', status: 'active' });
    expect(db.getRows('workout_plans')[0].origin_proposal_id).toBe(p.id);

    const again = await json(await acceptProposal(req(`/proposals/${p.id}/accept`, 'POST', {}), params({ id: p.id })));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('PROPOSAL_NOT_PENDING');
  });

  it('decline → declined; expired proposals are expired on read', async () => {
    const p = await newPlanProposal();
    const res = await json(await declineProposal(req(`/proposals/${p.id}/decline`, 'POST', { reason: 'not_now' }), params({ id: p.id })));
    expect(res.body.data.proposal.status).toBe('declined');

    const q = await newPlanProposal();
    db.getRows('fitzy_training_proposals').find((r) => r.id === q.id)!.expires_at = new Date(Date.now() - 1000).toISOString();
    const list = await json(await listProposals(req('/proposals?status=pending,expired')));
    expect(list.body.data.items.find((x: any) => x.id === q.id).status).toBe('expired');
    const acc = await json(await acceptProposal(req(`/proposals/${q.id}/accept`, 'POST', {}), params({ id: q.id })));
    expect(acc.status).toBe(409);
  });

  it('free plan limit applies on accept (403 workout_plan_limit)', async () => {
    pro.workouts_unlimited_plans = false;
    const p = await newPlanProposal();
    for (let i = 0; i < 3; i++) db.seed('workout_plans', [{ id: uuidFor(`plan${i}`), user_id: USER, status: 'inactive', name: `P${i}` }]);
    const res = await json(await acceptProposal(req(`/proposals/${p.id}/accept`, 'POST', {}), params({ id: p.id })));
    expect(res.status).toBe(403);
    expect(res.body.error.paywall.trigger).toBe('workout_plan_limit');
    // The accept claim is undone: the user can upgrade and accept again.
    expect(db.getRows('fitzy_training_proposals').find((r) => r.id === p.id)).toMatchObject({ status: 'pending', decided_at: null });
  });

  it('two concurrent accepts of one new_plan proposal create exactly one plan', async () => {
    const p = await newPlanProposal();
    const [a, b] = await Promise.all([
      json(await acceptProposal(req(`/proposals/${p.id}/accept`, 'POST', {}), params({ id: p.id }))),
      json(await acceptProposal(req(`/proposals/${p.id}/accept`, 'POST', {}), params({ id: p.id }))),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(db.getRows('workout_plans').filter((r) => r.origin_proposal_id === p.id)).toHaveLength(1);
    expect(db.getRows('workout_plans')).toHaveLength(1);
  });

  it('revise → new pending proposal, old superseded', async () => {
    const p = await newPlanProposal();
    model.replies.push(VALID_PLAN_JSON);
    const res = await json(await revisePlan(req(`/fitzy/plan/${p.id}/revise`, 'POST', { message: 'swap lunges' }), params({ proposalId: p.id })));
    expect(res.status).toBe(201);
    expect(res.body.data.proposal.id).not.toBe(p.id);
    const rows = db.getRows('fitzy_training_proposals');
    expect(rows.find((r) => r.id === p.id)!.status).toBe('superseded');
    expect(rows.find((r) => r.id === res.body.data.proposal.id)!.supersedes_id).toBe(p.id);
    // The revision shows the model its previous plan and the message.
    const msgs = model.calls[1].messages;
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[2].content).toContain('swap lunges');
  });
});

describe('plan edits from chat (§3.13 /fitzy/proposals, §8.6)', () => {
  async function activePlan() {
    const p = await newPlanProposal();
    const res = await json(await acceptProposal(req(`/proposals/${p.id}/accept`, 'POST', {}), params({ id: p.id })));
    return res.body.data.plan;
  }

  it('ops → plan_edit proposal → accept applies the diff and bumps the version', async () => {
    const plan = await activePlan();
    model.replies.push(JSON.stringify({ reply: 'Swapped your row and renamed the first day.', ops: [{ op: 'swap', ref: 'e3', to: 'dumbbell-row' }, { op: 'rename_day', day: 'd1', name: 'Upper' }] }));
    const res = await json(await editPlan(req('/fitzy/proposals', 'POST', { planId: plan.id, message: 'swap the cable row' })));
    expect(res.status).toBe(201);
    const prop = res.body.data.proposal;
    expect(prop).toMatchObject({ kind: 'plan_edit', source: 'fitzy_chat', plan_id: plan.id, title: 'Update Full Body Builder' });
    expect(prop.ops[0]).toMatchObject({ op: 'swap_exercise', to_exercise_id: bySlug('dumbbell-row').id });
    // Context shows refs, never UUIDs.
    const grounding = model.calls[1].system.map((m: any) => m.content).join('\n');
    expect(grounding).toContain('e3 seated-cable-row');
    expect(grounding).not.toContain(plan.days[0].exercises[0].id);

    const acc = await json(await acceptProposal(req(`/proposals/${prop.id}/accept`, 'POST', {}), params({ id: prop.id })));
    expect(acc.status).toBe(200);
    expect(acc.body.data.plan.days[0].name).toBe('Upper');
    expect(acc.body.data.plan.days[0].exercises[2]).toMatchObject({ exercise: { slug: 'dumbbell-row' }, substituted_from: { slug: 'seated-cable-row' } });
    expect(acc.body.data.plan.version).toBe(plan.version + 1);
  });

  it('target removed since → 409 PLAN_CHANGED and the proposal fails', async () => {
    const plan = await activePlan();
    model.replies.push(JSON.stringify({ reply: 'More rows.', ops: [{ op: 'volume', ref: 'e3', volume: 'low' }] }));
    const prop = (await json(await editPlan(req('/fitzy/proposals', 'POST', { planId: plan.id, message: 'less rowing' })))).body.data.proposal;
    const target = prop.ops[0].plan_exercise_id;
    const rows = db.getRows('plan_exercises');
    rows.splice(rows.findIndex((r) => r.id === target), 1);
    const acc = await json(await acceptProposal(req(`/proposals/${prop.id}/accept`, 'POST', {}), params({ id: prop.id })));
    expect(acc.status).toBe(409);
    expect(acc.body.error.code).toBe('PLAN_CHANGED');
    expect(db.getRows('fitzy_training_proposals').find((r) => r.id === prop.id)!.status).toBe('failed');
  });

  it('no change (medical question) → 200 { proposal: null, reply } with the professional line', async () => {
    const plan = await activePlan();
    model.replies.push(JSON.stringify({ reply: 'Nothing in your plan needs to change.', ops: [] }));
    const res = await json(await editPlan(req('/fitzy/proposals', 'POST', { planId: plan.id, message: 'my knee hurts after squats' })));
    expect(res.status).toBe(200);
    expect(res.body.data.proposal).toBeNull();
    expect(res.body.data.reply).toContain('doctor or physical therapist');
  });

  it('invalid twice → no proposal, safe reply', async () => {
    const plan = await activePlan();
    model.replies.push('{"reply":"x","ops":[{"op":"swap","ref":"e99","to":"dumbbell-row"}]}', 'garbage');
    const res = await json(await editPlan(req('/fitzy/proposals', 'POST', { planId: plan.id, message: 'change something' })));
    expect(res.body.data).toEqual({ proposal: null, reply: expect.stringContaining("couldn't find a change") });
  });
});

describe('POST /fitzy/explain (§3.13, §8.7)', () => {
  const id = () => bySlug('goblet-squat').id;
  it('no question → catalog content, free, no consent needed, no model', async () => {
    pro.workouts_ai_plans = false;
    consent.allowed = false;
    const { status, body } = await json(await explain(req('/fitzy/explain', 'POST', { exerciseId: id() })));
    expect(status).toBe(200);
    expect(body.data.source).toBe('catalog');
    expect(body.data.sections[0].title).toBe('Steps');
    expect(model.calls).toHaveLength(0);
  });
  it('decision progression: free → 403 workout_progression; Pro → engine text', async () => {
    pro.workouts_progression = false;
    expect((await json(await explain(req('/fitzy/explain', 'POST', { exerciseId: id(), decision: 'progression' })))).status).toBe(403);
    pro.workouts_progression = true;
    db.seed('exercise_progress', [{ user_id: USER, exercise_id: id(), rep_scheme: '8-12', last_decision: { reason: 'hold', from_kg: 20, to_kg: 20, log_id: 'x', before: null }, updated_at: '2026-12-01T00:00:00Z' }]);
    const { body } = await json(await explain(req('/fitzy/explain', 'POST', { exerciseId: id(), decision: 'progression' })));
    expect(body.data).toEqual({ text: "Same weight: aim to beat last time's reps.", sections: [], source: 'engine' });
  });
  it('question → Haiku from catalog text only; invalid answer → catalog', async () => {
    model.replies.push('Keep your chest up and sit between your heels.');
    const ok = await json(await explain(req('/fitzy/explain', 'POST', { exerciseId: id(), question: 'where should I feel this?' })));
    expect(ok.body.data).toEqual({ text: 'Keep your chest up and sit between your heels.', sections: [], source: 'fitzy' });
    expect(model.calls[0].system.map((m: any) => m.content).join('\n')).toContain('EXERCISE TEXT for Goblet Squat');
    model.replies.push('Use 20 kg for 10 reps.');
    const bad = await json(await explain(req('/fitzy/explain', 'POST', { exerciseId: id(), question: 'how heavy?' })));
    expect(bad.body.data.source).toBe('catalog');
  });
  it('pain / medical question → fixed safety answer + Safety section, never the model', async () => {
    const { status, body } = await json(await explain(req('/fitzy/explain', 'POST', { exerciseId: id(), question: 'my knee hurts at the bottom, is that normal?' })));
    expect(status).toBe(200);
    expect(body.data.text).toMatch(/Stop the exercise.*doctor or physical therapist/);
    expect(body.data.source).toBe('catalog');
    expect(body.data.sections.every((s: any) => s.title === 'Safety')).toBe(true);
    expect(model.calls).toHaveLength(0);
  });

  it('question for a free user → 403 workout_plan_ai', async () => {
    pro.workouts_ai_plans = false;
    const { status, body } = await json(await explain(req('/fitzy/explain', 'POST', { exerciseId: id(), question: 'why?' })));
    expect(status).toBe(403);
    expect(body.error.paywall.trigger).toBe('workout_plan_ai');
  });
});

describe('GET /fitzy/starters', () => {
  it('four cards; Plan next block is locked for free users', async () => {
    pro.workouts_ai_plans = false;
    const { body } = await json(await starters(req('/fitzy/starters')));
    expect(body.data.cards.map((c: any) => c.key)).toEqual(['review_week', 'fix_stalled_lift', 'plan_next_block', 'sore_or_short']);
    expect(body.data.cards[2]).toMatchObject({ locked: true, paywall: { trigger: 'workout_plan_ai' } });
    expect(body.data.cards[3].action).toMatchObject({ type: 'chat', shorten_today: true });
  });
});

describe('weekly proposals + notes (§6.11, §8.7)', () => {
  it('stalled mains → one deload proposal, idempotent per week', async () => {
    const p = await newPlanProposal();
    await acceptProposal(req(`/proposals/${p.id}/accept`, 'POST', {}), params({ id: p.id }));
    db.seed('exercise_progress', [
      { user_id: USER, exercise_id: bySlug('barbell-back-squat').id, rep_scheme: '6-12', stall_count: 2, top_of_range_streak: 0, last_deload_at: null },
      { user_id: USER, exercise_id: bySlug('barbell-bench-press').id, rep_scheme: '6-12', stall_count: 2, top_of_range_streak: 0, last_deload_at: null },
    ]);
    const now = new Date('2026-12-07T01:30:00Z'); // Sunday 17:30 in Los Angeles
    expect(await WorkoutFitzyService.weeklyProposals(USER, '2026-11-30', 'America/Los_Angeles', now)).toBeGreaterThanOrEqual(1);
    const rows = db.getRows('fitzy_training_proposals').filter((r) => r.source === 'weekly_recap');
    expect(rows[0]).toMatchObject({ kind: 'deload_week', title: 'Take a lighter week', week_of: '2026-11-30' });
    expect(await WorkoutFitzyService.weeklyProposals(USER, '2026-11-30', 'America/Los_Angeles', now)).toBe(0);
    pro.workouts_progression = false;
    expect(await WorkoutFitzyService.weeklyProposals(USER, '2026-12-07', 'America/Los_Angeles', now)).toBe(0);
  });

  it('post-session note: pain → never the model; Pro → validated Haiku note; digits → template', async () => {
    const summary: any = { day_name: 'Day A', date: '2026-12-05', prs: [], compare: null, shortened_to_minutes: null };
    const tree: any = [{ row: { ended_reason: null, effort: 'solid' }, sets: [{ pain_flag: false }], exercise: null }];
    const pain: any = [{ row: { ended_reason: null, effort: null }, sets: [{ pain_flag: true }], exercise: null }];
    expect(await WorkoutFitzyService.sessionNote(USER, summary, pain)).toBeNull();
    expect(model.calls).toHaveLength(0);
    model.replies.push('Strong start to the week. Rest up and come back ready.');
    expect(await WorkoutFitzyService.sessionNote(USER, summary, tree)).toEqual({ text: 'Strong start to the week. Rest up and come back ready.', source: 'fitzy' });
    expect(model.calls[0]).toMatchObject({ maxOutputTokens: 200, primary: 'anthropic/claude-haiku-5.5' });
    model.replies.push('You lifted 3 more sets today.');
    expect(await WorkoutFitzyService.sessionNote(USER, summary, tree)).toBeNull();
    pro.workouts_ai_plans = false;
    expect(await WorkoutFitzyService.sessionNote(USER, summary, tree)).toBeNull();
  });
});

/**
 * The web funnel's answers (docs/CONVERSION_SPRINT_SPEC.md §5.2 to §5.4): what is stored, what the
 * engines are given, and what is sent to the two existing routes that save a plan.
 *
 * The plan engine is the real one behind a recorder, so "computePlan is never called with the id
 * `moderate`" is checked on every call the funnel makes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({ requests: [] as Array<Record<string, unknown>> }));
vi.mock('@/lib/onboarding/plan', async (original) => {
  const actual = await original<typeof PlanModule>();
  return {
    ...actual,
    computePlan: (request: Parameters<typeof actual.computePlan>[0]) => {
      engine.requests.push({ ...request });
      return actual.computePlan(request);
    },
  };
});

import { commitmentSaveSchema } from '@/lib/onboarding/blueprint';
import type * as PlanModule from '@/lib/onboarding/plan';
import { computePlan, PLAN_ACTIVITY_FACTORS, PLAN_HEIGHT_RANGE_CM, PLAN_WEIGHT_RANGE_KG } from '@/lib/onboarding/plan';
import { PROFILE_GENDER_VALUES, updateProfileSchema } from '@/lib/validation/profile-validation';

import {
  clearFunnelDraft,
  completeAnswers,
  EMPTY_FUNNEL_DRAFT,
  engineActivityLevel,
  firstUnanswered,
  FUNNEL_ACTIVITY,
  FUNNEL_DAYS,
  FUNNEL_EQUIPMENT,
  FUNNEL_GOALS,
  FUNNEL_OBSTACLES,
  FUNNEL_SEX,
  FUNNEL_STORAGE_KEY,
  funnelPlan,
  landingFromQuery,
  planAnswers,
  readDraftFrom,
  readFunnelDraft,
  updateFunnelDraft,
  writeDraftTo,
  type FunnelBody,
  type FunnelPlanAnswers,
} from '../answers';
import { defaultUnits, parseBodyForm } from '../body';
import { answersFromCommitment, commitmentRequest, profileRequest } from '../save';

const ENGINE_IDS = Object.keys(PLAN_ACTIVITY_FACTORS);
const BODY: FunnelBody = { heightCm: 172, weightKg: 68.5, sex: 'female' };
const base: FunnelPlanAnswers = { goal: 'stay_active', equipment: 'bodyweight', daysPerWeek: 3, activity: 'moderate' };

const storageOf = (seed: string | null) => {
  let value = seed;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
    removeItem: () => {
      value = null;
    },
    read: () => value,
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  engine.requests.length = 0;
  window.sessionStorage.clear();
  clearFunnelDraft();
});

describe('the activity answer and the plan engine', () => {
  it('pins the mapping: the web id `moderate` is the engine id `active`; the other three are the same', () => {
    expect(engineActivityLevel('moderate')).toBe('active');
    expect(engineActivityLevel('sedentary')).toBe('sedentary');
    expect(engineActivityLevel('light')).toBe('light');
    expect(engineActivityLevel('very_active')).toBe('very_active');
    expect(engineActivityLevel(null)).toBeNull();
    expect(engineActivityLevel(undefined)).toBeNull();
    expect(engineActivityLevel('active' as never)).toBeNull();
    // Every option of question 5 lands on an id the engine knows.
    for (const activity of FUNNEL_ACTIVITY) expect(ENGINE_IDS).toContain(engineActivityLevel(activity));
    expect(ENGINE_IDS).not.toContain('moderate');
  });

  it('computePlan is never called with `moderate`, for any combination of answers, with and without body details', () => {
    for (const goal of FUNNEL_GOALS) {
      for (const equipment of FUNNEL_EQUIPMENT) {
        for (const daysPerWeek of FUNNEL_DAYS) {
          for (const activity of [...FUNNEL_ACTIVITY, null]) {
            funnelPlan({ goal, equipment, daysPerWeek, activity });
            funnelPlan({ goal, equipment, daysPerWeek, activity }, BODY);
          }
        }
      }
    }
    expect(engine.requests.length).toBe(FUNNEL_GOALS.length * FUNNEL_EQUIPMENT.length * FUNNEL_DAYS.length * 5 * 2);
    for (const request of engine.requests) {
      expect(request.activityLevel).not.toBe('moderate');
      expect([...ENGINE_IDS, null]).toContain(request.activityLevel);
    }
  });

  it('the mapping changes the targets: `moderate` gets the engine’s `active` factor, not its silent default', () => {
    const viaFunnel = funnelPlan(base, BODY).targets;
    const shared = { goal: base.goal, heightCm: BODY.heightCm, weightKg: BODY.weightKg, sex: 'female' as const, equipment: base.equipment, daysPerWeek: base.daysPerWeek };
    const asActive = computePlan({ ...shared, activityLevel: 'active' });
    const unmapped = computePlan({ ...shared, activityLevel: 'moderate' });
    expect(viaFunnel.calories).toBe(asActive.calories);
    expect(viaFunnel.calories).not.toBe(unmapped.calories);
  });
});

describe('the Blueprint computed in the browser', () => {
  it('without body details the basis is the reference body: not personal', () => {
    const plan = funnelPlan(base);
    expect(plan.targets.basis).toBe('default');
    expect(plan.personal).toBe(false);
    expect(engine.requests.at(-1)).toMatchObject({ heightCm: null, weightKg: null });
    expect(plan.blueprint.durationDays).toBe(21);
    expect(plan.blueprint.workout.daysPerWeek).toBe(3);
  });

  it('with height and weight in range the basis is personal', () => {
    const plan = funnelPlan(base, BODY);
    expect(plan.targets.basis).toBe('personal');
    expect(plan.personal).toBe(true);
    expect(engine.requests.at(-1)).toMatchObject({ heightCm: 172, weightKg: 68.5, sex: 'female' });
  });

  it('out-of-range body details are not used: the plan stays on the reference body', () => {
    for (const body of [
      { heightCm: PLAN_HEIGHT_RANGE_CM.min - 1, weightKg: 70, sex: null },
      { heightCm: 170, weightKg: PLAN_WEIGHT_RANGE_KG.max + 1, sex: null },
      { heightCm: Number.NaN, weightKg: 70, sex: null },
    ] as FunnelBody[]) {
      expect(funnelPlan(base, body).personal).toBe(false);
    }
  });

  it('sex reaches the engine in the engine’s own words', () => {
    funnelPlan(base, { ...BODY, sex: 'non_binary' });
    expect(engine.requests.at(-1)?.sex).toBe('other');
    funnelPlan(base, { ...BODY, sex: 'prefer_not_to_say' });
    expect(engine.requests.at(-1)?.sex).toBe('prefer_not_to_say');
    funnelPlan(base, { ...BODY, sex: null });
    expect(engine.requests.at(-1)?.sex).toBeNull();
  });
});

describe('what is stored', () => {
  it('lives under fc_funnel_v1 in sessionStorage and holds answers and the landing page key only', () => {
    expect(FUNNEL_STORAGE_KEY).toBe('fc_funnel_v1');
    const local = { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() };
    vi.stubGlobal('localStorage', local);
    updateFunnelDraft({ goal: 'lose_weight', landing: 'food_log', tagged: true });
    const stored = JSON.parse(window.sessionStorage.getItem('fc_funnel_v1') ?? '{}') as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(['activity', 'daysPerWeek', 'equipment', 'goal', 'landing', 'obstacle', 'tagged', 'v']);
    expect(local.setItem).not.toHaveBeenCalled();
    expect(readFunnelDraft()).toEqual({ ...EMPTY_FUNNEL_DRAFT, goal: 'lose_weight', landing: 'food_log', tagged: true });
  });

  it('is read strictly: a value that is not an option is dropped', () => {
    const storage = storageOf(
      JSON.stringify({
        goal: 'get_shredded',
        obstacle: 'logging',
        equipment: 'spaceship',
        daysPerWeek: 7,
        activity: 'active',
        landing: 'someone@example.test',
        tagged: true,
        heightCm: 180,
      })
    );
    expect(readDraftFrom(storage)).toEqual({ ...EMPTY_FUNNEL_DRAFT, obstacle: 'logging' });
  });

  it('a record that cannot be read is no record', () => {
    for (const raw of [null, '', 'not json', '[]', '"text"', '42']) expect(readDraftFrom(storageOf(raw))).toBeNull();
    expect(readDraftFrom(null)).toBeNull();
    expect(
      readDraftFrom({
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {},
        removeItem: () => {},
      })
    ).toBeNull();
  });

  it('a blocked storage does not lose the answers within the page', () => {
    const blocked = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {},
    };
    expect(writeDraftTo({ ...EMPTY_FUNNEL_DRAFT, goal: 'stay_active' }, blocked)).toBe(false);
    const real = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', { configurable: true, get: () => blocked });
    try {
      updateFunnelDraft({ goal: 'stay_active' });
      updateFunnelDraft({ equipment: 'bodyweight' });
      expect(readFunnelDraft()).toMatchObject({ goal: 'stay_active', equipment: 'bodyweight' });
    } finally {
      if (real) Object.defineProperty(window, 'sessionStorage', real);
    }
  });

  it('knows which question is next and when all five are answered', () => {
    expect(firstUnanswered(EMPTY_FUNNEL_DRAFT)).toBe('goal');
    const four = { ...EMPTY_FUNNEL_DRAFT, goal: 'stay_active', obstacle: 'alone', equipment: 'bodyweight', daysPerWeek: 2 } as const;
    expect(firstUnanswered(four)).toBe('activity');
    expect(completeAnswers(four)).toBeNull();
    // A Blueprint needs questions 1, 3 and 4 only.
    expect(planAnswers(four)).toEqual({ goal: 'stay_active', equipment: 'bodyweight', daysPerWeek: 2, activity: null });
    expect(completeAnswers({ ...four, activity: 'light' })).toEqual({
      goal: 'stay_active',
      obstacle: 'alone',
      equipment: 'bodyweight',
      daysPerWeek: 2,
      activity: 'light',
    });
    expect(FUNNEL_OBSTACLES).toEqual(['logging', 'workouts', 'alone', 'schedule']);
  });

  it('keeps the landing page key and the tagged flag of the visit, and nothing else from the query', () => {
    expect(landingFromQuery('?lp=food_log&lpt=1&utm_source=x&email=someone%40example.test')).toEqual({ landing: 'food_log', tagged: true });
    expect(landingFromQuery('?lp=new_year')).toEqual({ landing: 'new_year', tagged: false });
    expect(landingFromQuery('?lp=unknown&lpt=1')).toEqual({ landing: null, tagged: false });
    expect(landingFromQuery('?lpt=1')).toEqual({ landing: null, tagged: false });
    expect(landingFromQuery(null)).toEqual({ landing: null, tagged: false });
  });
});

describe('what is sent when the plan is saved', () => {
  it('the commitment body passes the route’s own schema unchanged, for every combination of answers', () => {
    for (const goal of FUNNEL_GOALS) {
      for (const equipment of FUNNEL_EQUIPMENT) {
        for (const daysPerWeek of FUNNEL_DAYS) {
          const answers: FunnelPlanAnswers = { goal, equipment, daysPerWeek, activity: 'moderate' };
          const body = commitmentRequest(answers, funnelPlan(answers));
          expect(Object.keys(body).sort()).toEqual(['daysPerWeek', 'equipment', 'goal', 'templateKey']);
          const parsed = commitmentSaveSchema.safeParse(JSON.parse(JSON.stringify(body)));
          expect(parsed.success, JSON.stringify(body)).toBe(true);
          expect(parsed.success && parsed.data).toEqual(body);
          expect(typeof body.templateKey).toBe('string');
        }
      }
    }
  });

  it('the profile body passes the route’s own schema and holds height, weight and (when answered) sex only', () => {
    expect(FUNNEL_SEX).toEqual(PROFILE_GENDER_VALUES);
    for (const sex of [...FUNNEL_SEX, null]) {
      const body = profileRequest({ heightCm: 172, weightKg: 68.5, sex });
      expect(Object.keys(body).sort()).toEqual(sex ? ['gender', 'heightCm', 'weightKg'] : ['heightCm', 'weightKg']);
      const parsed = updateProfileSchema.safeParse(JSON.parse(JSON.stringify(body)));
      expect(parsed.success, JSON.stringify(body)).toBe(true);
      expect(parsed.success && parsed.data).toMatchObject(body);
    }
    // Nothing about onboarding travels with it.
    expect(JSON.stringify(profileRequest(BODY))).not.toMatch(/onboarding/i);
  });

  it('a commitment saved earlier gives the plan answers back only when all three are the quiz’s own values', () => {
    expect(answersFromCommitment({ goal: 'build_muscle', equipment: 'full_gym', daysPerWeek: 4, status: 'active' })).toEqual({
      goal: 'build_muscle',
      equipment: 'full_gym',
      daysPerWeek: 4,
      activity: null,
    });
    expect(answersFromCommitment({ goal: 'general_fitness', equipment: 'full_gym', daysPerWeek: 4, status: 'active' })).toBeNull();
    expect(answersFromCommitment({ goal: 'build_muscle', equipment: null, daysPerWeek: 4, status: 'active' })).toBeNull();
    expect(answersFromCommitment({ goal: 'build_muscle', equipment: 'full_gym', daysPerWeek: 7, status: 'active' })).toBeNull();
    expect(answersFromCommitment({ goal: 'build_muscle', equipment: 'full_gym', daysPerWeek: 4, status: 'completed' })).toBeNull();
    expect(answersFromCommitment(null)).toBeNull();
  });
});

describe('the optional body step', () => {
  it('metric: whole centimetres and kilograms to one decimal, inside the engine’s ranges', () => {
    expect(parseBodyForm({ units: 'metric', height: '172.4', heightInches: '', weight: '68,46', sex: 'female' })).toEqual({
      ok: true,
      body: { heightCm: 172, weightKg: 68.5, sex: 'female' },
    });
  });

  it('imperial: feet and inches, pounds', () => {
    const parsed = parseBodyForm({ units: 'imperial', height: '5', heightInches: '8', weight: '150', sex: '' });
    expect(parsed).toEqual({ ok: true, body: { heightCm: 173, weightKg: 68, sex: null } });
    expect(parseBodyForm({ units: 'imperial', height: '5', heightInches: '', weight: '150', sex: '' })).toMatchObject({ ok: true, body: { heightCm: 152 } });
  });

  it('names the field that needs another look, and never guesses a value', () => {
    expect(parseBodyForm({ units: 'metric', height: '', heightInches: '', weight: '70', sex: '' })).toEqual({ ok: false, field: 'height' });
    expect(parseBodyForm({ units: 'metric', height: '170', heightInches: '', weight: '', sex: '' })).toEqual({ ok: false, field: 'weight' });
    expect(parseBodyForm({ units: 'metric', height: '17', heightInches: '', weight: '70', sex: '' })).toEqual({ ok: false, field: 'height' });
    expect(parseBodyForm({ units: 'metric', height: '170', heightInches: '', weight: '700', sex: '' })).toEqual({ ok: false, field: 'weight' });
    expect(parseBodyForm({ units: 'imperial', height: '5', heightInches: '14', weight: '150', sex: '' })).toEqual({ ok: false, field: 'height' });
    expect(parseBodyForm({ units: 'metric', height: '1e2', heightInches: '', weight: '70', sex: '' })).toEqual({ ok: false, field: 'height' });
    expect(parseBodyForm({ units: 'metric', height: '170', heightInches: '', weight: '70', sex: 'robot' })).toEqual({
      ok: true,
      body: { heightCm: 170, weightKg: 70, sex: null },
    });
  });

  it('starts in the units of the reader’s locale', () => {
    expect(defaultUnits('en-US')).toBe('imperial');
    expect(defaultUnits('en-GB')).toBe('metric');
    expect(defaultUnits('de-DE')).toBe('metric');
    expect(defaultUnits(null)).toBe('metric');
  });
});

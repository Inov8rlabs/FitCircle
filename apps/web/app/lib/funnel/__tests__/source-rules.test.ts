/**
 * Static rules of the web funnel's production code (docs/CONVERSION_SPRINT_SPEC.md §1.2, §5.1,
 * §5.2, §5.4, §10). Each rule is read off the source without comments.
 *
 *  - Copy: general wellness only (no weight-loss or medical claim, no body-image pressure), Fitzy
 *    is never a coach, no pressure wording, no emoji, "Circle" and never "Squad", they/them, and
 *    no promise of an email.
 *  - Pixel pages (/start/ready, /start/done, the /welcome/app paid state) leave by plain anchors:
 *    no next/link and no router.
 *  - The funnel writes no app onboarding progress and never marks onboarding complete.
 *  - Analytics: only the four funnel events, and no health detail as a property.
 *  - Design tokens, not raw colours.
 */
import { describe, expect, it } from 'vitest';

import * as copy from '../copy';
import { DONE_CONFIRMING, DONE_FAILED, DONE_STILL_PROCESSING, PRO_IS_ON, WELCOME_SIGN_IN_LINE } from '../status';

import { codeOf, funnelProductionFiles, offenders, relative } from './source-kit';

const production = funnelProductionFiles();
const named = (...paths: string[]) => {
  const files = production.filter((file) => paths.includes(relative(file)));
  expect(files.map(relative).sort()).toEqual([...paths].sort());
  return files;
};

/** Every sentence of lib/funnel/copy.ts and the fixed sentences of lib/funnel/status.ts. */
function sentences(): string[] {
  const out: string[] = [];
  const take = (value: unknown): void => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach(take);
    else if (value && typeof value === 'object') Object.values(value).forEach(take);
  };
  Object.values(copy).forEach(take);
  [DONE_CONFIRMING, DONE_FAILED, DONE_STILL_PROCESSING, PRO_IS_ON, WELCOME_SIGN_IN_LINE].forEach(take);
  out.push(copy.trialCta(7));
  return out;
}

describe('funnel copy', () => {
  it('this test reads the copy it is meant to check', () => {
    const all = sentences();
    expect(all.length).toBeGreaterThan(40);
    expect(all).toContain('Every session is planned, with video demos to follow.');
    expect(all).toContain('Your account is ready');
  });

  it.each([
    ['a weight-loss or body claim', /\b(?:lose|drop|shed|burn)\s+(?:up to\s+)?\d|\bfat[- ]?(?:loss|burn)|\bburn\s+fat\b|\bslim|\bskinny\b|\bbeach\s+body\b|\bbikini\b|\bshred|\btone[ds]?\s+(?:up|body)\b|\bdream\s+body\b|\bguarantee/i],
    ['a medical claim', /\bmedical|\bclinical|\bdoctor|\bdiagnos|\bcure[sd]?\b|\btreat(?:s|ment)?\b|\bprescri|\btherap|\bdisease|\bdiabet|\bpatient/i],
    ['Fitzy as a coach', /\bcoach(?:es|ing)?\b|\btrainer\b|\bnutritionist\b|\bdietitian\b/i],
    ['pressure wording', /one[- ]time|last chance|first year|only today|\bhurry\b|\blimited\b|\bunlimited\b|\bact now\b|\bdon'?t miss\b|\bexpires? soon\b/i],
    ['"Squad"', /\bsquads?\b/i],
    ['a gendered pronoun', /\b(?:he|she|him|his|hers?|himself|herself)\b/i],
    ['a promise of an email', /\b(?:we(?: will|'ll)|you(?: will|'ll))\s+(?:e-?mail|get an e-?mail|receive an e-?mail)|\be-?mail you\b|\bcheck your inbox\b/i],
    ['invented social proof', /\b\d[\d,.]*\+?\s*(?:k|m|million|thousand)?\s*(?:users|members|people|reviews|ratings|downloads|stars)\b|\brated\b|\btestimonial|\bloved by\b|\bjoin\s+\d/i],
    ['an emoji', /\p{Extended_Pictographic}/u],
  ])('no production file of the funnel contains %s', (_what, pattern) => {
    expect(offenders(production, pattern)).toEqual([]);
  });

  it('the sentences themselves pass the same rules (the goal option "Lose weight" is a choice, not a claim)', () => {
    const all = sentences();
    expect(all).toContain('Lose weight');
    for (const text of all) {
      expect(text, text).not.toMatch(/\bcoach|\bmedical|\bguarantee|\bsquad|\blimited\b|one[- ]time|last chance|\bhurry\b|\p{Extended_Pictographic}/iu);
      expect(text, text).not.toMatch(/\be-?mail you\b|we will e-?mail/i);
    }
    // Fitzy is named in one sentence only, and it claims what the server said is true (the highlight).
    expect(all.filter((text) => /fitzy/i.test(text))).toEqual(['Tell Fitzy what changed and your plan is rebuilt around it.']);
  });

  it('the workouts block does not promise a demo for each exercise', () => {
    expect(copy.FEATURE_BLOCKS.workouts).toBe('Every session is planned, with video demos to follow.');
    expect(copy.FEATURE_BLOCKS.workouts).not.toMatch(/\d/);
    expect(Object.values(copy.FEATURE_BLOCKS).join(' ')).not.toMatch(/every exercise|each exercise|\d{3}/i);
  });

  it('the quiz is the five questions of the spec, with the stored values', () => {
    expect(copy.QUIZ_GOAL.title).toBe('What do you want most from the next 21 days?');
    expect(copy.QUIZ_GOAL.options.map((o) => [o.label, o.value])).toEqual([
      ['Lose weight', 'lose_weight'],
      ['Build muscle', 'build_muscle'],
      ['Stay active', 'stay_active'],
      ['Eat better', 'eat_healthier'],
    ]);
    expect(copy.QUIZ_OBSTACLE.title).toBe('What usually gets in the way?');
    expect(copy.QUIZ_OBSTACLE.options.map((o) => [o.label, o.value])).toEqual([
      ['Logging meals takes too long', 'logging'],
      ["I'm not sure what to do in a workout", 'workouts'],
      ['I lose motivation on my own', 'alone'],
      ['My week keeps changing', 'schedule'],
    ]);
    expect(copy.QUIZ_EQUIPMENT.title).toBe('Where will you train?');
    expect(copy.QUIZ_EQUIPMENT.options.map((o) => [o.label, o.value])).toEqual([
      ['Full gym', 'full_gym'],
      ['Home with dumbbells', 'home_dumbbells'],
      ['No equipment', 'bodyweight'],
    ]);
    expect(copy.QUIZ_DAYS.title).toBe('How many days a week?');
    expect(copy.QUIZ_DAYS.options.map((o) => o.value)).toEqual([2, 3, 4, 5, 6]);
    expect(copy.QUIZ_ACTIVITY.title).toBe('How active are you day to day?');
    expect(copy.QUIZ_ACTIVITY.options.map((o) => o.value)).toEqual(['sedentary', 'light', 'moderate', 'very_active']);
    expect(Object.values(copy.QUIZ).map((q) => q.step)).toEqual(['quiz_goal', 'quiz_obstacle', 'quiz_place', 'quiz_days', 'quiz_activity']);
  });

  it('the Fitzy block is shown only when the server says it is true', () => {
    expect(copy.featureBlockFor('schedule', true)).toBe('schedule');
    expect(copy.featureBlockFor('schedule', false)).toBe('workouts');
    for (const obstacle of ['logging', 'workouts', 'alone'] as const) {
      expect(copy.featureBlockFor(obstacle, true)).toBe(obstacle);
      expect(copy.featureBlockFor(obstacle, false)).toBe(obstacle);
    }
  });
});

describe('pages where a pixel may run leave by full page loads', () => {
  it('no funnel file uses next/link', () => {
    expect(offenders(production, /from\s*['"]next\/link['"]/)).toEqual([]);
  });

  it('only the quiz and the reveal (no pixel there) use the router', () => {
    const users = production.filter((file) => /\buseRouter\b/.test(codeOf(file))).map(relative);
    expect(users.sort()).toEqual(['components/funnel/QuizStep.tsx', 'components/funnel/RevealStep.tsx']);
  });

  it('the pixel components are mounted on the two field-free pages only', () => {
    // codeOf() separates tokens with a space, so "<Name" reads "< Name".
    const mounting = (name: string) => production.filter((file) => new RegExp(`<\\s*${name}\\b`).test(codeOf(file))).map(relative);
    expect(mounting('LandingRegistrationPixel')).toEqual(['start/ready/page.tsx']);
    expect(mounting('FunnelConversionPixel')).toEqual(['components/funnel/DoneStep.tsx']);
    const loaders = production.filter((file) => /loadOpenAiPixel|openai-pixel/.test(codeOf(file))).map(relative);
    expect(loaders).toEqual(['components/ad-landing/FunnelConversionPixel.tsx']);
  });

  it('the pages that may run a pixel render no form field', () => {
    const files = named('components/funnel/ReadyStep.tsx', 'components/funnel/DoneStep.tsx', 'components/funnel/WelcomePaidState.tsx', 'components/funnel/FunnelShell.tsx');
    const FIELD = /<\s*(?:input|select|textarea|form)\b|contentEditable/;
    expect(offenders(files, FIELD)).toEqual([]);
    // The pattern does find the fields of the page that has them.
    expect(offenders(named('components/funnel/FinishStep.tsx'), FIELD)).toHaveLength(1);
  });
});

describe('what the funnel never writes or sends', () => {
  it('no onboarding progress and no onboarding completion', () => {
    expect(offenders(production, /onboarding_completed|onboardingCompleted|onboarding\/progress|onboarding\/complete|onboarding\/assessment|saveOnboardingProgress|completeOnboarding/)).toEqual([]);
  });

  it('the funnel calls only checkout, its status, the profile update, and the consent and commitment clients', () => {
    const routes = new Set<string>();
    const clientCalls = new Set<string>();
    for (const file of production) {
      const code = codeOf(file);
      for (const match of code.matchAll(/['"`](\/api\/[^'"`?$]*)/g)) routes.add(match[1]);
      for (const match of code.matchAll(/\b(consentClient|wave0Client)\s*\.\s*(\w+)/g)) clientCalls.add(`${match[1]}.${match[2]}`);
    }
    expect([...routes].sort()).toEqual(['/api/billing/checkout', '/api/billing/checkout/status', '/api/mobile/profile']);
    expect([...clientCalls].sort()).toEqual(['consentClient.get', 'consentClient.set', 'wave0Client.getCommitment', 'wave0Client.saveCommitment']);
    // No database client and no service-role code in the browser side of the funnel.
    expect(offenders(production, /createAdminSupabase|supabase\s*\.\s*from\s*\(/)).toEqual([]);
  });

  it('only the four funnel events are sent, built by the generated tracking plan', () => {
    const events = new Set<string>();
    for (const file of production) for (const match of codeOf(file).matchAll(/AnalyticsEvents\s*\.\s*(\w+)/g)) events.add(match[1]);
    expect([...events].sort()).toEqual(['webFunnelCheckoutReturned', 'webFunnelPlanChosen', 'webFunnelQuizCompleted', 'webFunnelStepViewed']);
    // No free-form event and no identify call from the funnel.
    expect(offenders(production, /analytics\s*\.\s*(?:identify|setUserProperties|trackRaw|logEvent)\b|amplitude\s*\./)).toEqual([]);
  });

  it('no health detail is a property of an analytics event', () => {
    const calls: string[] = [];
    for (const file of production) {
      for (const match of codeOf(file).matchAll(/AnalyticsEvents\s*\.\s*\w+\s*\(\s*\{([^}]*)\}/g)) calls.push(`${relative(file)}: ${match[1].replace(/\s+/g, ' ')}`);
    }
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) expect(call, call).not.toMatch(/height|weight|\bsex\b|gender|\bage\b|birth|\bbody\b|calorie|protein|session_?id|email|amount|price/i);
  });
});

describe('design language', () => {
  const ui = production.filter((file) => /^(?:components\/funnel|start)\//.test(relative(file)));

  it('tokens, not raw colours', () => {
    expect(ui.length).toBeGreaterThan(10);
    expect(offenders(ui, /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/)).toEqual([]);
    expect(
      offenders(
        ui,
        /\b(?:text|bg|border|from|to|via|ring|fill|stroke|divide|accent|shadow)-(?:gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/
      )
    ).toEqual([]);
  });

  it('icons are components from the icon set', () => {
    const withIcons = ui.filter((file) => /from\s*'lucide-react'/.test(codeOf(file))).map(relative);
    expect(withIcons).toEqual(expect.arrayContaining(['components/funnel/QuizStep.tsx', 'components/funnel/BlueprintRows.tsx', 'components/funnel/RevealStep.tsx']));
  });
});

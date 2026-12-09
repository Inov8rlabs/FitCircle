import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase-admin', () => ({ createAdminSupabase: () => ({}) }));

import { TEMPLATE_KEYS } from '../../types';
import { buildToDraft } from '../plans-build';
import { normalizeEquipmentProfiles } from '../profile-service';
import { TEMPLATES, templateSlugs } from '../templates-data';
import { adaptTemplate, assignWeekdays, listTemplates, summarize } from '../templates-service';

import { bySlug, ctxFor, profileRow, seedCatalog } from './planning-fixtures';

const catalog = seedCatalog();
const def = (key: string) => TEMPLATES.find((t) => t.key === key)!;
const equipment = (key: 'gym' | 'home' | 'travel') => normalizeEquipmentProfiles(null).find((p) => p.key === key)!.equipment;

describe('template data (§4.1)', () => {
  it('has the 8 templates in the fixed order', () => {
    expect(TEMPLATES.map((t) => t.key)).toEqual([...TEMPLATE_KEYS]);
  });

  it('every template slug exists in the exercise-library seed', () => {
    const missing = templateSlugs().filter((s) => !catalog.bySlug.has(s));
    expect(missing).toEqual([]);
  });

  it('express_30 days estimate ≤ 30 min', () => {
    const adapted = adaptTemplate(def('express_30'), catalog, ctxFor());
    for (const d of buildToDraft(adapted.build).days) expect(d.estimated_minutes).toBeLessThanOrEqual(30);
  });
});

describe('adaptTemplate (§4.3)', () => {
  it('full gym, intermediate: Full Body 3x needs no adaptation and Full Body A estimates 30 min (§5.6 vector)', () => {
    const adapted = adaptTemplate(def('full_body_3x'), catalog, ctxFor());
    expect(adapted.adaptations).toEqual([]);
    const draft = buildToDraft(adapted.build);
    expect(draft.days[0].name).toBe('Full Body A');
    expect(draft.days[0].estimated_minutes).toBe(30);
    expect(draft.days[0].exercises.map((e) => e.exercise.slug)).toEqual([
      'barbell-back-squat',
      'barbell-bench-press',
      'seated-cable-row',
      'dumbbell-lateral-raise',
      'plank',
    ]);
    const plank = draft.days[0].exercises[4];
    expect(plank).toMatchObject({ target_seconds: 30, rep_min: null, progression_rule: 'duration' });
    expect(draft.days[0].focus_muscles[0]).toBe('quads');
  });

  it('beginners get linear on main compound lifts, accessories stay double (§6.1)', () => {
    const adapted = adaptTemplate(def('full_body_3x'), catalog, ctxFor({ experience: 'beginner' }));
    const a = adapted.build.days[0].exercises;
    expect(a[0].progression_rule).toBe('linear');
    expect(a[1].progression_rule).toBe('linear');
    expect(a[2].progression_rule).toBe('double');
  });

  it('strength_5x5 pins linear', () => {
    const adapted = adaptTemplate(def('strength_5x5'), catalog, ctxFor());
    expect(adapted.build.days.flatMap((d) => d.exercises.map((e) => e.progression_rule))).toEqual(Array(6).fill('linear'));
  });

  it('knee limitation swaps squats/lunges and records reason=limitation', () => {
    const adapted = adaptTemplate(def('full_body_3x'), catalog, ctxFor({ limitations: ['knee'] }));
    const squat = adapted.adaptations.find((a) => a.from.slug === 'barbell-back-squat')!;
    expect(squat.reason).toBe('limitation');
    if (squat.to) {
      const to = catalog.bySlug.get(squat.to.slug!)!;
      expect(to.contraindications).not.toContain('knee');
    }
    for (const d of adapted.build.days) {
      for (const e of d.exercises) expect(e.exercise.contraindications).not.toContain('knee');
    }
    const kept = adapted.build.days[0].exercises.find((e) => e.substituted_from?.slug === 'barbell-back-squat');
    if (kept) expect(kept.substitution_reason).toBe('limitation');
  });

  it('travel equipment (band + bodyweight) only prescribes doable exercises', () => {
    const ctx = ctxFor({ equipment: equipment('travel') });
    const adapted = adaptTemplate(def('full_body_3x'), catalog, ctx);
    expect(adapted.adaptations.length).toBeGreaterThan(0);
    for (const d of adapted.build.days) {
      for (const e of d.exercises) {
        expect(e.exercise.equipment_needed.every((q) => q === 'bodyweight' || q === 'band')).toBe(true);
      }
    }
    for (const a of adapted.adaptations) expect(a.reason).toBe('equipment');
  });

  it('home without a bench: dumbbell bench press → dumbbell floor press (template preference)', () => {
    const ctx = ctxFor({ equipment: ['dumbbell', 'bodyweight'] });
    const adapted = adaptTemplate(def('home_dumbbell_3x'), catalog, ctx);
    const swap = adapted.adaptations.find((a) => a.from.slug === 'dumbbell-bench-press');
    expect(swap?.to?.slug).toBe('dumbbell-floor-press');
  });

  it('beginner: pull-up (intermediate) → assisted pull-up with rule assisted', () => {
    const adapted = adaptTemplate(def('upper_lower_4x'), catalog, ctxFor({ experience: 'beginner' }));
    const swap = adapted.adaptations.find((a) => a.from.slug === 'pull-up')!;
    expect(swap.reason).toBe('level');
    expect(swap.to?.slug).toBe('assisted-pull-up');
    const row = adapted.build.days[2].exercises.find((e) => e.exercise.slug === 'assisted-pull-up')!;
    expect(row.progression_rule).toBe('assisted');
    expect(row.substituted_from?.slug).toBe('pull-up');
  });

  it('fixed template gets its default weekdays', () => {
    const adapted = adaptTemplate(def('upper_lower_4x'), catalog, ctxFor());
    expect(adapted.build.days.map((d) => d.weekday)).toEqual([1, 2, 4, 5]);
    expect(buildToDraft(adapted.build).weekdays).toEqual([1, 2, 4, 5]);
  });

  it('a lone superset member after a drop loses its group', () => {
    // Travel: one of triceps-pushdown / dumbbell-curl may be dropped; never a single-member group.
    const adapted = adaptTemplate(def('full_body_3x'), catalog, ctxFor({ equipment: equipment('travel') }));
    for (const d of adapted.build.days) {
      const groups = new Map<number, number>();
      for (const e of d.exercises) if (e.superset_group != null) groups.set(e.superset_group, (groups.get(e.superset_group) ?? 0) + 1);
      for (const n of groups.values()) expect(n).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('assignWeekdays', () => {
  const adapted = adaptTemplate(def('strength_5x5'), catalog, ctxFor());
  it('cycles A/B over 3 weekdays → A, B, A', () => {
    const days = assignWeekdays(adapted.build.days, [5, 1, 3]);
    expect(days.map((d) => [d.weekday, d.name])).toEqual([
      [1, 'Workout A'],
      [3, 'Workout B'],
      [5, 'Workout A'],
    ]);
  });
  it('fewer weekdays than template days → 400', () => {
    expect(() => assignWeekdays(adaptTemplate(def('full_body_3x'), catalog, ctxFor()).build.days, [1, 3])).toThrow(/at least 3/);
  });
});

describe('listTemplates (§3.4)', () => {
  it('fits first, then the fixed order; fits = days ±1 and ≤ 2 adaptations', () => {
    const ctx = ctxFor({ profile: profileRow({ days_per_week: 3 }) });
    const { items } = listTemplates(catalog, ctx);
    expect(items).toHaveLength(8);
    const firstNonFit = items.findIndex((i) => !i.fits_profile);
    if (firstNonFit >= 0) expect(items.slice(firstNonFit).every((i) => !i.fits_profile)).toBe(true);
    const ppl6 = items.find((i) => i.key === 'ppl_6x')!;
    expect(ppl6.fits_profile).toBe(false); // 6 days vs 3
    const fb = items.find((i) => i.key === 'full_body_3x')!;
    expect(fb).toMatchObject({ fits_profile: true, adaptations_needed: 0, days_per_week: 3, equipment_fit: 'gym' });
  });

  it('summary estimated_minutes = the longest day', () => {
    const adapted = adaptTemplate(def('full_body_3x'), catalog, ctxFor());
    const draft = buildToDraft(adapted.build);
    expect(summarize(adapted, ctxFor()).estimated_minutes).toBe(Math.max(...draft.days.map((d) => d.estimated_minutes)));
  });

  it('bench press is a main lift on Full Body A', () => {
    expect(bySlug('barbell-bench-press').mechanic).toBe('compound');
  });
});

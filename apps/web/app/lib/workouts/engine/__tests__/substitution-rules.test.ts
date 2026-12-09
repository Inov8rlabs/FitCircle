import { describe, expect, it } from 'vitest';

import { REASON_TEXT, reasonText } from '../reasons';
import {
  beginnerLinearRule,
  defaultProgressionRule,
  defaultRestSeconds,
  isUnloaded,
  repSchemeKey,
} from '../rules';
import {
  adaptPlanFields,
  adaptationReason,
  compareCandidates,
  isOk,
  levelOk,
  rankSubstitutes,
  selectSubstitute,
  trackingFamily,
  type UserContext,
} from '../substitution';
import type { EngineExercise } from '../types';

import { assistedPullUp, bench, dumbbellCurl, plan, plank, pushUp, squat } from './fixtures';

const ex = (over: Partial<EngineExercise> & { id: string; slug: string }): EngineExercise => ({
  name: over.slug,
  tracking_type: 'weight_reps',
  movement_pattern: 'horizontal_push',
  primary_muscle_groups: ['chest'],
  secondary_muscle_groups: ['front_delts', 'triceps'],
  equipment_needed: ['bodyweight'],
  level: 'beginner',
  mechanic: 'compound',
  laterality: 'bilateral',
  substitution_group: 'horizontal_press_chest',
  contraindications: [],
  is_core: false,
  sort_rank: 1000,
  ...over,
});

const dbBench = ex({ id: 'dbb', slug: 'dumbbell-bench-press', equipment_needed: ['dumbbell', 'bench'], is_core: true, sort_rank: 20, contraindications: ['shoulder'] });
const floorPress = ex({ id: 'fp', slug: 'dumbbell-floor-press', equipment_needed: ['dumbbell'], sort_rank: 30 });
const machinePress = ex({ id: 'mp', slug: 'machine-chest-press', equipment_needed: ['machine'], is_core: true, sort_rank: 25 });
const smithBench = ex({ id: 'sb', slug: 'smith-machine-bench-press', equipment_needed: ['smith', 'bench'], level: 'intermediate', sort_rank: 40, contraindications: ['shoulder'] });
const kneePushUp = ex({ id: 'kpu', slug: 'knee-push-up', tracking_type: 'reps_only', sort_rank: 50 });
const pushUpX = { ...pushUp, contraindications: ['wrist' as const] };
const deletedPress = ex({ id: 'del', slug: 'deleted-press', equipment_needed: ['dumbbell'], is_core: true, sort_rank: 1, is_deleted: true });
const customPress = ex({ id: 'cus', slug: 'my-press', equipment_needed: ['dumbbell'], is_core: true, sort_rank: 1, is_custom: true });
const pecDeck = ex({ id: 'pd', slug: 'pec-deck-machine', mechanic: 'isolation', movement_pattern: 'isolation', substitution_group: 'chest_fly', equipment_needed: ['machine'] });
const catalog = [bench, dbBench, floorPress, machinePress, smithBench, kneePushUp, pushUpX, deletedPress, customPress, pecDeck];

const gym: UserContext = { equipment: ['barbell', 'dumbbell', 'cable', 'machine', 'smith', 'bench', 'pull_up_bar'], limitations: [], experience: 'intermediate' };
const home: UserContext = { equipment: ['dumbbell', 'band'], limitations: [], experience: 'beginner' };

describe('ok(X) (§4.3)', () => {
  it('equipment ⊆ profile ∪ {bodyweight}, no contraindication, level rule', () => {
    expect(isOk(bench, gym)).toBe(true);
    expect(isOk(bench, home)).toBe(false);
    expect(isOk(pushUpX, { ...home, equipment: [] })).toBe(true); // bodyweight always available
    expect(isOk(bench, { ...gym, limitations: ['shoulder'] })).toBe(false);
    expect(levelOk({ level: 'intermediate' }, { experience: 'beginner' })).toBe(false);
    expect(levelOk({ level: 'intermediate' }, { experience: 'intermediate' })).toBe(true);
    expect(levelOk({ level: 'advanced' }, { experience: 'intermediate' })).toBe(true);
    expect(levelOk({ level: null }, { experience: 'beginner' })).toBe(true);
    expect(levelOk({ level: 'advanced' }, { experience: null })).toBe(false);
    expect(isOk(smithBench, { ...gym, experience: 'beginner' }, { ignoreLevel: true })).toBe(true);
  });

  it('adaptation reason precedence: limitation > equipment > level', () => {
    expect(adaptationReason(bench, { ...home, limitations: ['shoulder'] })).toBe('limitation');
    expect(adaptationReason(bench, home)).toBe('equipment');
    expect(adaptationReason(smithBench, { ...gym, experience: 'beginner' })).toBe('level');
    expect(adaptationReason(bench, gym)).toBeNull();
  });

  it('tracking families', () => {
    expect(trackingFamily('weight_reps')).toBe('load');
    expect(trackingFamily('assisted')).toBe('load');
    expect(trackingFamily('reps_only')).toBe('reps');
    expect(trackingFamily('duration')).toBe('duration');
  });
});

describe('selectSubstitute (§4.3 steps 1–5)', () => {
  it('step 1: keeps E when ok and no reason', () => {
    expect(selectSubstitute({ exercise: bench, catalog, user: gym })).toMatchObject({ to: bench, kept: true, reason: null });
  });

  it('home dumbbell user without bench: is_core ranks push-up above floor press', () => {
    const r = selectSubstitute({ exercise: bench, catalog, user: home });
    expect(r.to?.slug).toBe('push-up');
    expect(r).toMatchObject({ kept: false, reason: 'equipment', rank_reason: 'same_group' });
  });

  it('preferredSubstitutes come first, in order', () => {
    const r = selectSubstitute({ exercise: bench, catalog, user: home, preferredSubstitutes: ['dumbbell-floor-press'] });
    expect(r.to?.slug).toBe('dumbbell-floor-press');
  });

  it('never picks deleted or custom rows', () => {
    const r = selectSubstitute({ exercise: bench, catalog, user: { ...home, equipment: ['dumbbell'] } });
    expect(['deleted-press', 'my-press']).not.toContain(r.to?.slug);
  });

  it('same tracking family before mechanic etc.: dumbbell bench beats machine press for a barbell bench swap? (is_core tie → family → … → sort_rank)', () => {
    const r = selectSubstitute({ exercise: bench, catalog, user: gym, reason: 'busy' });
    // core + load family: dumbbell-bench-press (20) vs machine-chest-press (25) → sort_rank decides
    expect(r.to?.slug).toBe('dumbbell-bench-press');
    expect(r.reason).toBeNull();
  });

  it('pain reason: beginner level first, then machine / cable / band', () => {
    const r = selectSubstitute({ exercise: bench, catalog, user: gym, reason: 'pain' });
    expect(r.to?.slug).toBe('machine-chest-press');
  });

  it('limitation removes contraindicated candidates', () => {
    const r = selectSubstitute({ exercise: bench, catalog, user: { ...gym, limitations: ['shoulder', 'wrist'] } });
    expect(r.to?.slug).toBe('machine-chest-press');
    expect(r.reason).toBe('limitation');
  });

  it('step 4: falls back to same pattern + overlapping primary muscles', () => {
    const lonely = { ...bench, substitution_group: 'nothing_else' };
    const r = selectSubstitute({ exercise: lonely, catalog, user: home });
    expect(r.rank_reason).toBe('same_pattern');
    expect(r.to?.slug).toBe('push-up');
  });

  it('drops a non-main exercise with no candidate; main lifts retry ignoring level only', () => {
    const fly = { ...pecDeck, id: 'cf', slug: 'cable-fly', equipment_needed: ['cable' as const] };
    const none = selectSubstitute({ exercise: fly, catalog: [fly], user: home });
    expect(none).toMatchObject({ to: null, kept: false, reason: 'equipment' });

    const onlyAdvanced = [bench, { ...smithBench, equipment_needed: ['dumbbell' as const], contraindications: [] }];
    const beginnerHome = { ...home, experience: 'beginner' as const };
    expect(selectSubstitute({ exercise: bench, catalog: onlyAdvanced, user: beginnerHome, isMain: false }).to).toBeNull();
    const main = selectSubstitute({ exercise: bench, catalog: onlyAdvanced, user: beginnerHome, isMain: true });
    expect(main.to?.slug).toBe('smith-machine-bench-press');
    expect(main.rank_reason).toBe('same_pattern');
  });

  it('comparator falls back to slug for a full tie', () => {
    const a = ex({ id: 'a', slug: 'a-press' });
    const b = ex({ id: 'b', slug: 'b-press' });
    expect([b, a].sort(compareCandidates(bench))[0].slug).toBe('a-press');
  });

  it('level distance and laterality/mechanic ordering', () => {
    const uni = ex({ id: 'u', slug: 'u-press', laterality: 'unilateral', sort_rank: 1 });
    const bi = ex({ id: 'b', slug: 'b-press', sort_rank: 2 });
    expect([uni, bi].sort(compareCandidates(bench))[0].slug).toBe('b-press');
    const iso = ex({ id: 'i', slug: 'i-press', mechanic: 'isolation', sort_rank: 1 });
    expect([iso, bi].sort(compareCandidates(bench))[0].slug).toBe('b-press');
    const adv = ex({ id: 'adv', slug: 'adv-press', level: 'advanced', sort_rank: 1 });
    expect([adv, bi].sort(compareCandidates(bench))[0].slug).toBe('b-press');
  });
});

describe('rankSubstitutes (§3.3 substitutes)', () => {
  it('orders same group first, flags availability, excludes contraindicated by default', () => {
    const items = rankSubstitutes({ exercise: bench, catalog, user: { ...home, limitations: ['wrist'] } });
    expect(items.map((i) => i.exercise.slug)).toEqual([
      'dumbbell-floor-press',
      'knee-push-up',
      'dumbbell-bench-press',
      'machine-chest-press',
      'smith-machine-bench-press',
    ]);
    expect(items[0]).toMatchObject({ available: true, contraindicated: false, rank_reason: 'same_group' });
    expect(items[2].available).toBe(false);
    const withContra = rankSubstitutes({ exercise: bench, catalog, user: { ...home, limitations: ['wrist'] }, includeContraindicated: true });
    expect(withContra.find((i) => i.exercise.slug === 'push-up')).toMatchObject({ contraindicated: true });
  });

  it('pain never returns an exercise sharing all of E contraindications; limit applies', () => {
    const items = rankSubstitutes({ exercise: bench, catalog, user: gym, reason: 'pain' });
    expect(items.map((i) => i.exercise.slug)).not.toContain('dumbbell-bench-press');
    expect(items.map((i) => i.exercise.slug)).not.toContain('smith-machine-bench-press');
    expect(items[0].exercise.slug).toBe('machine-chest-press');
    expect(rankSubstitutes({ exercise: bench, catalog, user: gym, limit: 2 })).toHaveLength(2);
  });
});

describe('adaptPlanFields (§4.3 step 6)', () => {
  const pe = plan({ target_sets: 3, rep_min: 8, rep_max: 12, progression_rule: 'double' });

  it('weighted → bodyweight: rule reps, range widened to rep_min + 6, capped at 20', () => {
    expect(adaptPlanFields(pe, bench, pushUp)).toEqual({ target_sets: 3, rep_min: 8, rep_max: 14, target_seconds: null, progression_rule: 'reps' });
    expect(adaptPlanFields({ ...pe, rep_min: 10, rep_max: 15 }, bench, pushUp)).toMatchObject({ rep_min: 10, rep_max: 16 });
    expect(adaptPlanFields({ ...pe, rep_min: 15, rep_max: 20 }, bench, pushUp)).toMatchObject({ rep_min: 15, rep_max: 20 });
    expect(adaptPlanFields({ ...pe, rep_min: 18, rep_max: 18 }, bench, pushUp)).toMatchObject({ rep_min: 18, rep_max: 20 });
  });

  it('→ duration: 30 s target, no rep range, rule duration', () => {
    expect(adaptPlanFields(pe, bench, plank)).toEqual({ target_sets: 3, rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration' });
  });

  it('copies otherwise; assisted gets the assisted rule; unloaded → weighted gets double', () => {
    expect(adaptPlanFields(pe, bench, dbBench)).toEqual({ target_sets: 3, rep_min: 8, rep_max: 12, target_seconds: null, progression_rule: 'double' });
    expect(adaptPlanFields({ ...pe, progression_rule: 'reps' }, { ...pushUp, id: 'pu2' }, assistedPullUp).progression_rule).toBe('assisted');
    expect(adaptPlanFields({ ...pe, progression_rule: 'reps' }, pushUp, dbBench)).toMatchObject({ progression_rule: 'double', rep_min: 8, rep_max: 12 });
    expect(adaptPlanFields({ ...pe, rep_min: null, rep_max: null, target_seconds: 30, progression_rule: 'duration' }, plank, dbBench)).toMatchObject({
      progression_rule: 'double',
      rep_min: 8,
      rep_max: 12,
      target_seconds: null,
    });
  });
});

describe('rules (§4.1, §6.1, §6.12)', () => {
  it('rep scheme keys', () => {
    expect(repSchemeKey('double', 8, 12)).toBe('8-12');
    expect(repSchemeKey('linear', 5, 5)).toBe('5-5');
    expect(repSchemeKey('assisted', 6, 10)).toBe('6-10');
    expect(repSchemeKey('reps', 8, 15)).toBe('reps:8-15');
    expect(repSchemeKey('duration', null, null)).toBe('dur');
    expect(repSchemeKey('none', 8, 12)).toBeNull();
  });

  it('default progression rules', () => {
    expect(defaultProgressionRule(plank)).toBe('duration');
    expect(defaultProgressionRule(pushUp)).toBe('reps');
    expect(defaultProgressionRule({ ...pushUp, tracking_type: 'weight_reps' })).toBe('reps'); // bodyweight, no load
    expect(defaultProgressionRule(assistedPullUp)).toBe('assisted');
    expect(defaultProgressionRule(bench)).toBe('double');
    expect(defaultProgressionRule(bench, { templateKey: 'strength_5x5' })).toBe('linear');
    expect(defaultProgressionRule({ ...bench, tracking_type: 'distance_duration' })).toBe('none');
    expect(isUnloaded({ tracking_type: 'weight_reps', equipment_needed: ['band'] })).toBe(true);
  });

  it('linear for beginners on main compound loaded lifts only', () => {
    expect(beginnerLinearRule('double', squat, true, 'beginner')).toBe('linear');
    expect(beginnerLinearRule('double', squat, false, 'beginner')).toBe('double');
    expect(beginnerLinearRule('double', squat, true, 'intermediate')).toBe('double');
    expect(beginnerLinearRule('double', dumbbellCurl, true, 'beginner')).toBe('double'); // isolation
    expect(beginnerLinearRule('reps', pushUp, true, 'beginner')).toBe('reps');
    expect(beginnerLinearRule('double', { ...squat, equipment_needed: ['cable'] }, true, 'beginner')).toBe('double');
  });

  it('rest defaults', () => {
    expect(defaultRestSeconds({ exercise: squat, isMain: true, repMax: 6 })).toBe(180);
    expect(defaultRestSeconds({ exercise: squat, isMain: true, repMax: 8 })).toBe(120);
    expect(defaultRestSeconds({ exercise: squat, isMain: false, repMax: 5 })).toBe(120);
    expect(defaultRestSeconds({ exercise: dumbbellCurl, isMain: false, repMax: 12 })).toBe(75);
    expect(defaultRestSeconds({ exercise: plank, isMain: false, repMax: null })).toBe(45);
    expect(defaultRestSeconds({ exercise: { ...dumbbellCurl, movement_pattern: 'core_flexion' }, isMain: false, repMax: 15 })).toBe(45);
    expect(defaultRestSeconds({ exercise: squat, isMain: true, repMax: 6, inSupersetNotLast: true })).toBe(15);
  });
});

describe('reason copy (§6.13)', () => {
  it('fills {reps} for calibrate and has copy for every code', () => {
    expect(reasonText('calibrate', { reps: 10 })).toBe('Find a weight you can lift 10 times with about 2 reps left.');
    expect(reasonText('hold')).toBe("Same weight: aim to beat last time's reps.");
    expect(reasonText('stall_deload')).toBe("A lighter reset after a few tough sessions. You'll build back up.");
    expect(Object.keys(REASON_TEXT)).toHaveLength(26);
    for (const text of Object.values(REASON_TEXT)) {
      expect(text).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
    }
  });
});

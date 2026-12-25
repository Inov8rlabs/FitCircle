// Generated activity for the test environments: a small community around the
// fake people, with circles, chat, workouts and streaks. Every random choice
// comes from a fixed seed, so two resets on the same day give the same data.
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), pick: (xs) => xs[Math.floor(next() * xs.length)] };
}

const FIRST = ['Avery', 'Blake', 'Casey', 'Devon', 'Emery', 'Finley', 'Gray', 'Harper', 'Indigo', 'Jules', 'Kai', 'Logan', 'Morgan', 'Noor', 'Oakley', 'Parker', 'Quinn', 'Riley', 'Sage', 'Taylor', 'Umi', 'Val', 'Winter', 'Yael'];
export const CROWD = FIRST.map((name, i) => ({
  key: `crowd-${String(i + 1).padStart(2, '0')}`, name: `${name} Test`, history: 7 + ((i * 11) % 54),
  profile: { gender: null }, crowd: true,
}));

// name, meal, grams, kcal, protein, carbs, fat (per serving)
export const MEALS = [
  ['Greek yogurt with berries', 'breakfast', 300, 380, 22, 48, 10], ['Oatmeal with banana', 'breakfast', 320, 350, 11, 64, 7],
  ['Scrambled eggs on toast', 'breakfast', 220, 420, 25, 30, 22], ['Protein smoothie', 'breakfast', 400, 310, 30, 36, 5],
  ['Chicken quinoa salad', 'lunch', 380, 540, 42, 45, 18], ['Turkey sandwich', 'lunch', 260, 460, 30, 48, 15],
  ['Lentil soup', 'lunch', 400, 330, 19, 50, 6], ['Tofu rice bowl', 'lunch', 420, 510, 24, 68, 15],
  ['Salmon with brown rice', 'dinner', 400, 620, 38, 55, 24], ['Beef stir fry', 'dinner', 420, 590, 40, 44, 26],
  ['Pasta with tomato sauce', 'dinner', 380, 560, 18, 92, 13], ['Vegetable curry', 'dinner', 420, 480, 14, 62, 19],
  ['Apple with peanut butter', 'snack', 180, 260, 7, 30, 14], ['Trail mix', 'snack', 45, 220, 6, 19, 14],
];
const WORKOUTS = [['running', 'cardio', 5200], ['cycling', 'cardio', 14000], ['weight_training', 'strength', null], ['yoga', 'flexibility', null], ['hiking', 'outdoor', 6500]];
const CHAT = ['Morning walk done.', 'Who is in for a run on Saturday?', 'Hit my step goal today!', 'Tried the lentil soup, highly recommend.', 'Rest day for me.', 'Nice work everyone.', 'Back at it after a busy week.', 'New personal best on squats.'];

/** The person's last `history` days. A day is skipped now and then, except for the last `streak` days. */
export function activityFor(p, userId, { localDay, seed, streak }) {
  const r = rng(seed);
  const out = { food: [], water: [], days: [], workouts: [], claims: [] };
  const base = { user_id: userId, is_private: true, visibility: 'private', source: 'manual', metadata: { test_seed: true } };
  let weight = 65 + r.int(0, 25);
  for (let d = p.history; d >= 1; d--) {
    const day = localDay(-d);
    const active = d <= streak || r.next() > 0.18;
    weight -= (r.next() - 0.35) * 0.15;
    if (!active) continue;
    for (const [slot, at] of [['breakfast', '08'], ['lunch', '12'], ['dinner', '19'], ['snack', '16']]) {
      if (slot === 'snack' && r.next() > 0.4) continue;
      const [title, , , calories, protein_g, carbs_g, fat_g] = r.pick(MEALS.filter((m) => m[1] === slot));
      out.food.push({ ...base, entry_type: 'food', logged_at: `${day}T${at}:${String(r.int(0, 59)).padStart(2, '0')}:00-05:00`, entry_date: day, meal_type: slot, title, calories, protein_g, carbs_g, fat_g, nutrition_data: { calories, protein_g, carbs_g, fat_g }, input_method: 'manual', nutrition_source: 'user' });
    }
    for (let i = r.int(1, 4); i > 0; i--) out.water.push({ ...base, entry_type: 'water', logged_at: `${day}T${9 + i * 2}:00:00-05:00`, entry_date: day, water_ml: r.pick([250, 350, 500]), nutrition_data: {} });
    out.days.push({ user_id: userId, tracking_date: day, steps: r.int(3500, 14500), steps_source: 'manual', weight_kg: Number(weight.toFixed(1)), is_public: true });
    out.claims.push({ user_id: userId, claim_date: day, claimed_at: `${day}T20:00:00-05:00`, claim_method: 'manual_entry', timezone: 'America/New_York' });
    if (r.next() < 0.45) {
      const [exercise_type, category, distance_meters] = r.pick(WORKOUTS);
      const duration_minutes = r.int(20, 65);
      out.workouts.push({ user_id: userId, exercise_type, category, duration_minutes, calories_burned: duration_minutes * r.int(5, 10), calories_estimated: true, exercise_date: day, started_at: `${day}T17:30:00-05:00`, source: 'manual', distance_meters, effort_level: r.int(4, 9), is_public: true });
    }
  }
  // Consecutive days ending yesterday: what the streak summary must say.
  const claimed = new Set(out.claims.map((c) => c.claim_date));
  let current = 0;
  while (claimed.has(localDay(-(current + 1)))) current++;
  let longest = 0, run = 0;
  for (let d = p.history; d >= 1; d--) { run = claimed.has(localDay(-d)) ? run + 1 : 0; longest = Math.max(longest, run); }
  out.streak = { user_id: userId, current_streak: current, longest_streak: longest, total_claims: claimed.size, last_claim_date: current ? localDay(-1) : null, last_engagement_date: current ? localDay(-1) : null };
  return out;
}

/** Circles by member key: [owner first]. One is big, one small, one finished, one with only its owner. */
export function circlePlans() {
  const crowd = CROWD.map((c) => c.key);
  return [
    { name: 'Winter Steps', type: 'step_count', code: 'FITTEST01', from: -20, to: 40, visibility: 'public', members: ['pro', 'free', 'trial', 'web-pro', 'lapsed', ...crowd.slice(0, 18)], chat: 40 },
    { name: 'Weekend Movers', type: 'workout_minutes', code: 'FITTEST02', from: -6, to: 24, visibility: 'invite_only', members: ['free', 'pro', ...crowd.slice(18, 21)], chat: 12 },
    { name: 'Autumn Reset', type: 'custom', code: 'FITTEST03', from: -60, to: -10, visibility: 'invite_only', members: ['pro', ...crowd.slice(21, 24)], chat: 6 },
    { name: 'Just Me', type: 'step_count', code: 'FITTEST04', from: -3, to: 27, visibility: 'invite_only', members: ['trial'], chat: 0 },
  ];
}

export function chatFor(plan, circleId, idOf) {
  const r = rng(plan.name.length * 977);
  const rows = Array.from({ length: plan.chat }, () => ({
    fitcircle_id: circleId, sender_id: idOf(r.pick(plan.members)), kind: 'user_text', body: r.pick(CHAT),
    created_at: new Date(Date.now() - r.int(1, 6 * 24 * 60) * 60_000).toISOString(),
  }));
  return rows.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** A small searchable food table; production's 1.9 million rows are not needed for tests. */
export function foodCatalog() {
  return MEALS.map(([name, category, grams, kcal, p, c, f], i) => {
    const per100 = (v) => Number(((v / grams) * 100).toFixed(1));
    return { source: 'usda', source_id: `test-${i + 1}`, name, category, serving_size_g: grams, serving_unit: 'g', calories_per_100g: per100(kcal), protein_per_100g: per100(p), carbs_per_100g: per100(c), fat_per_100g: per100(f), locale: 'en' };
  });
}

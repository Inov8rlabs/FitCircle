-- Rebuild the App Review demo account (fitcircle.user@gmail.com) with a clean,
-- coherent 12-day history ending TODAY (Pacific time, where App Review works).
-- Touches ONLY the demo user's rows and the demo circle. Re-runnable.
--
-- The account KEEPS its reviewer Pro grant (complimentary_grants, 2026-10-05: "full feature
-- access without purchase"), so App Review can use all of Workouts: the saved "Home Dumbbell 3x"
-- plan with today's session ready to start, above 5 finished guided sessions. The daily cron (DemoAccountService.refresh) slides every dated row forward,
-- the workout rows included.
-- The blocks between `-- @name-begin` / `-- @name-end` markers are checked against the
-- template and the PR engine by apps/web/__tests__/unit/scripts/demo-account-rebuild.test.ts:
-- change the sets and the test prints the PR rows to paste.
do $$
declare
  uid    uuid := '47476150-a984-4431-a89a-7cc8085adfe6';
  circle uuid := 'dc69b1b5-9fb6-4f50-8f5f-0f1776af82be';
  tz     text := 'America/Los_Angeles';
  t      date := (now() at time zone 'America/Los_Angeles')::date;
  span   int  := 12;              -- days of history, all claimed: streak = 12
  breakfasts text[] := array['Greek yogurt with berries and granola','Oatmeal with banana and walnuts','Scrambled eggs on whole-grain toast','Spinach and mushroom omelette','Overnight oats with chia and mango','Avocado toast with a poached egg','Protein smoothie with peanut butter'];
  b_macros   int[]  := array[380,22,48,10,  410,14,62,13,  390,24,30,19,  340,26,9,22,  420,18,58,13,  430,17,36,24,  360,30,34,11];
  lunches    text[] := array['Grilled chicken salad with quinoa','Turkey and avocado wrap','Lentil soup with sourdough','Tuna poke bowl with brown rice','Chicken burrito bowl','Tofu stir-fry with vegetables','Mediterranean chickpea bowl'];
  l_macros   int[]  := array[540,42,45,18,  520,34,48,20,  470,24,68,10,  560,38,62,16,  610,40,66,19,  480,28,44,21,  530,22,64,20];
  dinners    text[] := array['Salmon, roasted vegetables and brown rice','Chicken stir-fry with jasmine rice','Whole-wheat pasta with turkey bolognese','Shrimp tacos with cabbage slaw','Beef and broccoli with rice','Baked cod, sweet potato and green beans','Vegetable curry with basmati rice'];
  d_macros   int[]  := array[620,38,55,24,  640,44,68,18,  660,40,78,19,  580,36,58,21,  650,42,60,25,  540,41,52,14,  600,20,84,19];
  snacks     text[] := array['Apple with almond butter','Cottage cheese with pineapple','Hummus with carrot sticks','Protein bar','Handful of mixed nuts'];
  s_macros   int[]  := array[210,5,25,11,  180,16,18,4,  190,6,20,10,  220,20,23,7,  200,6,8,17];
  steps_by_day int[] := array[1840,9412,11276,7930,10544,8621,12308,6954,9875,10190,8342,11020]; -- index 1 = today (morning so far)
  weights numeric[]  := array[74.2,74.3,74.3,74.5,74.4,74.6,74.7,74.7,74.9,75.0,75.1,75.2];     -- index 1 = today
  off int; dd date; i int; bid uuid; cid uuid; eid uuid; shift_days int;
  ex record;
  plan_start int := 11;           -- the plan was started (and Day A done) 11 days ago
  pid uuid; plan_created timestamptz; n_missing int;
begin
  if not exists (select 1 from profiles where id = uid and email = 'fitcircle.user@gmail.com') then
    raise exception 'demo profile not found — refusing to run';
  end if;

  -- 0. Pro stays on: the reviewer grant is never touched here (the review notes explain the
  --    Pro gates free users see). Refuse to run if it has gone, so a rebuild can't silently
  --    leave App Review on a free account.
  if not exists (select 1 from complimentary_grants where user_id = uid and revoked_at is null) then
    raise exception 'demo account has no active complimentary grant: restore it before rebuilding';
  end if;

  -- 1. Clear the demo user's activity rows (exercise_logs cascade to workout_exercises,
  --    exercise_sets and personal_records; workout_plans to plan_days, plan_exercises and
  --    Fitzy proposals).
  delete from engagement_activities where user_id = uid;
  delete from streak_claims         where user_id = uid;
  delete from plate_scores          where user_id = uid;   -- cached scores; recomputed on view
  delete from exercise_logs         where user_id = uid;
  delete from daily_tracking        where user_id = uid;
  delete from food_log_entries      where user_id = uid;
  delete from personal_records      where user_id = uid;
  delete from exercise_progress     where user_id = uid;   -- engine state; seeded from history when needed
  delete from workout_weekly_recaps where user_id = uid;   -- cached per week
  delete from fitzy_training_proposals where user_id = uid;
  delete from workout_plans         where user_id = uid;
  delete from training_profiles     where user_id = uid;
  delete from workout_access_state  where user_id = uid;   -- clean access state (Pro via the grant)

  -- 2. One day at a time, oldest first.
  for off in reverse (span - 1)..0 loop
    dd := t - off;
    i  := (span - 1 - off);          -- 0 for the oldest day

    -- Breakfast (every day, including today).
    bid := gen_random_uuid();
    insert into food_log_entries (id, user_id, entry_type, logged_at, entry_date, meal_type, title, nutrition_data, is_private, visibility, source, input_method, nutrition_source, calories, protein_g, carbs_g, fat_g, created_at, updated_at)
    values (bid, uid, 'food', (dd + time '07:40' + make_interval(mins => (i * 7) % 35)) at time zone tz, dd, 'breakfast',
            breakfasts[1 + i % 7],
            jsonb_build_object('calories', b_macros[1 + 4*(i%7)], 'protein_g', b_macros[2 + 4*(i%7)], 'carbs_g', b_macros[3 + 4*(i%7)], 'fat_g', b_macros[4 + 4*(i%7)]),
            false, 'circle', 'manual', 'manual', 'user',
            b_macros[1 + 4*(i%7)], b_macros[2 + 4*(i%7)], b_macros[3 + 4*(i%7)], b_macros[4 + 4*(i%7)],
            (dd + time '07:42' + make_interval(mins => (i * 7) % 35)) at time zone tz, now());
    insert into food_log_entries (user_id, entry_type, logged_at, entry_date, water_ml, nutrition_data, is_private, visibility, source, created_at, updated_at)
    values (uid, 'water', (dd + time '07:15') at time zone tz, dd, 500, '{}'::jsonb, false, 'circle', 'manual', (dd + time '07:15') at time zone tz, now());

    if off > 0 then   -- earlier days are complete days
      insert into food_log_entries (user_id, entry_type, logged_at, entry_date, meal_type, title, nutrition_data, is_private, visibility, source, input_method, nutrition_source, calories, protein_g, carbs_g, fat_g, created_at, updated_at)
      values
       (uid, 'food', (dd + time '12:20' + make_interval(mins => (i * 11) % 40)) at time zone tz, dd, 'lunch', lunches[1 + (i + 2) % 7],
        jsonb_build_object('calories', l_macros[1 + 4*((i+2)%7)], 'protein_g', l_macros[2 + 4*((i+2)%7)], 'carbs_g', l_macros[3 + 4*((i+2)%7)], 'fat_g', l_macros[4 + 4*((i+2)%7)]),
        false, 'circle', 'manual', 'manual', 'user', l_macros[1 + 4*((i+2)%7)], l_macros[2 + 4*((i+2)%7)], l_macros[3 + 4*((i+2)%7)], l_macros[4 + 4*((i+2)%7)],
        (dd + time '12:22' + make_interval(mins => (i * 11) % 40)) at time zone tz, now()),
       (uid, 'food', (dd + time '15:30' + make_interval(mins => (i * 13) % 30)) at time zone tz, dd, 'snack', snacks[1 + i % 5],
        jsonb_build_object('calories', s_macros[1 + 4*(i%5)], 'protein_g', s_macros[2 + 4*(i%5)], 'carbs_g', s_macros[3 + 4*(i%5)], 'fat_g', s_macros[4 + 4*(i%5)]),
        false, 'circle', 'manual', 'manual', 'user', s_macros[1 + 4*(i%5)], s_macros[2 + 4*(i%5)], s_macros[3 + 4*(i%5)], s_macros[4 + 4*(i%5)],
        (dd + time '15:31' + make_interval(mins => (i * 13) % 30)) at time zone tz, now()),
       (uid, 'food', (dd + time '18:50' + make_interval(mins => (i * 9) % 45)) at time zone tz, dd, 'dinner', dinners[1 + (i + 4) % 7],
        jsonb_build_object('calories', d_macros[1 + 4*((i+4)%7)], 'protein_g', d_macros[2 + 4*((i+4)%7)], 'carbs_g', d_macros[3 + 4*((i+4)%7)], 'fat_g', d_macros[4 + 4*((i+4)%7)]),
        false, 'circle', 'manual', 'manual', 'user', d_macros[1 + 4*((i+4)%7)], d_macros[2 + 4*((i+4)%7)], d_macros[3 + 4*((i+4)%7)], d_macros[4 + 4*((i+4)%7)],
        (dd + time '18:52' + make_interval(mins => (i * 9) % 45)) at time zone tz, now());
      insert into food_log_entries (user_id, entry_type, logged_at, entry_date, water_ml, nutrition_data, is_private, visibility, source, created_at, updated_at)
      values
       (uid, 'water', (dd + time '10:30') at time zone tz, dd, 500, '{}'::jsonb, false, 'circle', 'manual', (dd + time '10:30') at time zone tz, now()),
       (uid, 'water', (dd + time '13:45') at time zone tz, dd, 500, '{}'::jsonb, false, 'circle', 'manual', (dd + time '13:45') at time zone tz, now()),
       (uid, 'water', (dd + time '16:40') at time zone tz, dd, 500, '{}'::jsonb, false, 'circle', 'manual', (dd + time '16:40') at time zone tz, now()),
       (uid, 'water', (dd + time '20:10') at time zone tz, dd, 350 + 50 * (i % 4), '{}'::jsonb, false, 'circle', 'manual', (dd + time '20:10') at time zone tz, now());
    end if;

    -- Steps, weight, mood for the day.
    insert into daily_tracking (user_id, tracking_date, steps, steps_source, weight_kg, mood_score, energy_level, streak_day, is_public, created_at, updated_at)
    values (uid, dd, steps_by_day[off + 1], 'manual', weights[off + 1], 7 + (i % 3), 6 + (i % 4), i + 1, true,
            (dd + time '07:20') at time zone tz, now());

    -- Streak claim for the day, earned by the breakfast log.
    cid := gen_random_uuid();
    insert into streak_claims (id, user_id, claim_date, claimed_at, claim_method, timezone, health_data_synced, metadata, created_at)
    values (cid, uid, dd, (dd + time '07:42' + make_interval(mins => (i * 7) % 35)) at time zone tz, 'manual_entry', tz, true,
            jsonb_build_object('source', 'food_log', 'reference_id', bid,
              'health_data', jsonb_build_object('has_food_log', true, 'has_beverage_log', true, 'has_exercise_log', false, 'has_steps', true, 'has_weight', true, 'has_mood', true, 'has_energy', true)),
            (dd + time '07:42' + make_interval(mins => (i * 7) % 35)) at time zone tz);
    insert into engagement_activities (user_id, activity_date, activity_type, reference_id, metadata, created_at)
    values (uid, dd, 'circle_checkin', cid, '{}'::jsonb, (dd + time '07:42' + make_interval(mins => (i * 7) % 35)) at time zone tz);
  end loop;

  -- 3. Cardio logged by hand: a believable week and a half, none today yet. Strength
  --    training is the guided sessions of step 3b.
  for ex in
    select * from (values
      (1,  'running',          'cardio',   34, 338, 5200::numeric, time '06:45', 7, 'outdoor'),
      (3,  'cycling',          'cardio',   52, 455, 18400,         time '07:05', 6, 'outdoor'),
      (5,  'walking',          'cardio',   41, 172, 3600,          time '12:35', 4, 'outdoor'),
      (8,  'running',          'cardio',   29, 292, 4500,          time '06:50', 7, 'outdoor'),
      (10, 'walking',          'cardio',   38, 160, 3300,          time '12:40', 3, 'outdoor')
    ) as w(day_off, etype, cat, mins, kcal, dist, at_time, effort, loc)
  loop
    dd  := t - ex.day_off;
    eid := gen_random_uuid();
    insert into exercise_logs (id, user_id, exercise_type, category, duration_minutes, calories_burned, calories_estimated, exercise_date, started_at, source, distance_meters, effort_level, location_type, workout_companion, is_indoor, is_public, is_deleted, counts_as_checkin, created_at, updated_at)
    values (eid, uid, ex.etype, ex.cat, ex.mins, ex.kcal, true, dd, (dd + ex.at_time) at time zone tz, 'manual', ex.dist, ex.effort, ex.loc, 'solo',
            ex.loc in ('gym', 'home'), true, false, true, (dd + ex.at_time + make_interval(mins => ex.mins + 3)) at time zone tz, now());
    insert into engagement_activities (user_id, activity_date, activity_type, reference_id, metadata, created_at)
    values (uid, dd, 'exercise_log', eid, '{}'::jsonb, (dd + ex.at_time + make_interval(mins => ex.mins + 3)) at time zone tz);
    update streak_claims
       set metadata = jsonb_set(metadata, '{health_data,has_exercise_log}', 'true'::jsonb)
     where user_id = uid and claim_date = dd;
  end loop;

  -- 3b. Guided workouts (1.2.0). Training profile (home: dumbbells + bench), the active plan
  --     "Home Dumbbell 3x" exactly as template home_dumbbell_3x v1 builds it for that profile
  --     (nothing substituted), and 5 finished live sessions in rotation order A B C A B, so
  --     Today is Day C, ready to start. Rows look like the session API writes
  --     them: summary null (built on read), sets without completed_at (PR dates and recovery
  --     fall back to the session's ended_at, which the daily cron shifts), PR rows as the
  --     finish step records them (engine/prs.ts; the test keeps the table honest).
  drop table if exists demo_plan, demo_sessions, demo_sets, demo_we, demo_prs;   -- a re-run in one transaction
  plan_created := ((t - plan_start) + time '17:40') at time zone tz;
  insert into training_profiles (user_id, goal, experience, days_per_week, schedule_mode, weekdays, session_minutes,
                                 preferred_time, reminders_enabled, timezone, equipment_profiles, active_equipment_profile,
                                 limitations, parq, clearance_acknowledged_at, completed_at, created_at, updated_at)
  values (uid, 'general_fitness', 'intermediate', 3, 'rotation', '{}', 45, null, false, tz,
          '[{"key":"gym","equipment":["barbell","dumbbell","kettlebell","cable","machine","smith","bench","pull_up_bar","band","bodyweight","cardio_machine","other"]},
            {"key":"home","equipment":["dumbbell","bench","band","bodyweight"]},
            {"key":"travel","equipment":["band","bodyweight"]}]'::jsonb,
          'home', '{}',
          jsonb_build_object(
            'answers', jsonb_build_object('heart_condition', false, 'chest_pain', false, 'dizziness', false, 'doctor_limited', false,
                                          'bone_joint', false, 'bp_medication', false, 'pregnant', false),
            'needs_clearance', false,
            'answered_at', to_char(plan_created at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
          null, plan_created, plan_created, now());

  pid := gen_random_uuid();
  insert into workout_plans (id, user_id, name, source, template_key, template_version, goal, status, schedule_mode,
                             rotation_index, block_weeks, deload_every_weeks, started_on, version, created_at, updated_at)
  values (pid, uid, 'Home Dumbbell 3x', 'template', 'home_dumbbell_3x', 1, 'general_fitness', 'active', 'rotation',
          0, 6, 6, t - plan_start, 1, plan_created, plan_created);
  insert into plan_days (plan_id, position, name, created_at, updated_at)
  select pid, d.pos, d.name, plan_created, plan_created
    from (values (0, 'Day A'), (1, 'Day B'), (2, 'Day C')) as d(pos, name);

  create temp table demo_plan (day smallint, pos smallint, slug text, sets smallint, rep_min smallint, rep_max smallint,
                               secs int, rir numeric, rest int, rule text, main boolean,
                               id uuid not null default gen_random_uuid(), exercise_id uuid) on commit drop;
  insert into demo_plan (day, pos, slug, sets, rep_min, rep_max, secs, rir, rest, rule, main) values
    -- @plan-begin (day, position, slug, sets, rep_min, rep_max, target_seconds, rir, rest, rule, main)
    (0, 0, 'goblet-squat',                        3,  8, 12, null, 2,  90, 'double',   true),
    (0, 1, 'dumbbell-bench-press',                3,  8, 12, null, 2,  90, 'double',   true),
    (0, 2, 'single-arm-dumbbell-row',             3,  8, 12, null, 2,  75, 'double',   false),
    (0, 3, 'dumbbell-lateral-raise',              2, 12, 15, null, 1,  60, 'double',   false),
    (0, 4, 'dead-bug',                            2,  8, 10, null, 2,  45, 'reps',     false),
    (1, 0, 'dumbbell-romanian-deadlift',          3,  8, 12, null, 2,  90, 'double',   true),
    (1, 1, 'dumbbell-shoulder-press',             3,  8, 12, null, 2,  90, 'double',   true),
    (1, 2, 'dumbbell-row',                        3, 10, 12, null, 2,  75, 'double',   false),
    (1, 3, 'reverse-lunge',                       3,  8, 10, null, 2,  75, 'double',   false),
    (1, 4, 'dumbbell-curl',                       2, 10, 15, null, 1,  60, 'double',   false),
    (2, 0, 'bulgarian-split-squat',               3,  8, 10, null, 2,  90, 'double',   true),
    (2, 1, 'push-up',                             3,  8, 15, null, 2,  75, 'reps',     true),
    (2, 2, 'dumbbell-row',                        3, 10, 12, null, 2,  75, 'double',   false),
    (2, 3, 'glute-bridge',                        3, 12, 15, null, 2,  60, 'reps',     false),
    (2, 4, 'overhead-dumbbell-triceps-extension', 2, 10, 15, null, 1,  60, 'double',   false),
    (2, 5, 'plank',                               2, null, null, 30, 2, 45, 'duration', false)
    -- @plan-end
  ;
  update demo_plan p set exercise_id = e.id
    from exercises e
   where e.slug = p.slug and e.is_custom = false and e.created_by is null and coalesce(e.is_deleted, false) = false;
  select count(*) into n_missing from demo_plan where exercise_id is null;
  if n_missing > 0 then
    raise exception 'demo plan: % global exercise(s) missing: %', n_missing,
      (select string_agg(slug, ', ') from demo_plan where exercise_id is null);
  end if;
  insert into plan_exercises (id, plan_day_id, exercise_id, position, target_sets, rep_min, rep_max, target_seconds,
                              target_rir, rest_seconds, progression_rule, is_main, created_at, updated_at)
  select p.id, d.id, p.exercise_id, p.pos, p.sets, p.rep_min, p.rep_max, p.secs, p.rir, p.rest, p.rule, p.main,
         plan_created, plan_created
    from demo_plan p join plan_days d on d.plan_id = pid and d.position = p.day;

  create temp table demo_sessions (n smallint, day_off int, plan_day smallint, start_at time, mins int, effort smallint,
                                   id uuid not null default gen_random_uuid(),
                                   csid uuid not null default gen_random_uuid()) on commit drop;
  insert into demo_sessions (n, day_off, plan_day, start_at, mins, effort) values
    -- @sessions-begin (session, days ago, plan day, start, minutes, perceived effort 1-5)
    (1, 11, 0, '18:05', 46, 3),
    (2,  9, 1, '18:10', 44, 3),
    (3,  6, 2, '17:50', 48, 4),
    (4,  4, 0, '18:00', 47, 3),
    (5,  2, 1, '18:15', 45, 4)
    -- @sessions-end
  ;
  create temp table demo_sets (session smallint, pos smallint, set_no smallint, reps int, kg numeric, secs int,
                               id uuid not null default gen_random_uuid()) on commit drop;
  insert into demo_sets (session, pos, set_no, reps, kg, secs) values
    -- @sets-begin (session, plan position, set, reps, kg per dumbbell, seconds)
    (1, 0, 1, 12, 16, null), (1, 0, 2, 12, 16, null), (1, 0, 3, 11, 16, null),   -- goblet squat
    (1, 1, 1, 12, 14, null), (1, 1, 2, 11, 14, null), (1, 1, 3, 10, 14, null),   -- dumbbell bench press
    (1, 2, 1, 12, 16, null), (1, 2, 2, 12, 16, null), (1, 2, 3, 11, 16, null),   -- single-arm row
    (1, 3, 1, 15,  6, null), (1, 3, 2, 13,  6, null),                            -- lateral raise
    (1, 4, 1, 10, null, null), (1, 4, 2, 9, null, null),                         -- dead bug
    (2, 0, 1, 12, 20, null), (2, 0, 2, 12, 20, null), (2, 0, 3, 11, 20, null),   -- dumbbell RDL
    (2, 1, 1, 10, 12, null), (2, 1, 2,  9, 12, null), (2, 1, 3,  8, 12, null),   -- shoulder press
    (2, 2, 1, 12, 18, null), (2, 2, 2, 11, 18, null), (2, 2, 3, 10, 18, null),   -- dumbbell row
    (2, 3, 1, 10, 10, null), (2, 3, 2, 10, 10, null), (2, 3, 3,  9, 10, null),   -- reverse lunge
    (2, 4, 1, 12, 10, null), (2, 4, 2, 11, 10, null),                            -- curl
    (3, 0, 1, 10, 10, null), (3, 0, 2,  9, 10, null), (3, 0, 3,  9, 10, null),   -- Bulgarian split squat
    (3, 1, 1, 15, null, null), (3, 1, 2, 13, null, null), (3, 1, 3, 12, null, null), -- push-up
    (3, 2, 1, 12, 18, null), (3, 2, 2, 12, 18, null), (3, 2, 3, 12, 18, null),   -- dumbbell row
    (3, 3, 1, 15, null, null), (3, 3, 2, 15, null, null), (3, 3, 3, 14, null, null), -- glute bridge
    (3, 4, 1, 13, 12, null), (3, 4, 2, 12, 12, null),                            -- overhead triceps extension
    (3, 5, 1, null, null, 45), (3, 5, 2, null, null, 40),                        -- plank
    (4, 0, 1, 11, 18, null), (4, 0, 2, 10, 18, null), (4, 0, 3, 10, 18, null),   -- goblet squat
    (4, 1, 1, 10, 16, null), (4, 1, 2,  9, 16, null), (4, 1, 3,  9, 16, null),   -- dumbbell bench press
    (4, 2, 1, 10, 18, null), (4, 2, 2, 10, 18, null), (4, 2, 3,  9, 18, null),   -- single-arm row
    (4, 3, 1, 15,  6, null), (4, 3, 2, 15,  6, null),                            -- lateral raise
    (4, 4, 1, 10, null, null), (4, 4, 2, 10, null, null),                        -- dead bug
    (5, 0, 1, 11, 22, null), (5, 0, 2, 10, 22, null), (5, 0, 3, 10, 22, null),   -- dumbbell RDL
    (5, 1, 1, 12, 12, null), (5, 1, 2, 11, 12, null), (5, 1, 3, 10, 12, null),   -- shoulder press
    (5, 2, 1, 11, 20, null), (5, 2, 2, 10, 20, null), (5, 2, 3, 10, 20, null),   -- dumbbell row
    (5, 3, 1,  9, 12, null), (5, 3, 2,  9, 12, null), (5, 3, 3,  8, 12, null),   -- reverse lunge
    (5, 4, 1, 14, 10, null), (5, 4, 2, 13, 10, null)                             -- curl
    -- @sets-end
  ;

  insert into exercise_logs (id, user_id, client_session_id, status, is_deleted, session_mode, plan_id, plan_day_id,
                             exercise_type, category, duration_minutes, exercise_date, started_at, ended_at, last_activity_at,
                             source, has_exercise_log, counts_as_checkin, is_public, body_areas, perceived_effort, effort_level,
                             calories_burned, calories_estimated, created_at, updated_at)
  select s.id, uid, s.csid, 'completed', false, 'plan', pid, d.id,
         'strengthTraining', 'strength', s.mins, t - s.day_off,
         ((t - s.day_off) + s.start_at) at time zone tz,
         ((t - s.day_off) + s.start_at + make_interval(mins => s.mins)) at time zone tz,
         ((t - s.day_off) + s.start_at + make_interval(mins => s.mins)) at time zone tz,
         'manual', true, s.mins >= 10, true,
         (select coalesce(array_agg(distinct a.area order by a.area), array['fullBody'])
            from demo_plan p
            join exercises e on e.id = p.exercise_id
            cross join lateral unnest(e.primary_muscle_groups || e.secondary_muscle_groups) as m(muscle)
            join (values ('chest', 'chest'), ('front_delts', 'shoulders'), ('side_delts', 'shoulders'), ('rear_delts', 'shoulders'),
                         ('lats', 'back'), ('upper_back', 'back'), ('traps', 'back'), ('lower_back', 'back'),
                         ('biceps', 'arms'), ('triceps', 'arms'), ('forearms', 'arms'), ('abs', 'core'), ('obliques', 'core'),
                         ('glutes', 'glutes'), ('quads', 'legs'), ('hamstrings', 'legs'), ('adductors', 'legs'),
                         ('abductors', 'legs'), ('calves', 'legs')) as a(muscle, area) on a.muscle = m.muscle
           where p.day = s.plan_day),
         s.effort, s.effort * 2,
         round(5.0 * weights[s.day_off + 1] * s.mins / 60.0),   -- ExerciseService.estimateCalories (MET 5)
         true,
         ((t - s.day_off) + s.start_at + make_interval(mins => s.mins + 1)) at time zone tz, now()
    from demo_sessions s join plan_days d on d.plan_id = pid and d.position = s.plan_day;

  create temp table demo_we on commit drop as
    select s.n as session, p.pos, gen_random_uuid() as id, s.id as log_id, p.exercise_id, p.id as plan_exercise_id, p.rest
      from demo_sessions s join demo_plan p on p.day = s.plan_day
     where exists (select 1 from demo_sets x where x.session = s.n and x.pos = p.pos);
  if exists (select 1 from demo_sets x where not exists (select 1 from demo_we w where w.session = x.session and w.pos = x.pos)) then
    raise exception 'demo sets: a set points at no exercise of its session''s plan day';
  end if;
  insert into workout_exercises (id, exercise_log_id, exercise_id, position, rest_seconds, plan_exercise_id, effort, created_at, updated_at)
  select w.id, w.log_id, w.exercise_id, w.pos, w.rest, w.plan_exercise_id, 'solid', l.ended_at, now()
    from demo_we w join exercise_logs l on l.id = w.log_id;
  insert into exercise_sets (id, workout_exercise_id, set_number, set_type, reps, weight_kg, duration_seconds,
                             is_completed, completed_at, pain_flag, created_at, updated_at)
  select x.id, w.id, x.set_no, 'normal', x.reps, x.kg, x.secs, true, null, false, l.ended_at, now()
    from demo_sets x
    join demo_we w on w.session = x.session and w.pos = x.pos
    join exercise_logs l on l.id = w.log_id;
  -- Rollups as the finish step computes them (rollupsFor: volume = reps × kg of loaded working sets).
  update exercise_logs l
     set exercise_count = r.n_ex, total_sets = r.n_sets, total_volume_kg = r.vol
    from (select we.exercise_log_id, count(distinct we.id) as n_ex, count(es.id) as n_sets,
                 coalesce(sum(es.reps * es.weight_kg) filter (where es.reps is not null and es.weight_kg is not null), 0) as vol
            from workout_exercises we join exercise_sets es on es.workout_exercise_id = we.id
           where we.exercise_log_id in (select id from demo_sessions)
           group by we.exercise_log_id) r
   where l.id = r.exercise_log_id;
  -- Rotation advances at finish: the day after the newest session's day.
  update workout_plans
     set rotation_index = ((select plan_day from demo_sessions order by day_off limit 1) + 1) % 3
   where id = pid;

  create temp table demo_prs (session smallint, slug text, kind text, value numeric, kg numeric, reps int,
                              previous_value numeric, set_no smallint) on commit drop;
  insert into demo_prs (session, slug, kind, value, kg, reps, previous_value, set_no) values
    -- @prs-begin (session, slug, kind, value, weight_kg, reps, previous_value, set; previous null = baseline)
    (1, 'dead-bug', 'reps_at_weight', 10, 0, 10, null, 1),
    (1, 'dumbbell-bench-press', 'e1rm', 18.67, 14, 10, null, 3),
    (1, 'dumbbell-bench-press', 'reps_at_weight', 12, 14, 12, null, 1),
    (1, 'dumbbell-bench-press', 'volume', 462, null, null, null, null),
    (1, 'dumbbell-bench-press', 'weight', 14, 14, 12, null, 1),
    (1, 'dumbbell-lateral-raise', 'reps_at_weight', 15, 6, 15, null, 1),
    (1, 'dumbbell-lateral-raise', 'volume', 168, null, null, null, null),
    (1, 'dumbbell-lateral-raise', 'weight', 6, 6, 15, null, 1),
    (1, 'goblet-squat', 'reps_at_weight', 12, 16, 12, null, 1),
    (1, 'goblet-squat', 'volume', 560, null, null, null, null),
    (1, 'goblet-squat', 'weight', 16, 16, 12, null, 1),
    (1, 'single-arm-dumbbell-row', 'reps_at_weight', 12, 16, 12, null, 1),
    (1, 'single-arm-dumbbell-row', 'volume', 560, null, null, null, null),
    (1, 'single-arm-dumbbell-row', 'weight', 16, 16, 12, null, 1),
    (2, 'dumbbell-curl', 'reps_at_weight', 12, 10, 12, null, 1),
    (2, 'dumbbell-curl', 'volume', 230, null, null, null, null),
    (2, 'dumbbell-curl', 'weight', 10, 10, 12, null, 1),
    (2, 'dumbbell-romanian-deadlift', 'reps_at_weight', 12, 20, 12, null, 1),
    (2, 'dumbbell-romanian-deadlift', 'volume', 700, null, null, null, null),
    (2, 'dumbbell-romanian-deadlift', 'weight', 20, 20, 12, null, 1),
    (2, 'dumbbell-row', 'e1rm', 24, 18, 10, null, 3),
    (2, 'dumbbell-row', 'reps_at_weight', 12, 18, 12, null, 1),
    (2, 'dumbbell-row', 'volume', 594, null, null, null, null),
    (2, 'dumbbell-row', 'weight', 18, 18, 12, null, 1),
    (2, 'dumbbell-shoulder-press', 'e1rm', 16, 12, 10, null, 1),
    (2, 'dumbbell-shoulder-press', 'reps_at_weight', 10, 12, 10, null, 1),
    (2, 'dumbbell-shoulder-press', 'volume', 324, null, null, null, null),
    (2, 'dumbbell-shoulder-press', 'weight', 12, 12, 10, null, 1),
    (2, 'reverse-lunge', 'e1rm', 13.33, 10, 10, null, 1),
    (2, 'reverse-lunge', 'reps_at_weight', 10, 10, 10, null, 1),
    (2, 'reverse-lunge', 'volume', 290, null, null, null, null),
    (2, 'reverse-lunge', 'weight', 10, 10, 10, null, 1),
    (3, 'bulgarian-split-squat', 'e1rm', 13.33, 10, 10, null, 1),
    (3, 'bulgarian-split-squat', 'reps_at_weight', 10, 10, 10, null, 1),
    (3, 'bulgarian-split-squat', 'volume', 280, null, null, null, null),
    (3, 'bulgarian-split-squat', 'weight', 10, 10, 10, null, 1),
    (3, 'dumbbell-row', 'volume', 648, null, null, 594, null),
    (3, 'glute-bridge', 'reps_at_weight', 15, 0, 15, null, 1),
    (3, 'overhead-dumbbell-triceps-extension', 'reps_at_weight', 13, 12, 13, null, 1),
    (3, 'overhead-dumbbell-triceps-extension', 'volume', 300, null, null, null, null),
    (3, 'overhead-dumbbell-triceps-extension', 'weight', 12, 12, 13, null, 1),
    (3, 'plank', 'duration', 45, null, null, null, 1),
    (3, 'push-up', 'reps_at_weight', 15, 0, 15, null, 1),
    (4, 'dumbbell-bench-press', 'e1rm', 21.33, 16, 10, 18.67, 1),
    (4, 'dumbbell-bench-press', 'reps_at_weight', 10, 16, 10, 0, 1),
    (4, 'dumbbell-bench-press', 'weight', 16, 16, 10, 14, 1),
    (4, 'dumbbell-lateral-raise', 'volume', 180, null, null, 168, null),
    (4, 'goblet-squat', 'e1rm', 24, 18, 10, null, 2),
    (4, 'goblet-squat', 'reps_at_weight', 11, 18, 11, 0, 1),
    (4, 'goblet-squat', 'weight', 18, 18, 11, 16, 1),
    (4, 'single-arm-dumbbell-row', 'e1rm', 24, 18, 10, null, 1),
    (4, 'single-arm-dumbbell-row', 'reps_at_weight', 10, 18, 10, 0, 1),
    (4, 'single-arm-dumbbell-row', 'weight', 18, 18, 10, 16, 1),
    (5, 'dumbbell-curl', 'reps_at_weight', 14, 10, 14, 12, 1),
    (5, 'dumbbell-curl', 'volume', 270, null, null, 230, null),
    (5, 'dumbbell-romanian-deadlift', 'e1rm', 29.33, 22, 10, null, 2),
    (5, 'dumbbell-romanian-deadlift', 'reps_at_weight', 11, 22, 11, 0, 1),
    (5, 'dumbbell-romanian-deadlift', 'weight', 22, 22, 11, 20, 1),
    (5, 'dumbbell-row', 'e1rm', 26.67, 20, 10, 24, 2),
    (5, 'dumbbell-row', 'reps_at_weight', 11, 20, 11, 0, 1),
    (5, 'dumbbell-row', 'weight', 20, 20, 11, 18, 1),
    (5, 'dumbbell-shoulder-press', 'reps_at_weight', 12, 12, 12, 10, 1),
    (5, 'dumbbell-shoulder-press', 'volume', 396, null, null, 324, null),
    (5, 'reverse-lunge', 'e1rm', 15.6, 12, 9, 13.33, 1),
    (5, 'reverse-lunge', 'reps_at_weight', 9, 12, 9, 0, 1),
    (5, 'reverse-lunge', 'volume', 312, null, null, 290, null),
    (5, 'reverse-lunge', 'weight', 12, 12, 9, 10, 1)
    -- @prs-end
  ;
  insert into personal_records (user_id, exercise_id, kind, value, weight_kg, reps, previous_value, set_id,
                                exercise_log_id, achieved_at, is_backfill, created_at)
  select uid, p.exercise_id, r.kind, r.value, r.kg, r.reps, r.previous_value, x.id, s.id, l.ended_at, false, l.ended_at
    from demo_prs r
    join demo_sessions s on s.n = r.session
    join exercise_logs l on l.id = s.id
    join demo_plan p on p.day = s.plan_day and p.slug = r.slug
    left join demo_sets x on x.session = r.session and x.pos = p.pos and x.set_no = r.set_no;

  insert into engagement_activities (user_id, activity_date, activity_type, reference_id, metadata, created_at)
  select uid, l.exercise_date, 'exercise_log', l.id, '{}'::jsonb, l.created_at
    from exercise_logs l where l.id in (select id from demo_sessions);
  update streak_claims
     set metadata = jsonb_set(metadata, '{health_data,has_exercise_log}', 'true'::jsonb)
   where user_id = uid and claim_date in (select t - day_off from demo_sessions);

  -- 4. Streak summary rows, consistent with the 12 claims above.
  update engagement_streaks
     set current_streak = span, longest_streak = span, total_claims = span,
         last_claim_date = t, last_engagement_date = t,
         paused = false, pause_start_date = null, pause_end_date = null,
         shields_available = 1, shields_used = 0,
         grace_day_used_this_week = false,
         grace_day_week_start = date_trunc('week', t::timestamp)::date
   where user_id = uid;
  -- One shield, earned at the 7-day mark of this run.
  update streak_shields set available_count = 0 where user_id = uid and shield_type <> 'milestone_shield';
  update streak_shields
     set available_count = 1,
         metadata = jsonb_build_object(
           'paid_boundaries', jsonb_build_array('7:' || (t - (span - 7))::text),
           'celebrated_milestone_days', jsonb_build_array((t - (span - 3))::text, (t - (span - 7))::text),
           'last_award_at', to_char(((t - (span - 7)) + time '07:45') at time zone tz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'))
   where user_id = uid and shield_type = 'milestone_shield';

  -- 5. Profile: matches the latest weigh-in and the streak.
  update profiles
     set weight_kg = weights[1], current_streak = span, longest_streak = span,
         timezone = tz, last_active_at = now()
   where id = uid;

  -- 6. Demo circle: keep it running and keep the chat recent.
  update fitcircles
     set end_date = greatest(end_date, (t + 60)::timestamptz), name = 'Step-Up Circle',
         -- App Review joins with the invite code from a second account, long
         -- after the circle's start date.
         allow_late_join = true, late_join_deadline = 3650
   where id = circle;
  update circle_messages set deleted_at = now()
   where fitcircle_id = circle and deleted_at is null and body = 'api probe (ignore)';
  select (t - 1) - max((created_at at time zone tz)::date) into shift_days
    from circle_messages where fitcircle_id = circle and deleted_at is null;
  if shift_days is not null and shift_days > 0 then
    update circle_messages
       set created_at = created_at + make_interval(days => shift_days)
     where fitcircle_id = circle;
  end if;
  update circle_chat_state set last_read_at = now() where user_id = uid;

  raise notice 'demo account rebuilt for % (chat shifted % days)', t, coalesce(shift_days, 0);
end $$;

select jsonb_build_object(
  'today_pt', (now() at time zone 'America/Los_Angeles')::date,
  'food', (select jsonb_build_object('n', count(*), 'min', min(entry_date), 'max', max(entry_date), 'future', count(*) filter (where logged_at > now())) from food_log_entries where user_id = '47476150-a984-4431-a89a-7cc8085adfe6'),
  'today_food', (select jsonb_agg(jsonb_build_object('t', to_char(logged_at at time zone 'America/Los_Angeles', 'HH24:MI'), 'x', coalesce(title, 'water ' || water_ml)) order by logged_at) from food_log_entries where user_id = '47476150-a984-4431-a89a-7cc8085adfe6' and entry_date = (now() at time zone 'America/Los_Angeles')::date),
  'tracking', (select jsonb_build_object('n', count(*), 'min', min(tracking_date), 'max', max(tracking_date), 'w_min', min(weight_kg), 'w_max', max(weight_kg)) from daily_tracking where user_id = '47476150-a984-4431-a89a-7cc8085adfe6'),
  'exercise', (select jsonb_build_object('n', count(*), 'min', min(exercise_date), 'max', max(exercise_date)) from exercise_logs where user_id = '47476150-a984-4431-a89a-7cc8085adfe6'),
  'claims', (select jsonb_build_object('n', count(*), 'min', min(claim_date), 'max', max(claim_date)) from streak_claims where user_id = '47476150-a984-4431-a89a-7cc8085adfe6'),
  'streak', (select jsonb_build_object('cur', current_streak, 'long', longest_streak, 'last', last_claim_date, 'shields', shields_available) from engagement_streaks where user_id = '47476150-a984-4431-a89a-7cc8085adfe6'),
  'tier', (select jsonb_build_object('tier', subscription_tier, 'status', subscription_status, 'platform', subscription_platform,
             'active_grants', (select count(*) from complimentary_grants g where g.user_id = p.id and g.revoked_at is null))
             from profiles p where p.id = '47476150-a984-4431-a89a-7cc8085adfe6'),
  'workouts', (select jsonb_build_object('sessions', count(*), 'min', min(exercise_date), 'max', max(exercise_date),
                 'sets', (select count(*) from exercise_sets es join workout_exercises we on we.id = es.workout_exercise_id
                           join exercise_logs l2 on l2.id = we.exercise_log_id where l2.user_id = '47476150-a984-4431-a89a-7cc8085adfe6'),
                 'prs', (select count(*) filter (where previous_value is not null) from personal_records where user_id = '47476150-a984-4431-a89a-7cc8085adfe6'),
                 'plan', (select jsonb_build_object('name', name, 'status', status, 'rotation_index', rotation_index, 'started_on', started_on)
                            from workout_plans where user_id = '47476150-a984-4431-a89a-7cc8085adfe6' and status = 'active'))
                 from exercise_logs where user_id = '47476150-a984-4431-a89a-7cc8085adfe6' and has_exercise_log and client_session_id is not null),
  'chat', (select jsonb_build_object('n', count(*) filter (where deleted_at is null), 'max', max(created_at) filter (where deleted_at is null)) from circle_messages where fitcircle_id = 'dc69b1b5-9fb6-4f50-8f5f-0f1776af82be'),
  'circle', (select jsonb_build_object('name', name, 'end', end_date) from fitcircles where id = 'dc69b1b5-9fb6-4f50-8f5f-0f1776af82be')
) as v;

'use strict';

// Home-to-home / gym-to-gym "last time" (Pat 01/12/2026). The Home (1 Dumbbell)
// program is a fixed light weight done for high reps, so an exercise's "last
// time" and its "improved" badge must compare a HOME set against the last HOME
// session and a GYM set against the last GYM session. Before this, both used the
// single most recent session of that exercise regardless of context, so a more
// recent, heavier GYM set became the thing a light home set was measured
// against, and a real home rep improvement never showed (the reported bug).
//
// Real in-memory SQLite, not mocks: this is raw SQL across workouts/programs.
process.env.DB_PATH = ':memory:';

const { test } = require('node:test');
const assert = require('node:assert');
const { db, init, programDayIsHome } = require('./db');
const { computeImprovedFlags } = require('./lib/improved');

init();

function makeProfile(name) {
  return Number(db.prepare('INSERT INTO profiles (name, pass_hash, pass_salt, api_key) VALUES (?, ?, ?, ?)')
    .run(name, 'h', 's', `key-${name}-${Math.random()}`).lastInsertRowid);
}
function makeExercise(name) {
  return Number(db.prepare(
    `INSERT INTO exercises (name, muscle_group, is_bodyweight, is_assisted, equipment, weight_mode)
     VALUES (?, 'shoulders', 0, 0, 'dumbbell', 'combined')`).run(`${name} (test)`).lastInsertRowid);
}
// Make a program (home or gym) with a single day holding the exercise, return the day id.
function makeProgramDay(profileId, name, isHome) {
  const pid = Number(db.prepare('INSERT INTO programs (profile_id, name, description, is_home) VALUES (?, ?, ?, ?)')
    .run(profileId, name, '', isHome ? 1 : 0).lastInsertRowid);
  return Number(db.prepare('INSERT INTO program_days (program_id, day_label, day_order) VALUES (?, ?, 1)')
    .run(pid, 'Day').lastInsertRowid);
}
// A finished session on a given program day at a given time, return its row.
function makeSession(profileId, programDayId, startedAt) {
  const id = Number(db.prepare(
    `INSERT INTO workouts (profile_id, program_day_id, started_at, finished_at, created_at)
     VALUES (?, ?, ?, ?, datetime('now'))`).run(profileId, programDayId, startedAt, startedAt).lastInsertRowid);
  return { id, bw_kg: null, started_at: startedAt };
}
function logSet(profileId, workoutId, exerciseId, weight, reps) {
  return Number(db.prepare(
    `INSERT INTO sets (profile_id, workout_id, exercise_id, set_number, weight, weight_unit, reps, is_warmup, logged_at)
     VALUES (?, ?, ?, 1, ?, 'kg', ?, 0, ?)`).run(profileId, workoutId, exerciseId, weight, reps,
       '2026-01-01 00:00:00').lastInsertRowid);
}

test('programDayIsHome: 1 for a home day, 0 for a gym day, 0 for no day', () => {
  const p = makeProfile('ctx');
  const homeDay = makeProgramDay(p, 'Home X', true);
  const gymDay = makeProgramDay(p, 'Gym X', false);
  assert.strictEqual(programDayIsHome(homeDay), 1);
  assert.strictEqual(programDayIsHome(gymDay), 0);
  assert.strictEqual(programDayIsHome(null), 0);
  assert.strictEqual(programDayIsHome(999999), 0); // unknown day
});

test('a home rep improvement is flagged even when a heavier GYM session is more recent', () => {
  const p = makeProfile('home-imp');
  const ex = makeExercise('Lat Raise');
  const homeDay = makeProgramDay(p, 'Home', true);
  const gymDay = makeProgramDay(p, 'Gym', false);

  // Oldest: the previous HOME session, 5 kg x 12.
  const home1 = makeSession(p, homeDay, '2026-11-02 10:00:00');
  logSet(p, home1.id, ex, 5, 12);
  // More recent AND heavier: a GYM session, 20 kg x 8. Under the old logic this
  // was the thing the next home set got compared to, hiding the improvement.
  const gym1 = makeSession(p, gymDay, '2026-11-03 10:00:00');
  logSet(p, gym1.id, ex, 20, 8);

  // Today's HOME session: 5 kg x 14 — a real improvement over last home (12 reps).
  const home2 = makeSession(p, homeDay, '2026-11-04 10:00:00');
  const setId = logSet(p, home2.id, ex, 5, 14);

  const flags = computeImprovedFlags(p, home2, ex);
  assert.ok(flags.get(setId), 'the home set should be flagged as improved vs last HOME session');
  assert.deepStrictEqual(flags.get(setId), { type: 'reps', priorReps: 12 },
    'it compared to the last home session (5kg x 12), not the heavier gym one');
});

test('a gym session compares to the last GYM session, ignoring a more recent home one', () => {
  const p = makeProfile('gym-imp');
  const ex = makeExercise('Shoulder Press');
  const homeDay = makeProgramDay(p, 'Home', true);
  const gymDay = makeProgramDay(p, 'Gym', false);

  // Previous gym session: 20 kg x 8.
  const gym1 = makeSession(p, gymDay, '2026-11-02 10:00:00');
  logSet(p, gym1.id, ex, 20, 8);
  // More recent home session at a light weight — must not become the reference.
  const home1 = makeSession(p, homeDay, '2026-11-03 10:00:00');
  logSet(p, home1.id, ex, 5, 20);

  // Today's gym session: 22.5 kg x 8 — a weight PR over last gym.
  const gym2 = makeSession(p, gymDay, '2026-11-04 10:00:00');
  const setId = logSet(p, gym2.id, ex, 22.5, 8);

  const flags = computeImprovedFlags(p, gym2, ex);
  assert.ok(flags.get(setId), 'the gym set should be flagged as improved vs last GYM session');
  assert.strictEqual(flags.get(setId).type, 'weight');
  assert.strictEqual(flags.get(setId).priorWeight, 20, 'compared to the last gym weight, not the 5kg home set');
});

test('first-ever home session has no prior to compare to (no false improvement)', () => {
  const p = makeProfile('home-first');
  const ex = makeExercise('Curl');
  const homeDay = makeProgramDay(p, 'Home', true);
  const gymDay = makeProgramDay(p, 'Gym', false);
  // Only a gym history exists.
  const gym1 = makeSession(p, gymDay, '2026-11-02 10:00:00');
  logSet(p, gym1.id, ex, 15, 10);
  // First home session ever.
  const home1 = makeSession(p, homeDay, '2026-11-03 10:00:00');
  const setId = logSet(p, home1.id, ex, 5, 12);
  const flags = computeImprovedFlags(p, home1, ex);
  assert.strictEqual(flags.get(setId), undefined, 'no home history yet, so nothing to beat');
});

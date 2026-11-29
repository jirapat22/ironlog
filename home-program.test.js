'use strict';

// The "Home (1 Dumbbell)" program (Pat 29/11/2026): a full-body home workout using one dumbbell + bodyweight.
// It must (a) be handed to every new profile like the other canonical programs, (b) be built entirely from
// exercises that exist in the seeded catalog (a typo'd name would silently drop that exercise), and (c) be
// backfilled onto profiles that already existed, exactly once, without resurrecting other deleted programs.
process.env.DB_PATH = ':memory:';

const { test } = require('node:test');
const assert = require('node:assert');
const { db, init, seedDefaultPrograms } = require('./db');
const accounts = require('./accounts');

init();

const HOME = 'Home (1 Dumbbell)';
const EXPECTED = [
  'Goblet Squat', 'Reverse Lunge', 'One-Arm Dumbbell Row', 'Push-Up', 'Arnold Press',
  'Lateral Raise', 'Dumbbell Curl', 'Overhead Tricep Extension', 'Russian Twist'
];

function newProfile(passcode) {
  const res = accounts.createProfile({ name: 'P' + passcode, passcode, accent_color: '#e8643c' });
  assert.ok(res.profile, `createProfile failed: ${JSON.stringify(res)}`);
  return res.profile.id;
}

function homeExercises(profileId) {
  const prog = db.prepare(`SELECT id FROM programs WHERE profile_id = ? AND name = ?`).get(profileId, HOME);
  if (!prog) return null;
  return db
    .prepare(
      `SELECT e.name AS name, pde.target_sets AS sets, pde.target_reps AS reps
         FROM program_day_exercises pde
         JOIN exercises e ON e.id = pde.exercise_id
         JOIN program_days d ON d.id = pde.program_day_id
        WHERE d.program_id = ? ORDER BY d.day_order, pde.order_index`
    )
    .all(prog.id);
}

test('a new profile gets the Home program with every exercise resolved', () => {
  const id = newProfile('1201');
  const exs = homeExercises(id);
  assert.ok(exs, 'Home program missing for a new profile');
  assert.deepStrictEqual(exs.map((e) => e.name), EXPECTED, 'exercise list or an exercise name is wrong');
  // every exercise resolved to a real catalog row (none silently dropped) and every set/rep target is sane
  for (const e of exs) {
    assert.ok(e.sets >= 1 && e.reps >= 1, `bad target for ${e.name}`);
  }
});

test('home exercises are rep-focused (fixed 5 kg, so progress by reps)', () => {
  const exs = homeExercises(newProfile('1202'));
  // rep targets sit in a higher, rep-progression range rather than the 5-8 strength range
  for (const e of exs) assert.ok(e.reps >= 12, `${e.name} should be rep-focused, got ${e.reps}`);
});

test('re-seeding does not duplicate the Home program', () => {
  const id = newProfile('1203');
  seedDefaultPrograms(id);
  seedDefaultPrograms(id);
  const n = db.prepare(`SELECT COUNT(*) c FROM programs WHERE profile_id = ? AND name = ?`).get(id, HOME).c;
  assert.strictEqual(n, 1);
});

test('the one-time backfill adds Home to an existing profile exactly once', () => {
  const id = newProfile('1204');
  // simulate a profile that pre-dates the Home program: remove it and clear the run-once flag
  db.prepare(`DELETE FROM programs WHERE profile_id = ? AND name = ?`).run(id, HOME);
  db.prepare(`DELETE FROM meta WHERE key = 'home_program_v1_seeded'`).run();
  assert.strictEqual(homeExercises(id), null, 'precondition: Home removed');

  init(); // runs the backfill
  assert.ok(homeExercises(id), 'backfill did not add Home to the existing profile');

  // a second boot must not add a second copy (flag now set)
  init();
  const n = db.prepare(`SELECT COUNT(*) c FROM programs WHERE profile_id = ? AND name = ?`).get(id, HOME).c;
  assert.strictEqual(n, 1, 'backfill ran twice');
});

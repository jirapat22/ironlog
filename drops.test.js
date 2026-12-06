'use strict';

// Drop sets: the pure helpers in public/drops.js plus the server rules
// (drop_of validation, no PR for a drop, delete takes the chain with it).
// Server tests use a throwaway in-memory database, never the real one.
process.env.DB_PATH = ':memory:';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const http = require('node:http');

const dropsPromise = import('./public/drops.js');

test('dropPrefillWeight: ~20% lighter, snapped down to the weight step', async () => {
  const { dropPrefillWeight } = await dropsPromise;
  const barbell = { equipment: 'barbell' };
  const cable = { equipment: 'cable' };
  assert.strictEqual(dropPrefillWeight(60, 'kg', barbell), 45);   // 48 -> 45 (5kg step)
  assert.strictEqual(dropPrefillWeight(100, 'kg', barbell), 80);
  assert.strictEqual(dropPrefillWeight(50, 'kg', cable), 40);     // 2.5kg step
  assert.strictEqual(dropPrefillWeight(5, 'kg', barbell), 0);     // can't go lower than one step down
  // bodyweight / assisted: keep the number, the user types it
  assert.strictEqual(dropPrefillWeight(20, 'kg', { is_assisted: 1 }), 20);
});

test('dropChain follows drop of drop in order', async () => {
  const { dropChain } = await dropsPromise;
  const sets = [
    { id: 1, drop_of: null }, { id: 3, drop_of: 2 }, { id: 2, drop_of: 1 }, { id: 4, drop_of: null }
  ];
  assert.deepStrictEqual(dropChain(sets, 1).map((s) => s.id), [2, 3]);
  assert.deepStrictEqual(dropChain(sets, 4), []);
});

test('withoutSetAndDrops removes the set and its whole chain only', async () => {
  const { withoutSetAndDrops } = await dropsPromise;
  const sets = [
    { id: 1, drop_of: null }, { id: 2, drop_of: 1 }, { id: 3, drop_of: 2 }, { id: 4, drop_of: null }, { id: 5, drop_of: 4 }
  ];
  assert.deepStrictEqual(withoutSetAndDrops(sets, 1).map((s) => s.id), [4, 5]);
  assert.deepStrictEqual(withoutSetAndDrops(sets, 2).map((s) => s.id), [1, 4, 5]);
});

test('isWorkingSet: warm-ups and drops are not working sets', async () => {
  const { isWorkingSet } = await dropsPromise;
  assert.strictEqual(isWorkingSet({ is_warmup: 0, drop_of: null }), true);
  assert.strictEqual(isWorkingSet({ is_warmup: 1, drop_of: null }), false);
  assert.strictEqual(isWorkingSet({ is_warmup: 0, drop_of: 7 }), false);
});

// ---------- server: POST/DELETE /api/sets with drop_of ----------
const { db, init } = require('./db');
const accounts = require('./accounts');
let server, base, pid, exId, otherExId, workoutId;

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

before(async () => {
  init();
  pid = accounts.createProfile({ name: 'Drop', passcode: '1234', accent_color: '#e8643c' }).profile.id;
  [exId, otherExId] = db.prepare('SELECT id FROM exercises ORDER BY id LIMIT 2').all().map((r) => r.id);
  workoutId = Number(db.prepare("INSERT INTO workouts (profile_id, started_at, created_at, kind) VALUES (?, datetime('now'), datetime('now'), 'strength')").run(pid).lastInsertRowid);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.profileId = pid; next(); });
  app.use('/api/sets', require('./routes/sets'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test('server: a drop links to its set, is never a PR, and delete takes the chain', async () => {
  const set = (extra) => call('POST', '/api/sets', { workout_id: workoutId, exercise_id: exId, set_number: 1, weight_unit: 'kg', ...extra });
  const parent = await set({ weight: 60, reps: 10 });
  assert.strictEqual(parent.status, 201);
  // A drop with MORE reps would normally set a new 12-rep PR: as a drop it must not.
  const drop = await set({ weight: 45, reps: 12, drop_of: parent.body.id });
  assert.strictEqual(drop.status, 201);
  assert.strictEqual(drop.body.drop_of, parent.body.id);
  assert.strictEqual(drop.body.is_new_pr, false);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM personal_records WHERE profile_id = ? AND reps = 12').get(pid).n, 0);
  const drop2 = await set({ weight: 35, reps: 8, drop_of: drop.body.id });
  assert.strictEqual(drop2.status, 201);

  // Deleting the parent removes the whole chain.
  assert.strictEqual((await call('DELETE', `/api/sets/${parent.body.id}`)).status, 200);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM sets WHERE workout_id = ?').get(workoutId).n, 0);
});

test('server: drop_of must be a working set of the same exercise and workout', async () => {
  const parent = await call('POST', '/api/sets', { workout_id: workoutId, exercise_id: exId, set_number: 1, weight: 50, reps: 8 });
  const wrongEx = await call('POST', '/api/sets', { workout_id: workoutId, exercise_id: otherExId, set_number: 1, weight: 40, reps: 8, drop_of: parent.body.id });
  assert.strictEqual(wrongEx.status, 400);
  const missing = await call('POST', '/api/sets', { workout_id: workoutId, exercise_id: exId, set_number: 1, weight: 40, reps: 8, drop_of: 999999 });
  assert.strictEqual(missing.status, 400);
  const warm = await call('POST', '/api/sets', { workout_id: workoutId, exercise_id: exId, set_number: 2, weight: 20, reps: 8, is_warmup: 1 });
  const offWarm = await call('POST', '/api/sets', { workout_id: workoutId, exercise_id: exId, set_number: 2, weight: 15, reps: 8, drop_of: warm.body.id });
  assert.strictEqual(offWarm.status, 400);
});

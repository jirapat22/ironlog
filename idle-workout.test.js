'use strict';

// Idle-workout guard (lib/idleWorkout.js), Pat 05/12/2026.
//
// The real bug: a workout from Mon 30/11 trained 5:02-5:57pm was left open,
// two sets were logged into it at 7:43am the next day, and it showed as an
// 881-minute session. Rule: a workout still open 4h after its last set is
// closed AT that last set, and a set aimed at it is refused (409) so it
// starts a fresh workout instead. Real in-memory SQLite + the real routes.

process.env.DB_PATH = ':memory:';

const { test, before } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const http = require('node:http');

const { db, init } = require('./db');
const accounts = require('./accounts');
const { closeIdleWorkouts } = require('./lib/idleWorkout');

let server;
let base;
let pid;
let exId;

// SQLite-style UTC timestamp for "N minutes ago".
const ago = (min) => new Date(Date.now() - min * 60000).toISOString().slice(0, 19).replace('T', ' ');

// A workout started `startMin` ago with one set per entry of `setMins` (minutes ago).
function makeWorkout(startMin, setMins, extra = {}) {
  const id = Number(db.prepare(
    'INSERT INTO workouts (profile_id, started_at, created_at, is_backdated, kind) VALUES (?, ?, ?, ?, ?)'
  ).run(pid, ago(startMin), ago(startMin), extra.backdated ? 1 : 0, extra.kind || 'strength').lastInsertRowid);
  setMins.forEach((m, i) => db.prepare(
    "INSERT INTO sets (profile_id, workout_id, exercise_id, set_number, weight, weight_unit, reps, logged_at) VALUES (?, ?, ?, ?, 50, 'kg', 8, ?)"
  ).run(pid, id, exId, i + 1, ago(m)));
  return id;
}
const finishedAt = (id) => db.prepare('SELECT finished_at FROM workouts WHERE id = ?').get(id).finished_at;
const lastSet = (id) => db.prepare('SELECT MAX(logged_at) AS t FROM sets WHERE workout_id = ?').get(id).t;

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

before(async () => {
  init();
  pid = accounts.createProfile({ name: 'Idle', passcode: '1234', accent_color: '#e8643c' }).profile.id;
  exId = db.prepare('SELECT id FROM exercises ORDER BY id LIMIT 1').get().id;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.profileId = pid; next(); });
  app.use('/api/workouts', require('./routes/workouts'));
  app.use('/api/sets', require('./routes/sets'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server?.close());

test('a workout idle 4h+ after its last set is closed AT that last set', () => {
  const id = makeWorkout(900, [890, 860, 840]); // last set 14h ago
  const closed = closeIdleWorkouts(db, pid, { workoutId: id });
  assert.deepStrictEqual(closed, [id]);
  assert.strictEqual(finishedAt(id), lastSet(id), 'must end at the last set, not now');
});

test('a workout still being trained (last set 30 min ago) stays open', () => {
  const id = makeWorkout(90, [60, 30]);
  assert.deepStrictEqual(closeIdleWorkouts(db, pid, { workoutId: id }), []);
  assert.strictEqual(finishedAt(id), null);
});

test('backdated sessions, activities and set-less workouts are left alone', () => {
  const back = makeWorkout(2000, [1990], { backdated: true });
  const act = makeWorkout(900, [890], { kind: 'activity' });
  const empty = makeWorkout(900, []);
  closeIdleWorkouts(db, pid);
  for (const id of [back, act, empty]) assert.strictEqual(finishedAt(id), null, `workout ${id} was closed`);
});

test('logging a set into an idle workout is refused (409) and the workout ends at its old last set', async () => {
  const id = makeWorkout(900, [880, 850]);
  const before = lastSet(id);
  const r = await call('POST', '/api/sets', { workout_id: id, exercise_id: exId, set_number: 3, weight: 50, reps: 8, weight_unit: 'kg' });
  assert.strictEqual(r.status, 409, JSON.stringify(r.body));
  assert.strictEqual(r.body.code, 'workout_idle_closed');
  assert.strictEqual(finishedAt(id), before);
  assert.strictEqual(lastSet(id), before, 'the refused set must not be stored');
});

test('History can still add a set to an already-finished workout', async () => {
  const id = makeWorkout(3000, [2990]);
  db.prepare('UPDATE workouts SET finished_at = ? WHERE id = ?').run(ago(2980), id);
  const r = await call('POST', '/api/sets', { workout_id: id, exercise_id: exId, set_number: 2, weight: 50, reps: 8, weight_unit: 'kg' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
});

test('a live workout still takes sets normally', async () => {
  const id = makeWorkout(40, [10]);
  const r = await call('POST', '/api/sets', { workout_id: id, exercise_id: exId, set_number: 2, weight: 50, reps: 8, weight_unit: 'kg' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(finishedAt(id), null);
});

test('reopening the app: GET /:id and /active close an idle workout instead of resuming it', async () => {
  const a = makeWorkout(600, [590, 560]);
  const got = await call('GET', `/api/workouts/${a}`);
  assert.strictEqual(got.status, 200);
  assert.strictEqual(got.body.finished_at, lastSet(a), 'the client needs finished_at to move on');

  const b = makeWorkout(500, [480]);
  const active = await call('GET', '/api/workouts/active');
  assert.notStrictEqual(active.body?.id, b, 'an idle workout must not be offered for resuming');
  assert.strictEqual(finishedAt(b), lastSet(b));
});

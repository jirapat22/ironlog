'use strict';

// Main gym flow, end to end at the API level (audit step 4, 06/12/2026).
// What Pat does most: start a workout -> log sets -> see PRs -> finish ->
// find it in History. Real in-memory SQLite + the real routes, like
// idle-workout.test.js. A second profile checks one person can't log into
// another's workout.

process.env.DB_PATH = ':memory:';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const http = require('node:http');

const { db, init } = require('./db');
const accounts = require('./accounts');

let server;
let base;
let pat;
let other;
let exId;

// The fake auth: the x-profile header picks who is "logged in".
async function call(method, path, body, profile = pat) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-profile': String(profile) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json };
}

before(async () => {
  init();
  pat = accounts.createProfile({ name: 'Flow', passcode: '1234', accent_color: '#e8643c' }).profile.id;
  other = accounts.createProfile({ name: 'Other', passcode: '5678', accent_color: '#3c8ce8' }).profile.id;
  exId = db.prepare('SELECT id FROM exercises ORDER BY id LIMIT 1').get().id;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.profileId = Number(req.get('x-profile')); next(); });
  app.use('/api/workouts', require('./routes/workouts'));
  app.use('/api/sets', require('./routes/sets'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

const set = (workout_id, n, weight, reps, extra = {}, profile = pat) =>
  call('POST', '/api/sets', { workout_id, exercise_id: exId, set_number: n, weight, weight_unit: 'kg', reps, ...extra }, profile);

test('start -> log sets -> PRs -> finish -> shows in History', async () => {
  // Start: a fresh workout is open and offered back by /active.
  const start = await call('POST', '/api/workouts', {});
  assert.strictEqual(start.status, 201);
  const wid = start.body.id;
  assert.strictEqual(start.body.finished_at, null);
  assert.strictEqual((await call('GET', '/api/workouts/active')).body?.id, wid);

  // A warm-up never counts as a PR.
  const warm = await set(wid, 1, 20, 10, { is_warmup: 1 });
  assert.strictEqual(warm.status, 201);
  assert.strictEqual(warm.body.is_new_pr, false);

  // First real set on this exercise is a PR, a heavier one is too, a lighter one isn't.
  assert.strictEqual((await set(wid, 2, 60, 8)).body.is_new_pr, true);
  assert.strictEqual((await set(wid, 3, 70, 8)).body.is_new_pr, true);
  assert.strictEqual((await set(wid, 4, 50, 8)).body.is_new_pr, false);

  // Finish: closed, and no longer offered as the active workout.
  const fin = await call('PATCH', `/api/workouts/${wid}/finish`);
  assert.strictEqual(fin.status, 200);
  assert.ok(fin.body.finished_at, 'finished_at set');
  assert.ok(fin.body.finished_at >= fin.body.started_at, 'finish is not before start');
  assert.strictEqual((await call('GET', '/api/workouts/active')).body, null);

  // History lists it with every set; volume skips the warm-up (60*8 + 70*8 + 50*8).
  const hist = await call('GET', '/api/workouts/history');
  assert.strictEqual(hist.status, 200);
  const row = hist.body.find((w) => w.id === wid);
  assert.ok(row, 'finished workout is in History');
  assert.strictEqual(row.total_sets, 4);
  assert.strictEqual(Math.round(row.total_volume), 1440);
});

test('bad set input is refused with a clear 400, nothing saved', async () => {
  const wid = (await call('POST', '/api/workouts', {})).body.id;
  assert.strictEqual((await call('POST', '/api/sets', { workout_id: wid })).status, 400);
  assert.strictEqual((await set(wid, 1, 60, 8, { weight_unit: 'stone' })).status, 400);
  assert.strictEqual((await set(wid, 1, -5, 8)).status, 400);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM sets WHERE workout_id = ?').get(wid).n, 0);
});

test("one profile can't log into, finish or see another's workout", async () => {
  const wid = (await call('POST', '/api/workouts', {})).body.id;
  assert.strictEqual((await set(wid, 1, 60, 8, {}, other)).status, 404);
  assert.strictEqual((await call('PATCH', `/api/workouts/${wid}/finish`, undefined, other)).status, 404);
  assert.strictEqual((await call('GET', `/api/workouts/${wid}`, undefined, other)).status, 404);
  assert.notStrictEqual((await call('GET', '/api/workouts/active', undefined, other)).body?.id, wid);
});

// Log a past session (Pat 09/12/2026: back up to a week). The picker offers
// today back to 7 days ago; the server must accept all of those, and still
// refuse the future and anything older than its 8-day sanity bound.
test('past session: 7 days back is accepted, future and 9 days back are refused', async () => {
  // Same 'YYYY-MM-DD HH:MM:SS' UTC format the picker sends.
  const utc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const day = 24 * 60 * 60 * 1000;

  const week = await call('POST', '/api/workouts', { started_at: utc(Date.now() - 7 * day) }, other);
  assert.strictEqual(week.status, 201, 'a session 7 days ago can be logged');
  await call('PATCH', `/api/workouts/${week.body.id}/finish`, undefined, other);

  const old = await call('POST', '/api/workouts', { started_at: utc(Date.now() - 9 * day) }, other);
  assert.strictEqual(old.status, 400);
  assert.match(old.body.error, /7 days/);

  const future = await call('POST', '/api/workouts', { started_at: utc(Date.now() + 2 * 60 * 60 * 1000) }, other);
  assert.strictEqual(future.status, 400);
});

// Pat's bug report 14/12/2026: "Note on L and R never show the following day".
// The app now saves a note / per-side reps typed on an already-ticked set by
// PATCHing it (same as a second ✓ tap). Lock in that such an edit is what the
// next session's "last time" (last-by-exercise) hands back.
test('a note + L/R added to a logged set show up as last time next session', async () => {
  // its own exercise, so the other tests' workouts (finished in the same second) can't be "last time"
  const ex2 = db.prepare('SELECT id FROM exercises WHERE id != ? ORDER BY id LIMIT 1').get(exId).id;
  const w1 = (await call('POST', '/api/workouts', {})).body.id;
  const s1 = await call('POST', '/api/sets', { workout_id: w1, exercise_id: ex2, set_number: 1, weight: 12, weight_unit: 'kg', reps: 8 });
  assert.strictEqual(s1.status, 201);
  const patch = await call('PATCH', `/api/sets/${s1.body.id}`,
    { weight: 12, weight_unit: 'kg', reps: 8, reps_l: 8, reps_r: 10, rir: null, notes: 'L weaker, slow down' });
  assert.strictEqual(patch.status, 200);
  await call('PATCH', `/api/workouts/${w1}/finish`);

  const last = await call('POST', '/api/workouts/last-by-exercise', { exercise_ids: [ex2] });
  const prev = last.body[ex2].find((s) => s.set_number === 1);
  assert.strictEqual(prev.notes, 'L weaker, slow down');
  assert.strictEqual(prev.reps_l, 8);
  assert.strictEqual(prev.reps_r, 10);
});

// Bug hunt 22/12/2026: leaving a note on a ticked set skipped the save whenever focus went to ANY element in the
// same row (note toggle, +/-, RIR pill), and Chrome/Android focuses tapped buttons, so the note was lost again.
// Only another note/L/R box or the ✓ may delay the save. (Browsers can't run in the overnight sandbox, so this
// checks the rule in the source.)
test('leaving a note waits only for another note/L/R box or the tick, not any button in the row', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'public/workout.js'), 'utf8');
  assert.ok(!src.includes('!(e.relatedTarget && row.contains(e.relatedTarget))'), 'old any-element rule is back');
  assert.match(src, /next\.closest\('\[data-note\], \[data-reps-r\], \[data-reps-l\], \[data-confirm\]'\)/);
});

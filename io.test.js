'use strict';

// GET /api/io/coach — read-only training data for I.O.'s coach in Discord.
// Drives the real io router over HTTP against an in-memory DB: the key gate,
// the profile pinning, and the shape the coach reads.

process.env.DB_PATH = ':memory:';
process.env.IO_API_KEY = 'test-io-key-0123456789';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');

const { db, init } = require('./db');
const accounts = require('./accounts');

let server, base, pat, other;

const get = (path, key = 'test-io-key-0123456789') =>
  fetch(`${base}${path}`, { headers: key ? { 'x-io-key': key } : {} })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

before(async () => {
  init();
  pat = accounts.createProfile({ name: 'Pat', passcode: '1111', accent_color: '#e8643c' }).profile.id;
  other = accounts.createProfile({ name: 'Other', passcode: '2222', accent_color: '#3c8ae8' }).profile.id;
  process.env.IO_PROFILE_ID = String(pat);
  const bench = Number(db.prepare("INSERT INTO exercises (name, muscle_group) VALUES ('Coach Bench', 'chest')").run().lastInsertRowid);
  for (const [pid, started, weight] of [[pat, '2026-10-27 06:00:00', 100], [other, '2026-10-27 06:00:00', 140]]) {
    const w = Number(db.prepare(
      "INSERT INTO workouts (profile_id, started_at, finished_at, kind) VALUES (?, ?, datetime(?, '+1 hour'), 'strength')"
    ).run(pid, started, started).lastInsertRowid);
    db.prepare(`INSERT INTO sets (profile_id, workout_id, exercise_id, set_number, weight, reps, is_warmup, logged_at)
                VALUES (?, ?, ?, 1, ?, 5, 0, ?)`).run(pid, w, bench, weight, started);
  }
  db.prepare("INSERT INTO bodyweights (profile_id, weight, logged_at) VALUES (?, 80.4, '2026-10-26 18:00:00')").run(pat);
  db.prepare("INSERT INTO bodyweights (profile_id, weight, logged_at) VALUES (?, 95, '2026-10-26 18:00:00')").run(other);

  const app = express();
  app.use('/api/io', require('./routes/io'));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

test('no key or a wrong key gets nothing', async () => {
  assert.strictEqual((await get('/api/io/coach', null)).status, 401);
  assert.strictEqual((await get('/api/io/coach', 'nope')).status, 401);
});

test('coach data is the pinned profile only: weeks, body weights, profile', async () => {
  const { status, body } = await get('/api/io/coach?weeks=2&to=2026-10-29T11:00:00Z');
  assert.strictEqual(status, 200);
  assert.strictEqual(body.weeks.length, 2);
  const text = JSON.stringify(body.weeks);
  assert.ok(text.includes('Coach Bench') && text.includes('100') && !text.includes('140'), 'only Pat\'s lifts');
  assert.deepStrictEqual(body.bodyweights.map((b) => b.weight), [80.4]);
  assert.ok('profile' in body);
});

test('Polar data comes along for the pinned profile only, 28 days back at least', async () => {
  const day = (pid, date, hrv) => db.prepare('INSERT INTO polar_daily (profile_id, date, hrv_ms, sleep_s) VALUES (?, ?, ?, 25000)').run(pid, date, hrv);
  day(pat, '2026-10-05', 60);          // 24 days before `to`: outside 2 weeks, inside the 28-day baseline
  day(pat, '2026-10-28', 55);
  day(other, '2026-10-28', 99);
  db.prepare(`INSERT INTO polar_sessions (profile_id, polar_id, started_at, duration_s, avg_hr, training_load, zones)
              VALUES (?, 'x1', '2026-10-27 06:00:00', 3600, 130, 60, '[600,1200,900,600,300]')`).run(pat);
  const { body } = await get('/api/io/coach?weeks=2&to=2026-10-29T11:00:00Z');
  assert.deepStrictEqual(body.polar.daily.map((d) => [d.date, d.hrv_ms]), [['2026-10-05', 60], ['2026-10-28', 55]]);
  assert.deepStrictEqual(body.polar.sessions.map((s) => [s.avg_hr, s.zones.length]), [[130, 5]]);
  assert.strictEqual(body.polar.connected, false);
});

test('bad input is refused, and the week count is capped', async () => {
  assert.strictEqual((await get('/api/io/coach?to=someday')).status, 400);
  assert.strictEqual((await get('/api/io/coach?weeks=500&to=2026-10-29T11:00:00Z')).body.weeks.length, 12);
});

test("polar daily rows use the NZ day: this morning's sleep is in when `to` is now", async () => {
  // 7am NZ on 05/12 is still 04/12 in UTC. Sleep for the night of 04->05/12 is dated 05/12 by Polar.
  db.prepare("INSERT INTO polar_daily (profile_id, date, sleep_score) VALUES (?, '2026-12-05', 80)").run(pat);
  const { status, body } = await get('/api/io/coach?weeks=1&to=2026-12-04T18:00:00Z');
  assert.strictEqual(status, 200);
  assert.ok(body.polar.daily.some((d) => d.date === '2026-12-05'), 'today (NZ) is included');
  // An exclusive end on NZ midnight (06/12 00:00 NZ = 05/12 11:00Z) still ends on 05/12, not 06/12.
  db.prepare("INSERT INTO polar_daily (profile_id, date, sleep_score) VALUES (?, '2026-12-06', 70)").run(pat);
  const end = await get('/api/io/coach?weeks=1&to=2026-12-05T11:00:00Z');
  const days = end.body.polar.daily.map((d) => d.date);
  assert.ok(days.includes('2026-12-05') && !days.includes('2026-12-06'));
});

test('next-up: the key is required, and it is the pinned profile\'s next program day in rotation', async () => {
  assert.strictEqual((await get('/api/io/next-up', null)).status, 401);
  const prog = Number(db.prepare("INSERT INTO programs (profile_id, name) VALUES (?, 'Upper Lower')").run(pat).lastInsertRowid);
  const upper = Number(db.prepare("INSERT INTO program_days (program_id, day_label, day_order) VALUES (?, 'Upper A', 1)").run(prog).lastInsertRowid);
  db.prepare("INSERT INTO program_days (program_id, day_label, day_order) VALUES (?, 'Lower A', 2)").run(prog);
  db.prepare(`INSERT INTO workouts (profile_id, started_at, finished_at, kind, program_day_id)
              VALUES (?, '2026-12-10 06:00:00', '2026-12-10 07:00:00', 'strength', ?)`).run(pat, upper);
  // Another profile's later session must not move Pat's rotation
  db.prepare(`INSERT INTO workouts (profile_id, started_at, finished_at, kind)
              VALUES (?, '2026-12-12 06:00:00', '2026-12-12 07:00:00', 'strength')`).run(other);
  const { status, body } = await get('/api/io/next-up');
  assert.strictEqual(status, 200);
  assert.strictEqual(body.last.day_label, 'Upper A');
  assert.strictEqual(body.next.day_label, 'Lower A');
  assert.strictEqual(body.next.program_name, 'Upper Lower');
  // The split from the next day, wrapping round, and the next day's exercises in order
  assert.deepStrictEqual(body.rotation, ['Lower A', 'Upper A']);
  assert.deepStrictEqual(body.exercises, []);
});

test('next-up: the next day\'s exercises come in their planned order', async () => {
  const lower = (await get('/api/io/next-up')).body.next.day_id;   // the seed data has its own 'Lower A'
  const ex = (name) => Number(db.prepare("INSERT INTO exercises (name, muscle_group) VALUES (?, 'legs')").run(name).lastInsertRowid);
  const squat = ex('IO Test Squat');
  const rdl = ex('IO Test RDL');
  db.prepare('INSERT INTO program_day_exercises (program_day_id, exercise_id, target_sets, target_reps, order_index) VALUES (?, ?, 3, 8, 2)').run(lower, rdl);
  db.prepare('INSERT INTO program_day_exercises (program_day_id, exercise_id, target_sets, target_reps, order_index) VALUES (?, ?, 4, 6, 1)').run(lower, squat);
  const { body } = await get('/api/io/next-up');
  assert.deepStrictEqual(body.exercises.map((e) => e.name), ['IO Test Squat', 'IO Test RDL']);
  assert.strictEqual(body.exercises[0].target_sets, 4);
  assert.strictEqual(body.exercises[0].target_reps, 6);
});

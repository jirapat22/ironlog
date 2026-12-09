'use strict';

// GET /api/orbit: each profile's `week` = finished STRENGTH sessions since
// Monday 00:00 NZ (Orbit's Goals planet: "Gym 2 of 3 this week").
// Real orbit router over HTTP, in-memory DB, workouts placed around this week's Monday.

process.env.DB_PATH = ':memory:';
process.env.ORBIT_API_KEY = 'test-orbit-key';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');

const { db, init } = require('./db');
const accounts = require('./accounts');
const { nzYmd, nzMidnightMs } = require('./lib/nzDate');
const { mondayOf } = require('./routes/orbit');

let server;
let base;
let pat;
let other;

const sql = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function workout(profileId, startMs, finished = true, kind = 'strength') {
  db.prepare('INSERT INTO workouts (profile_id, started_at, finished_at, bw_kg, kind) VALUES (?, ?, ?, 80, ?)')
    .run(profileId, sql(startMs), finished ? sql(startMs + 3600000) : null, kind);
}

before(async () => {
  init();
  pat = accounts.createProfile({ name: 'Pat', passcode: '1111', accent_color: '#e8643c' }).profile.id;
  other = accounts.createProfile({ name: 'Other', passcode: '2222', accent_color: '#3c8ae8' }).profile.id;
  const monday = nzMidnightMs(mondayOf(nzYmd()));
  workout(pat, monday + 60000);                       // Monday 00:01 NZ: counts
  workout(pat, monday - 30 * 60000);                  // Sunday 23:30 NZ last week: doesn't
  workout(pat, monday + 2 * 60000, true, 'activity'); // a walk: doesn't
  workout(pat, monday + 3 * 60000, false);            // still open: doesn't
  workout(other, monday + 60000);                     // someone else's: never leaks in

  const app = express();
  app.use('/api/orbit', require('./routes/orbit'));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('mondayOf: Mon-Sun weeks', () => {
  assert.strictEqual(mondayOf('2026-12-07'), '2026-12-07'); // a Monday
  assert.strictEqual(mondayOf('2026-12-10'), '2026-12-07'); // Thursday
  assert.strictEqual(mondayOf('2026-12-13'), '2026-12-07'); // Sunday
  assert.strictEqual(mondayOf('2027-01-01'), '2026-12-28'); // across a year
});

test('week counts finished strength sessions since Monday NZ, per profile', async () => {
  const r = await fetch(`${base}/api/orbit`, { headers: { 'X-API-Key': 'test-orbit-key' } });
  assert.strictEqual(r.status, 200);
  const users = (await r.json()).users;
  const me = users.find((u) => u.id === pat);
  assert.deepStrictEqual(me.week, { from: mondayOf(nzYmd()), strength_sessions: 1 });
  assert.strictEqual(users.find((u) => u.id === other).week.strength_sessions, 1);
});

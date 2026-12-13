'use strict';

// "Go a bit lighter today" (lib/readiness.js, 14/12/2026). The rule must match
// I.O.'s morning brief (IO assistant/polar.py readiness): two of sleep / HRV /
// resting HR clearly off his usual, or under 5 h of sleep alone. In-memory DB.

process.env.DB_PATH = ':memory:';

const { test, before } = require('node:test');
const assert = require('node:assert');
const { db, init } = require('./db');
const accounts = require('./accounts');
const { readiness, forProfile, hm } = require('./lib/readiness');

const TODAY = '2026-12-14';

// 20 normal nights before TODAY: 7h20 sleep, HRV 50, resting HR 55.
function usualNights(n = 20) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const d = new Date(`${TODAY}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    out.push({ date: d.toISOString().slice(0, 10), sleep_s: 26400, hrv_ms: 50, rest_hr: 55 });
  }
  return out;
}
const night = (o) => ({ date: TODAY, sleep_s: 26400, hrv_ms: 50, rest_hr: 55, ...o });

test('hm formats like I.O.', () => {
  assert.strictEqual(hm(25200), '7h');
  assert.strictEqual(hm(20700), '5h45');
});

test('a normal night says nothing', () => {
  assert.deepStrictEqual(readiness([...usualNights(), night({})], TODAY), { lighter: false });
});

test('one thing off alone is not enough', () => {
  assert.strictEqual(readiness([...usualNights(), night({ hrv_ms: 40 })], TODAY).lighter, false);
  assert.strictEqual(readiness([...usualNights(), night({ sleep_s: 19800 })], TODAY).lighter, false);   // 5h30
});

test('short sleep + low HRV = go lighter, with the reasons', () => {
  const r = readiness([...usualNights(), night({ sleep_s: 18600 + 1800, hrv_ms: 42 })], TODAY);   // 5h40
  assert.deepStrictEqual(r, { lighter: true, reasons: ['sleep 5h40 (usual 7h20)', 'HRV 42 ms (usual ~50)'] });
});

test('HRV low + resting HR up (sleep fine) = go lighter', () => {
  const r = readiness([...usualNights(), night({ hrv_ms: 40, rest_hr: 60 })], TODAY);
  assert.deepStrictEqual(r.reasons, ['HRV 40 ms (usual ~50)', 'resting HR 60 (usual ~55)']);
});

test('under 5 h of sleep on its own = go lighter', () => {
  const r = readiness([...usualNights(), night({ sleep_s: 16200 })], TODAY);   // 4h30, under 80% too
  assert.deepStrictEqual(r, { lighter: true, reasons: ['sleep 4h30 (usual 7h20)'] });
});

test('no history (under 10 nights) or no row for today = nothing', () => {
  assert.strictEqual(readiness([...usualNights(5), night({ sleep_s: 14400, hrv_ms: 30 })], TODAY).lighter, false);
  assert.strictEqual(readiness(usualNights(), TODAY).lighter, false);
});

test('forProfile reads only that profile\'s rows, and the route answers JSON', async () => {
  init();
  const pat = accounts.createProfile({ name: 'Pat', passcode: '1111', accent_color: '#e8643c' }).profile.id;
  const other = accounts.createProfile({ name: 'Other', passcode: '2222', accent_color: '#3c8ae8' }).profile.id;
  const ins = db.prepare('INSERT INTO polar_daily (profile_id, date, sleep_s, hrv_ms, rest_hr) VALUES (?, ?, ?, ?, ?)');
  for (const n of usualNights()) ins.run(pat, n.date, n.sleep_s, n.hrv_ms, n.rest_hr);
  ins.run(pat, TODAY, 16200, 38, 61);
  ins.run(other, TODAY, 16200, 38, 61);          // no history: must stay quiet

  const noon = Date.parse('2026-12-14T00:00:00Z');   // 1pm NZ on 14/12
  assert.strictEqual(forProfile(pat, noon).lighter, true);
  assert.strictEqual(forProfile(pat, noon).reasons.length, 3);
  assert.strictEqual(forProfile(other, noon).lighter, false);

  // The real router behind a stand-in session gate (today = the real clock, so
  // Pat's fake rows don't apply: it must still answer a clean "not lighter").
  const express = require('express');
  const app = express();
  app.use((req, res, next) => { req.profileId = pat; next(); });
  app.use('/api/polar', require('./routes/polar'));
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/polar/readiness`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(typeof (await r.json()).lighter, 'boolean');
  } finally { server.close(); }
});

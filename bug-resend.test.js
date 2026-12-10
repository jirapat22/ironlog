'use strict';

// Bug reports / notes that Orbit didn't confirm are sent again (10/12/2026,
// approved idea 5). In-memory DB; the Orbit call is a stub, nothing leaves.

process.env.DB_PATH = ':memory:';
delete process.env.ORBIT_URL; // the live push in recordBugReport stays a no-op

const { test, before } = require('node:test');
const assert = require('node:assert');
const { db, init } = require('./db');
const { resendUnsent, withReportId } = require('./lib/bugReports');

function addReport(message, ageMinutes, sent = 0, context = null) {
  return Number(db.prepare(
    `INSERT INTO bug_reports (source, message, context, type, orbit_sent, created_at)
     VALUES ('manual', ?, ?, 'idea', ?, datetime('now', ?))`
  ).run(message, context, sent, `-${ageMinutes} minutes`).lastInsertRowid);
}
const sentFlag = (id) => db.prepare('SELECT orbit_sent FROM bug_reports WHERE id = ?').get(id).orbit_sent;

before(() => init());

test('withReportId adds the row id without losing the context', () => {
  assert.deepStrictEqual(withReportId({ page: 'home' }, 5), { page: 'home', report_id: 5 });
  assert.deepStrictEqual(withReportId(null, 5), { report_id: 5 });
  assert.deepStrictEqual(withReportId('text', 5), { data: 'text', report_id: 5 });
});

test('resends only unconfirmed reports between 5 minutes and 7 days old, with their id', async () => {
  const old = addReport('ten minutes ago', 10, 0, JSON.stringify({ note_id: 3 }));
  const fresh = addReport('just now', 1);
  const done = addReport('already in Orbit', 30, 1);
  const ancient = addReport('two weeks ago', 14 * 24 * 60);
  const seen = [];
  const res = await resendUnsent(async (r) => { seen.push(r); return { sent: true, status: 201 }; });
  assert.deepStrictEqual(res, { tried: 1, sent: 1 });
  assert.strictEqual(seen[0].message, 'ten minutes ago');
  assert.deepStrictEqual(seen[0].context, { note_id: 3, report_id: old });
  assert.ok(seen[0].created_at.endsWith('Z'));
  assert.strictEqual(sentFlag(old), 1);
  assert.strictEqual(sentFlag(fresh), 0);   // the live push may still be on its way
  assert.strictEqual(sentFlag(done), 1);
  assert.strictEqual(sentFlag(ancient), 0); // too old: left alone
});

test('a failed resend stays unsent for next hour, and a throw never escapes', async () => {
  const a = addReport('orbit down', 20);
  let res = await resendUnsent(async () => ({ sent: false, reason: 'unreachable' }));
  assert.strictEqual(res.sent, 0);
  assert.strictEqual(sentFlag(a), 0);
  res = await resendUnsent(async () => { throw new Error('boom'); });
  assert.strictEqual(sentFlag(a), 0);
  res = await resendUnsent(async () => ({ sent: true }));
  assert.strictEqual(sentFlag(a), 1);
});

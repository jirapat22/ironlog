/**
 * GET /api/orbit — read-only cross-profile overview for the Orbit dashboard.
 *
 * Open by default (single-admin use). If ORBIT_API_KEY is set, the request must
 * present it via `X-API-Key` or `Authorization: Bearer <key>`. Never exposes
 * passcodes or per-profile API keys.
 *
 * Mirrors Plated's response envelope conventions so Orbit can treat both the
 * same. This is additive — the existing /api/orbit-summary endpoint is untouched.
 */

'use strict';

const crypto = require('crypto');
const express = require('express');
const { db } = require('../db');
const { weeklySummary, weeklyMarkdown } = require('../lib/weekly');
const { buildFullExport } = require('./export');
const { nzYmd, nzDayRangeSql } = require('../lib/nzDate');

const router = express.Router();

// Constant-time string compare, matching accounts.js's passcode check —
// plain === on a secret is a textbook timing side-channel.
function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// Fallback kcal/min for workouts with no stored calories (matches plated.js).
const KCAL_PER_MIN = 4;

// API-key gate. ORBIT_API_KEY must be set; when absent, only localhost is
// allowed (dev convenience). In production always set ORBIT_API_KEY.
router.use((req, res, next) => {
  const expected = (process.env.ORBIT_API_KEY || '').trim();
  if (!expected) {
    const ip = req.ip || req.socket?.remoteAddress || '';
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (isLocal) return next();
    return res.status(401).json({ success: false, error: 'ORBIT_API_KEY not configured on this server' });
  }
  const provided = (
    req.headers['x-api-key'] ||
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
    ''
  ).trim();
  if (provided && safeEqual(provided, expected)) return next();
  return res.status(401).json({ success: false, error: 'invalid or missing API key' });
});

// Build a { date, trained, calories_burned, sessions:[...] } summary for one
// profile on one NZ calendar date (Pat's day, not the server's UTC day, so a
// 7am workout counts as "today" instead of "yesterday").
function daySummary(profileId, date) {
  const [from, to] = nzDayRangeSql(date);
  const rows = db
    .prepare(
      `SELECT
         COALESCE(pd.day_label, 'Workout') AS name,
         w.calories_burned,
         CASE
           WHEN w.finished_at IS NOT NULL
           THEN CAST(ROUND(
                  (julianday(w.finished_at) - julianday(w.started_at)) * 24 * 60
                ) AS INTEGER)
           ELSE NULL
         END AS duration_minutes
       FROM workouts w
       LEFT JOIN program_days pd ON pd.id = w.program_day_id
       WHERE w.profile_id = ?
         AND w.started_at >= ? AND w.started_at < ?
         AND w.finished_at IS NOT NULL`
    )
    .all(profileId, from, to);

  const sessions = rows.map((w) => {
    const burned =
      w.calories_burned != null
        ? w.calories_burned
        : w.duration_minutes != null
          ? Math.round(w.duration_minutes * KCAL_PER_MIN)
          : 0;
    return {
      name: w.name,
      duration_minutes: w.duration_minutes,
      calories_burned: burned
    };
  });

  const caloriesBurned = sessions.reduce((acc, s) => acc + (s.calories_burned || 0), 0);
  return { date, trained: sessions.length > 0, calories_burned: caloriesBurned, sessions };
}


// Monday (NZ) of the week a 'YYYY-MM-DD' falls in, Mon-Sun weeks like I.O.'s
// Sunday check-in. Plain calendar maths on the date itself, no clock involved.
function mondayOf(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  const back = (day.getUTCDay() + 6) % 7; // Mon=0 ... Sun=6
  return new Date(Date.UTC(y, m - 1, d - back)).toISOString().slice(0, 10);
}

// Finished STRENGTH sessions this NZ week (Mon 00:00 NZ until now), the number
// Orbit's Goals planet compares with Pat's "3 gym sessions a week" target.
// Activities (walks, climbing) and still-open workouts don't count, same as I.O.
function weekSummary(profileId, today) {
  const from = mondayOf(today);
  const [start] = nzDayRangeSql(from);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM workouts
       WHERE profile_id = ? AND started_at >= ? AND finished_at IS NOT NULL
         AND COALESCE(kind, 'strength') = 'strength'`
    )
    .get(profileId, start);
  return { from, strength_sessions: row?.n ?? 0 };
}

// Most recent activity for a profile: last login, last finished workout, or
// last bodyweight entry — whichever is newest. ISO string or null.
function lastActive(profileId) {
  const row = db
    .prepare(
      `SELECT MAX(t) AS t FROM (
         SELECT MAX(created_at)  AS t FROM sessions    WHERE profile_id = ?
         UNION ALL
         SELECT MAX(finished_at) AS t FROM workouts    WHERE profile_id = ? AND finished_at IS NOT NULL
         UNION ALL
         SELECT MAX(logged_at)   AS t FROM bodyweights WHERE profile_id = ?
       )`
    )
    .get(profileId, profileId, profileId);
  if (!row?.t) return null;
  return row.t.replace(' ', 'T') + 'Z';
}

router.get('/', (req, res) => {
  try {
    const today = nzYmd();
    // 24 hours back from now lands on yesterday's NZ date.
    const yesterday = nzYmd(Date.now() - 86400000);

    const profiles = db
      .prepare('SELECT id, name, accent_color, created_at FROM profiles ORDER BY id')
      .all();

    const users = profiles.map((p) => ({
      id: p.id,
      name: p.name,
      accent_color: p.accent_color,
      created_at: p.created_at ? p.created_at.replace(' ', 'T') + 'Z' : null,
      last_active: lastActive(p.id),
      today: daySummary(p.id, today),
      yesterday: daySummary(p.id, yesterday),
      week: weekSummary(p.id, today)
    }));

    // Open notes (ideas & bugs) — included so Orbit can track and resolve them.
    const notes = db
      .prepare('SELECT id, text, category, done, created_at FROM notes WHERE done = 0 ORDER BY created_at DESC')
      .all()
      .map((n) => ({ ...n, created_at: n.created_at ? n.created_at.replace(' ', 'T') + 'Z' : null }));

    res.json({
      app: 'ironlog',
      generated_at: new Date().toISOString(),
      user_count: users.length,
      users,
      open_notes: notes
    });
  } catch (err) {
    console.error('orbit feed error:', err);
    res.status(500).json({ success: false, error: 'internal server error' });
  }
});

// DELETE /api/orbit/notes/:id — called by Orbit when it marks an item resolved.
// Auth reuses the same X-API-Key / ORBIT_API_KEY gate as the pull feed above.
router.delete('/notes/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  const result = db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  if (result.changes === 0) return res.status(404).json({ error: 'not found' });
  res.json({ deleted: true, id });
});

// PATCH /api/orbit/notes/:id — alternative to DELETE: mark a note resolved
// (done) in place instead of removing it, if Orbit prefers to keep the record.
// Body { done } — omitted/true => resolved. Same gate as above.
router.patch('/notes/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' });
  const done = req.body && 'done' in req.body ? (req.body.done ? 1 : 0) : 1;
  const result = db.prepare('UPDATE notes SET done = ? WHERE id = ?').run(done, id);
  if (result.changes === 0) return res.status(404).json({ error: 'not found' });
  res.json({ updated: true, id, done });
});

// GET /api/orbit/weekly-export?profile_id=1&from=<ISO>&to=<ISO>
// Weekly backup + summary for the Obsidian vault, fetched by the GitHub Action
// in jirapat22/orbit-vault every Sunday night. Same ORBIT_API_KEY gate as the
// rest of this router. `from`/`to` are UTC instants (Mon 00:00 → next Mon 00:00
// in the user's zone, worked out by the caller), `to` exclusive.
router.get('/weekly-export', (req, res) => {
  const profileId = Number(req.query.profile_id);
  const { from, to } = req.query;
  if (!Number.isInteger(profileId) || profileId <= 0) {
    return res.status(400).json({ error: 'profile_id required' });
  }
  if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)) || Date.parse(from) >= Date.parse(to)) {
    return res.status(400).json({ error: 'from and to must be ISO dates with from < to' });
  }
  if (!db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(profileId)) {
    return res.status(404).json({ error: 'no such profile' });
  }
  try {
    const summary = weeklySummary(profileId, from, to);
    res.json({
      app: 'ironlog',
      generated_at: new Date().toISOString(),
      summary,
      markdown: weeklyMarkdown(summary, { weekLabel: String(req.query.week || '') }),
      full: buildFullExport(profileId)
    });
  } catch (err) {
    console.error('weekly export error:', err);
    res.status(500).json({ error: 'internal server error' });
  }
});

module.exports = router;
module.exports.mondayOf = mondayOf; // for tests

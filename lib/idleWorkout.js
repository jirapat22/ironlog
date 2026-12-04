'use strict';

// Idle-workout guard (Pat 05/12/2026).
//
// Real case: on Mon 30/11 Pat trained 5:02-5:57pm, forgot to tap Finish, and
// the workout stayed open overnight. At 7:43am the next day two more sets were
// logged into it, so it was finished then and showed up as an 881-minute
// session. The old safety nets were too loose for that: the boot sweep only
// closes workouts idle for 24h, and /active still offered the workout for 16h.
//
// Rule: a strength workout that is still open IDLE_MS (4h) after its last
// logged set is over. It is closed AT that last set (not "now", and not
// last set + 10 min: Pat asked for the time of the last set), so its length
// is the real training time. Anything that would touch the workout again
// (reopening the app, logging another set) checks this first, so a set the
// next morning starts a fresh workout instead of stretching the old one.
//
// Left alone on purpose:
// - workouts with no sets yet (nothing to close "at"; the existing sweeps
//   delete those),
// - backdated workouts (their timestamps are old on purpose, see
//   sweepStaleWorkouts in db.js),
// - activities (Polar/cardio rows, kind = 'activity').

const IDLE_MS = 4 * 60 * 60 * 1000;

// SQLite stores 'YYYY-MM-DD HH:MM:SS' in UTC; turn that into milliseconds.
function toMs(s) {
  return Date.parse(String(s).replace(' ', 'T') + 'Z');
}

// Close every idle open workout for this profile (or only `workoutId` when
// given). Returns the ids that were closed, so callers can react (e.g. refuse
// a set aimed at one of them). `now` is injectable for tests.
function closeIdleWorkouts(db, profileId, { workoutId = null, now = Date.now() } = {}) {
  const rows = db.prepare(
    `SELECT w.id, MAX(s.logged_at) AS last_set
     FROM workouts w JOIN sets s ON s.workout_id = w.id
     WHERE w.profile_id = ? AND w.finished_at IS NULL
       AND (w.kind IS NULL OR w.kind != 'activity')
       AND COALESCE(w.is_backdated, 0) = 0
       AND (? IS NULL OR w.id = ?)
     GROUP BY w.id`
  ).all(profileId, workoutId, workoutId);

  const close = db.prepare('UPDATE workouts SET finished_at = ? WHERE id = ? AND finished_at IS NULL');
  const closed = [];
  for (const r of rows) {
    // Only close when the last set is really more than 4h ago.
    if (now - toMs(r.last_set) > IDLE_MS) {
      close.run(r.last_set, r.id);
      closed.push(r.id);
    }
  }
  if (closed.length) console.log(`idle workout guard: closed ${closed.join(', ')} at their last set`);
  return closed;
}

module.exports = { closeIdleWorkouts, IDLE_MS };

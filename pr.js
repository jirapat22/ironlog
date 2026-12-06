const { db, tx } = require('./db');

// Rebuild the personal_records rows for a single exercise (scoped to one
// profile) from the sets table. Called after any mutation that could
// invalidate the cached best-by-rep-count (set delete, set edit, workout
// delete).
function recomputePrsForExercise(profileId, exerciseId) {
  // Warmups never count toward a PR (routes/sets.js skips them at insert
  // time) — this rebuild must exclude them too, or editing/deleting ANY set
  // for the exercise resurrects a warmup as a "best" for its rep count.
  const repRows = db
    .prepare('SELECT DISTINCT reps FROM sets WHERE profile_id = ? AND exercise_id = ? AND is_warmup = 0 AND drop_of IS NULL')
    .all(profileId, exerciseId);

  // Assisted exercises log ASSISTANCE (more = easier), so "best" is the
  // LOWEST weight at that rep count — the inverse of every other exercise.
  const ex = db.prepare('SELECT is_assisted, weight_mode FROM exercises WHERE id = ?').get(exerciseId);
  const dir = ex?.is_assisted ? 'ASC' : 'DESC';
  // Per-row COALESCE, not a single exercise-wide factor: a set carries its own
  // load_multiplier SNAPSHOT from when it was logged, so an exercise whose
  // weight_mode flipped mid-history (per-arm <-> combined) still compares each
  // set's true effective load rather than its raw number — same fix as
  // checkAndUpdatePR, needed here because ranking picks among many past rows
  // that can carry different snapshots, not just one incoming set.
  const fallbackMultiplier = ex?.weight_mode === 'per_arm' ? 2 : 1;

  const best = db.prepare(`
    SELECT id, weight, weight_unit, logged_at
    FROM sets
    WHERE profile_id = ? AND exercise_id = ? AND reps = ? AND is_warmup = 0 AND drop_of IS NULL
    ORDER BY (CASE WHEN weight_unit = 'lbs' THEN weight * 0.45359237 ELSE weight END)
             * COALESCE(load_multiplier, ?) ${dir},
             logged_at ASC
    LIMIT 1
  `);

  const del = db.prepare('DELETE FROM personal_records WHERE profile_id = ? AND exercise_id = ?');
  const ins = db.prepare(`
    INSERT INTO personal_records (profile_id, exercise_id, weight, weight_unit, reps, achieved_at, set_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  tx(() => {
    del.run(profileId, exerciseId);
    for (const { reps } of repRows) {
      const b = best.get(profileId, exerciseId, reps, fallbackMultiplier);
      // Ties resolve to the OLDEST occurrence (logged_at ASC tiebreak above)
      // — the set that first hit this weight/rep count is "the" record
      // holder; a later repeat of the same value isn't a new PR.
      if (b) ins.run(profileId, exerciseId, b.weight, b.weight_unit, reps, b.logged_at, b.id);
    }
  });
}

module.exports = { recomputePrsForExercise };

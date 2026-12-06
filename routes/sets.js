const express = require('express');
const { db, tx, effectiveVolumeLoadKgSql } = require('../db');
const { recomputePrsForExercise } = require('../pr');
const { MAX_WEIGHT, MAX_REPS, MAX_SET_NUMBER, isValidUnit, validateSetNumerics } = require('../lib/setBounds');
const { computeImprovedFlags } = require('../lib/improved');
const { closeIdleWorkouts } = require('../lib/idleWorkout');
const { findSuspiciousSets, findUnitOutliers } = require('../lib/mislog');

const router = express.Router();

function toKg(weight, unit) {
  return unit === 'lbs' ? weight * 0.45359237 : weight;
}

// Optional per-side rep breakdown (per-arm exercises). Returns {ok, repsR,
// repsL} — both null if neither was sent, or an error if only one was (a
// breakdown needs both sides to mean anything).
function parseRepsSides(reps_r, reps_l) {
  if (reps_r == null && reps_l == null) return { ok: true, repsR: null, repsL: null };
  if (reps_r == null || reps_l == null) return { ok: false };
  const r = Number(reps_r), l = Number(reps_l);
  if (!Number.isInteger(r) || r <= 0 || !Number.isInteger(l) || l <= 0) return { ok: false };
  return { ok: true, repsR: r, repsL: l };
}

// loadMultiplier: this set's per-arm doubling factor (see load_multiplier in
// db.js). personal_records has no multiplier column of its own, so each record
// borrows the one from the SET that holds it (set_id), falling back to the
// exercise's current weight_mode for legacy rows with no set_id. That per-row
// resolution is what recomputePrsForExercise (pr.js) already does; applying
// the incoming set's factor uniformly to both sides instead made the two
// disagree, so a plain edit/delete elsewhere on the exercise could silently
// re-rank the PR — see the "just going forward" flow, which is exactly how an
// exercise ends up with mixed multipliers in the first place.
function checkAndUpdatePR(profileId, exerciseId, weight, unit, reps, setId, loadMultiplier = 1) {
  const newKg = toKg(weight, unit);
  const newEffectiveKg = newKg * loadMultiplier;

  const ex = db.prepare('SELECT is_bodyweight, is_assisted, weight_mode FROM exercises WHERE id = ?').get(exerciseId);
  // Fallback factor for a record whose set_id is NULL (pre-set_id rows).
  const fallbackMultiplier = ex?.weight_mode === 'per_arm' ? 2 : 1;
  // Assisted exercises log ASSISTANCE (more = easier) — the inverse of every
  // other exercise, where more = harder. Flip the sign before folding it into
  // the e1RM-style estimate so "beat previous best" means less assistance (or
  // more reps at the same assistance), not more raw kg.
  const sign = ex?.is_assisted ? -1 : 1;
  const newE1RM = sign * newEffectiveKg * (1 + reps / 30);
  // Fully-unassisted (0 assistance) IS the hardest variant, so comparing by
  // reps is right there. But for a WEIGHTED bodyweight exercise (pull-up plus
  // a belt) 0 added weight is the LIGHTEST variant — and this branch only
  // compares against records at weight = 0, so every rep count never done
  // bodyweight-only reported a "New PR!" for a strictly worse set. The banner
  // lied while History's trophy (keyed on set_id) correctly disagreed on the
  // same screen.
  const isZeroLoad = !!ex?.is_bodyweight && !!ex?.is_assisted && newKg === 0;

  let beatPreviousBest = false;
  if (isZeroLoad) {
    const row = db.prepare(
      `SELECT MAX(reps) as max FROM personal_records WHERE profile_id = ? AND exercise_id = ? AND weight = 0`
    ).get(profileId, exerciseId);
    const prevMaxReps = row?.max || 0;
    beatPreviousBest = reps > prevMaxReps;
  } else {
    const row = db.prepare(
      `SELECT MAX(
         (CASE WHEN pr.weight_unit = 'lbs' THEN pr.weight * 0.45359237 ELSE pr.weight END)
         * COALESCE(s.load_multiplier, ?)
         * (1.0 + pr.reps / 30.0) * ?
       ) as best
       FROM personal_records pr
       LEFT JOIN sets s ON s.id = pr.set_id
       WHERE pr.profile_id = ? AND pr.exercise_id = ?`
    ).get(fallbackMultiplier, sign, profileId, exerciseId);
    const prevBestE1RM = row?.best;
    if (prevBestE1RM == null) {
      // No prior record for this exercise at all — anything logged is a PR.
      beatPreviousBest = true;
    } else {
      // 0.1% threshold to avoid float-noise PRs from tiny rounding — an
      // absolute buffer (not a straight *1.001 multiply) so it tightens the
      // bar in the right direction for assisted's negative-signed values too.
      beatPreviousBest = newE1RM > prevBestE1RM + Math.abs(prevBestE1RM) * 0.001;
    }
  }

  // Always keep the per-rep-count cache up to date — used by the PR list and
  // by recomputePrsForExercise after edits/deletes. "Better at this rep count"
  // also flips for assisted: less assistance wins, not more.
  const existing = db
    .prepare(
      `SELECT pr.*, COALESCE(s.load_multiplier, ?) as eff_multiplier
       FROM personal_records pr
       LEFT JOIN sets s ON s.id = pr.set_id
       WHERE pr.profile_id = ? AND pr.exercise_id = ? AND pr.reps = ?`
    )
    .get(fallbackMultiplier, profileId, exerciseId, reps);
  if (!existing) {
    db.prepare(
      // achieved_at comes from the SET, not the clock: a session logged for
      // yesterday would otherwise date its PRs today. Also makes this agree
      // with recomputePrsForExercise, which has always used logged_at — so a
      // later rebuild no longer silently moves every PR date.
      `INSERT INTO personal_records (profile_id, exercise_id, weight, weight_unit, reps, achieved_at, set_id)
       VALUES (?, ?, ?, ?, ?, COALESCE((SELECT logged_at FROM sets WHERE id = ?), datetime('now')), ?)`
    ).run(profileId, exerciseId, weight, unit, reps, setId ?? null, setId ?? null);
  } else {
    const existingEffectiveKg = toKg(existing.weight, existing.weight_unit) * existing.eff_multiplier;
    if (sign * newEffectiveKg > sign * existingEffectiveKg) {
      db.prepare(
        `UPDATE personal_records
         SET weight = ?, weight_unit = ?,
             achieved_at = COALESCE((SELECT logged_at FROM sets WHERE id = ?), datetime('now')),
             set_id = ?
         WHERE id = ?`
      ).run(weight, unit, setId ?? null, setId ?? null, existing.id);
    }
    // A tie (sign*newKg == sign*existingKg) deliberately leaves set_id
    // untouched — the ORIGINAL set stays the record holder, this one is
    // just a repeat, not a new PR.
  }

  return beatPreviousBest;
}

// Sanity ceilings and the numeric rules live in lib/setBounds.js so the
// backup restore shares them. They were module-local constants here, which
// meant routes/import.js could not reach them and every bound below was
// bypassable through a hand-edited backup file.

router.post('/', (req, res) => {
  const {
    workout_id,
    exercise_id,
    set_number,
    weight,
    weight_unit = 'kg',
    reps,
    reps_r = null,
    reps_l = null,
    rpe = null,
    rir = null,
    notes = null,
    is_warmup = 0,
    drop_of = null
  } = req.body || {};

  if (!workout_id || !exercise_id || set_number == null || weight == null || reps == null) {
    return res.status(400).json({
      error: 'workout_id, exercise_id, set_number, weight, and reps are required'
    });
  }
  if (!isValidUnit(weight_unit)) {
    return res.status(400).json({ error: 'weight_unit must be kg or lbs' });
  }

  const sides = parseRepsSides(reps_r, reps_l);
  if (!sides.ok) return res.status(400).json({ error: 'reps_r and reps_l must both be positive whole numbers, or both omitted' });

  // A per-side breakdown always wins over whatever `reps` was sent — the
  // weaker side is the number every downstream volume/PR/progression
  // calculation should key off, so the client can't send them out of sync.
  // Resolved here rather than in the validator because only this handler
  // knows whether a breakdown was sent.
  const resolvedReps = sides.repsR != null ? Math.min(sides.repsR, sides.repsL) : reps;

  // Coerce + bound-check. Shared with the backup restore, which applies the
  // same rules but skips and counts instead of returning 400.
  const checked = validateSetNumerics({ weight, weight_unit, reps: resolvedReps, set_number, rpe, rir });
  if (!checked.ok) return res.status(400).json({ error: checked.error });
  const { weight: nWeight, reps: nReps, set_number: nSetNumber, rpe: nRpe, rir: nRir } = checked.values;

  // The set must attach to a workout owned by the current profile. bw_kg/
  // started_at are needed below by computeImprovedFlags — selected here so
  // it doesn't have to re-fetch a row this handler already has.
  const workout = db
    .prepare('SELECT id, bw_kg, started_at, is_backdated FROM workouts WHERE id = ? AND profile_id = ?')
    .get(workout_id, req.profileId);
  if (!workout) return res.status(404).json({ error: 'workout not found' });

  // Idle guard (lib/idleWorkout.js): if this workout was still open 4h+ after
  // its last set, it is closed at that set and THIS set is refused, so a set
  // logged the next morning can't stretch yesterday's session to 14 hours
  // (the real 30/11 bug). The client reloads and starts a fresh workout.
  // Only a workout closed by this very request is refused: History's
  // "add set" to an already-finished workout keeps working.
  if (closeIdleWorkouts(db, req.profileId, { workoutId: workout.id }).length) {
    return res.status(409).json({
      error: 'That workout was idle for 4+ hours, so it was finished at its last set. Start a new workout to log this.',
      code: 'workout_idle_closed'
    });
  }

  // logged_at drives every "which day did I train" question there is — weekly
  // volume buckets, muscle coverage, the overload chart's per-session points,
  // PR tie-breaks. Left at datetime('now'), a session logged for yesterday
  // would file all its sets under today and the backdating would be cosmetic.
  // Sets are spaced a minute apart from the session's start so ordering stays
  // deterministic and the finish heuristic (last set + 10 min) still derives
  // a believable duration instead of a two-day one.
  let loggedAt = null;
  if (workout.is_backdated) {
    const priorSets = db
      .prepare('SELECT COUNT(*) AS n FROM sets WHERE workout_id = ?')
      .get(workout_id).n;
    loggedAt = db
      .prepare("SELECT datetime(?, ?) AS t")
      .get(workout.started_at, `+${priorSets} minutes`).t;
  }

  // Validate that the exercise exists (prevents dangling foreign keys and
  // phantom PR records from attacker-supplied exercise IDs).
  const exercise = db.prepare('SELECT id, weight_mode FROM exercises WHERE id = ?').get(Number(exercise_id));
  if (!exercise) return res.status(404).json({ error: 'exercise not found' });

  // Snapshot the per-arm factor at log time — flipping the exercise's
  // weight_mode later must not rewrite this set's meaning.
  const loadMultiplier = exercise.weight_mode === 'per_arm' ? 2 : 1;

  // A drop set must continue a real set of the SAME exercise in the SAME
  // workout, owned by this profile, or it could hang off anything.
  let dropOf = null;
  if (drop_of != null) {
    const parent = db
      .prepare('SELECT id, workout_id, exercise_id, is_warmup FROM sets WHERE id = ? AND profile_id = ?')
      .get(Number(drop_of), req.profileId);
    if (!parent || parent.workout_id !== Number(workout_id) || parent.exercise_id !== Number(exercise_id)) {
      return res.status(400).json({ error: 'drop_of must be a set of the same exercise in this workout' });
    }
    if (parent.is_warmup) return res.status(400).json({ error: 'a warm-up set cannot have a drop set' });
    dropOf = parent.id;
  }
  // Drops are never PRs or "improved" sets: same treatment as a warm-up there.
  const notForRecords = is_warmup || dropOf != null;

  const info = db
    .prepare(
      `INSERT INTO sets (profile_id, workout_id, exercise_id, set_number, weight, weight_unit, reps, reps_r, reps_l, rpe, rir, notes, is_warmup, load_multiplier, logged_at, drop_of)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?)`
    )
    .run(req.profileId, workout_id, exercise_id, nSetNumber, nWeight, weight_unit, nReps, sides.repsR, sides.repsL, nRpe, nRir, notes, is_warmup ? 1 : 0, loadMultiplier, loggedAt, dropOf);

  // Skip PR check for warmup sets — they don't count toward personal bests
  const isNewPR = notForRecords ? false : checkAndUpdatePR(req.profileId, exercise_id, nWeight, weight_unit, nReps, info.lastInsertRowid, loadMultiplier);
  const row = db.prepare('SELECT * FROM sets WHERE id = ?').get(info.lastInsertRowid);
  // Durable (not client-computed): recomputed fresh on every read too, so it
  // survives a reload/backgrounding mid-workout instead of vanishing the
  // moment anything forces a re-fetch — see lib/improved.js.
  const improved = notForRecords ? null : computeImprovedFlags(req.profileId, workout, exercise_id).get(info.lastInsertRowid) || null;
  res.status(201).json({ ...row, is_new_pr: isNewPR, improved_from_last: improved });
});

router.patch('/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM sets WHERE id = ? AND profile_id = ?').get(id, req.profileId);
  if (!existing) return res.status(404).json({ error: 'set not found' });

  if (req.body && 'weight_unit' in req.body && !['kg', 'lbs'].includes(req.body.weight_unit)) {
    return res.status(400).json({ error: 'weight_unit must be kg or lbs' });
  }
  // Numeric fields must parse to finite numbers when present (null allowed for
  // the optional rpe/rir).
  const numericFields = ['weight', 'reps', 'set_number', 'rpe', 'rir'];
  const nullableNumeric = new Set(['rpe', 'rir']);
  for (const f of numericFields) {
    if (req.body && f in req.body) {
      const v = req.body[f];
      if (nullableNumeric.has(f) && v == null) continue;
      const n = Number(v);
      if (!Number.isFinite(n)) {
        return res.status(400).json({ error: `${f} must be a number` });
      }
      if (f === 'weight' && n < 0) return res.status(400).json({ error: 'weight cannot be negative' });
      if ((f === 'reps' || f === 'set_number') && (!Number.isInteger(n) || n <= 0)) {
        return res.status(400).json({ error: `${f} must be a positive whole number` });
      }
      // Same ceilings POST applies — editing a set was a way straight past them.
      const unit = (req.body && req.body.weight_unit) || existing.weight_unit || 'kg';
      if (f === 'weight' && n > MAX_WEIGHT[unit]) {
        return res.status(400).json({ error: `weight must be ${MAX_WEIGHT[unit]} ${unit} or less` });
      }
      if (f === 'reps' && n > MAX_REPS) return res.status(400).json({ error: `reps must be ${MAX_REPS} or fewer` });
      if (f === 'set_number' && n > MAX_SET_NUMBER) {
        return res.status(400).json({ error: `set_number must be ${MAX_SET_NUMBER} or less` });
      }
      if ((f === 'rpe' || f === 'rir') && (n < 0 || n > 10)) {
        return res.status(400).json({ error: `${f} must be between 0 and 10` });
      }
    }
  }

  // reps_r/reps_l drive `reps` when they carry an actual per-side breakdown,
  // so `reps` is handled below rather than via the generic loop and any
  // `reps` sent alongside them is ignored (mirrors POST's behavior).
  //
  // "Carry a breakdown" means non-null, not merely present. The workout view
  // sends the whole set shape on every edit, including reps_r/reps_l as null
  // for the overwhelming majority of exercises that have no per-side split —
  // and keying off presence alone read that as "the sides are in charge",
  // dropped `reps` from the update list, then skipped the per-side branch's
  // own `reps` write because there was no breakdown to derive it from. The
  // result: editing reps from the workout view silently did nothing. Weight
  // saved, reps did not, and the 1RM beside them never moved because it is
  // recomputed from what the server actually stored.
  const body = req.body || {};
  const bodyHasSides = 'reps_r' in body || 'reps_l' in body;
  // Explicit nulls still CLEAR an existing breakdown — they just don't get to
  // veto a plain `reps` edit in the same request.
  const sidesDriveReps = (body.reps_r != null) || (body.reps_l != null);
  const fields = ['weight', 'weight_unit', ...(sidesDriveReps ? [] : ['reps']), 'rpe', 'rir', 'notes', 'set_number', 'is_warmup', 'unit_reviewed', 'form_flag', 'weight_reviewed'];
  const updates = [];
  const values = [];
  for (const f of fields) {
    if (f in (req.body || {})) {
      updates.push(`${f} = ?`);
      values.push(req.body[f]);
    }
  }
  if (bodyHasSides) {
    const rR = 'reps_r' in req.body ? req.body.reps_r : existing.reps_r;
    const rL = 'reps_l' in req.body ? req.body.reps_l : existing.reps_l;
    const sides = parseRepsSides(rR, rL);
    if (!sides.ok) return res.status(400).json({ error: 'reps_r and reps_l must both be positive whole numbers, or both cleared' });
    updates.push('reps_r = ?', 'reps_l = ?');
    values.push(sides.repsR, sides.repsL);
    if (sides.repsR != null) {
      updates.push('reps = ?');
      values.push(Math.min(sides.repsR, sides.repsL));
    }
  }
  if (!updates.length) return res.status(400).json({ error: 'no fields to update' });

  values.push(id);
  db.prepare(`UPDATE sets SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  const row = db.prepare('SELECT * FROM sets WHERE id = ?').get(id);

  // A PATCH may lower weight or reps, so a fresh recompute is the only way
  // to keep PRs honest. Covers the rare case where the edited set used to
  // be the PR for some rep count.
  recomputePrsForExercise(req.profileId, row.exercise_id);
  res.json(row);
});

// Sets whose weight_unit looks like a mistake: for each exercise, whichever
// unit you've logged less often is flagged IF the other unit has it beat 2:1
// or better (skips exercises you genuinely log in both, e.g. hotel-gym lbs
// plates). Fix candidates the normal way — tap the set in History to edit it.
// Confirmed-fine sets (unit_reviewed) are excluded so a real intentional
// lbs/kg switch doesn't get re-flagged on every check.
router.get('/unit-outliers', (req, res) => {
  // Deliberately NOT filtered to unit_reviewed = 0 here: a dismissed set is
  // still part of the picture when working out which unit an exercise usually
  // uses, and whether a given session stands alone. findUnitOutliers drops
  // reviewed rows at reporting time instead.
  const rows = db.prepare(
    `SELECT s.id, s.exercise_id, s.workout_id, e.name AS exercise_name,
            s.weight, s.weight_unit, s.reps, s.logged_at, s.unit_reviewed
       FROM sets s JOIN exercises e ON e.id = s.exercise_id
      WHERE s.profile_id = ? AND s.is_warmup = 0
      ORDER BY s.exercise_id, s.logged_at`
  ).all(req.profileId);

  const nameById = new Map(rows.map((r) => [r.id, r.exercise_name]));
  const outliers = findUnitOutliers(rows)
    .map((o) => ({ ...o, exercise_name: nameById.get(o.set_id) || '' }));
  res.json(outliers);
});

// ---------------------------------------------------------------------------
// Sets whose weight is out of all proportion to your own history for that
// exercise — a missed decimal, an extra zero, a number typed into the wrong
// row. Worth its own endpoint because the progression suggestion is built
// from the heaviest set of your last session: one bad row silently becomes
// that exercise's best and every recommendation after it is nonsense.
//
// Compared on EFFECTIVE load (per-arm doubling, bodyweight plus added) so a
// lift is judged on what it actually moved. Assisted lifts carry their
// assistance figure separately — see lib/mislog.js for why that one is
// compared on the raw number instead.
// ---------------------------------------------------------------------------
router.get('/suspicious', (req, res) => {
  const rows = db.prepare(
    `SELECT s.id, s.exercise_id, s.workout_id, s.logged_at, s.weight, s.weight_unit,
            s.reps, s.weight_reviewed,
            e.name AS exercise_name, e.is_assisted, e.is_bodyweight,
            ${effectiveVolumeLoadKgSql('s', 'e', 'w')} AS load_kg,
            (CASE WHEN s.weight_unit = 'lbs' THEN s.weight * 0.45359237 ELSE s.weight END) AS assist_kg
       FROM sets s
       JOIN exercises e ON e.id = s.exercise_id
       JOIN workouts w ON w.id = s.workout_id
      WHERE s.profile_id = ? AND s.is_warmup = 0
      ORDER BY s.logged_at`
  ).all(req.profileId);

  const byId = new Map(rows.map((r) => [r.id, r]));
  const flagged = findSuspiciousSets(rows.map((r) => ({
    id: r.id,
    exercise_id: r.exercise_id,
    workout_id: r.workout_id,
    logged_at: r.logged_at,
    weight: r.weight,
    weight_unit: r.weight_unit,
    reps: r.reps,
    weight_reviewed: r.weight_reviewed,
    is_assisted: !!r.is_assisted,
    loadKg: r.load_kg,
    assistKg: r.assist_kg
  })));

  res.json(flagged.map((f) => ({ ...f, exercise_name: byId.get(f.set_id)?.exercise_name || '' })));
});

router.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT exercise_id FROM sets WHERE id = ? AND profile_id = ?').get(id, req.profileId);
  if (!existing) return res.status(404).json({ error: 'set not found' });
  // Deleting a set also deletes its drop chain (a drop of a drop of it...),
  // otherwise those rows would be left pointing at nothing.
  tx(() => {
    let ids = [id];
    while (ids.length) {
      const next = ids.flatMap((pid) =>
        db.prepare('SELECT id FROM sets WHERE drop_of = ? AND profile_id = ?').all(pid, req.profileId).map((r) => r.id));
      for (const sid of ids) db.prepare('DELETE FROM sets WHERE id = ?').run(sid);
      ids = next;
    }
  });
  recomputePrsForExercise(req.profileId, existing.exercise_id);
  res.json({ deleted: true });
});

module.exports = router;
// Exported for pr.test.js: this and recomputePrsForExercise (pr.js) are two
// independent implementations of "which set holds the record", and they have
// to agree — see the mixed-multiplier tests there.
module.exports.checkAndUpdatePR = checkAndUpdatePR;

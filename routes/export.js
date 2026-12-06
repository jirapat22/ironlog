const express = require('express');
const { db } = require('../db');
// Export dates use the NZ calendar day: the server runs in UTC, so a morning
// export used to be named after yesterday.
const { nzYmd } = require('../lib/nzDate');

const router = express.Router();

// Parses SQLite's bare "YYYY-MM-DD HH:MM:SS" (UTC, no zone marker) alongside
// real ISO strings, matching public/utils.js's isoToMs convention.
function toMs(iso) {
  return new Date(/Z$|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso.replace(' ', 'T') + 'Z').getTime();
}

function fmtDate(iso) {
  return new Date(toMs(iso)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtDurationMs(startMs, endMs) {
  const mins = Math.max(0, Math.round((endMs - startMs) / 60000));
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)}h ${mins % 60}min`;
}

// A workout can sit open long after training actually stopped (forgotten,
// not explicitly finished) — finished_at then reflects whenever it got
// closed out, not real training time, and the raw gap can read as
// "54h 8min". If the gap between the LAST logged set and finished_at is
// implausible for someone still actively training, report the duration up
// to that last set instead — the readable export is for a coach, and a
// multi-day "session" is more confusing than informative.
const STALE_GAP_MS = 2 * 60 * 60 * 1000; // 2 hours
function sessionDuration(w) {
  if (!w.finished_at) return null;
  const startMs = toMs(w.started_at);
  let endMs = toMs(w.finished_at);
  if (w.sets && w.sets.length) {
    const lastSetMs = Math.max(...w.sets.map((s) => toMs(s.logged_at)));
    if (endMs - lastSetMs > STALE_GAP_MS) endMs = lastSetMs;
  }
  return fmtDurationMs(startMs, endMs);
}

function fmtSetWeight(weight, unit, isBodyweight, isAssisted) {
  if (isAssisted) return !weight ? 'BW' : `BW−${weight}${unit}`;
  if (isBodyweight) return !weight ? 'BW' : `BW+${weight}${unit}`;
  return `${weight}${unit}`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Groups a workout's sets by exercise, preserving first-appearance order
// (sets are logged exercise-by-exercise, so insertion order already groups
// them correctly even with interleaved exercise_ids).
function exerciseGroups(sets) {
  const order = [];
  const byExercise = new Map();
  for (const s of sets) {
    if (!byExercise.has(s.exercise_id)) { byExercise.set(s.exercise_id, []); order.push(s.exercise_id); }
    byExercise.get(s.exercise_id).push(s);
  }
  return order.map((exId) => byExercise.get(exId));
}

function setLine(s) {
  const wt = fmtSetWeight(s.weight, s.weight_unit, s.is_bodyweight, s.is_assisted);
  let str = `${wt} x ${s.reps}`;
  if (s.is_warmup) return `${str} (warmup)`;
  if (s.drop_of) return `${str} (drop)`;
  // sets.rpe is vestigial — the live workout UI only ever writes rir, never
  // rpe (that column's only current writer is the per-ACTIVITY rpe field,
  // a different scale entirely). Old rows carry a leftover rpe, frequently
  // 0, which reads as a real "RPE 0/10" rating to a coach if shown here.
  if (s.rir != null) return `${str} (RIR ${s.rir})`;
  return str;
}

function readableWorkouts(profileId) {
  const workouts = db.prepare(
    `SELECT w.*, pd.day_label
     FROM workouts w
     LEFT JOIN program_days pd ON pd.id = w.program_day_id
     WHERE w.profile_id = ?
     ORDER BY w.started_at ASC`
  ).all(profileId);

  const sets = db.prepare(
    `SELECT s.*, e.name AS exercise_name, e.is_bodyweight, e.is_assisted
     FROM sets s JOIN exercises e ON e.id = s.exercise_id
     WHERE s.profile_id = ?
     ORDER BY s.workout_id, s.id`
  ).all(profileId);

  const setsByWorkout = {};
  for (const s of sets) (setsByWorkout[s.workout_id] ||= []).push(s);
  for (const w of workouts) w.sets = setsByWorkout[w.id] || [];

  return workouts;
}

function renderText(workouts) {
  const lines = [
    'IRONLOG — TRAINING LOG',
    `Exported ${nzYmd()}`,
    ''
  ];

  if (!workouts.length) {
    lines.push('(no workouts logged yet)');
    return lines.join('\n');
  }

  for (const w of workouts) {
    const title = [fmtDate(w.started_at), w.day_label].filter(Boolean).join(' — ');
    const header = `${title} (${w.finished_at ? sessionDuration(w) : 'in progress'})`;
    lines.push('='.repeat(64), header, '='.repeat(64));

    if (w.kind === 'activity') {
      const parts = [];
      if (w.activity_label || w.activity_type) parts.push(w.activity_label || w.activity_type);
      if (w.duration_min) parts.push(`${w.duration_min} min`);
      if (w.distance) parts.push(`${w.distance} ${w.distance_unit || ''}`.trim());
      if (w.rpe) parts.push(`RPE ${w.rpe}`);
      if (parts.length) lines.push(parts.join(' · '));
    } else {
      for (const group of exerciseGroups(w.sets)) {
        lines.push(group[0].exercise_name);
        lines.push('  ' + group.map(setLine).join(', '));
      }
    }

    const footer = [];
    if (w.notes) footer.push(`Notes: ${w.notes}`);
    if (w.feel_rating) footer.push(`Feel: ${w.feel_rating}/10`);
    if (w.bw_kg) footer.push(`Bodyweight: ${w.bw_kg}kg`);
    if (w.calories_burned) footer.push(`Calories: ${w.calories_burned}`);
    if (footer.length) lines.push(footer.join('   '));

    lines.push('');
  }

  return lines.join('\n');
}

function renderHtml(workouts) {
  const sections = workouts.map((w) => {
    const title = [fmtDate(w.started_at), w.day_label].filter(Boolean).join(' — ');
    const dur = w.finished_at ? sessionDuration(w) : 'in progress';

    let body;
    if (w.kind === 'activity') {
      const parts = [];
      if (w.activity_label || w.activity_type) parts.push(escapeHtml(w.activity_label || w.activity_type));
      if (w.duration_min) parts.push(`${w.duration_min} min`);
      if (w.distance) parts.push(escapeHtml(`${w.distance} ${w.distance_unit || ''}`.trim()));
      if (w.rpe) parts.push(`RPE ${w.rpe}`);
      body = `<p class="session__activity">${parts.join(' &middot; ')}</p>`;
    } else {
      body = exerciseGroups(w.sets).map((group) => `
        <div class="exercise">
          <div class="exercise__name">${escapeHtml(group[0].exercise_name)}</div>
          <div class="exercise__sets">${group.map((s) => escapeHtml(setLine(s))).join(', ')}</div>
        </div>`).join('');
    }

    const footer = [];
    if (w.notes) footer.push(`<em>${escapeHtml(w.notes)}</em>`);
    if (w.feel_rating) footer.push(`Feel ${w.feel_rating}/10`);
    if (w.bw_kg) footer.push(`BW ${w.bw_kg}kg`);
    if (w.calories_burned) footer.push(`${w.calories_burned} kcal`);

    return `
      <section class="session">
        <h2>${escapeHtml(title)} <span class="dur">(${dur})</span></h2>
        ${body}
        ${footer.length ? `<div class="session__footer">${footer.join(' &nbsp;&middot;&nbsp; ')}</div>` : ''}
      </section>`;
  }).join('\n');

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>IronLog Training Log</title>
<style>
  body { font-family: Georgia, 'Times New Roman', serif; color: #1a1a1a; background: #fff; max-width: 720px; margin: 0 auto; padding: 32px 24px 60px; line-height: 1.5; }
  h1 { font-family: Arial, sans-serif; font-size: 22px; margin: 0 0 2px; }
  .subtitle { color: #666; font-size: 13px; margin-bottom: 24px; font-family: Arial, sans-serif; }
  .print-hint { background: #fff4ec; border: 1px solid #e07a3c; color: #7a3d1a; padding: 10px 14px; border-radius: 6px; font-family: Arial, sans-serif; font-size: 13px; margin-bottom: 24px; }
  .session { padding: 14px 0; border-top: 1px solid #ddd; page-break-inside: avoid; }
  .session:first-of-type { border-top: none; }
  h2 { font-family: Arial, sans-serif; font-size: 15px; color: #b9502a; margin: 0 0 8px; }
  .dur { color: #888; font-weight: normal; font-size: 13px; }
  .exercise { margin-bottom: 6px; }
  .exercise__name { font-weight: bold; font-size: 13.5px; }
  .exercise__sets { font-size: 13.5px; color: #333; }
  .session__footer { margin-top: 6px; font-size: 12.5px; color: #555; font-family: Arial, sans-serif; }
  .session__activity { font-size: 13.5px; }
  @media print { .print-hint { display: none; } body { padding: 0 8px; } }
</style>
</head>
<body>
  <h1>IronLog &mdash; Training Log</h1>
  <div class="subtitle">Exported ${nzYmd()}</div>
  <div class="print-hint">Tip: use your browser's Print (Ctrl/Cmd+P) and choose &ldquo;Save as PDF&rdquo; to share this.</div>
  ${sections || '<p>(no workouts logged yet)</p>'}
</body>
</html>`;
}

router.get('/readable', (req, res) => {
  const workouts = readableWorkouts(req.profileId);

  if (req.query.format === 'html') {
    res.setHeader('Content-Type', 'text/html');
    return res.send(renderHtml(workouts));
  }

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="ironlog-training-log-${nzYmd()}.txt"`
  );
  // A UTF-8 BOM — without it, Windows text editors (Notepad included) can
  // silently fall back to the system ANSI codepage instead of UTF-8, mangling
  // every non-ASCII character this file uses (em dash, middle dot, minus
  // sign for assisted-exercise weights) into mojibake. The HTML variant
  // doesn't need this since the browser trusts the charset header/meta tag.
  res.send('﻿' + renderText(workouts));
});

// The full backup for one profile. Shared by GET /api/export (session) and
// GET /api/orbit/weekly-export (API key) so the weekly vault copy is the
// exact same payload a manual backup produces.
function buildFullExport(profileId) {
  const exercises = db.prepare('SELECT * FROM exercises ORDER BY muscle_group, name').all();

  const programs = db.prepare('SELECT * FROM programs WHERE profile_id = ? ORDER BY id').all(profileId);
  const days = db.prepare('SELECT * FROM program_days ORDER BY program_id, day_order').all();
  const dayExercises = db.prepare(
    'SELECT * FROM program_day_exercises ORDER BY program_day_id, order_index'
  ).all();
  for (const p of programs) {
    p.days = days
      .filter((d) => d.program_id === p.id)
      .map((d) => ({
        ...d,
        exercises: dayExercises.filter((e) => e.program_day_id === d.id)
      }));
  }

  const workouts = db
    .prepare('SELECT * FROM workouts WHERE profile_id = ? ORDER BY started_at DESC')
    .all(profileId);
  const sets = db.prepare('SELECT * FROM sets WHERE profile_id = ? ORDER BY workout_id, set_number, id').all(profileId);
  const setsByWorkout = {};
  for (const s of sets) {
    (setsByWorkout[s.workout_id] ||= []).push(s);
  }
  for (const w of workouts) {
    w.sets = setsByWorkout[w.id] || [];
  }

  const bodyweights = db
    .prepare('SELECT * FROM bodyweights WHERE profile_id = ? ORDER BY logged_at DESC')
    .all(profileId);

  const personalRecords = db
    .prepare(
      `SELECT pr.*, e.name as exercise_name, e.muscle_group
       FROM personal_records pr
       JOIN exercises e ON e.id = pr.exercise_id
       WHERE pr.profile_id = ?
       ORDER BY e.name, pr.reps`
    )
    .all(profileId);

  const settings = db.prepare('SELECT key, value FROM app_settings WHERE profile_id = ?').all(profileId);

  // The standalone notes/ideas list. It is in accounts.PER_PROFILE_TABLES, so
  // deleting a profile deletes it — and it was absent from this payload, which
  // made export -> delete -> restore lose the whole list silently. That is the
  // `export must cover everything delete removes` invariant, and the test in
  // backup.test.js now derives the assertion from PER_PROFILE_TABLES itself so
  // the next table added can't repeat this.
  //
  // Not to be confused with the `notes` COLUMNS on workouts and sets, which
  // ride along inside those rows and were never affected.
  const notes = db
    .prepare('SELECT text, category, done, created_at FROM notes WHERE profile_id = ? ORDER BY id')
    .all(profileId);

  // Polar watch sessions. Polar only keeps 30 days, so after that this is the
  // only copy. (The Polar access token in polar_links is NOT exported: it's a secret.)
  const polarSessions = db
    .prepare(`SELECT polar_id, started_at, duration_s, sport, avg_hr, max_hr, training_load, distance_m, zones, device
              FROM polar_sessions WHERE profile_id = ? ORDER BY started_at`)
    .all(profileId);

  const polarDaily = db
    .prepare('SELECT * FROM polar_daily WHERE profile_id = ? ORDER BY date')
    .all(profileId)
    .map(({ profile_id, ...day }) => day);

  const payload = {
    exported_at: new Date().toISOString(),
    version: 1,
    exercises,
    programs,
    workouts,
    bodyweights,
    personal_records: personalRecords,
    notes,
    polar_sessions: polarSessions,
    polar_daily: polarDaily,
    settings: Object.fromEntries(settings.map((r) => [r.key, r.value]))
  };
  return payload;
}

router.get('/', (req, res) => {
  const payload = buildFullExport(req.profileId);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="ironlog-backup-${nzYmd()}.json"`
  );
  res.json(payload);
});

module.exports = router;
module.exports.buildFullExport = buildFullExport;

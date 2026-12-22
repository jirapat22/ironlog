import { $, $$, LS, escapeHtml, haptic, primeAudio, toast, actionToast, fmtDuration, stepForExercise, pickMostRecentSets, skeletonBlocks, showPRFlash, e1RM, toKg, fromKg, effectiveLoadKg, pickRecentDay, fmtSetWeight, fmtReps, weightEquiv, improvedFromLastMsg, showSheet, hideSheet, ensureSheet, promptSheet, confirmSheet, confirmWeightModeFix, showBadgeDetail, enableDragReorder, PICKER_GROUP_ORDER, FEEL_OPTIONS, feelEmoji, REP_GOAL_DEFAULT_MIN, REP_GOAL_DEFAULT_MAX, renderNewExerciseForm, muscleTagHTML, pickerChipsHTML, setupPickerFilter, subMuscleShadeClass, exerciseSortHTML, sortExercisesBy, groupBySubMuscle, subGroupToggleHTML, coverageChipsHTML, COVERAGE_GOAL, daysAgo, humanAgo, humanError, formatDateShort, readRepRangeInputs, retryWithAdminCode, equipmentLabel } from './utils.js';
import { API } from './api.js';
import { isWorkingSet, dropPrefillWeight, dropChain, withoutSetAndDrops } from './drops.js';
import { startRestCountdown, cancelRestCountdown, isRestActive, resumeRestCountdown, paintRest, refreshBadgeFromCalendar } from './audio.js';
import { openBodyweightSheet } from './progress.js';

// ---------- Body-weight tracking (for e1RM / load calculations) ----------
let userBwKg = 0;

async function syncUserBodyweight() {
  try {
    const rows = await API.bodyweight();
    if (rows.length) userBwKg = toKg(rows[0].weight, rows[0].weight_unit);
  } catch { /* ignore */ }
}

// Shared with History / Progress / the server rather than a second local copy:
// this used to drop the per-arm multiplier entirely, so the SAME set showed
// "~20 kg 1RM" on its row here and "~40kg 1RM" in History. The trend and
// progression comparisons below are all within one exercise, where a uniform
// multiplier cancels — but it does NOT cancel for an exercise logged under
// both modes ("just going forward"), which is exactly when the server's own
// effKg (routes/workouts.js) would disagree with this.
function loadKg(set, exercise) {
  return effectiveLoadKg(set, exercise, userBwKg);
}

function e1RMForSet(set, exercise) {
  return e1RM(loadKg(set, exercise), set.reps);
}

// ---------- Wake lock ----------
let wakeLockSentinel = null;

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return;
  // Already holding one: renderWorkout() can now run mid-workout (a
  // weight-mode fix re-renders), and overwriting the sentinel orphaned the
  // previous one — releaseWakeLock only ever released the newest, so the
  // screen stayed awake past the end of the workout.
  if (wakeLockSentinel) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => { wakeLockSentinel = null; });
  } catch { /* fail silently */ }
}

function releaseWakeLock() {
  if (wakeLockSentinel) { wakeLockSentinel.release().catch(() => {}); wakeLockSentinel = null; }
}

// ---------- Draft persistence ----------
let workoutState = null;
let stickyTimerHandle = null;
// Set for the duration of finishWorkout()/cancelWorkout(). Guards two things:
// re-entrancy on those buttons themselves (a fast double-tap shouldn't fire
// finish/delete twice), and set-logging actions that could otherwise resolve
// AFTER workoutState has been nulled out mid-flight (tap a set's checkmark
// right as Finish is tapped) and throw trying to touch it.
let workoutEnding = false;

function draftKey(workoutId) { return `ironlog.draft.${workoutId}`; }

function loadDraft(workoutId) {
  try {
    const raw = localStorage.getItem(draftKey(workoutId));
    if (!raw) return { setCounts: {}, inputs: {}, pendingEdits: {} };
    const parsed = JSON.parse(raw);
    return { setCounts: parsed.setCounts || {}, inputs: parsed.inputs || {}, pendingEdits: parsed.pendingEdits || {}, exerciseOrder: parsed.exerciseOrder, exerciseList: parsed.exerciseList, skipped: parsed.skipped || {} };
  } catch {
    return { setCounts: {}, inputs: {}, pendingEdits: {}, skipped: {} };
  }
}

// Persist the workout's current exercise list (after a swap / add / reorder) so
// it survives navigation and reload. Without this, the list is rebuilt from the
// server program template plus logged sets, which re-adds swapped-away
// exercises and drops swaps/adds that have no logged sets yet.
// Saved BOTH locally (fast, works offline) and server-side (survives iOS
// evicting PWA localStorage and resuming on another device — the local-only
// draft was how swaps "switched back" mid-workout in the field).
function persistExerciseList() {
  if (!workoutState) return;
  workoutState.draft.exerciseList = workoutState.programDay.exercises.map((e) => ({
    id: e.id ?? null,
    exercise_id: e.exercise_id,
    name: e.name,
    muscle_group: e.muscle_group,
    sub_muscle: e.sub_muscle ?? null,
    notes: e.notes ?? null,
    is_bodyweight: !!e.is_bodyweight,
    is_assisted: !!e.is_assisted,
    equipment: e.equipment || 'barbell',
    weight_mode: e.weight_mode || 'per_arm',
    target_sets: e.target_sets,
    target_reps: e.target_reps,
    rep_min: e.rep_min ?? null,
    rep_max: e.rep_max ?? null,
    rest_seconds: e.rest_seconds ?? null,
    order_index: e.order_index
  }));
  saveDraft(workoutState.workout.id, workoutState.draft);
  API.updateWorkout(workoutState.workout.id, {
    exercise_list: JSON.stringify(workoutState.draft.exerciseList)
  }).catch(() => { /* best-effort — local draft still covers this device */ });
}

function saveDraft(workoutId, draft) {
  try { localStorage.setItem(draftKey(workoutId), JSON.stringify(draft)); } catch { /* quota */ }
}

function clearDraft(workoutId) {
  try { localStorage.removeItem(draftKey(workoutId)); } catch { /* ignore */ }
}

// Drafts are keyed by workout id and only ever matter for the session
// that's open right now. Anything else is residue from a workout that was
// swept server-side, deleted on another device, or lost its pointer.
function pruneDraftsExcept(keepWorkoutId) {
  const keep = draftKey(keepWorkoutId);
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('ironlog.draft.') && key !== keep) localStorage.removeItem(key);
    }
  } catch { /* ignore */ }
}

function clearDraftInput(workoutId, exId, setNum) {
  if (!workoutState) return;
  const key = `${exId}-${setNum}`;
  if (workoutState.draft.inputs[key]) {
    delete workoutState.draft.inputs[key];
    saveDraft(workoutId, workoutState.draft);
  }
}

// ---------- Offline set outbox ----------
// Reading works offline — the service worker caches every view, so all four
// tabs render with full data on no signal. That made the app LOOK fully
// usable in a basement gym right up to the moment you tapped ✓ and got
// "Failed to fetch" (the raw browser string) with the set simply dropped.
// Bad signal is the normal condition where this app gets used, so a log that
// can't reach the server is parked here and replayed when it can.
//
// New set logs and EDITS to already-saved sets. Deletes, RIR and finishing
// still need a connection: they act on a server-assigned set id, and the set
// owning that id may itself still be sitting in this queue unsent.
const SET_OUTBOX_KEY = 'ironlog.setOutbox';
const SET_OUTBOX_MAX = 300;

function readSetOutbox() {
  try { return JSON.parse(localStorage.getItem(SET_OUTBOX_KEY) || '[]'); } catch { return []; }
}

function writeSetOutbox(items) {
  try { localStorage.setItem(SET_OUTBOX_KEY, JSON.stringify(items.slice(-SET_OUTBOX_MAX))); } catch { /* quota */ }
}

// Two kinds share this queue. A NEW set has no server id yet, so it is
// identified by the slot it occupies in the session — re-tapping ✓ on a row
// that's already waiting corrects that entry instead of logging it twice. An
// EDIT is to a set the server already has, so its id is the identity.
function outboxSlot(p) {
  return p.kind === 'edit'
    ? `edit:${p.set_id}`
    : `log:${p.workout_id}:${p.exercise_id}:${p.set_number}:${p.is_warmup ? 1 : 0}`;
}

function queueSet(payload) {
  const slot = outboxSlot(payload);
  writeSetOutbox([...readSetOutbox().filter((p) => outboxSlot(p) !== slot), payload]);
}

function queuedSetsFor(workoutId) {
  return readSetOutbox().filter((p) => p.workout_id === workoutId);
}

function queuedEditFor(setId) {
  return readSetOutbox().find((p) => p.kind === 'edit' && p.set_id === Number(setId)) || null;
}

// Cancelling or discarding deletes the workout server-side, so anything
// still queued for it has nowhere to land. Drop it here rather than let the
// next flush POST into a 404 and quietly bin it.
function dropQueuedSetsFor(workoutId) {
  writeSetOutbox(readSetOutbox().filter((p) => p.workout_id !== workoutId));
}

// True only for failures where the request never reached the server, which
// are the ones a replay can fix. A 4xx/5xx means it arrived and was refused;
// replaying that just fails again and blocks everything queued behind it.
function isNetworkFailure(err) {
  return !err?.reported && !err?.unauthorized && !/timed out/i.test(err?.message || '');
}

let flushingSetOutbox = false;

async function flushSetOutbox({ silent = false } = {}) {
  if (flushingSetOutbox || !navigator.onLine) return 0;
  const items = readSetOutbox();
  if (!items.length) return 0;
  flushingSetOutbox = true;
  const keep = [];
  let sent = 0;
  try {
    for (let i = 0; i < items.length; i++) {
      try {
        const it = items[i];
        if (it.kind === 'edit') {
          await API.updateSet(it.set_id, it.patch);
          // The draft copy has served its purpose — leaving it would keep
          // rendering over the server value on every future re-render.
          if (workoutState?.draft?.pendingEdits) {
            delete workoutState.draft.pendingEdits[it.set_id];
            saveDraft(workoutState.workout.id, workoutState.draft);
          }
        } else {
          await API.logSet(it);
        }
        sent++;
      } catch (err) {
        if (isNetworkFailure(err)) {
          // Still nothing out there. Keep this one and everything behind it,
          // in order, so sets replay in the sequence they were performed.
          keep.push(...items.slice(i));
          break;
        }
        // The server saw it and said no (workout finished or deleted, stale
        // payload). Drop it rather than let it jam the queue forever.
      }
    }
  } finally {
    writeSetOutbox(keep);
    flushingSetOutbox = false;
  }
  if (sent && !silent) toast(`Synced ${sent} change${sent === 1 ? '' : 's'} made offline`);
  return sent;
}

// Coming back into signal is the one moment the user isn't looking for a
// sync button, so do it for them — then re-render, because the rows that
// were "waiting" are now real sets with ids, PR flags and hints.
window.addEventListener('online', async () => {
  if (await flushSetOutbox()) renderWorkout();
});

// The small readout under a set row's weight. For a per-arm exercise it shows
// the TOTAL (both sides) alongside what you typed, so per-arm and total are
// visible SIMULTANEOUSLY — you enter one dumbbell's weight and immediately see
// the 2-arm total the volume is based on. For everything else it's the usual
// kg/lb unit equivalent.
function weightHintText(w, u, ex) {
  const wn = parseFloat(w);
  if (ex && ex.weight_mode === 'per_arm' && !ex.is_bodyweight && Number.isFinite(wn) && wn > 0) {
    return `= ${+(wn * 2).toFixed(1)} ${u} total`;
  }
  // Weight breakdown — opt-in per exercise (bar_weight_kg set via Exercise
  // settings). Purely explanatory: never changes what's stored for the set,
  // only how the entered TOTAL is broken down. A barbell splits evenly
  // across two sides (per-side plate loading); a machine's base weight
  // (sled/carriage/stack) isn't loaded "per side" at all, so it's shown as a
  // flat addition instead — matches how these get manually accounted for
  // today (e.g. leg press, hip thrust: "the plates I loaded, +20 for the
  // sled") without silently mis-describing the machine as bar-and-plates.
  // Hidden below the base weight (an entry error — can't lift less than the
  // equipment's own weight) rather than showing a confusing negative number;
  // AT the base weight (no plates loaded — an empty-sled warmup) is valid
  // and worth its own wording, not falling through to the plain kg/lb line
  // below, which made a freshly-configured base weight look like it wasn't
  // taking effect at all whenever the tested/first-logged weight was at it.
  if (ex && (ex.equipment === 'barbell' || ex.equipment === 'machine') && ex.bar_weight_kg != null && Number.isFinite(wn) && wn > 0) {
    const baseInUnit = u === 'lbs' ? fromKg(ex.bar_weight_kg, 'lbs') : ex.bar_weight_kg;
    if (ex.equipment === 'barbell') {
      const perSide = (wn - baseInUnit) / 2;
      if (perSide > 0) return `= ${+perSide.toFixed(1)} ${u}/side + ${+baseInUnit.toFixed(1)} ${u} bar`;
      if (perSide === 0) return `= bar only (${+baseInUnit.toFixed(1)} ${u})`;
    } else {
      const loaded = wn - baseInUnit;
      if (loaded > 0) return `= ${+loaded.toFixed(1)} ${u} loaded + ${+baseInUnit.toFixed(1)} ${u} base`;
      if (loaded === 0) return `= base only (${+baseInUnit.toFixed(1)} ${u})`;
    }
  }
  return workoutState?.showEquiv ? weightEquiv(w, u) : '';
}

// Live tag on a set row, recomputed as weight/unit change.
function updateRowEquiv(row) {
  const eqEl = row?.querySelector('[data-eq]');
  if (!eqEl) return;
  const w = row.querySelector('[data-field="weight"] .num-input__field')?.value;
  const u = row.querySelector('[data-unit]')?.textContent.trim();
  const exId = Number(row.dataset.ex);
  const ex = workoutState?.programDay?.exercises?.find((e) => e.exercise_id === exId);
  eqEl.textContent = weightHintText(w, u, ex);
}

// "If I put the weight up, how many reps is the same set?" — the question you
// actually ask standing at the rack, which a bare 1RM number doesn't answer.
// Each unlogged row remembers the weight and reps it was rendered with, and
// once you move the weight off that baseline this reports the rep count at the
// new weight that matches it, via the same Epley estimate the rest of the app
// uses. Comparison runs on EFFECTIVE load so a per-arm or bodyweight lift is
// judged on what it actually moves.
const EQUIV_HIDE_MS = 6000;
const equivHideTimers = new WeakMap();

function equivalentRepsText(row) {
  const exId = Number(row.dataset.ex);
  const ex = workoutState?.programDay?.exercises?.find((e) => e.exercise_id === exId);
  if (!ex) return '';
  const baseW = parseFloat(row.dataset.baseW);
  const baseR = parseInt(row.dataset.baseR, 10);
  const baseU = row.dataset.baseU || 'kg';
  if (!Number.isFinite(baseW) || !Number.isFinite(baseR) || baseR <= 0) return '';

  const w = parseFloat(row.querySelector('[data-field="weight"] .num-input__field')?.value);
  const u = row.querySelector('[data-unit]')?.textContent.trim() || baseU;
  if (!Number.isFinite(w)) return '';

  const baseLoad = loadKg({ weight: baseW, weight_unit: baseU }, ex);
  const newLoad = loadKg({ weight: w, weight_unit: u }, ex);
  if (!(baseLoad > 0) || !(newLoad > 0)) return '';
  // Same weight as you started on — nothing to convert, and saying so would
  // just be noise on a row you haven't really touched.
  if (Math.abs(baseLoad - newLoad) < 0.01) return '';

  const target1RM = e1RM(baseLoad, baseR);
  const reps = Math.round(30 * (target1RM / newLoad - 1));
  const baseLabel = `${fmtSetWeight(baseW, baseU, !!ex.is_bodyweight, !!ex.is_assisted)} × ${baseR}`;
  // Past the estimated 1RM of the set you started from there is no rep count
  // that matches — better to say that than to round up to a fictional single.
  if (reps < 1) return `&#x21C4; heavier than a single at ${escapeHtml(baseLabel)}`;
  return `&#x21C4; &asymp; ${reps} rep${reps === 1 ? '' : 's'} matches ${escapeHtml(baseLabel)}`;
}

// The "~101 kg 1RM" hint on a logged row is built from the SAVED set, so it
// sat unchanged while you edited the weight or reps above it and only caught
// up when you tapped the checkmark. Reported twice as "1rm doesnt change when
// i change weights or reps" — the second time after a fix that only covered
// the moment of saving. The kg/lb line right next to it already updates as
// you type; this makes the estimate behave the same.
//
// Only the estimate. The trophy and the "beat last time" arrow are decided by
// the server against every other session, so they cannot honestly be
// recomputed against a number that has not been saved yet — they stay put
// until the edit commits, and refreshLoggedBadges settles them.
function updateRowE1RM(row) {
  if (!row?.dataset.setId) return;
  const hint = [...row.querySelectorAll('.set-row__hint')].find((h) => /1RM/.test(h.textContent));
  if (!hint) return;
  const exId = Number(row.dataset.ex);
  const ex = workoutState?.programDay?.exercises?.find((x) => x.exercise_id === exId);
  const w = parseFloat(row.querySelector('[data-field="weight"] .num-input__field')?.value || '0');
  const reps = parseInt(row.querySelector('[data-field="reps"] .num-input__field')?.value || '0', 10);
  const unit = row.querySelector('[data-unit]')?.textContent.trim() || 'kg';
  if (!(reps > 0) || !Number.isFinite(w)) return;
  // Carry the SET's own per-arm factor, snapshotted when it was logged, not
  // the exercise's current weight_mode. Dropping it lets effectiveLoadKg fall
  // back to that current mode, which is precisely what the per-set snapshot
  // exists to avoid: flip an exercise to "per arm, just going forward" and
  // this live number would double for sets logged before the flip, while the
  // committed one (which reads the stored set) would not.
  const logged = workoutState?.loggedSets?.find((x) => x.id === Number(row.dataset.setId));
  const load = loadKg({ weight: w, weight_unit: unit, load_multiplier: logged?.load_multiplier }, ex);
  if (!(load > 0)) return;
  hint.textContent = `~${Math.round(e1RM(load, reps))} kg 1RM`;
}

function updateRowEquivalence(row) {
  const el = row?.querySelector('[data-equiv]');
  if (!el) return;
  const html = equivalentRepsText(row);
  el.innerHTML = html;
  el.hidden = !html;
  // "Only while you're changing things": it fades out once the row has been
  // left alone, so a card you're only reading doesn't carry an extra line.
  clearTimeout(equivHideTimers.get(el));
  if (html) equivHideTimers.set(el, setTimeout(() => { el.hidden = true; }, EQUIV_HIDE_MS));
}

// Picks which draft bucket a row's in-progress edits belong in: an already
// LOGGED row (has a set id) gets workoutState.draft.pendingEdits, keyed by
// set id — a still-unconfirmed row gets draft.inputs, keyed by exercise+set
// number (matching the pre-existing convention). Without routing logged rows
// somewhere, editing a mistyped weight/reps/note on a saved set had nowhere
// to live: typing a correction but tapping something on a DIFFERENT exercise
// before hitting the checkmark triggers a full renderWorkoutView() rebuild,
// which reads straight from the stale server-saved `logged.*` values and
// silently reverts the correction with zero warning.
function draftEntryFor(row) {
  if (row.dataset.setId) {
    if (!workoutState.draft.pendingEdits) workoutState.draft.pendingEdits = {};
    return { store: workoutState.draft.pendingEdits, key: row.dataset.setId };
  }
  const key = `${Number(row.dataset.ex)}-${Number(row.dataset.set)}`;
  return { store: workoutState.draft.inputs, key };
}

function markRowTouched(row) {
  if (!row || !workoutState) return;
  row.removeAttribute('data-pristine');
  const wIn = row.querySelector('[data-field="weight"] .num-input__field');
  const rIn = row.querySelector('[data-field="reps"] .num-input__field');
  const uBtn = row.querySelector('[data-unit]');
  const rirAttr = row.dataset.rir;
  const { store, key } = draftEntryFor(row);
  const existing = store[key] || {};
  store[key] = {
    ...existing,
    w: wIn ? wIn.value : '',
    u: uBtn ? uBtn.textContent.trim() : 'kg',
    r: rIn ? rIn.value : '',
    rir: rirAttr === '' || rirAttr == null ? null : Number(rirAttr)
  };
  saveDraft(workoutState.workout.id, workoutState.draft);
}

// Sibling to markRowTouched for the extras-panel fields (note, per-side
// reps) — kept separate since they live outside .num-input__field and are
// wired from a different oninput branch. Merges into the same draft entry
// (not a straight overwrite) so typing a note doesn't clobber a weight/reps
// draft already saved for this row, or vice versa.
function markRowExtrasTouched(row) {
  if (!row || !workoutState) return;
  const noteIn = row.querySelector('[data-note]');
  const rIn = row.querySelector('[data-reps-r]');
  const lIn = row.querySelector('[data-reps-l]');
  const { store, key } = draftEntryFor(row);
  const existing = store[key] || {};
  store[key] = {
    ...existing,
    note: noteIn ? noteIn.value : (existing.note ?? ''),
    repsR: rIn ? rIn.value : (existing.repsR ?? ''),
    repsL: lIn ? lIn.value : (existing.repsL ?? '')
  };
  saveDraft(workoutState.workout.id, workoutState.draft);
}

// Rows are rendered 1..getSetCount(), so this is also the guard against a
// stored set_number that is out of all proportion — one such row (from an
// import, or any client that isn't this one) sized the list at ~1e6 and the
// whole workout failed to open with "Invalid string length". The server now
// rejects those on the way in; this keeps a workout that already has one
// openable rather than permanently lost.
const MAX_RENDERED_SETS = 100;

function getSetCount(ex) {
  const override = workoutState?.draft?.setCounts?.[ex.exercise_id];
  const loggedMax = Math.max(
    0,
    ...workoutState.loggedSets.filter((s) => s.exercise_id === ex.exercise_id).map((s) => s.set_number)
  );
  return Math.min(MAX_RENDERED_SETS, Math.max(override ?? ex.target_sets, loggedMax));
}

// ---------- Log a non-strength activity (class / run / cardio) ----------
const ACTIVITY_TYPES = [
  ['hyrox', 'HYROX'], ['hiit', 'HIIT'], ['boxing', 'Boxing'], ['pilates', 'Pilates'],
  ['run', 'Run'], ['cycle', 'Cycle'], ['row', 'Row'], ['swim', 'Swim'], ['walk', 'Walk'],
  ['stairmaster', 'StairMaster'], ['tennis', 'Tennis'], ['sport', 'Sport'],
  ['cardio', 'Cardio'], ['class', 'Class'], ['other', 'Other']
];

// Only these are naturally distance-tracked — hidden for everything else (a
// HIIT circuit, boxing round, Pilates class etc. don't have a "distance").
const DISTANCE_TYPES = new Set(['run', 'cycle', 'row', 'swim', 'walk']);

// Three effort levels instead of a raw 6-10 pick. The actual complaint was
// that precisely ranking "was that a 7 or an 8" is more decision than it's
// worth — the calorie multiplier only spans 0.8-1.04 across the whole range
// anyway (see calories.js), so collapsing to three representative values
// loses little. Still stored as the same 6-10 RPE number calories.js expects.
const RPE_OPTIONS = [[6, 'Easy'], [8, 'Moderate'], [10, 'Hard']];
function closestRpeOption(rpe) {
  if (rpe == null) return null;
  return RPE_OPTIONS.map(([n]) => n).reduce((a, b) => Math.abs(b - rpe) < Math.abs(a - rpe) ? b : a);
}

// One-tap starting point for "muscles worked" — the typical prime movers for
// each activity, so a HIIT or boxing class doesn't need 4-5 individual chip
// taps every time. Applied when a type is picked on a NEW log; never
// overrides an edit of an already-saved activity (existingTags wins there).
const ACTIVITY_DEFAULT_MUSCLES = {
  hyrox: ['legs', 'core', 'back', 'shoulders'],
  hiit: ['legs', 'core', 'shoulders', 'chest'],
  boxing: ['shoulders', 'core', 'biceps', 'triceps'],
  pilates: ['core'],
  run: ['legs', 'core'],
  cycle: ['legs', 'core'],
  row: ['back', 'legs', 'core'],
  swim: ['shoulders', 'back', 'core', 'legs'],
  walk: ['legs'],
  stairmaster: ['legs'],
  cardio: ['legs', 'core'],
  class: ['legs', 'core', 'shoulders']
};

// `existing` (a workout row with kind='activity') switches this into edit
// mode: prefills every field and PATCHes instead of POSTing on save. Editing
// in place beats delete-and-relog because the latter loses the original
// logged_at/started_at and is needlessly fiddly for a typo fix.
function openActivitySheet(existing = null, { onSaved } = {}) {
  const sheet = ensureSheet('activity-sheet');
  const chip = (val, label, attr, active) =>
    `<button class="act-chip ${active ? 'act-chip--on' : ''}" data-${attr}="${val}">${escapeHtml(label)}</button>`;
  let existingTags = [];
  if (existing) { try { existingTags = JSON.parse(existing.muscle_tags || '[]'); } catch { existingTags = []; } }
  // An activity whose stored type is not one of the chips — a legacy value,
  // or one written straight to the API. Without this the sheet highlighted no
  // chip at all and the save handler's `|| 'other'` fallback then REWROTE the
  // session as "Other", silently, just for having been opened. Verified:
  // a session stored as 'squash' came back as 'other' with its calories
  // recalculated from a different MET. Treat it as a custom Sport instead,
  // which is exactly what it is.
  const storedType = existing ? existing.activity_type : null;
  const isKnownType = ACTIVITY_TYPES.some(([v]) => v === storedType);
  const initialType = existing ? (isKnownType ? storedType : 'sport') : ACTIVITY_TYPES[0][0];
  const initialLabel = existing
    ? (existing.activity_label || (isKnownType ? '' : storedType) || '')
    : '';
  const initialMuscles = existing ? existingTags : (ACTIVITY_DEFAULT_MUSCLES[initialType] || []);
  const activeRpe = existing ? closestRpeOption(existing.rpe) : null;
  sheet.innerHTML = `
    <div class="sheet__inner">
      <div class="sheet__head"><button class="btn--icon" data-close-sheet>←</button><div class="sheet__title">${existing ? 'Edit activity' : 'Log activity'}</div><span style="width:40px"></span></div>
      <div class="sheet__body">
        <label class="form-label">Type</label>
        <div class="act-chips">${ACTIVITY_TYPES.map(([v, l]) => chip(v, l, 'act-type', v === initialType)).join('')}</div>

        <div id="act-label-wrap" class="${initialType === 'sport' ? '' : 'hidden'}">
          <label class="form-label" style="margin-top:16px">Which sport? <span style="color:var(--text-dim);font-weight:400">· optional</span></label>
          <div class="card__subtitle" style="margin:-4px 0 8px">Named here it reads as itself in History, instead of just "Sport".</div>
          <input class="input" id="act-label" type="text" maxlength="40" placeholder="e.g. Squash" value="${escapeHtml(initialLabel)}"/>
        </div>

        <label class="form-label" style="margin-top:16px">Duration (minutes)</label>
        <input class="input" id="act-dur" type="text" inputmode="numeric" placeholder="e.g. 45" value="${existing ? existing.duration_min : ''}"/>

        <label class="form-label" style="margin-top:16px">How hard? <span style="color:var(--text-dim);font-weight:400">· optional</span></label>
        <div class="card__subtitle" style="margin:-4px 0 8px">How it felt — a different scale than the RIR on your strength sets.</div>
        <div class="act-chips">${RPE_OPTIONS.map(([n, label]) => chip(n, label, 'act-rpe', activeRpe === n)).join('')}</div>

        <div id="act-distance-wrap" class="${DISTANCE_TYPES.has(initialType) ? '' : 'hidden'}">
          <label class="form-label" style="margin-top:16px">Distance <span style="color:var(--text-dim);font-weight:400">· optional</span></label>
          <div class="set-edit__row">
            <input class="input" id="act-dist" type="text" inputmode="decimal" placeholder="e.g. 5.2" style="flex:1" value="${existing?.distance ?? ''}"/>
            <button class="unit-toggle kg" id="act-dist-unit">${existing?.distance_unit || 'km'}</button>
          </div>
        </div>

        <label class="form-label" style="margin-top:16px">Muscles worked <span style="color:var(--text-dim);font-weight:400">· keeps recovery honest</span></label>
        <div class="act-chips">${PICKER_GROUP_ORDER.map((g) => chip(g, g, 'act-mg', initialMuscles.includes(g))).join('')}</div>

        <label class="settings-row" style="margin-top:16px">
          <span>Count this as a workout</span>
          <button class="toggle ${existing?.counts_as_workout ? 'toggle--on' : ''}" id="act-counts-workout" aria-pressed="${!!existing?.counts_as_workout}">
            <span class="toggle__dot"></span>
          </button>
        </label>
        <div class="card__subtitle" style="margin-top:-4px">Off by default — shows as just a dot on the calendar. Flip this if it was a real session, and it counts toward your streak instead.</div>

        <label class="form-label" style="margin-top:16px">Notes</label>
        <input class="input" id="act-notes" placeholder="Optional" value="${escapeHtml(existing?.notes || '')}"/>

        <button class="btn btn--primary btn--block" id="act-save" style="margin-top:20px">${existing ? 'Update activity' : 'Save activity'}</button>
      </div>
    </div>`;
  showSheet(sheet);

  sheet.onclick = async (e) => {
    if (e.target.closest('[data-close-sheet]')) return hideSheet(sheet);
    const t = e.target.closest('[data-act-type]');
    if (t) {
      sheet.querySelectorAll('[data-act-type]').forEach((b) => b.classList.toggle('act-chip--on', b === t));
      const type = t.dataset.actType;
      sheet.querySelector('#act-distance-wrap').classList.toggle('hidden', !DISTANCE_TYPES.has(type));
      sheet.querySelector('#act-label-wrap').classList.toggle('hidden', type !== 'sport');
      if (!existing) {
        const defaults = ACTIVITY_DEFAULT_MUSCLES[type] || [];
        sheet.querySelectorAll('[data-act-mg]').forEach((b) => b.classList.toggle('act-chip--on', defaults.includes(b.dataset.actMg)));
      }
      return;
    }
    const r = e.target.closest('[data-act-rpe]');
    if (r) { const on = r.classList.contains('act-chip--on'); sheet.querySelectorAll('[data-act-rpe]').forEach((b) => b.classList.remove('act-chip--on')); if (!on) r.classList.add('act-chip--on'); return; }
    const mg = e.target.closest('[data-act-mg]');
    if (mg) { mg.classList.toggle('act-chip--on'); haptic(8); return; }
    const u = e.target.closest('#act-dist-unit');
    if (u) { const next = u.textContent.trim() === 'km' ? 'mi' : 'km'; u.textContent = next; u.classList.toggle('kg', next === 'km'); return; }
    const workoutToggle = e.target.closest('#act-counts-workout');
    if (workoutToggle) {
      const nowOn = !workoutToggle.classList.contains('toggle--on');
      workoutToggle.classList.toggle('toggle--on', nowOn);
      workoutToggle.setAttribute('aria-pressed', String(nowOn));
      haptic(10);
      return;
    }

    if (e.target.closest('#act-save')) {
      const minutes = parseInt(document.getElementById('act-dur').value || '0', 10);
      if (!minutes || minutes <= 0) return toast('Enter the duration in minutes');
      const activity_type = sheet.querySelector('[data-act-type].act-chip--on')?.dataset.actType || 'other';
      const rpeEl = sheet.querySelector('[data-act-rpe].act-chip--on');
      const rpe = rpeEl ? Number(rpeEl.dataset.actRpe) : null;
      // Ignore a stale typed value left over from a distance-tracked type the
      // user switched away from — the field's hidden but its input isn't cleared.
      const distVal = DISTANCE_TYPES.has(activity_type) ? parseFloat(document.getElementById('act-dist').value || '') : NaN;
      const distance = Number.isFinite(distVal) && distVal > 0 ? distVal : null;
      const distance_unit = distance != null ? document.getElementById('act-dist-unit').textContent.trim() : null;
      const muscle_tags = [...sheet.querySelectorAll('[data-act-mg].act-chip--on')].map((b) => b.dataset.actMg);
      const notes = document.getElementById('act-notes').value.trim() || null;
      // Same reason the distance field is ignored off its own types: the input
      // keeps its value when hidden, so switching Sport -> Run would otherwise
      // carry "Squash" along as the label of a run.
      const activity_label = activity_type === 'sport'
        ? (document.getElementById('act-label').value.trim() || null)
        : null;
      const counts_as_workout = sheet.querySelector('#act-counts-workout').classList.contains('toggle--on');
      const btn = document.getElementById('act-save');
      btn.disabled = true; btn.textContent = 'Saving…';
      const payload = { activity_type, activity_label, duration_min: minutes, rpe, distance, distance_unit, muscle_tags, notes, counts_as_workout };
      try {
        const saved = existing ? await API.updateActivity(existing.id, payload) : await API.logActivity(payload);
        haptic(20); hideSheet(sheet);
        if (existing) {
          toast('Activity updated');
          onSaved?.(saved);
        } else {
          document.dispatchEvent(new CustomEvent('ironlog:switch-tab', { detail: 'history' }));
          if (saved.calories_burned == null) {
            actionToast('Activity logged — no calorie estimate (no bodyweight on file)', 'Log weight', () => openBodyweightSheet());
          } else {
            toast('Activity logged');
          }
        }
      } catch (err) { toast(humanError(err)); btn.disabled = false; btn.textContent = existing ? 'Update activity' : 'Save activity'; }
    }
  };
}

// ---------- Workout rendering ----------
async function renderWorkout(retriedAfterMissing = false) {
  workoutEnding = false;
  // A fresh mount (tab switch, reload, a different workout) starts in the
  // normal view — reorder is a thing you step into deliberately, not a mode
  // to come back and find yourself still in.
  reorderMode = false;
  // Drain anything logged on no signal before we read the workout back, so
  // the sets we're about to paint include them rather than showing them as
  // still-waiting for one render and then jumping.
  await flushSetOutbox({ silent: true });
  const root = $('#view-workout');
  let activeId = Number(localStorage.getItem(LS.activeWorkoutId) || 0);

  // localStorage gone (iOS storage eviction, new device) but a workout is
  // still open server-side? Adopt it instead of stranding it invisible.
  if (!activeId) {
    try {
      const active = await API.activeWorkout();
      if (active?.id) {
        activeId = active.id;
        localStorage.setItem(LS.activeWorkoutId, String(active.id));
        if (active.program_day_id) {
          localStorage.setItem(LS.activeProgramDayId, String(active.program_day_id));
        }
      }
    } catch { /* offline — fall through to the empty state */ }
  }

  if (!activeId) {
    // No session any more (finished, discarded, swept stale, or localStorage
    // lost) — a rest timer left over from it has nothing to count down FOR.
    // Without this it keeps running to completion and beeps at you long
    // after the workout it belonged to ended.
    cancelRestCountdown();
    // Calm redesign (21/11/2026): the front door is now a few cards. On a
    // phone they stack; on a desktop .home-grid puts "Next up" on the left
    // and "This week" + the start buttons beside it (see style.css).
    // #home-nextup starts as the plain "No active workout" card, so a brand
    // new profile (no history, no programs) still sees something friendly;
    // renderHomeNextUp() swaps it for the real "Next up" card when it can.
    // Every button keeps its data-* hook, so the click handler below is
    // unchanged.
    root.innerHTML = `
      <div class="home-grid">
        <div class="home-col">
          <div id="home-nextup">
            <div class="home-card home-empty">
              <div class="empty__icon">&#x1F4AA;</div>
              <div>No active workout</div>
            </div>
          </div>
          <div id="home-last"></div>
        </div>
        <div class="home-col">
          <div id="home-week"></div>
          <div class="home-actions">
            <button class="btn btn--primary btn--block" data-start-quick>Quick workout</button>
            <button class="btn btn--ghost btn--block" data-go-programs>Pick a program</button>
            <button class="btn btn--ghost btn--block" data-log-activity>Log a class / run / cardio</button>
            <button class="btn btn--ghost btn--block" data-log-past>Log a past session</button>
          </div>
        </div>
      </div>`;
    renderHomeNextUp();
    renderHomeWeek();
    root.onclick = async (e) => {
      if (e.target.closest('[data-go-programs]'))
        document.dispatchEvent(new CustomEvent('ironlog:switch-tab', { detail: 'programs' }));
      if (e.target.closest('[data-log-activity]')) return openActivitySheet();
      const nextBtn = e.target.closest('[data-start-next-day]');
      if (nextBtn) {
        nextBtn.disabled = true;
        const dayId = Number(nextBtn.dataset.startNextDay);
        try {
          const w = await API.startWorkout(dayId);
          localStorage.setItem(LS.activeWorkoutId, String(w.id));
          localStorage.setItem(LS.activeProgramDayId, String(dayId));
          renderWorkout();
        } catch (err) { toast(humanError(err)); nextBtn.disabled = false; }
        return;
      }
      // Same flow as a quick workout, just dated to an earlier day — you then
      // log sets into it normally and finish as usual.
      const pastBtn = e.target.closest('[data-log-past]');
      if (pastBtn) {
        const startedAt = await pickRecentDay({
          title: 'Log a past session',
          message: 'Which day was this workout? You can log sets into it exactly as you would a live one.',
          minDaysBack: 1
        });
        if (!startedAt) return;
        pastBtn.disabled = true; pastBtn.textContent = 'Starting…';
        try {
          const w = await API.startQuickWorkout(startedAt);
          localStorage.setItem(LS.activeWorkoutId, String(w.id));
          localStorage.removeItem(LS.activeProgramDayId);
          renderWorkout();
        } catch (err) { toast(humanError(err)); pastBtn.disabled = false; pastBtn.textContent = 'Log a past session'; }
        return;
      }
      if (e.target.closest('[data-start-quick]')) {
        const btn = e.target.closest('[data-start-quick]');
        btn.disabled = true; btn.textContent = 'Starting…';
        try {
          const w = await API.startQuickWorkout();
          localStorage.setItem(LS.activeWorkoutId, String(w.id));
          localStorage.removeItem(LS.activeProgramDayId);
          renderWorkout();
        } catch (err) { toast(humanError(err)); btn.disabled = false; btn.textContent = 'Quick workout'; }
      }
    };
    return;
  }

  root.innerHTML = skeletonBlocks(3);

  try {
    const workout = await API.workout(activeId);
    if (workout.finished_at) {
      localStorage.removeItem(LS.activeWorkoutId);
      localStorage.removeItem(LS.activeProgramDayId);
      return renderWorkout();
    }

    const programDayId =
      workout.program_day_id || Number(localStorage.getItem(LS.activeProgramDayId) || 0);

    // Local draft first (freshest, survives offline edits); fall back to the
    // server-side snapshot when localStorage is gone (iOS storage eviction,
    // another device) so mid-workout swaps/adds don't silently revert.
    const draft = loadDraft(workout.id);
    let savedList = draft.exerciseList;
    if (!savedList?.length && workout.exercise_list) {
      try { savedList = JSON.parse(workout.exercise_list); } catch { savedList = null; }
    }
    const savedListExIds = savedList?.length ? savedList.map((e) => e.exercise_id) : [];

    const [days, last, settings, recentSessions, freshExercises, suspicious] = await Promise.all([
      programDayId
        ? fetchDayDetails(programDayId)
        : Promise.resolve({ day_label: 'Quick Workout', exercises: [], id: null }),
      programDayId
        ? API.lastWorkout(programDayId).catch(() => null)
        : Promise.resolve(null),
      API.settings().catch(() => ({})),
      programDayId
        ? API.recentWorkouts(programDayId, 4).catch(() => [])
        : Promise.resolve([]),
      // Fresh catalog rows for the saved exercise list — a workout's
      // exercise list is snapshotted the moment it's built (see the overlay
      // below), so an exercise's OWN metadata (rep range, equipment...) has
      // to be re-fetched live or an edit made mid-workout (or to an exercise
      // swapped in outside the day's own template, or in a quick workout
      // with no day template to refresh against at all) never shows up.
      savedListExIds.length ? API.exercisesByIds(savedListExIds).catch(() => []) : Promise.resolve([]),
      // Sets whose weight is out of proportion to your own history. The
      // progression suggestion is read from the heaviest set of your last
      // session, so one bad row silently drives every recommendation for that
      // exercise until it's dealt with.
      API.suspiciousSets().catch(() => [])
    ]);
    await syncUserBodyweight();

    workoutState = {
      workout,
      programDay: days,
      last,
      // Most-recent first, excluding the current in-progress workout
      recentSessions: recentSessions.filter((w) => w.id !== workout.id),
      startedAt: workout.started_at,
      loggedSets: [...(workout.sets || [])],
      openExtras: new Set(),
      draft,
      preferredUnit: settings.preferred_unit || 'kg',
      showEquiv: settings.show_weight_equiv !== '0',
      suspicious: suspicious || []
    };

    // Reconstruct any exercises that were added mid-workout (not in the program template).
    // workout.sets now includes exercise_name/muscle_group/flags from the JOIN.
    const templateExIds = new Set(workoutState.programDay.exercises.map((e) => e.exercise_id));
    const extraById = new Map();
    for (const s of workoutState.loggedSets) {
      if (!templateExIds.has(s.exercise_id) && !extraById.has(s.exercise_id)) {
        extraById.set(s.exercise_id, {
          id: null,
          exercise_id: s.exercise_id,
          name: s.exercise_name || `Exercise ${s.exercise_id}`,
          muscle_group: s.muscle_group || '',
          sub_muscle: s.sub_muscle ?? null,
          notes: null,
          is_bodyweight: !!s.is_bodyweight,
          is_assisted: !!s.is_assisted,
          equipment: s.equipment || null,
          weight_mode: s.weight_mode || 'per_arm',
          rep_min: s.rep_min ?? null,
          rep_max: s.rep_max ?? null,
          bar_weight_kg: s.bar_weight_kg ?? null,
          target_sets: Math.max(...workoutState.loggedSets.filter(x => x.exercise_id === s.exercise_id).map(x => x.set_number)),
          target_reps: s.reps,
          order_index: workoutState.programDay.exercises.length + extraById.size
        });
      }
    }
    for (const ex of extraById.values()) workoutState.programDay.exercises.push(ex);

    if (savedList?.length) {
      // The user modified this workout's exercises (swap/add/reorder), so the
      // saved list is authoritative for MEMBERSHIP and ORDER. Exercise-level
      // metadata (name, sub-muscle, weight mode, rep range…) is overlaid from
      // a fresh fetch (freshExercises, above) — a snapshot taken days ago, or
      // even one taken moments ago for an exercise with no program-day
      // template to refresh against (a quick workout, or one swapped in mid-
      // session), must not pin stale fields after the exercise itself is
      // edited elsewhere during the same session.
      const built = workoutState.programDay.exercises;
      const freshById = new Map(freshExercises.map((e) => [e.id, e]));
      const list = savedList.map((e) => {
        const fresh = freshById.get(e.exercise_id);
        if (!fresh) return e; // offline, or the exercise was deleted since — snapshot only
        return {
          ...e,
          name: fresh.name,
          muscle_group: fresh.muscle_group,
          sub_muscle: fresh.sub_muscle ?? null,
          is_bodyweight: !!fresh.is_bodyweight,
          is_assisted: !!fresh.is_assisted,
          equipment: fresh.equipment || e.equipment,
          weight_mode: fresh.weight_mode || 'per_arm',
          rep_min: fresh.rep_min ?? null,
          rep_max: fresh.rep_max ?? null,
          bar_weight_kg: fresh.bar_weight_kg ?? null
        };
      });
      const inList = new Set(list.map((e) => e.exercise_id));
      for (const ex of built) {
        if (!inList.has(ex.exercise_id) &&
            workoutState.loggedSets.some((s) => s.exercise_id === ex.exercise_id)) {
          list.push(ex);
          inList.add(ex.exercise_id);
        }
      }
      workoutState.programDay.exercises = list;
    } else if (draft.exerciseOrder?.length) {
      const order = draft.exerciseOrder;
      workoutState.programDay.exercises.sort((a, b) => {
        const ai = order.indexOf(a.exercise_id);
        const bi = order.indexOf(b.exercise_id);
        return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
      });
    }

    // Per-exercise last performance, independent of program day, so quick
    // workouts and mid-workout-added exercises still get previous numbers,
    // prefill and progression hints. The program-day "last" session
    // (workoutState.last) still takes precedence when it has the exercise.
    workoutState.lastByExercise = {};
    try {
      const exIds = workoutState.programDay.exercises.map((e) => e.exercise_id);
      if (exIds.length) workoutState.lastByExercise = await API.lastByExercise(exIds, workout.program_day_id || null);
    } catch { /* optional enhancement — fall back to no prefill */ }

    localStorage.setItem(LS.activeWorkoutStart, workout.started_at);
    // Exactly one workout is in progress at a time, and we now know which,
    // so any other draft belongs to a session that ended some other way.
    // Safe to do here and not earlier: before this point the active id may
    // still be about to change (the /active adoption above).
    pruneDraftsExcept(workout.id);

    renderWorkoutView();
    // Reopening mid-workout (app relaunch, tab switch back) used to always
    // show the exercise list from the top, so a long workout meant scrolling
    // past everything already done to find where you left off. Jump straight
    // to the first exercise that isn't finished yet — but only when there's
    // actually prior progress this session, so a freshly-started workout
    // doesn't get a pointless scroll.
    if (workoutState.loggedSets.length) {
      const nextCard = document.querySelector('#exercise-list .exercise-card:not(.exercise-card--complete)');
      nextCard?.scrollIntoView({ block: 'start' });
    }
    startStickyTimer();
    // A rest that was running when the app was last closed picks back up
    // here, now that there is a banner to count down in — but only if it
    // belongs to THIS workout.
    resumeRestCountdown(workout.id);
    acquireWakeLock();
    const primeOnce = () => { primeAudio(); document.removeEventListener('click', primeOnce); };
    document.addEventListener('click', primeOnce);
  } catch (err) {
    // The stored active id can point at a workout the server no longer has —
    // the stale-workout sweep closes/deletes abandoned ones, but this device's
    // localStorage still remembers it. Clear the stale pointer and start over
    // (once), which falls through to /active recovery or the empty state.
    if (!retriedAfterMissing && /not found/i.test(err.message)) {
      // The draft goes too. This path used to clear only the three LS
      // pointers, so every swept or deleted workout left its draft behind
      // forever — an audit found three of them, two for workouts the server
      // had 404'd on for weeks. clearDraft on finish/cancel never covered
      // this case because nobody finished or cancelled these.
      clearDraft(activeId);
      dropQueuedSetsFor(activeId);
      localStorage.removeItem(LS.activeWorkoutId);
      localStorage.removeItem(LS.activeProgramDayId);
      localStorage.removeItem(LS.activeWorkoutStart);
      return renderWorkout(true);
    }
    root.innerHTML = `<div class="empty">Couldn't load workout: ${escapeHtml(humanError(err))}</div>`;
  }
}

async function fetchDayDetails(dayId) {
  return API.dayDetails(dayId);
}

// Compact reorder mode. An exercise card carries hints, set rows and count
// controls, so a full card runs most of a phone screen tall — moving a
// just-added exercise from the bottom to the top meant dragging blind across
// several screens. Flipping this on collapses every card to one line, so the
// whole session is visible at once and the same move is a short drag. Purely
// a display state: the drag/drop machinery underneath is untouched.
let reorderMode = false;

function renderWorkoutView() {
  const root = $('#view-workout');
  const { programDay, workout, loggedSets } = workoutState;

  // This full rebuild runs on plenty of actions unrelated to whatever row the
  // user has open (adding a set on another exercise, skipping a different
  // one, ...) — without restoring it, the extras panel silently snaps shut
  // mid-edit even though the note/per-side text itself now survives via draft.
  const openExtrasKeys = new Set(
    [...root.querySelectorAll('.set-row.extras-open')].map((el) => `${el.dataset.ex}-${el.dataset.set}`)
  );

  const loggedByExerciseSet = {};
  // Drops share their parent's set_number, so skip them or they'd take over its row.
  for (const s of loggedSets) if (!s.drop_of) loggedByExerciseSet[`${s.exercise_id}-${s.set_number}`] = s;

  const bodyHTML = programDay.exercises
    .map((ex) => exerciseCardHTML(ex, lastSetsForExercise(ex.exercise_id), loggedByExerciseSet))
    .join('');

  root.innerHTML = `
    <div class="workout-top-sticky">
      <div class="workout-sticky">
        <div>
          <div class="workout-sticky__name">${escapeHtml(programDay.day_label)}</div>
        </div>
        ${programDay.exercises.length > 1 ? `<button class="workout-sticky__reorder${reorderMode ? ' workout-sticky__reorder--on' : ''}" data-reorder-toggle>${reorderMode ? '&#x2713; Done' : '&#x21C5; Reorder'}</button>` : ''}
        <div class="workout-sticky__time" id="sticky-elapsed">0:00</div>
      </div>
      <div id="rest-sticky" class="rest-sticky hidden"></div>
      <div id="pending-sets-banner"></div>
      <div id="session-coverage"></div>
    </div>
    <div id="exercise-list"${reorderMode ? ' class="exercise-list--reorder"' : ''}>${bodyHTML}</div>
    <button class="btn btn--ghost btn--block" data-add-workout-ex style="margin-top:12px">+ Add exercise to this workout</button>
    <div class="workout-notes-wrap">
      <label class="form-label">Workout notes</label>
      <textarea class="input workout-notes" data-workout-notes rows="2" placeholder="How did it feel? Energy, form cues…">${escapeHtml(workout.notes || '')}</textarea>
    </div>
    <div class="finish-bar">
      <!-- "Cancel" next to "Finish workout" reads as "dismiss this screen",
           which is the opposite of what it does: it deletes the session and
           every set in it. The confirm sheet catches the mistake, but the
           button should not be inviting it. -->
      <button class="btn btn--ghost" data-cancel-workout>Discard</button>
      <button class="btn btn--primary btn--block" data-finish-workout>Finish workout</button>
    </div>
  `;

  wireWorkoutView();

  if (openExtrasKeys.size) {
    for (const row of root.querySelectorAll('.set-row')) {
      if (openExtrasKeys.has(`${row.dataset.ex}-${row.dataset.set}`)) row.classList.add('extras-open');
    }
  }

  const exList = document.getElementById('exercise-list');
  if (exList) {
    enableDragReorder(exList, applyExerciseOrder, { rowSel: '.exercise-card', idKey: 'ex', draggingClass: 'exercise-card--dragging' });
    syncMoveButtons();
  }

  applyPendingSetRows();
  // #rest-sticky was just rebuilt empty. A running rest would repaint itself
  // within half a second, but a FINISHED one has no interval left to do it.
  paintRest();
  renderSessionCoverage();
}

// A new exercise lands at the end of the list, which is usually not where you
// want to do it — "add new one and needed to drag from bottom to the very
// top" was the original report, and the reorder toggle lives up in the sticky
// header, i.e. nowhere near where you are looking right now. Put the way in
// at the moment the need appears instead of hoping it gets discovered.
function offerReorderAfterAdd(name) {
  if ((workoutState?.programDay?.exercises?.length || 0) < 2) {
    toast(`Added ${name}`);
    return;
  }
  actionToast(`Added ${name} at the end`, 'Move it', () => {
    if (!workoutState) return;
    reorderMode = true;
    const list = document.getElementById('exercise-list');
    list?.classList.add('exercise-list--reorder');
    const toggle = document.querySelector('[data-reorder-toggle]');
    if (toggle) {
      toggle.innerHTML = '&#x2713; Done';
      toggle.classList.add('workout-sticky__reorder--on');
    }
    syncMoveButtons();
    // Scroll to the row it is about, not to the top of the mode.
    document.querySelector('.exercise-card:last-child')?.scrollIntoView({ block: 'center' });
    haptic(10);
  });
}

// Commit a new exercise order — the one place that does it, so the drag and
// the tap controls can't drift apart on what "reordered" means.
function applyExerciseOrder(newOrder) {
  workoutState.programDay.exercises = newOrder
    .map((id) => workoutState.programDay.exercises.find((ex) => ex.exercise_id === Number(id)))
    .filter(Boolean);
  workoutState.draft.exerciseOrder = newOrder.map(Number);
  persistExerciseList();
}

// Grey out the moves that don't exist rather than leaving buttons that look
// live and do nothing. Cards move by direct DOM insertion (no re-render, so
// the list doesn't jump under your thumb), which means nothing re-evaluates
// these on its own.
function syncMoveButtons() {
  const list = document.getElementById('exercise-list');
  if (!list) return;
  const cards = [...list.children];
  cards.forEach((card, i) => {
    const first = i === 0;
    const last = i === cards.length - 1;
    const set = (dir, off) => {
      const b = card.querySelector(`[data-move-ex="${dir}"]`);
      if (b) b.disabled = off;
    };
    set('top', first);
    set('up', first);
    set('down', last);
  });
}

// Re-dress the rows whose sets are still sitting in the offline outbox. The
// list is rebuilt from workoutState + the server's logged sets, neither of
// which knows about the queue, so without this a reload on no signal shows
// every waiting set as blank and un-logged — exactly the "did that save?"
// doubt the outbox exists to remove.
function applyPendingSetRows() {
  const workoutId = workoutState?.workout?.id;
  if (!workoutId) return;
  const queued = queuedSetsFor(workoutId);
  updatePendingBanner();
  for (const p of queued) {
    if (p.kind === 'edit') {
      const edited = document.querySelector(`.set-row[data-set-id="${p.set_id}"]`);
      if (edited) markRowPending(edited);
      continue;
    }
    const row = document.querySelector(
      `.set-row[data-ex="${p.exercise_id}"][data-set="${p.set_number}"][data-warmup="${p.is_warmup ? 1 : 0}"]`
    );
    if (!row || row.dataset.setId) continue;
    const wIn = row.querySelector('[data-field="weight"] .num-input__field');
    const rIn = row.querySelector('[data-field="reps"] .num-input__field');
    if (wIn) wIn.value = String(p.weight);
    if (rIn) rIn.value = String(p.reps);
    markRowPending(row);
  }
}

// The Workout tab's front door. It used to show "No active workout" and four
// buttons and nothing else — with four programs and months of history behind
// it, still nothing about what you last did or which day of the split comes
// next, both of which the app already knows. Decorates the empty state after
// it has painted, so this never delays the buttons and quietly does nothing
// when offline or when there is no history to summarise yet.
// activity_type is stored lowercase ("run", "hiit"), which read as a typo
// sitting next to properly-cased day labels.
function lastSessionLabel(last) {
  if (last.day_label) return last.day_label;
  if (last.kind !== 'activity') return 'Quick workout';
  // A named sport reads as itself ("Squash"), not as its bucket ("Sport").
  const t = last.activity_label || last.activity_type || 'Activity';
  return t.charAt(0).toUpperCase() + t.slice(1);
}

async function renderHomeNextUp() {
  const el = document.getElementById('home-nextup');
  if (!el) return;
  let data;
  try { data = await API.nextUp(); } catch { return; }
  // Still the empty state? A workout may have started while this was in
  // flight, in which case the node we captured is off the page.
  if (!el.isConnected || !data) return;
  const { last, next } = data;
  if (!last && !next) return;

  // Calm redesign: "Next up" is the hero card (small label, big day name,
  // one full-width Start button), and the last session gets its own slim
  // card under a section header instead of a grey line above it.
  // Only offer the one-tap start when the suggestion is genuinely the next
  // one round the rotation; with no program history at all it is a guess, so
  // it reads as a suggestion and sends you to Programs instead.
  if (next) {
    el.innerHTML = `
      <div class="home-card home-next">
        <div class="home-next__label">Next up</div>
        <div class="home-next__day">${escapeHtml(next.day_label)}</div>
        <div class="home-next__meta">${escapeHtml(next.program_name)} &middot; ${next.last_trained_at ? `last trained ${humanAgo(next.last_trained_at)}` : 'not run yet'}</div>
        <div class="home-next__ex" id="home-next-ex"></div>
        <div class="home-next__ready" id="home-next-ready" hidden></div>
        <button class="btn btn--primary btn--block" data-start-next-day="${next.day_id}">Start workout</button>
      </div>`;
    renderHomeNextExercises(next.day_id);
    renderHomeReadiness();
  }

  const lastEl = document.getElementById('home-last');
  if (last && lastEl) {
    const sets = Number(last.total_sets) || 0;
    const icon = last.kind === 'activity' ? '&#x1F3C3;' : '&#x1F3CB;&#xFE0F;';
    lastEl.innerHTML = `
      <div class="shead"><h2>Last session</h2><span class="shead__note">${humanAgo(last.finished_at || last.started_at)}</span></div>
      <div class="home-card home-card--rows">
        <div class="home-row">
          <span class="home-row__ic">${icon}</span>
          <div class="home-row__main">
            <div class="home-row__title">${escapeHtml(lastSessionLabel(last))}</div>
            ${last.program_name ? `<div class="home-row__sub">${escapeHtml(last.program_name)}</div>` : ''}
          </div>
          ${sets ? `<div class="home-row__val">${sets}&nbsp;<span>set${sets === 1 ? '' : 's'}</span></div>` : ''}
        </div>
      </div>`;
  }
}

// The day's exercises under "Next up" ("Bench Press 4×6 · Overhead Press
// 3×8 ..."), so you can see what you're about to start before tapping.
// Same endpoint the workout itself loads from; decoration only, so any
// failure just leaves the line empty.
async function renderHomeNextExercises(dayId) {
  let day;
  try { day = await API.dayDetails(dayId); } catch { return; }
  const el = document.getElementById('home-next-ex');
  if (!el || !el.isConnected || !day?.exercises?.length) return;
  el.textContent = day.exercises
    .map((x) => `${x.name} ${x.target_sets}\u00d7${x.target_reps}`)
    .join(' \u00b7 ');
}

// Readiness line under "Next up" (North Star Stage 1, 14/12/2026): only on a
// morning when the Polar watch says last night was clearly worse than usual
// (lib/readiness.js, same rule as I.O.'s morning brief). Same plan, less
// volume. Nothing shows on a normal day, with no watch, or if the call fails.
async function renderHomeReadiness() {
  let r;
  try { r = await API.polarReadiness(); } catch { return; }
  const el = document.getElementById('home-next-ready');
  if (!el || !el.isConnected || !r?.lighter || !r.reasons?.length) return;
  el.innerHTML = `<strong>&#x1F50B; Go a bit lighter today:</strong> ${escapeHtml(r.reasons.join(', '))}. `
    + 'Same plan, drop the last set of each lift and stop 2 reps short.';
  el.hidden = false;
}

// "This week" card on the Workout home: kg lifted so far this week against
// the same point last week (the number the Progress tab's volume card
// already shows), plus the 2x/week muscle-coverage chips from Programs.
// Both come from endpoints the app already had, so no new numbers are
// invented here; if either fails, that half is simply left out.
async function renderHomeWeek() {
  const el = document.getElementById('home-week');
  if (!el) return;
  const [compare, week, ever] = await Promise.all([
    API.weekVolumeCompare().catch(() => null),
    API.muscleCoverage().catch(() => null),
    API.muscleFrequency().catch(() => null)
  ]);
  if (!el.isConnected) return;
  const chips = week && ever ? coverageChipsHTML(week, ever) : '';
  const kg = compare ? Math.round(compare.this_so_far || 0) : null;
  if (!chips && !kg) return;
  let trend = '';
  if (compare && compare.last_to_date > 0) {
    const pct = Math.round(((compare.this_so_far - compare.last_to_date) / compare.last_to_date) * 100);
    if (Math.abs(pct) >= 1) trend = `<span class="home-week__trend ${pct > 0 ? 'vol-up' : 'vol-down'}">${pct > 0 ? '+' : ''}${pct}% vs same point last wk</span>`;
  }
  el.innerHTML = `
    <div class="shead"><h2>This week</h2><span class="shead__note">${COVERAGE_GOAL}&times; each muscle</span></div>
    <div class="home-card">
      ${kg != null ? `
        <div class="home-week__label">Kg lifted so far</div>
        <div class="home-week__row"><span class="home-week__val">${kg.toLocaleString()}</span><span class="home-week__unit">kg</span></div>
        ${trend}` : ''}
      ${chips ? `<div class="cov-strip__chips home-week__chips">${chips}</div>` : ''}
    </div>`;
}

// Live "muscle groups already hit this workout" strip — same primary +
// major-secondary crediting rule as the 2x/week goal strip on Programs
// (routes/progress.js's /muscle-coverage, scoped here to just this
// workout_id instead of the weekly window), so the two never disagree
// about what counts as hitting a group. Fire-and-forget: called after every
// full re-render, plus directly after a new set is confirmed/deleted (the
// in-place DOM patches used there don't otherwise touch this strip).
async function renderSessionCoverage() {
  const el = document.getElementById('session-coverage');
  if (!el || !workoutState?.workout?.id) return;
  let rows;
  try { rows = await API.workoutMuscleCoverage(workoutState.workout.id); }
  catch { return; }
  const hit = new Set(rows.filter((r) => r.sessions > 0).map((r) => r.muscle_group));
  if (!hit.size) { el.innerHTML = ''; return; }
  // How many exercises you actually picked for each group this session.
  // Primary attribution only (see /muscle-coverage), so this counts the
  // exercises you chose rather than every group they touch — a group hit
  // only as secondary work keeps its tick and shows no number.
  const exCount = new Map(rows.map((r) => [r.muscle_group, r.exercises || 0]));
  const chipLabel = (g) => {
    const n = exCount.get(g) || 0;
    if (n > 0) return `${g} ${n}`;
    return hit.has(g) ? `${g} &#x2713;` : g;
  };
  el.innerHTML = `
    <div class="cov-strip">
      <div class="cov-strip__title">This workout <span class="cov-strip__legend">filled = trained directly &middot; outlined = worked as secondary</span></div>
      <div class="cov-strip__chips">
        ${PICKER_GROUP_ORDER.map((g) => {
          const n = exCount.get(g) || 0;
          // Three states, three looks. A group you actually picked an
          // exercise for and one that merely came along for the ride used to
          // render identically solid — the count vs the tick was the only
          // difference, explained nowhere but a title= a phone never shows.
          const state = n > 0 ? ' cov-chip--done' : hit.has(g) ? ' cov-chip--secondary' : ' cov-chip--zero';
          const why = n > 0 ? `${n} exercise${n === 1 ? '' : 's'} for ${g}` : hit.has(g) ? `${g} worked as secondary` : `no ${g} work yet`;
          return `<span class="cov-chip mg-${g}${state}" title="${why}">${chipLabel(g)}</span>`;
        }).join('')}
      </div>
    </div>`;
}

// " · aim 8–12" when the exercise has a target rep range set (either bound
// may be missing — "8+" / "≤12"). Distinct from the day slot's single
// target_reps number shown before it.
function repRangeLabel(ex) {
  if (ex.rep_min && ex.rep_max) return ` · aim ${ex.rep_min}–${ex.rep_max}`;
  if (ex.rep_min) return ` · aim ${ex.rep_min}+`;
  if (ex.rep_max) return ` · aim ≤${ex.rep_max}`;
  // No range set: show the one the progression tip actually coaches against
  // (bug 09/11/2026: header said "2 × 6" while the tip said "aim for 8 reps",
  // because the tip falls back to the default 6–8 range and chases its top).
  const { repMin, repMax } = effectiveRepRange(ex);
  return ` · aim ${repMin}–${repMax}`;
}

// The rep range double progression works to. One source for the card header
// and recommendForNext, so the two can never disagree again. Unset ranges
// default to 6–8, except when the day slot aims higher (a deliberate 2×12
// slot shouldn't trigger "add weight" at 8).
function effectiveRepRange(ex) {
  const repMax = ex.rep_max ?? Math.max(REP_GOAL_DEFAULT_MAX, Number(ex.target_reps) || 0);
  const repMin = Math.min(ex.rep_min ?? REP_GOAL_DEFAULT_MIN, repMax);
  return { repMin, repMax };
}

function exerciseCardHTML(ex, lastSets, loggedBySet) {
  const target = getSetCount(ex);
  const prevReference = lastSets[0];
  const prefillWeight = prevReference?.weight ?? '';
  const prefillUnit = prevReference?.weight_unit || workoutState.preferredUnit || 'kg';
  const prefillReps = prevReference?.reps ?? ex.target_reps;

  const rec = recommendForNext(ex, lastSets);
  const drafts = workoutState?.draft?.inputs || {};

  // The most recent working set logged for THIS exercise in THIS session.
  // Unlogged sets prefill from it so they follow what you just did — and keep
  // following it across re-renders (the in-place cascade alone didn't survive
  // a re-render).
  const loggedThisEx = workoutState.loggedSets
    .filter((s) => s.exercise_id === ex.exercise_id && isWorkingSet(s))
    .sort((a, b) => a.set_number - b.set_number);
  const lastLogged = loggedThisEx[loggedThisEx.length - 1];

  const isSkipped = !!(workoutState.draft.skipped?.[ex.exercise_id]);
  const rows = [];
  let firstUnloggedSet = null;
  let nextSetW = null, nextSetU = null;
  for (let i = 1; i <= target; i++) {
    const key = `${ex.exercise_id}-${i}`;
    const logged = loggedBySet[key];
    // When the exercise was skipped, only show logged rows on re-render
    if (isSkipped && !logged) continue;
    // Exact same-numbered set from last time, if there was one. prevSet below
    // falls back to the last set of that session so weight/reps still prefill
    // sensibly past where it ended — but a NOTE must not inherit that way, or
    // one cue written on set 1 gets repeated against every later set as though
    // you had written it there.
    const prevExact = lastSets.find((s) => s.set_number === i);
    const prevSet = prevExact || prevReference;
    const draft = drafts[key];
    // An in-progress, not-yet-saved correction to an ALREADY-logged set —
    // e.g. you notice a mistyped weight and start fixing it. Must win over
    // `logged.*` (the last server-saved value) or the correction silently
    // reverts the instant any unrelated full re-render happens before you
    // tap the checkmark to actually save it.
    const pendingEdit = logged ? (workoutState.draft.pendingEdits || {})[logged.id] : null;

    const w = pendingEdit?.w ?? logged?.weight ?? draft?.w ?? lastLogged?.weight ?? rec?.recWeight ?? prevSet?.weight ?? prefillWeight;
    const u = pendingEdit?.u ?? logged?.weight_unit ?? draft?.u ?? lastLogged?.weight_unit ?? rec?.recUnit ?? prevSet?.weight_unit ?? prefillUnit;
    const r = pendingEdit?.r ?? logged?.reps ?? draft?.r ?? lastLogged?.reps ?? prevSet?.reps ?? prefillReps;
    const rir = pendingEdit?.rir ?? logged?.rir ?? draft?.rir ?? null;
    // Unlogged note/per-side text has nowhere else to live — unlike w/u/r/rir
    // it has no fallback source (prevSet etc), so without this it silently
    // evaporates the moment any full re-render happens (adding a set on
    // another exercise, skipping a different one, ...) before the row is confirmed.
    const note = pendingEdit?.note ?? logged?.notes ?? draft?.note ?? '';
    const repsR = pendingEdit?.repsR ?? logged?.reps_r ?? draft?.repsR ?? '';
    const repsL = pendingEdit?.repsL ?? logged?.reps_l ?? draft?.repsL ?? '';

    if (!logged && firstUnloggedSet === null) { firstUnloggedSet = i; nextSetW = w; nextSetU = u; }
    rows.push(setRowHTML(ex, i, { w, u, r, rir, note, repsR, repsL, logged, isNext: !logged && firstUnloggedSet === i, prevRepsR: prevSet?.reps_r, prevRepsL: prevSet?.reps_l, prevNote: prevExact?.notes }));
    if (logged && !logged.is_warmup) rows.push(dropRowsHTML(ex, logged));
  }

  const trend = pastTrendFor(ex, lastSets);

  // Bug report: the banner ("Increase weight → 65kg") kept showing even
  // after the number you were actually about to log (or already logged
  // this session) had diverged from it — typed something else, or an
  // earlier set this session already went a different way. A recommendation
  // that contradicts the weight sitting right below it isn't a suggestion
  // anymore, just wrong information, so suppress it once that's happened.
  // While a set's still open, compare against ITS resolved prefill (which
  // itself already cascades from a logged/draft value ahead of rec — see
  // the w/u fallback chain above); once the exercise is fully logged,
  // compare against what was actually logged instead.
  const referenceW = firstUnloggedSet !== null ? nextSetW : lastLogged?.weight;
  const referenceU = firstUnloggedSet !== null ? nextSetU : lastLogged?.weight_unit;
  const recStillMatches = !rec || referenceW == null
    || (Number(referenceW) === Number(rec.recWeight) && referenceU === rec.recUnit);
  // A suggestion is only as good as what it read. If one of the sets it is
  // built from looks mislogged, showing "increase to 855kg" would be worse
  // than showing nothing — so say what's wrong and offer to fix it instead.
  // Deliberately scoped to the sets actually feeding THIS recommendation: an
  // old bad row elsewhere in the exercise's history still turns up in the
  // Settings scan, but doesn't hold today's lifting hostage.
  const suspect = suspiciousInSets(lastSets);
  // Same rule as refreshProgressionHint's live version: a recommendation that
  // no longer matches what you are lifting goes quiet, but the "Last: ..."
  // line under it is history and stays. Rendering '' here was the half that
  // survived a reload — the typed weight lives in the draft, so a card whose
  // recommendation had been superseded came back with no reference to last
  // session at all, permanently. That is the "keeps missing" part.
  const hint = suspect
    ? mislogHintHTML(suspect)
    : rec ? buildProgressionHint(rec, trend, !recStillMatches) : (lastSets.length ? '' : firstTimeHintHTML());

  // Complete when: explicitly skipped, OR all target sets are logged (no unlogged set found)
  const isComplete = isSkipped || (target > 0 && firstUnloggedSet === null);

  const hasLoggedSets = workoutState.loggedSets.some((s) => s.exercise_id === ex.exercise_id);
  // Stopping at 2 of 3 sets is still training the exercise, so the card reads
  // as done — same brightness, same ✓ — as one where every set was logged.
  // It used to be dimmed to 55%, which made a session you finished early look
  // like one you'd abandoned. An exercise skipped with NOTHING logged is a
  // different thing and keeps the dimming: you didn't train it.
  const skippedUntouched = isSkipped && !hasLoggedSets;
  const skipLabel = skippedUntouched ? 'Skipped — tap to undo' : isSkipped ? '&#x21A9; Undo' : 'Done with this exercise';
  const cardClasses = `exercise-card${isComplete ? ' exercise-card--complete' : ''}${skippedUntouched ? ' exercise-card--skipped' : ''}${isSkipped && !skippedUntouched ? ' exercise-card--ended-early' : ''}`;

  // Superset pairing is PDE-level (ex.id, not ex.exercise_id) — only resolvable
  // for program-day exercises still carrying their PDE id (mid-workout adds
  // and quick-workout entries don't, so partner is null there, same as if
  // nothing were paired).
  const supersetPartner = ex.superset_with != null
    ? workoutState.programDay.exercises.find((x) => x.id === ex.superset_with)
    : null;

  // The day slot's own target_reps and the exercise's rep_min/rep_max range
  // are two independently-sourced numbers — showing both ("2 × 10 · aim
  // 8–12") reads as contradictory when they differ. Once a real range is
  // set, it's the more meaningful number; the day slot's set COUNT still
  // matters and stays, just without its own reps figure attached.
  const rangeLabel = repRangeLabel(ex);
  const setsRepsText = rangeLabel ? `${target} ${target === 1 ? 'set' : 'sets'}` : `${target} × ${ex.target_reps}`;

  return `
    <div class="${cardClasses}${supersetPartner ? ' exercise-card--paired' : ''}" data-ex="${ex.exercise_id}">
      <div class="exercise-card__head">
        <button class="exercise-card__drag" data-drag-handle aria-label="Drag to reorder">&#x2630;</button>
        <div class="exercise-card__title-block">
          <div class="exercise-card__name">
            ${escapeHtml(ex.name)}
            ${ex.is_assisted ? ' <span class="badge badge--assisted">ASSISTED</span>' : ex.is_bodyweight ? ' <span class="badge badge--bw">BW</span>' : ''}
          </div>
          <div class="card__subtitle">${setsRepsText}${rangeLabel}${ex.is_assisted ? ' · enter assistance weight (more = easier)' : ex.is_bodyweight ? ' · enter added weight (0 if none)' : ''}${ex.notes ? ` · ${escapeHtml(ex.notes)}` : ''}</div>
          ${supersetPartner ? `<div class="exercise-card__superset-tag">&#x26D3; Superset with ${escapeHtml(supersetPartner.name)} — go straight into it, rest after both</div>` : ''}
        </div>
        <div class="exercise-card__move" aria-label="Move this exercise">
          <button data-move-ex="top" aria-label="Move to top" title="Move to top">Top</button>
          <button data-move-ex="up" aria-label="Move up" title="Move up">&#x2191;</button>
          <button data-move-ex="down" aria-label="Move down" title="Move down">&#x2193;</button>
        </div>
        <div class="exercise-card__head-actions">
          <button class="btn--icon-text" data-howto-ex="${ex.exercise_id}" title="How to do this exercise">?</button>
          <button class="btn--icon-text" data-swap-ex="${ex.exercise_id}" title="Swap exercise">&#x21C4; Swap</button>
          <button class="btn--icon-text" data-remove-ex="${ex.exercise_id}" title="Remove exercise" style="color:var(--danger)">&#x2715; Remove</button>
          <button class="badge badge--equipment" data-equip-ex="${ex.exercise_id}" title="Change equipment">${escapeHtml(equipmentLabel(ex.equipment))}</button>
          ${!ex.is_bodyweight && (ex.equipment !== 'barbell' || ex.weight_mode === 'per_arm') ? `<button class="badge badge--weightmode ${ex.weight_mode === 'per_arm' ? '' : 'badge--weightmode-off'}" data-weightmode-ex="${ex.exercise_id}" title="What does the weight you enter mean? Tap to flip.">${ex.weight_mode === 'per_arm' ? 'per arm/side ×2' : 'total'}</button>` : ''}
          ${muscleTagHTML(ex.muscle_group, ex.sub_muscle)}
        </div>
      </div>
      ${hint}
      <div class="set-rows">
        ${rows.join('')}
      </div>
      <div class="set-count-controls" ${isSkipped ? 'style="display:none"' : ''}>
        <button class="set-count-btn" data-remove-set-row="${ex.exercise_id}" aria-label="Remove a set">−</button>
        <span class="set-count-controls__label">${target} ${target === 1 ? 'set' : 'sets'}</span>
        <button class="set-count-btn" data-add-set-row="${ex.exercise_id}" aria-label="Add a set">+</button>
        ${hasLoggedSets ? `<button class="undo-set-btn" data-undo-set="${ex.exercise_id}" title="Undo last set">&#x21A9; Undo</button>` : ''}
      </div>
      <button class="exercise-card__skip${isSkipped && !skippedUntouched ? ' exercise-card__skip--quiet' : ''}" data-skip-ex="${ex.exercise_id}" ${isComplete && !isSkipped ? 'style="display:none"' : ''} ${isSkipped && !skippedUntouched ? 'title="Bring the remaining sets back"' : ''}>${skipLabel}</button>
    </div>
  `;
}

// 'decline' when the most recent session's top load dropped from the one
// before it; 'plateau' when the last two sessions sat at the exact same
// load; 'up' when the last two POINT-TO-POINT gaps were both increases (2
// consecutive increases — a single bump isn't a streak yet). null otherwise,
// including when there's too little history (<2 sessions) to say either way.
// Same function drives both the live pre-log hint (trend = past sessions
// only) and the post-workout summary (trend = past sessions + today).
function classifyTrend(trend, rec) {
  if (trend.length < 2) return null;
  const ctx = { is_bodyweight: rec.isBodyweight, is_assisted: rec.isAssisted };
  const last = loadKg(trend[trend.length - 1], ctx);
  const prev = loadKg(trend[trend.length - 2], ctx);
  // Tolerance, not exact equality — a kg/lbs unit conversion (see bestWeight
  // in recommendForNext) can leave two "identical" weights a hair apart in
  // floating point, which would otherwise misread a plateau as a decline.
  const EPS = 0.05;
  if (last < prev - EPS) return 'decline';
  if (Math.abs(last - prev) <= EPS) return 'plateau';
  if (trend.length >= 3) {
    const prevPrev = loadKg(trend[trend.length - 3], ctx);
    if (prev > prevPrev + EPS) return 'up';
  }
  return null;
}

// Tappable status badge for a classifyTrend() result — a button carrying its
// own detail message in data attributes (opened via showBadgeDetail on tap,
// wired in wireWorkoutView). `trend` is oldest→newest past sessions.
function trendBadgeHTML(status, trend, rec) {
  if (!status) return '';
  const label = (s) => `${fmtSetWeight(s.weight, s.weight_unit, !!rec.isBodyweight, !!rec.isAssisted)} on ${formatDateShort(s.logged_at)}`;
  if (status === 'decline') {
    const [prior, cur] = trend.slice(-2);
    const msg = prior && cur ? `Dropped from ${label(prior)} to ${fmtSetWeight(cur.weight, cur.weight_unit, !!rec.isBodyweight, !!rec.isAssisted)}.` : 'Dropped from the previous session.';
    return `<button class="prog-hint__badge prog-hint__badge--decline" data-badge-title="Decline" data-badge-msg="${escapeHtml(msg)}">&#x2198; Decline</button>`;
  }
  if (status === 'plateau') {
    // The LAST session, not the one before it. Both are the same weight (that
    // is what a plateau is), so only the date gave it away — the badge read
    // "same weight as your last session" over the date of the session before
    // that one. Easy to miss until pastTrendFor started admitting sessions
    // from outside the program day, which widened the gap between the two.
    const prior = trend[trend.length - 1];
    const msg = prior ? `Same weight as your last session — ${label(prior)}.` : 'Same weight as your last session.';
    return `<button class="prog-hint__badge prog-hint__badge--plateau" data-badge-title="Plateau" data-badge-msg="${escapeHtml(msg)}">&#x23F8; Plateau</button>`;
  }
  if (status === 'up') {
    const points = trend.slice(-3);
    const msg = points.length ? `Trending up: ${points.map(label).join(' → ')}.` : 'Two sessions in a row of weight increases.';
    return `<button class="prog-hint__badge prog-hint__badge--up" data-badge-title="Going up" data-badge-msg="${escapeHtml(msg)}">&#x2B06; Going up</button>`;
  }
  return '';
}

// Review panel for a set the weight check flagged. Fixing it has to be
// possible from here rather than "go and find it in History": the flag is
// shown mid-workout, and a suggestion you can't unblock in ten seconds is
// just an obstacle.
async function openMislogSheet(flag, { onResolved } = {}) {
  const sheet = ensureSheet('mislog-sheet');
  const unit = flag.weight_unit;
  const why = flag.reason === 'decimal_slip'
    ? `You usually log around ${Math.round(flag.typical_kg)}kg for this exercise.`
    : `Your best on this lift is ${Math.round(flag.best_ever_kg)}kg.`;
  sheet.innerHTML = `
    <div class="sheet__inner">
      <div class="sheet__head"><button class="btn--icon" data-close-sheet>&larr;</button><div class="sheet__title">Check this set</div><span style="width:40px"></span></div>
      <div class="sheet__body">
        <div class="card__subtitle">${escapeHtml(flag.exercise_name || 'This exercise')} &middot; ${escapeHtml(formatDateShort(flag.logged_at))}</div>
        <div class="prog-hint prog-hint--mislog" style="margin-top:10px">
          <div class="prog-hint__main">${escapeHtml(String(flag.weight))}${escapeHtml(unit)} &times; ${flag.reps}</div>
          <div class="prog-hint__sub">${escapeHtml(why)}</div>
        </div>
        ${flag.suggestion ? `
        <button class="btn btn--primary btn--block" id="ml-apply" style="margin-top:14px">
          Change to ${escapeHtml(String(flag.suggestion.weight))}${escapeHtml(unit)}
        </button>
        <div class="card__subtitle" style="margin-top:6px">Looks like a ${escapeHtml(flag.suggestion.reason)}.</div>` : ''}

        <label class="form-label" style="margin-top:16px">Or set it yourself</label>
        <div class="set-edit__row">
          <input class="input" id="ml-weight" type="text" inputmode="decimal" value="${escapeHtml(String(flag.weight))}" style="flex:1"/>
          <span style="align-self:center;color:var(--text-dim)">${escapeHtml(unit)}</span>
          <input class="input" id="ml-reps" type="text" inputmode="numeric" value="${flag.reps}" style="flex:1"/>
          <span style="align-self:center;color:var(--text-dim)">reps</span>
        </div>
        <button class="btn btn--block" id="ml-save" style="margin-top:10px">Save</button>

        <button class="btn btn--ghost btn--block" id="ml-fine" style="margin-top:18px">That's correct — stop asking</button>
        <div class="card__subtitle" style="margin-top:6px">Marks this set as checked. It'll count toward your best from now on.</div>
      </div>
    </div>`;
  showSheet(sheet);

  const done = async () => { hideSheet(sheet); await onResolved?.(); };
  const patchSet = async (body) => {
    try { await API.updateSet(flag.set_id, body); haptic(10); await done(); }
    catch (err) { toast(humanError(err)); }
  };

  sheet.querySelector('[data-close-sheet]').onclick = () => hideSheet(sheet);
  const applyBtn = sheet.querySelector('#ml-apply');
  if (applyBtn) applyBtn.onclick = () => patchSet({ weight: flag.suggestion.weight });
  sheet.querySelector('#ml-save').onclick = () => {
    const w = parseFloat(sheet.querySelector('#ml-weight').value);
    const r = parseInt(sheet.querySelector('#ml-reps').value, 10);
    if (!Number.isFinite(w) || w < 0) return toast('Enter a weight');
    if (!Number.isInteger(r) || r <= 0) return toast('Enter the reps');
    patchSet({ weight: w, reps: r });
  };
  // Confirming keeps the set exactly as logged and stops it being raised
  // again — from then on it counts as part of your history like any other.
  sheet.querySelector('#ml-fine').onclick = () => patchSet({ weight_reviewed: 1 });
}

// The first flagged set among the ones a recommendation is read from, if any.
function suspiciousInSets(lastSets) {
  const flags = workoutState?.suspicious || [];
  if (!flags.length || !lastSets?.length) return null;
  const ids = new Set(lastSets.map((s) => s.id));
  return flags.find((f) => ids.has(f.set_id)) || null;
}

function mislogHintHTML(f) {
  const typed = fmtSetWeight(f.weight, f.weight_unit, false, !!f.is_assisted);
  const why = f.reason === 'decimal_slip'
    ? `you usually log around ${Math.round(f.typical_kg)}kg here`
    : `your best on this lift is ${Math.round(f.best_ever_kg)}kg`;
  return `
    <div class="prog-hint prog-hint--mislog">
      <div class="prog-hint__main">&#x26A0; Check a logged set before I suggest a weight</div>
      <div class="prog-hint__sub">${escapeHtml(typed)} &times; ${f.reps} on ${escapeHtml(formatDateShort(f.logged_at))} &mdash; ${escapeHtml(why)}</div>
      <button class="btn btn--ghost btn--sm" data-review-mislog="${f.set_id}" style="margin-top:8px">Review</button>
    </div>`;
}

function buildProgressionHint(rec, trend = [], superseded = false) {
  // Set when what's being logged has moved away from what was recommended.
  // Hides the advice line via CSS and keeps the rest.
  const sup = superseded ? ' prog-hint--superseded' : '';
  const upArrow = rec.isAssisted ? '&#x2B07;' : '&#x2B06;';
  const upLabel = rec.isAssisted ? 'Reduce assistance' : 'Increase weight';
  const sameLabel = rec.isAssisted ? 'Same assistance' : 'Same weight';
  const trendStatus = classifyTrend(trend, rec);

  // Trend line: oldest → newest top weight with direction indicator. The
  // arrow is derived FROM trendStatus (classifyTrend's own verdict) when one
  // exists, rather than independently re-comparing weights — a previous
  // version compared first-vs-last across the whole window, so a
  // plateau-then-plateau streak with an earlier increase further back (e.g.
  // 36.25 → 38.75 → 38.75) drew an "up" arrow the exact same render also
  // labeled ⏸ Plateau right above it, a direct contradiction reported more
  // than once. A later fix compared last-vs-prev instead — matching
  // decline/plateau exactly, but classifyTrend's 'up' case needs a THIRD
  // point (two consecutive increases, not one), so last-vs-prev alone could
  // still show ↗ on a session that only just recovered from a dip, with no
  // "Going up" badge anywhere to back it up. Reading trendStatus directly
  // removes the last gap between the two. Only falls back to a raw
  // last-vs-prev comparison when trendStatus is null (no badge is shown at
  // all in that case, so there's nothing for the arrow to contradict).
  let trendLine = '';
  if (trend.length >= 2) {
    const labels = trend.map((s) => fmtSetWeight(s.weight, s.weight_unit, !!rec.isBodyweight, !!rec.isAssisted));
    let arrow;
    if (trendStatus === 'up') arrow = '&#x2197;';
    else if (trendStatus === 'decline') arrow = '&#x2198;';
    else if (trendStatus === 'plateau') arrow = '&#x2192;';
    else {
      const ctx = { is_bodyweight: rec.isBodyweight, is_assisted: rec.isAssisted };
      const lastKg = loadKg(trend[trend.length - 1], ctx);
      const prevKg = loadKg(trend[trend.length - 2], ctx);
      arrow = lastKg > prevKg ? '&#x2197;' : lastKg < prevKg ? '&#x2198;' : '&#x2192;';
    }
    trendLine = `<div class="prog-hint__trend">${labels.join(' &rarr; ')} ${arrow}</div>`;
  }

  if (rec.isStale) {
    return `
      <div class="prog-hint prog-hint--stale${sup}">
        <div class="prog-hint__main">&#x1F551; Been ${rec.gapDays} days &mdash; easing back in at <strong>${rec.recDisplay}</strong></div>
        <div class="prog-hint__sub">Last: ${rec.lastLine} &mdash; same weight until you're back up to speed</div>
        ${trendLine}
      </div>`;
  }

  if (rec.isProgression) {
    return `
      <div class="prog-hint prog-hint--up${sup}">
        <div class="prog-hint__main">${upArrow} ${upLabel} &rarr; <strong>${rec.recDisplay} &times; ${rec.recReps}</strong> ${trendBadgeHTML(trendStatus, trend, rec)}</div>
        <div class="prog-hint__sub">Last: ${rec.lastLine} &mdash; ${rec.hitSubject} hit ${rec.hitReps}+ &#x2713;</div>
        ${trendLine}
      </div>`;
  } else if (rec.isFormHeld) {
    return `
      <div class="prog-hint prog-hint--form${sup}">
        <div class="prog-hint__main">&#x26A0; Hit ${rec.hitReps}+, but form was flagged &mdash; repeating <strong>${rec.lastWeight}</strong></div>
        <div class="prog-hint__sub">Last: ${rec.lastLine} &mdash; clean it up before adding weight</div>
        ${trendLine}
      </div>`;
  } else {
    const gap = rec.recReps - rec.minReps;
    // "(4 reps short)" sat immediately after the lightest set in the list —
    // e.g. "... 30kg x 10, 25kg x 12 (4 reps short)", where 25kg x 12 was not
    // short of anything. The shortfall is the TOP set's, so say so whenever
    // more than one weight is on the line.
    const shortSubject = rec.mixedWeights ? 'top set ' : '';
    const gapStr = gap > 0 ? ` (${shortSubject}${gap} rep${gap > 1 ? 's' : ''} short)` : '';
    const sideStr = rec.sideNote ? ` &mdash; ${rec.sideNote}` : '';
    const nextStep = rec.isAssisted ? 'reduce assistance' : 'add weight';
    return `
      <div class="prog-hint prog-hint--same${sup}">
        <div class="prog-hint__main">&#x1F3AF; ${sameLabel} &mdash; aim for <strong>${rec.recReps} reps</strong> every set ${trendBadgeHTML(trendStatus, trend, rec)}</div>
        <div class="prog-hint__sub">Last: ${rec.lastLine}${gapStr}${sideStr} &mdash; hit ${rec.recReps} to ${nextStep}</div>
        ${trendLine}
      </div>`;
  }
}

// "First time" note shown in place of the progression hint when there's no
// history at all for this exercise (recommendForNext returned null because
// lastSets was empty) — nothing to recommend yet, but worth a friendly flag.
function firstTimeHintHTML() {
  return `
    <div class="prog-hint prog-hint--first">
      <div class="prog-hint__main">&#x1F195; <button class="prog-hint__badge prog-hint__badge--first" data-badge-title="First time" data-badge-msg="No previous sessions logged for this exercise yet — this is the first one on record.">First time</button></div>
    </div>`;
}

// Last 3 finished sessions' top set for this exercise, oldest → newest.
// Shared by the live progression hint and the post-workout summary (the
// latter appends today's own best set on top, via classifyTrend below).
//
// Drawn from the program day's recent sessions PLUS the session `lastSets`
// came from. Since lastSetsForExercise started answering by recency, that
// session can be one this program day never saw, and leaving it out drew a
// trend whose newest point contradicted the "Last:" line directly above it:
// "⬆ Increase weight → 70kg × 6" beside a "⏸ Plateau" badge, over a trend
// reading "60kg → 60kg → 60kg" and a tooltip citing a session three weeks
// before the one the card was actually quoting.
//
// Sets the weight check has flagged are dropped entirely. A mislogged 800kg
// otherwise becomes a trend point in its own right — "80kg → 800kg → 80kg ↘"
// manufactures a decline out of nothing, on the very card that is supposed to
// stop one bad row steering anything.
function pastTrendFor(ex, lastSets = []) {
  const flagged = new Set((workoutState?.suspicious || []).map((f) => f.set_id));
  const usable = (sets) => (sets || []).filter(
    (s) => s.exercise_id === ex.exercise_id && isWorkingSet(s) && !flagged.has(s.id)
  );

  // Keyed by workout so the recency-picked session merges with the program
  // day's own list instead of being counted twice when it's one of them.
  const byWorkout = new Map();
  for (const session of workoutState?.recentSessions || []) {
    const exSets = usable(session.sets);
    if (exSets.length) byWorkout.set(session.id, exSets);
  }
  const latest = usable(lastSets);
  if (latest.length) byWorkout.set(latest[0].workout_id, latest);

  return [...byWorkout.values()]
    .map((sets) => sets.reduce((best, s) => (loadKg(s, ex) >= loadKg(best, ex) ? s : best), sets[0]))
    .sort((a, b) => String(a.logged_at).localeCompare(String(b.logged_at)))
    .slice(-3);
}

// Which unit you've actually logged most for this exercise across the last
// session plus your last few finished workouts (workoutState.recentSessions).
// Returns null when there isn't enough history (<2 sets) or it's genuinely
// split close to 50/50 — in both cases the caller falls back to trusting
// whichever set it already picked, same as before this existed.
function majorityUnitFor(exerciseId, lastSets) {
  const counts = { kg: 0, lbs: 0 };
  for (const s of lastSets) counts[s.weight_unit === 'lbs' ? 'lbs' : 'kg']++;
  for (const session of workoutState?.recentSessions || []) {
    for (const s of session.sets || []) {
      if (s.exercise_id === exerciseId && !s.is_warmup) counts[s.weight_unit === 'lbs' ? 'lbs' : 'kg']++;
    }
  }
  const total = counts.kg + counts.lbs;
  if (total < 2) return null;
  if (counts.kg >= counts.lbs * 2) return 'kg';
  if (counts.lbs >= counts.kg * 2) return 'lbs';
  return null;
}

function recommendForNext(ex, lastSets) {
  // Warmups don't represent real working capacity — a caller that doesn't
  // pre-filter them (e.g. the live progression hint) would otherwise let a
  // lighter warmup pollute "last: N sets @ weight" or even win bestSet
  // outright if it happened to tie the working weight.
  lastSets = lastSets.filter(isWorkingSet);   // no warm-ups, no drops
  if (!lastSets.length) return null;
  // Double progression is keyed on the exercise's rep RANGE, not the slot's
  // single target: top the range on every set → add weight and drop back to
  // the bottom. Unset ranges default to 6–8, except when the day slot aims
  // higher (a deliberate 2×12 slot shouldn't trigger "add weight" at 8).
  const { repMin, repMax } = effectiveRepRange(ex);
  const targetReps = repMax;

  let bestKg = 0, bestSet = null;
  for (const s of lastSets) {
    const kg = loadKg(s, ex);
    if (kg > bestKg) { bestKg = kg; bestSet = s; }
  }
  if (!bestSet) return null;

  const workingSets = lastSets.filter(
    (s) => s.weight === bestSet.weight && s.weight_unit === bestSet.weight_unit
  );
  // A set flagged "form broke down" still counts as done, but not as a hit —
  // it shouldn't be able to push you into progressing the weight next time.
  const allHit = workingSets.every((s) => s.reps >= targetReps && !s.form_flag);
  // Distinguish "you actually missed the reps" from "you hit them, but form
  // broke down" — every set that kept you from allHit did so ONLY via the
  // form flag (its reps were fine on their own). Drives a distinct hint
  // instead of lumping this in with a genuine miss or a plateau.
  const missedSets = workingSets.filter((s) => !(s.reps >= targetReps && !s.form_flag));
  const isFormHeld = missedSets.length > 0 && missedSets.every((s) => s.form_flag && s.reps >= targetReps);

  // Long layoff (3+ weeks since this exercise's last session): don't trust
  // last time's numbers enough to push a weight increase — ease back in at
  // the same weight regardless of whether that session hit its reps.
  const gapDays = Math.max(...lastSets.map((s) => daysAgo(s.logged_at) ?? 0));
  const isStale = gapDays >= 21;

  // Which unit you've actually been using for this exercise lately — a
  // single stray unit-toggle tap on one set shouldn't get "remembered" as
  // the new normal forever. Only overrides bestSet's own unit when recent
  // history shows a clear (2:1+) majority for the OTHER unit; otherwise
  // falls back to bestSet's unit, same as before this existed.
  const majority = majorityUnitFor(ex.exercise_id, lastSets);
  const unit = majority || bestSet.weight_unit;
  const bestWeight = unit === bestSet.weight_unit
    ? bestSet.weight
    : +fromKg(toKg(bestSet.weight, bestSet.weight_unit), unit).toFixed(2);
  const isBw = !!ex.is_bodyweight;
  const isAssisted = !!ex.is_assisted;
  // Assisted lifts progress DOWNWARD (less help), so the gap that matters
  // sits below the current figure — same asymmetry the stepper handles.
  const step = stepForExercise(unit, ex, bestWeight, isAssisted ? -1 : 1);

  let recWeight, isProgression;
  if (allHit && !isStale) {
    if (isAssisted) {
      recWeight = Math.max(0, +(bestWeight - step).toFixed(2));
    } else {
      recWeight = +(bestWeight + step).toFixed(2);
    }
    isProgression = true;
  } else {
    recWeight = bestWeight;
    isProgression = false;
  }

  const repsList = workingSets.map((s) => s.reps).join(', ');
  // workingSets is only the sets at the TOP weight, and deliberately so — a
  // lighter back-off set shouldn't be able to block a weight increase. But
  // this label describes the SESSION, so counting only the top-weight sets
  // made it state something untrue: reported as 'Shown "Last: 1 x set" while
  // I did 2 sets but diff weights'. Say how many of the session's sets the
  // quoted weight covers whenever it isn't all of them.
  const setsLabel = workingSets.length === lastSets.length
    ? (workingSets.length === 1 ? '1 set' : `${workingSets.length} sets`)
    : `${workingSets.length} of ${lastSets.length} sets`;
  const minReps = Math.min(...workingSets.map((s) => s.reps));

  // Per-side (L/R) sets store the WEAKER side's count as reps — a set can
  // feel "clean" (e.g. 9 left, 7 right) while still reading as a miss here.
  // Name the lagging side directly instead of leaving "same weight" looking
  // unexplained when the logged number doesn't match what either arm did.
  // What the "Last:" line actually SAYS. workingSets is the right basis for
  // the judgement — a lighter back-off set must not block a weight increase —
  // but the wrong one for describing the session. A descending run of
  // 50kg x 4, 40kg x 8, 30kg x 10 came out as "1 of 3 sets @ 50kg x 4":
  // honest about the count since 57375e0, but it names the one set you
  // FAILED and silently drops the two where you did most of the work. When
  // the weights differ, list them all, in the order you did them.
  const ordered = [...lastSets].sort((a, b) => (a.set_number ?? 0) - (b.set_number ?? 0));
  const inDisplayUnit = (s) => (s.weight_unit === unit
    ? s.weight
    : +fromKg(toKg(s.weight, s.weight_unit), unit).toFixed(2));
  // Consecutive sets at the same weight collapse into one entry, so the
  // ordinary "three working sets then a back-off" reads
  // "60kg x 8, 8, 6, 40kg x 12" rather than repeating the weight three
  // times. Same shape the single-weight wording already uses ("3 sets @
  // 40kg x 8, 8, 7"), so the two formats agree, and it keeps the line short
  // in the case people actually hit most often. A genuine descending run,
  // where every weight differs, is unaffected — each group holds one set.
  const groups = [];
  for (const s of ordered) {
    const w = inDisplayUnit(s);
    const prev = groups[groups.length - 1];
    if (prev && prev.w === w) prev.reps.push(s.reps);
    else groups.push({ w, reps: [s.reps] });
  }
  const lastLine = workingSets.length === lastSets.length
    ? `${setsLabel} @ ${fmtSetWeight(bestWeight, unit, isBw, isAssisted)} &times; ${repsList}`
    : groups
        .map((g) => `${fmtSetWeight(g.w, unit, isBw, isAssisted)}&times;${g.reps.join(', ')}`)
        .join(', ');

  const limitingSet = workingSets.find(
    (s) => s.reps === minReps && s.reps_r != null && s.reps_l != null && s.reps_r !== s.reps_l
  );
  const sideNote = limitingSet
    ? (limitingSet.reps_r < limitingSet.reps_l
        ? `right arm ${limitingSet.reps_l - limitingSet.reps_r} short`
        : `left arm ${limitingSet.reps_r - limitingSet.reps_l} short`)
    : null;

  return {
    // After a weight bump, aim resets to the BOTTOM of the range (double
    // progression); otherwise keep chasing the top. hitReps is what the last
    // session's sets were measured against, for the hint's "all hit N+" line.
    recWeight, recUnit: unit, recReps: (allHit && !isStale) ? repMin : targetReps, hitReps: targetReps,
    isProgression, isBodyweight: isBw, isAssisted, isStale, gapDays, isFormHeld,
    lastWeight: fmtSetWeight(bestWeight, unit, isBw, isAssisted),
    recDisplay: isAssisted
      ? (recWeight === 0 ? 'BW (no assistance)' : `${recWeight}${unit} assistance`)
      : isBw
        ? (recWeight === 0 ? 'BW' : `BW+${recWeight}${unit}`)
        : `${recWeight}${unit}`,
    setsLabel, repsList, minReps, sideNote, lastLine,
    // True when "Last:" is listing several weights rather than quoting one.
    // Every judgement in this hint is about the TOP-weight sets only, which
    // was unambiguous while the line quoted exactly those sets. Now that the
    // lighter ones are visible too, any claim has to say which sets it is
    // about, or it reads as being about the last number on the line.
    mixedWeights: workingSets.length !== lastSets.length,
    // Who the "hit N+" verdict covers, agreeing with how many sets were
    // actually at the top weight. "top sets hit 10+" was printed against a
    // session with exactly one set at that weight.
    hitSubject: workingSets.length !== lastSets.length
      ? (workingSets.length === 1 ? 'top set' : 'top sets')
      : 'all'
  };
}

// Shared by setRowHTML, reconcileSetRowBadges, and confirmSet's live patch —
// same reason the PR badge appears in all three: a badge only wired into one
// render path silently vanishes on whichever OTHER path happens to run next
// (warmup toggle, an unrelated full re-render, ...).
function improvedBadgeHTML(logged, isBw, isAssisted) {
  const imp = logged?.improved_from_last;
  if (!imp) return '';
  const msg = improvedFromLastMsg(imp, isBw, isAssisted);
  return `<button class="set-row__pr" data-badge-title="Improved from last time" data-badge-msg="${escapeHtml(msg)}">&#x1F4C8;</button>`;
}

function setRowHTML(ex, setNumber, { w, u, r, rir, note, repsR: repsRVal, repsL: repsLVal, logged, isNext, prevRepsR, prevRepsL, prevNote }) {
  const isBw = !!ex.is_bodyweight;
  const isAssisted = !!ex.is_assisted;
  const showAsEmpty = (isBw || isAssisted) && (w === 0 || w === '' || w == null);
  const wStr = showAsEmpty ? '' : (w === '' ? '' : Number(w));
  const wPlaceholder = isAssisted ? '0 = unassisted' : isBw ? 'BW' : '0';
  // rir/note are already fully resolved by the caller (pendingEdit > logged
  // > draft), so this row always reflects any in-progress unsaved correction
  // rather than the stale server-saved value.
  const effRir = rir ?? '';
  // RIR scale 0–4: 0 = to failure, 1 = 1 left, …, 4 = 4+ left
  const rirButtons = [0, 1, 2, 3, 4]
    .map((n) => `<button class="rpe-btn ${Number(effRir) === n && effRir !== '' ? 'rpe-btn--active' : ''}" data-rir="${n}">${n}</button>`)
    .join('');
  const isWarmup = !!(logged?.is_warmup);
  // e1RM badge on logged working sets (not warmups, reps must be > 0)
  let e1rmBadge = '';
  if (logged && !isWarmup && logged.reps > 0) {
    // Pass the whole row, not {weight, weight_unit}: stripping the fields drops
    // load_multiplier, so effectiveLoadKg falls back to the exercise's CURRENT
    // weight_mode — the exact source of truth the per-set snapshot exists to
    // avoid. After a "just going forward" flip that made already-logged sets
    // render doubled here while History (which passes the full row) did not.
    const load = loadKg(logged, ex);
    if (load > 0) e1rmBadge = `<span class="set-row__hint">~${Math.round(e1RM(load, logged.reps))} kg 1RM</span>`;
  }
  const perArmBadge = (logged?.reps_r != null && logged?.reps_l != null && logged.reps_r !== logged.reps_l)
    ? `<span class="set-row__hint">${fmtReps(logged.reps, logged.reps_r, logged.reps_l)}</span>`
    : '';
  // is_new_pr isn't a stored column — it's recomputed durably on every fetch
  // (POST /api/sets, GET /:id, GET /:id/sets; see lib/improved.js) by
  // checking personal_records, so it survives a refetch/resume same as the
  // PR trophy itself; only the flash animation that plays alongside a fresh
  // one is truly one-shot.
  const prBadge = logged?.is_new_pr
    ? `<button class="set-row__pr" data-badge-title="New PR" data-badge-msg="New personal record: ${escapeHtml(fmtSetWeight(logged.weight, logged.weight_unit, isBw, isAssisted))} × ${logged.reps} reps.">&#x1F3C6;</button>`
    : '';
  // e1RM estimate, per-side reps, new-PR flag share one line at the bottom
  // of the row (previously two of them were absolutely positioned and could
  // visually overlap on a narrow phone screen). The weight-equivalent
  // (kg/lbs) text is kept separate, directly under the weight number itself
  // — it reads as a conversion of THAT number, not a general session stat,
  // so it should sit next to what it's converting rather than down with the
  // other hints. data-eq stays in the DOM unconditionally: updateRowEquiv()
  // needs it to live-update as weight/unit change, even before there's
  // anything to show.
  // The kg/lbs toggle rides on that same second line. It used to own a
  // 52px column in the main row, which — together with the two ± steppers —
  // squeezed each number field down to 20px on a 390px iPhone: "102.5"
  // rendered as "10" and a sliced digit. It's a per-set override of a
  // setting you pick once, so it's the cheapest thing in that row to move
  // off it, and it stays glued to the weight it applies to.
  const improvedBadge = improvedBadgeHTML(logged, isBw, isAssisted);
  const hintsHTML = `<div class="set-row__hints">${e1rmBadge}${perArmBadge}${improvedBadge}${prBadge}</div>`;
  // Optional per-side rep breakdown (right/left) for dumbbell-type per-arm
  // exercises, e.g. right hand got 9, left got 7 — the main reps field above
  // stays the single "official" number (the weaker side); this is opt-in
  // detail entered/edited via the extras panel, same place as the note.
  const isPerArm = ex.weight_mode === 'per_arm' && !isBw;
  const repsR = repsRVal ?? '';
  const repsL = repsLVal ?? '';
  // Ghost the last session's per-side split into the placeholder (not the
  // value) so it's visible as a reference without silently carrying last
  // time's asymmetry into a set the user hasn't entered yet.
  const repsRPlaceholder = !logged && prevRepsR != null && prevRepsL != null && prevRepsR !== prevRepsL ? String(prevRepsR) : '—';
  const repsLPlaceholder = !logged && prevRepsR != null && prevRepsL != null && prevRepsR !== prevRepsL ? String(prevRepsL) : '—';
  // Same ghosting idea as the per-side reps above: a note was previously a
  // dead end (visible only in that one workout's History entry, buried the
  // moment the session ended) — surfacing last time's as a greyed-out
  // placeholder on the next set means a real cue ("elbows flared last set")
  // actually reaches future-you instead of just sitting in a log no one
  // re-opens mid-workout.
  const notePlaceholder = !logged && prevNote ? prevNote : 'Form cue, tempo, etc.';
  return `
    <div class="set-row ${logged ? 'done' : ''} ${isNext ? 'set-row--next' : ''} ${isWarmup ? 'warmup' : ''}" data-ex="${ex.exercise_id}" data-set="${setNumber}" data-rir="${effRir}" data-warmup="${isWarmup ? 1 : 0}" data-pristine="1" ${logged ? `data-set-id="${logged.id}"` : ''}${!logged && Number.isFinite(Number(w)) && Number(w) > 0 && r ? ` data-base-w="${Number(w)}" data-base-u="${u}" data-base-r="${r}"` : ''}>
      <button class="set-row__num" data-toggle-warmup title="Tap to mark as warmup">${isWarmup ? 'W' : setNumber}</button>
      <div class="num-input" data-field="weight">
        <button class="num-input__btn" data-step="-1">−</button>
        <input class="num-input__field" type="text" inputmode="decimal" pattern="[0-9]*\\.?[0-9]*" value="${wStr}" placeholder="${wPlaceholder}" aria-label="weight"/>
        <button class="num-input__btn" data-step="1">+</button>
      </div>
      <div class="set-row__wmeta">
        <button class="unit-toggle unit-toggle--inline ${u === 'kg' ? 'kg' : 'lbs'}" data-unit>${u}</button>
        <span class="set-row__weight-eq" data-eq>${weightHintText(w, u, ex)}</span>
      </div>
      <div class="num-input" data-field="reps">
        <button class="num-input__btn" data-step="-1">−</button>
        <input class="num-input__field" type="text" inputmode="numeric" pattern="[0-9]*" value="${r ?? ''}" aria-label="reps"/>
        <button class="num-input__btn" data-step="1">+</button>
      </div>
      <button class="set-check" data-confirm>&#x2713;</button>
      <div class="set-row__rir" data-rir-group>
        <span class="rpe-group__label" title="Reps in reserve — how many more you could have done">RIR</span>
        ${rirButtons}
        <button class="rpe-btn rpe-btn--clear" data-rir-clear ${effRir !== '' && effRir != null ? '' : 'style="visibility:hidden"'}>×</button>
        <button class="set-row__note-toggle" data-toggle-note title="Add a note">&#x270E;</button>
        ${logged && !isWarmup ? `<button class="set-row__form-flag${logged.form_flag ? ' set-row__form-flag--on' : ''}" data-toggle-form aria-label="Flag form breakdown on this set" title="Form broke down on this set — won't count toward progressing next time">&#x26A0;&#xFE0F;</button>` : ''}
        <button data-rest class="rest-timer">rest</button>
      </div>
      ${!logged && prevNote ? `<div class="set-row__last-note" title="What you noted on this set last time">&#x270E; ${escapeHtml(prevNote)}</div>` : ''}
      ${!logged ? '<div class="set-row__equiv" data-equiv hidden></div>' : ''}
      ${hintsHTML}
      <div class="set-row__extras">
        <input class="set-row__note" data-note placeholder="${escapeHtml(notePlaceholder)}" value="${escapeHtml(note)}"/>
        ${isPerArm ? `
        <div class="set-row__perarm">
          <span class="set-row__perarm-label">Reps differ per side?</span>
          <label>L <input class="set-row__perarm-input" type="text" inputmode="numeric" pattern="[0-9]*" data-reps-l value="${repsL}" placeholder="${repsLPlaceholder}"/></label>
          <label>R <input class="set-row__perarm-input" type="text" inputmode="numeric" pattern="[0-9]*" data-reps-r value="${repsR}" placeholder="${repsRPlaceholder}"/></label>
        </div>` : ''}
      </div>
      ${logged ? '<div class="set-row__delete" data-delete>Delete</div>' : ''}
    </div>
  `;
}

// The badges beside a logged set (estimated 1RM, the PR trophy, the "beat
// last time" arrow) are derived, not stored on the row — and correcting a
// set changes them. Worse, a correction can move the PR to a DIFFERENT set
// of the same exercise, so there is no one row to patch: mistype 150kg,
// confirm, fix it to 92kg, and the trophy belongs to whichever set is now
// the best. PATCH returns the bare sets row, so re-read the session's sets
// (GET /:id/sets recomputes both flags on every read) and redress every
// logged row for that exercise from the answer.
//
// Best-effort by design: if the re-read fails the correction still stands,
// the badges just stay stale until the next full render, which is exactly
// where this started rather than a new failure mode.
async function refreshLoggedBadges(exId) {
  const workoutId = workoutState?.workout?.id;
  if (!workoutId) return;
  let fresh;
  try { fresh = await API.workoutSets(workoutId); } catch { return; }
  if (!workoutState || workoutState.workout?.id !== workoutId) return;
  const byId = new Map(fresh.filter((s) => s.exercise_id === exId).map((s) => [s.id, s]));
  if (!byId.size) return;
  workoutState.loggedSets = workoutState.loggedSets.map((s) => byId.get(s.id) || s);
  for (const row of document.querySelectorAll(`.set-row[data-ex="${exId}"][data-set-id]`)) {
    const logged = byId.get(Number(row.dataset.setId));
    if (logged) reconcileSetRowBadges(row, logged);
  }
}

// Rebuilds a logged row's hints (e1RM/per-arm/PR badges) and form-flag
// button from scratch, matching exactly what setRowHTML would render for
// the same state. Needed because toggling warmup on an already-logged row
// flips is_warmup without a full re-render, and setRowHTML gates both the
// e1RM badge and the form-flag button on !isWarmup.
function reconcileSetRowBadges(row, logged) {
  const exId = Number(row.dataset.ex);
  const ex = workoutState?.programDay?.exercises?.find((x) => x.exercise_id === exId);
  const isBw = !!ex?.is_bodyweight;
  const isAssisted = !!ex?.is_assisted;
  const isWarmup = !!logged.is_warmup;

  let e1rmBadge = '';
  if (!isWarmup && logged.reps > 0) {
    // Pass the whole row, not {weight, weight_unit}: stripping the fields drops
    // load_multiplier, so effectiveLoadKg falls back to the exercise's CURRENT
    // weight_mode — the exact source of truth the per-set snapshot exists to
    // avoid. After a "just going forward" flip that made already-logged sets
    // render doubled here while History (which passes the full row) did not.
    const load = loadKg(logged, ex);
    if (load > 0) e1rmBadge = `<span class="set-row__hint">~${Math.round(e1RM(load, logged.reps))} kg 1RM</span>`;
  }
  const perArmBadge = (logged.reps_r != null && logged.reps_l != null && logged.reps_r !== logged.reps_l)
    ? `<span class="set-row__hint">${fmtReps(logged.reps, logged.reps_r, logged.reps_l)}</span>`
    : '';
  const prBadge = logged.is_new_pr
    ? `<button class="set-row__pr" data-badge-title="New PR" data-badge-msg="New personal record: ${escapeHtml(fmtSetWeight(logged.weight, logged.weight_unit, isBw, isAssisted))} × ${logged.reps} reps.">&#x1F3C6;</button>`
    : '';
  const improvedBadge = improvedBadgeHTML(logged, isBw, isAssisted);
  const hints = row.querySelector('.set-row__hints');
  if (hints) hints.innerHTML = e1rmBadge + perArmBadge + improvedBadge + prBadge;

  const existingFormBtn = row.querySelector('[data-toggle-form]');
  if (!isWarmup && !existingFormBtn) {
    const formBtn = document.createElement('button');
    formBtn.className = `set-row__form-flag${logged.form_flag ? ' set-row__form-flag--on' : ''}`;
    formBtn.dataset.toggleForm = '1';
    formBtn.title = "Form broke down on this set — won't count toward progressing next time";
    formBtn.setAttribute('aria-label', 'Flag form breakdown on this set');
    formBtn.textContent = '⚠️';
    row.querySelector('[data-rest]')?.insertAdjacentElement('beforebegin', formBtn);
  } else if (isWarmup && existingFormBtn) {
    existingFormBtn.remove();
  }
}

function wireWorkoutView() {
  const root = $('#view-workout');
  root.onclick = async (e) => {
    const badgeBtn = e.target.closest('[data-badge-title]');
    if (badgeBtn) { showBadgeDetail(badgeBtn.dataset.badgeTitle, badgeBtn.dataset.badgeMsg); return; }

    // Toggled by class rather than a re-render so the list doesn't jump back
    // to the top mid-rearrange, and so a drop (which only writes the draft)
    // leaves you exactly where you were.
    // Tap to move, as an alternative to dragging. Reported twice: "needed to
    // drag from bottom to the very top and stuffs, quite hard to gauge", then
    // "the moving exercise around still suck" after compact mode only made the
    // drag SHORTER. A drag is a sustained, aimed gesture — the wrong thing to
    // ask for mid-set with one hand. These are taps, and ⇈ does the whole
    // bottom-to-top move the complaint was actually about in one.
    const moveBtn = e.target.closest('[data-move-ex]');
    if (moveBtn) {
      const card = moveBtn.closest('.exercise-card');
      const list = document.getElementById('exercise-list');
      if (!card || !list) return;
      const dir = moveBtn.dataset.moveEx;
      // Move the node instead of re-rendering: a rebuild mid-reorder would
      // reset scroll and the row you are working on would jump away.
      if (dir === 'top') list.prepend(card);
      else if (dir === 'up' && card.previousElementSibling) list.insertBefore(card, card.previousElementSibling);
      else if (dir === 'down' && card.nextElementSibling) list.insertBefore(card.nextElementSibling, card);
      else return;
      applyExerciseOrder([...list.children].map((c) => c.dataset.ex));
      syncMoveButtons();
      card.scrollIntoView({ block: 'nearest' });
      haptic(10);
      return;
    }

    const reorderBtn = e.target.closest('[data-reorder-toggle]');
    if (reorderBtn) {
      reorderMode = !reorderMode;
      document.getElementById('exercise-list')?.classList.toggle('exercise-list--reorder', reorderMode);
      reorderBtn.innerHTML = reorderMode ? '&#x2713; Done' : '&#x21C5; Reorder';
      reorderBtn.classList.toggle('workout-sticky__reorder--on', reorderMode);
      syncMoveButtons();
      haptic(10);
      return;
    }

    if (e.target.closest('[data-finish-workout]')) return finishWorkout();
    if (e.target.closest('[data-cancel-workout]')) return cancelWorkout();
    if (e.target.closest('[data-rest-cancel]')) return cancelRestCountdown();

    const undoBtn = e.target.closest('[data-undo-set]');
    if (undoBtn) { haptic(20); return undoLastSet(Number(undoBtn.dataset.undoSet)); }

    // Card-level controls — must be checked before the set-row guard below
    const howtoBtn = e.target.closest('[data-howto-ex]');
    if (howtoBtn) { haptic(10); openHowToSheet(Number(howtoBtn.dataset.howtoEx)); return; }

    const swapBtn = e.target.closest('[data-swap-ex]');
    if (swapBtn) { haptic(15); openSwapPicker(Number(swapBtn.dataset.swapEx)); return; }

    const removeExBtn = e.target.closest('[data-remove-ex]');
    if (removeExBtn) { haptic(15); removeExerciseFromWorkout(Number(removeExBtn.dataset.removeEx)); return; }

    const equipBtn = e.target.closest('[data-equip-ex]');
    if (equipBtn) { haptic(15); openEquipmentPicker(Number(equipBtn.dataset.equipEx)); return; }

    // Dumbbell "per arm ×2" / "both = total" badge — tap to flip how the
    // entered weight is interpreted (persisted on the exercise itself).
    const wmBtn = e.target.closest('[data-weightmode-ex]');
    if (wmBtn) {
      haptic(15);
      const exId = Number(wmBtn.dataset.weightmodeEx);
      const ex = workoutState.programDay.exercises.find((x) => x.exercise_id === exId);
      if (!ex) return;
      const next = ex.weight_mode === 'combined' ? 'per_arm' : 'combined';

      // Flipping normally only changes how FUTURE sets get counted — a set
      // already logged keeps its own snapshotted load_multiplier (see
      // db.js), so a deliberate later flip doesn't rewrite what an old set
      // meant. But that's the wrong default when the mode was simply WRONG
      // the whole time (e.g. always entering the combined total for an
      // exercise marked per-arm) — offer to fix past sets too, but only
      // when there actually are any to fix.
      const hasPastSets = workoutState.loggedSets.some((s) => s.exercise_id === exId)
        || lastSetsForExercise(exId).length > 0;
      let recomputePastSets = false, convertStoredWeight = false;
      if (hasPastSets) {
        const fix = await confirmWeightModeFix(ex.name || 'this exercise', next);
        recomputePastSets = fix.recompute;
        convertStoredWeight = fix.convert;
      }

      try {
        const updated = await API.updateExercise(exId, { weight_mode: next, recompute_past_sets: recomputePastSets, convert_stored_weight: convertStoredWeight });
        ex.weight_mode = next;
        persistExerciseList();
        // Any touched set invalidates the cache, not just a converted one: a
        // plain recompute rewrites load_multiplier, and the e1RM badges read
        // that per-set snapshot. Gating on convertStoredWeight left the badges
        // quoting the pre-flip multiplier until something else refetched.
        if (updated.recomputed_sets) await renderWorkout();
        else renderWorkoutView();
        const modeMsg = next === 'combined'
          ? 'Weight = the full load (counted as-is)'
          : 'Weight = one arm/side (doubled for volume)';
        // The server refuses a rewrite when the mode was already what we
        // asked for (a stale cached copy re-sending it). Saying nothing made
        // that indistinguishable from success, right after the user agreed
        // to two sheets' worth of irreversible bulk edit.
        if (updated.weight_mode_unchanged) {
          toast(`Already set to ${next === 'per_arm' ? 'per arm/side' : 'total'} — past sets weren't changed`);
          return;
        }
        toast(updated.recomputed_sets
          ? `${modeMsg} — fixed ${updated.recomputed_sets} past set${updated.recomputed_sets === 1 ? '' : 's'}`
          : modeMsg);
      } catch (err) { toast(humanError(err)); }
      return;
    }

    const skipBtn = e.target.closest('[data-skip-ex]');
    if (skipBtn) {
      haptic(15);
      const exId = Number(skipBtn.dataset.skipEx);
      if (workoutState.draft.skipped?.[exId]) {
        delete workoutState.draft.skipped[exId];
        saveDraft(workoutState.workout.id, workoutState.draft);
        renderWorkoutView();
      } else {
        skipRemainingForExercise(exId);
      }
      return;
    }

    if (e.target.closest('[data-add-workout-ex]')) { haptic(15); openWorkoutAddExercisePicker(); return; }

    const addRow = e.target.closest('[data-add-set-row]');
    if (addRow) {
      haptic(10);
      const exId = Number(addRow.dataset.addSetRow);
      const ex = workoutState.programDay.exercises.find((x) => x.exercise_id === exId);
      if (!ex) return;
      workoutState.draft.setCounts[exId] = getSetCount(ex) + 1;
      saveDraft(workoutState.workout.id, workoutState.draft);
      renderWorkoutView();
      return;
    }
    // ---- Drop sets (see dropRowsHTML) ----
    const dropAdd = e.target.closest('[data-drop-add]');
    if (dropAdd) {
      openDropEditors.add(Number(dropAdd.dataset.dropAdd));
      haptic(10);
      const block = redrawDropBlock(dropAdd);
      block?.querySelector('[data-drop-r]')?.focus();   // reps is what you change most
      return;
    }
    const dropCancel = e.target.closest('[data-drop-cancel]');
    if (dropCancel) {
      openDropEditors.delete(Number(dropCancel.closest('[data-drop-parent]')?.dataset.dropParent));
      redrawDropBlock(dropCancel);
      return;
    }
    const dropSave = e.target.closest('[data-drop-save]');
    if (dropSave) { saveDrop(dropSave.closest('[data-drop-parent]')); return; }
    const dropDel = e.target.closest('[data-drop-del]');
    if (dropDel) { deleteDrop(Number(dropDel.dataset.dropDel), dropDel); return; }

    const removeRow = e.target.closest('[data-remove-set-row]');
    if (removeRow) {
      const exId = Number(removeRow.dataset.removeSetRow);
      const ex = workoutState.programDay.exercises.find((x) => x.exercise_id === exId);
      if (!ex) return;
      const current = getSetCount(ex);
      const loggedMax = Math.max(0, ...workoutState.loggedSets.filter((s) => s.exercise_id === exId).map((s) => s.set_number));
      if (current <= loggedMax) { toast('Delete a logged set first'); return; }
      if (current <= 1) return;
      haptic(10);
      workoutState.draft.setCounts[exId] = current - 1;
      delete workoutState.draft.inputs[`${exId}-${current}`];
      saveDraft(workoutState.workout.id, workoutState.draft);
      renderWorkoutView();
      return;
    }

    // Card-level, not row-level: the Review button lives in the progression
    // box, so it has to be handled BEFORE the `.set-row` guard below returns.
    const reviewBtn = e.target.closest('[data-review-mislog]');
    if (reviewBtn) {
      const flag = (workoutState?.suspicious || []).find((f) => f.set_id === Number(reviewBtn.dataset.reviewMislog));
      if (flag) openMislogSheet(flag, { onResolved: renderWorkout });
      return;
    }

    const row = e.target.closest('.set-row');
    if (!row) return;
    // A just-logged row's checkmark doubles as an immediate "undo" (see the
    // data-confirm handler below) — but ONLY for the very next tap, and only
    // if nothing else about the set has been touched since. Any other
    // interaction with the row means the tap is a deliberate edit, not a
    // slip, so the checkmark reverts to its normal "save" behavior.
    if (!e.target.closest('[data-confirm]')) delete row.dataset.justConfirmed;

    const warmupBtn = e.target.closest('[data-toggle-warmup]');
    if (warmupBtn) {
      const nowWarmup = row.dataset.warmup !== '1';
      row.dataset.warmup = nowWarmup ? '1' : '0';
      row.classList.toggle('warmup', nowWarmup);
      warmupBtn.textContent = nowWarmup ? 'W' : row.dataset.set;
      haptic(10);
      if (row.dataset.setId) {
        const setId = Number(row.dataset.setId);
        API.updateSet(setId, { is_warmup: nowWarmup ? 1 : 0 }).catch(() => {});
        const logged = workoutState.loggedSets.find((s) => s.id === setId);
        if (logged) {
          logged.is_warmup = nowWarmup ? 1 : 0;
          reconcileSetRowBadges(row, logged);
        }
        // Same reason as an edit: a set leaving (or rejoining) the PR pool
        // re-ranks the exercise, so the trophy may belong to another row now.
        refreshLoggedBadges(Number(row.dataset.ex));
      }
      return;
    }

    const formFlagBtn = e.target.closest('[data-toggle-form]');
    if (formFlagBtn) {
      const nowFlagged = !formFlagBtn.classList.contains('set-row__form-flag--on');
      formFlagBtn.classList.toggle('set-row__form-flag--on', nowFlagged);
      // What this button means lived only in a title= attribute, which a
      // phone never shows — so on touch it was an unlabelled warning glyph
      // next to the note pencil with no way to find out what it did. Say it
      // out loud on the tap that reveals it.
      toast(nowFlagged
        ? "Form broke down — this set won't count toward your next weight"
        : 'Form flag removed — this set counts again');
      haptic(10);
      const setId = row.dataset.setId ? Number(row.dataset.setId) : null;
      if (setId) {
        // Keep in-memory state consistent — the finish-workout summary reads
        // workoutState.loggedSets directly, not the DOM, to compute "ready to
        // go up" for today's sets.
        const s = workoutState.loggedSets.find((x) => x.id === setId);
        if (s) s.form_flag = nowFlagged ? 1 : 0;
        API.updateSet(setId, { form_flag: nowFlagged ? 1 : 0 }).catch(() => {});
      }
      return;
    }

    const unitBtn = e.target.closest('[data-unit]');
    if (unitBtn) {
      const cur = unitBtn.textContent.trim();
      const next = cur === 'kg' ? 'lbs' : 'kg';
      unitBtn.textContent = next;
      unitBtn.classList.toggle('kg', next === 'kg');
      markRowTouched(row);
      updateRowEquiv(row);
      updateRowEquivalence(row);
      updateRowE1RM(row);
      return;
    }

    const stepBtn = e.target.closest('.num-input__btn');
    if (stepBtn) { fireStep(stepBtn, row); updateRowEquiv(row); updateRowEquivalence(row);
      updateRowE1RM(row); return; }

    const confirm = e.target.closest('[data-confirm]');
    if (confirm) return row.dataset.justConfirmed === '1' ? deleteLoggedSet(row) : confirmSet(row);

    const noteToggle = e.target.closest('[data-toggle-note]');
    if (noteToggle) {
      row.classList.toggle('extras-open');
      const noteInput = row.querySelector('[data-note]');
      if (row.classList.contains('extras-open')) noteInput.focus();
      return;
    }

    // Must be scoped to the pill buttons specifically (button[data-rir]) —
    // the set-row div also carries a data-rir attribute (its current value,
    // for state tracking), and a bare `[data-rir]` selector matches that too.
    // That collision meant ANY unhandled click inside a row (e.g. tapping
    // into the weight/reps input to type a number) resolved to the row
    // itself here, read its own (initially empty) data-rir via Number(''),
    // which JS evaluates to 0, and wrote that back — silently defaulting
    // every set's RIR to "0 / to failure" on first touch.
    const rirBtn = e.target.closest('button[data-rir]');
    if (rirBtn) {
      const val = Number(rirBtn.dataset.rir);
      row.dataset.rir = String(val);
      row.querySelectorAll('[data-rir]').forEach((b) =>
        b.classList.toggle('rpe-btn--active', Number(b.dataset.rir) === val)
      );
      const clearBtn = row.querySelector('[data-rir-clear]');
      if (clearBtn) clearBtn.style.visibility = 'visible';
      haptic(10);
      if (row.dataset.setId) persistRirChange(row);
      else markRowTouched(row);
      return;
    }

    if (e.target.closest('[data-rir-clear]')) {
      row.dataset.rir = '';
      row.querySelectorAll('[data-rir]').forEach((b) => b.classList.remove('rpe-btn--active'));
      e.target.closest('[data-rir-clear]').style.visibility = 'hidden';
      if (row.dataset.setId) persistRirChange(row);
      else markRowTouched(row);
      return;
    }

    const restBtn = e.target.closest('[data-rest]');
    if (restBtn) return toggleRestTimer();

    const delBtn = e.target.closest('[data-delete]');
    if (delBtn) return deleteLoggedSet(row);
  };

  root.oninput = (e) => {
    const input = e.target.closest('.num-input__field');
    if (input) {
      const row = input.closest('.set-row');
      delete row.dataset.justConfirmed;
      markRowTouched(row);
      updateRowEquiv(row);
      updateRowEquivalence(row);
      updateRowE1RM(row);
      refreshProgressionHint(Number(row.dataset.ex));
      return;
    }
    const extrasInput = e.target.closest('[data-note], [data-reps-r], [data-reps-l]');
    if (extrasInput) markRowExtrasTouched(extrasInput.closest('.set-row'));
  };

  root.onfocusin = (e) => {
    const input = e.target.closest('.num-input__field, [data-note], [data-reps-r], [data-reps-l]');
    if (!input) return;
    const row = input.closest('.set-row');
    if (!row || !row.classList.contains('done')) return;
    row.classList.add('editing');
  };
  root.onfocusout = (e) => {
    // A note or L/R reps typed on a set that's ALREADY ticked used to wait for a second ✓ tap that
    // nothing asked for, so it never reached the server and never showed up next session (Pat's bug
    // report 14/12: "Note on L and R never show the following day"). Now leaving the note/sides
    // saves it, the same way the ✓ would.
    const extras = e.target.closest('[data-note], [data-reps-r], [data-reps-l]');
    if (extras) {
      const row = extras.closest('.set-row');
      // Wait only when focus moves to ANOTHER note/L/R box in this row (or its ✓, which saves by itself).
      // Any other button in the row (note toggle, +/-, RIR) used to count as "still editing" too, and on
      // Chrome/Android a tapped button takes focus, so the note was never saved (bug hunt 22/12/2026).
      const next = e.relatedTarget;
      const stillEditing = next && row?.contains(next) &&
        next.closest('[data-note], [data-reps-r], [data-reps-l], [data-confirm]');
      if (row?.dataset.setId && !stillEditing) saveLoggedExtras(row);
      return;
    }
    const input = e.target.closest('.num-input__field');
    if (!input) return;
    const row = input.closest('.set-row');
    if (!row) return;
    setTimeout(() => row.classList.remove('editing'), 200);
  };

  const notesEl = root.querySelector('[data-workout-notes]');
  if (notesEl) {
    notesEl.onblur = async () => {
      const value = notesEl.value.trim() || null;
      const current = workoutState.workout.notes || null;
      if (value === current) return;
      // Set optimistically BEFORE the request resolves — any button in this
      // view can trigger a full renderWorkoutView() rebuild (add-set-row,
      // skip, weight-mode flip, ...) synchronously right after this blur
      // fires, almost certainly before the network round-trip finishes. The
      // rebuilt textarea reads workoutState.workout.notes, so leaving it
      // stale until the await resolved made just-typed notes visually
      // vanish for a moment even though the save was already in flight.
      workoutState.workout.notes = value;
      try {
        await API.updateWorkout(workoutState.workout.id, { notes: value });
      } catch (err) {
        workoutState.workout.notes = current;
        toast(humanError(err));
      }
    };
  }

  let touchStartX = null, currentRow = null;
  root.ontouchstart = (e) => {
    const row = e.target.closest('.set-row');
    if (!row || !row.dataset.setId) return;
    touchStartX = e.touches[0].clientX; currentRow = row;
  };
  root.ontouchmove = (e) => {
    if (!currentRow || touchStartX === null) return;
    const dx = e.touches[0].clientX - touchStartX;
    if (dx < -60) currentRow.classList.add('swiped');
    else if (dx > 10) currentRow.classList.remove('swiped');
  };
  root.ontouchend = () => { touchStartX = null; currentRow = null; };

  // wireWorkoutView() re-runs on every render (add/remove set, swap, equip
  // change, etc.) against the SAME persistent #view-workout node — only its
  // innerHTML is replaced. attachHoldRepeat uses addEventListener, which
  // isn't idempotent like the .onclick/.oninput assignments above, so it
  // must only ever be wired once or stepper holds fire once per accumulated
  // listener.
  if (!root.dataset.holdWired) {
    root.dataset.holdWired = '1';
    attachHoldRepeat(root);
  }
}

function fireStep(btn, rowCtx) {
  const wrap = btn.closest('.num-input');
  if (!wrap) return;
  const input = wrap.querySelector('.num-input__field');
  const field = wrap.dataset.field;
  let v = parseFloat(input.value || '0');
  if (Number.isNaN(v)) v = 0;
  const row = rowCtx || btn.closest('.set-row');
  const unit = row?.querySelector('[data-unit]')?.textContent?.trim() || 'kg';
  const exId = row ? Number(row.dataset.ex) : null;
  const ex = workoutState?.programDay?.exercises?.find((e) => e.exercise_id === exId);
  const dir = Number(btn.dataset.step);
  const step = dir * (field === 'weight' ? stepForExercise(unit, ex, v, dir) : 1);
  let next = v + step;
  if (next < 0) next = 0;
  input.value = field === 'weight' ? String(+next.toFixed(2)) : String(Math.floor(next));
  haptic(8);
  markRowTouched(row);
}

function attachHoldRepeat(container) {
  let holdTimer = null, repeatTimer = null, activeBtn = null;
  const stop = () => { clearTimeout(holdTimer); clearTimeout(repeatTimer); holdTimer = null; repeatTimer = null; activeBtn = null; };
  container.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('.num-input__btn');
    if (!btn) return;
    activeBtn = btn;
    // Wait before auto-repeat so a normal tap never triggers it. Then ramp:
    // start slow (~3.5/s) and accelerate to a floor (~9/s). A self-scheduling
    // timeout is used because setInterval can't change its own period mid-run.
    holdTimer = setTimeout(() => {
      let delay = 280;
      const tick = () => {
        if (!activeBtn) return stop();
        fireStep(activeBtn, activeBtn.closest('.set-row'));
        delay = Math.max(110, delay - 18);
        repeatTimer = setTimeout(tick, delay);
      };
      tick();
    }, 450);
  });
  container.addEventListener('pointerup', stop);
  container.addEventListener('pointercancel', stop);
  container.addEventListener('pointermove', (e) => {
    if (!activeBtn) return;
    const over = document.elementFromPoint(e.clientX, e.clientY);
    if (!over || (!activeBtn.contains(over) && over !== activeBtn)) stop();
  });
}

// "Last session's sets for this exercise" — whichever session is genuinely the
// most recent: the program day's own last, or this exercise's last performance
// anywhere (a quick workout, another day, an exercise added mid-session).
//
// The program day's used to win outright, on the reasoning that same-slot
// sessions compare like with like. But doing a lift somewhere else does not
// un-do it: reported as "Single arm lat pulldown says last time 22 days but i
// just did 2 days ago", with the card offering to ease back in from a
// three-week layoff that never happened. Recency is the honest answer, and it
// is what every other surface (History, Progress) already shows.
//
// One function rather than two: the card render used to do this inline while
// the live handlers below kept the old program-day-wins rule, so the two
// disagreed about which session "last" meant. That put "⬆ Increase weight →
// 70kg" on a card and then deleted it the instant you touched the weight
// field — even to type the 70kg it had just recommended — because the check
// behind that deletion was recomputing against a three-week-old session.
function lastSetsForExercise(exId) {
  // Drops never feed "last time" or the next suggestion (Pat 06/12).
  const fromDay = (workoutState?.last?.sets || [])
    .filter((s) => s.exercise_id === exId && !s.drop_of)
    .sort((a, b) => a.set_number - b.set_number);
  return pickMostRecentSets(fromDay, workoutState?.lastByExercise?.[exId]).filter((s) => !s.drop_of);
}

// exerciseCardHTML suppresses the progression banner when the recommendation
// no longer matches what's actually being logged (see its recStillMatches
// comment) — but that check only runs on a full card re-render. Logging a set
// or typing a new weight into the still-open next one are both handled by
// in-place DOM patches specifically so the rest of the card doesn't jump
// around, so without this, the banner from the card's last full render just
// sits there contradicting the input right below it until something
// unrelated happens to force a full re-render. Re-run the same check live
// and remove the banner element the moment it stops matching.
function refreshProgressionHint(exId) {
  const card = document.querySelector(`.exercise-card[data-ex="${exId}"]`);
  const hintEl = card?.querySelector('.prog-hint');
  if (!hintEl) return;
  const ex = workoutState.programDay.exercises.find((x) => x.exercise_id === exId);
  const rec = recommendForNext(ex, lastSetsForExercise(exId));
  if (!rec) return;

  const nextRow = [...card.querySelectorAll('.set-row')].find((r) => !r.dataset.setId);
  let referenceW, referenceU;
  if (nextRow) {
    referenceW = nextRow.querySelector('[data-field="weight"] .num-input__field')?.value;
    referenceU = nextRow.querySelector('[data-unit]')?.textContent.trim();
  } else {
    const loggedThisEx = workoutState.loggedSets
      .filter((s) => s.exercise_id === exId && isWorkingSet(s))
      .sort((a, b) => a.set_number - b.set_number);
    const lastLogged = loggedThisEx[loggedThisEx.length - 1];
    referenceW = lastLogged?.weight;
    referenceU = lastLogged?.weight_unit;
  }
  const stillMatches = referenceW == null || referenceW === ''
    || (Number(referenceW) === Number(rec.recWeight) && referenceU === rec.recUnit);
  // Only the RECOMMENDATION stops applying when you type a different weight.
  // The line under it — "Last: 3 sets @ 92kg x 6, 5, 4" — is a fact about
  // last session and stays true whatever you lift today; it is also the thing
  // you most want to see while deciding. This used to remove() the whole
  // block, so touching the weight field deleted your reference to last time
  // for the rest of the session, with nothing short of a full re-render
  // bringing it back. A class instead of a removal also means it returns by
  // itself if you type the recommended weight after all.
  hintEl.classList.toggle('prog-hint--superseded', !stillMatches);
}

// The note / per-side reps on a logged row differ from what the server has? Save them through the
// normal ✓ path (validation, offline queue, "Updated" toast). One side filled and the other empty is
// left as a draft with the ✓ showing "↑", since confirmSet would refuse it anyway.
function saveLoggedExtras(row) {
  const logged = workoutState?.loggedSets?.find((s) => s.id === Number(row.dataset.setId));
  if (!logged) return;
  const note = row.querySelector('[data-note]')?.value?.trim() || null;
  const r = row.querySelector('[data-reps-r]')?.value?.trim() || '';
  const l = row.querySelector('[data-reps-l]')?.value?.trim() || '';
  const same = (a, b) => String(a ?? '') === String(b ?? '');
  if (same(note, logged.notes) && same(r, logged.reps_r) && same(l, logged.reps_l)) {
    setTimeout(() => row.classList.remove('editing'), 200);   // nothing changed: the ✓ goes back to normal
    return;
  }
  if (!r !== !l) { row.classList.add('editing'); return; }
  delete row.dataset.justConfirmed;   // never let this save turn the next ✓ tap into an undo
  confirmSet(row);
}

async function confirmSet(row) {
  if (workoutEnding || !workoutState) return;
  const checkBtn = row.querySelector('[data-confirm]');
  if (checkBtn?.disabled) return;
  primeAudio();
  // Set once we know exactly what we tried to send; the catch parks it in
  // the offline outbox when the request never made it out.
  let logPayload = null;
  let editPayload = null;

  const exId = Number(row.dataset.ex);
  const setNumber = Number(row.dataset.set);
  const unit = row.querySelector('[data-unit]').textContent.trim();
  const weight = parseFloat(row.querySelector('[data-field="weight"] .num-input__field').value || '0');
  const repsInput = parseInt(row.querySelector('[data-field="reps"] .num-input__field').value || '0', 10);
  const note = row.querySelector('[data-note]')?.value?.trim() || null;
  const rirRaw = row.dataset.rir;
  const rir = rirRaw === '' || rirRaw == null ? null : Number(rirRaw);
  const isWarmup = row.dataset.warmup === '1';

  // Optional right/left rep breakdown (per-arm exercises) — when both sides
  // are filled, the weaker side becomes the "official" reps (same number
  // every other calculation already keys off), overriding the main stepper.
  const repsRRaw = row.querySelector('[data-reps-r]')?.value?.trim();
  const repsLRaw = row.querySelector('[data-reps-l]')?.value?.trim();
  const repsR = repsRRaw ? parseInt(repsRRaw, 10) : null;
  const repsL = repsLRaw ? parseInt(repsLRaw, 10) : null;
  if ((repsR != null) !== (repsL != null)) {
    toast('Enter reps for both sides, or leave both blank');
    return;
  }
  const reps = repsR != null ? Math.min(repsR, repsL) : repsInput;

  // weight=0 is a legitimate, meaningful value for both bodyweight (no added
  // weight) and assisted exercises (no assistance — the hardest variant, and
  // exactly what the progression hint recommends once you've outgrown the
  // machine's lowest setting). Previously only bodyweight was exempted, so
  // the UI silently refused to log the assisted case the app itself suggests.
  const ex = workoutState?.programDay?.exercises?.find((e) => e.exercise_id === exId);
  const allowZeroWeight = !!(ex?.is_bodyweight || ex?.is_assisted);
  if ((weight < 0 || (weight === 0 && !allowZeroWeight) || Number.isNaN(weight)) || !reps) {
    toast(allowZeroWeight ? 'Enter reps (weight can be 0)' : 'Enter weight and reps first');
    return;
  }

  if (checkBtn) checkBtn.disabled = true;
  try {
    if (row.dataset.setId) {
      editPayload = { weight, weight_unit: unit, reps, reps_r: repsR, reps_l: repsL, rir, notes: note };
      const updated = await API.updateSet(Number(row.dataset.setId), editPayload);
      // This was the only confirmSet path that never wrote its result back
      // into workoutState.loggedSets — the DOM row looked right immediately
      // (it's just left alone here, not re-rendered), but a LATER full
      // re-render (renderWorkoutView(), triggered by an unrelated action
      // like adding a set on a different exercise) rebuilds every row from
      // workoutState, so the edit silently reverted to its stale pre-edit
      // value even though the server already had the correct one.
      const setIdx = workoutState.loggedSets.findIndex((s) => s.id === Number(row.dataset.setId));
      // Merge, don't replace — is_new_pr/improved_from_last are computed by
      // the server on log/fetch (see lib/improved.js), but a plain PATCH
      // response doesn't recompute or carry them, so a straight replace would
      // drop an already-earned trophy. refreshLoggedBadges below then fetches
      // the real values; until it lands these stale ones keep the row looking
      // like it did a moment ago rather than blank.
      if (setIdx !== -1) workoutState.loggedSets[setIdx] = { ...workoutState.loggedSets[setIdx], ...updated };
      // The correction is now the server-saved value too — drop the pending
      // draft so a stale copy doesn't linger and override a FUTURE edit.
      if (workoutState.draft.pendingEdits) delete workoutState.draft.pendingEdits[row.dataset.setId];
      saveDraft(workoutState.workout.id, workoutState.draft);
      row.classList.remove('editing');
      haptic(20);
      toast('Updated');
      refreshProgressionHint(exId);
      // The numbers moved, so the 1RM estimate and the PR/improved badges
      // beside them have to move with them.
      refreshLoggedBadges(exId);
    } else {
      // Kept in a variable so the catch can park it in the offline outbox
      // verbatim rather than trying to reconstruct it from the DOM.
      logPayload = {
        workout_id: workoutState.workout.id,
        exercise_id: exId,
        set_number: setNumber,
        weight, weight_unit: unit, reps, reps_r: repsR, reps_l: repsL, rir,
        notes: note,
        is_warmup: isWarmup ? 1 : 0
      };
      const res = await API.logSet(logPayload);
      // The set was persisted server-side regardless — this only guards
      // against touching workoutState after Finish/Cancel already nulled it
      // out while this request was in flight.
      if (!workoutState) return;
      const ex = workoutState.programDay.exercises.find((x) => x.exercise_id === exId);
      // Both is_new_pr and improved_from_last are computed durably by the
      // server (see lib/improved.js) and ride along on `res` — no client
      // computation needed, and they survive a later reload/re-fetch since
      // they're recomputed fresh on every read, not stashed client-side.
      row.dataset.setId = res.id;
      row.dataset.justConfirmed = '1';
      row.classList.add('done');
      row.classList.remove('set-row--next');
      workoutState.loggedSets.push(res);
      clearDraftInput(workoutState.workout.id, exId, setNumber);
      cascadePrefillSiblings(row, weight, unit, reps);
      moveNextHighlight(exId);
      refreshProgressionHint(exId);
      haptic(30);
      if (!isWarmup) renderSessionCoverage();
      // The 1RM, per-side, improved and PR badges plus the form-flag button
      // used to be APPENDED here one by one. Appending isn't safe to repeat:
      // Pat's 13/11 screenshot shows a set with two ⚠️ buttons and
      // "~67 kg 1RM ~67 kg 1RM". reconcileSetRowBadges rebuilds the badge
      // line from scratch and only adds the form flag when it's missing, so
      // running it twice gives the same result as running it once.
      reconcileSetRowBadges(row, { ...res, weight, weight_unit: unit, reps, reps_r: repsR, reps_l: repsL, is_warmup: isWarmup ? 1 : 0 });
      if (!isWarmup && res.id && !row.parentElement?.querySelector(`.drop-block[data-drop-parent-set="${res.id}"]`)) {
        const exObj = workoutState.programDay.exercises.find((x) => x.exercise_id === Number(row.dataset.ex));
        const parentSet = workoutState.loggedSets.find((s) => s.id === res.id);
        if (exObj && parentSet) row.insertAdjacentHTML('afterend', dropRowsHTML(exObj, parentSet));
      }
      if (res.is_new_pr) showPRFlash();
      // Superset partner still owes this same set number? Skip the rest
      // timer — the card explicitly says "go straight into it, rest after
      // both", so popping a countdown (with its own haptic/beep/notification)
      // right when you're meant to move straight to the paired exercise
      // instead just contradicts what's on screen. The real rest starts once
      // the partner logs its matching set too.
      const supersetPartnerEx = ex?.superset_with != null
        ? workoutState.programDay.exercises.find((x) => x.id === ex.superset_with)
        : null;
      const partnerOwesThisSet = supersetPartnerEx && !workoutState.loggedSets.some(
        (s) => s.exercise_id === supersetPartnerEx.exercise_id && s.set_number === setNumber && !!s.is_warmup === isWarmup && !s.drop_of
      );
      if (!partnerOwesThisSet) startRestCountdown(ex?.rest_seconds ?? undefined);
      // Same gap again: setRowHTML always renders the swipe-to-delete
      // overlay for a logged row, but this patch path skipped it — swiping
      // a just-confirmed set did nothing until a later full re-render.
      if (!row.querySelector('[data-delete]')) {
        const deleteOverlay = document.createElement('div');
        deleteOverlay.className = 'set-row__delete';
        deleteOverlay.dataset.delete = '';
        deleteOverlay.textContent = 'Delete';
        row.appendChild(deleteOverlay);
      }
    }
  } catch (err) {
    // A new log that never reached the server is kept rather than lost —
    // you finish the session normally and it syncs when signal returns.
    // Edits (logPayload still null here) have a server id to reconcile
    // against and stay a plain failure.
    if (editPayload && isNetworkFailure(err)) {
      // Without this the correction just sat in draft.pendingEdits, which
      // renders OVER the server value and is written to localStorage — so the
      // row showed a number the server had never heard of, across reloads,
      // looking exactly like a saved one. Queue it and mark the row, so the
      // value on screen is one that is genuinely on its way.
      queueSet({ kind: 'edit', set_id: Number(row.dataset.setId), workout_id: workoutState?.workout?.id, exercise_id: exId, patch: editPayload });
      markRowPending(row);
      updatePendingBanner();
      row.classList.remove('editing');
      haptic(20);
      toast('No signal — correction saved on this phone, will sync');
    } else if (logPayload && isNetworkFailure(err)) {
      queueSet(logPayload);
      markRowPending(row);
      updatePendingBanner();
      cascadePrefillSiblings(row, logPayload.weight, logPayload.weight_unit, logPayload.reps);
      moveNextHighlight(logPayload.exercise_id);
      haptic(30);
      startRestCountdown(
        workoutState?.programDay?.exercises?.find((x) => x.exercise_id === logPayload.exercise_id)?.rest_seconds ?? undefined
      );
      toast('No signal — set saved on this phone, will sync');
    } else if (err.code === 'workout_idle_closed') {
      // The server closed this workout (idle 4h+ after its last set). Say so,
      // then re-render: the workout now has finished_at, so the view drops it
      // and shows the start screen for a fresh session.
      toast(humanError(err));
      renderWorkout();
    } else {
      toast(humanError(err));
    }
  } finally {
    if (checkBtn) checkBtn.disabled = false;
  }
}

// A queued set looks done-but-waiting: greyed like a logged row, ✓ replaced
// by a clock, and the controls that need a server id (delete, RIR, form
// flag) left off. The numbers stay editable — re-tapping ✓ replaces the
// queued entry rather than adding a second one (see outboxSlot).
function updatePendingBanner() {
  const banner = document.getElementById('pending-sets-banner');
  const workoutId = workoutState?.workout?.id;
  if (!banner || !workoutId) return;
  const n = queuedSetsFor(workoutId).length;
  banner.innerHTML = n
    ? `<div class="pending-banner">&#x21BB; ${n} change${n === 1 ? '' : 's'} waiting for signal — ${n === 1 ? "it'll" : "they'll"} sync on ${n === 1 ? 'its' : 'their'} own</div>`
    : '';
}

function markRowPending(row) {
  row.classList.add('pending');
  row.classList.remove('set-row--next');
  const check = row.querySelector('[data-confirm]');
  if (check) check.innerHTML = '&#x21BB;';
  let tag = row.querySelector('.set-row__pending-tag');
  if (!tag) {
    tag = document.createElement('span');
    tag.className = 'set-row__pending-tag';
    tag.textContent = 'waiting for signal';
    row.querySelector('.set-row__hints')?.appendChild(tag);
  }
}

// After a set is ticked, the untouched rows below copy its weight and reps
// (so a straight-sets day is one tap each). Only rows of the SAME kind copy:
// Pat (11/11) "warming up set is weird... i need to manual change the weight
// of the remaining set": a light warm-up was copied into every working set.
function cascadePrefillSiblings(confirmedRow, weight, unit, reps) {
  const exId = confirmedRow.dataset.ex;
  const fromWarmup = confirmedRow.dataset.warmup === '1';
  const card = confirmedRow.closest('.exercise-card');
  if (!card) return;
  const siblings = card.querySelectorAll(`.set-row[data-ex="${exId}"]`);
  for (const sib of siblings) {
    if (sib === confirmedRow) continue;
    if (sib.dataset.setId) continue;
    if (sib.dataset.pristine !== '1') continue;
    if ((sib.dataset.warmup === '1') !== fromWarmup) continue;   // warm-up -> warm-ups only, work -> work only
    const wIn = sib.querySelector('[data-field="weight"] .num-input__field');
    const rIn = sib.querySelector('[data-field="reps"] .num-input__field');
    const uBtn = sib.querySelector('[data-unit]');
    if (wIn) wIn.value = String(weight);
    if (rIn) rIn.value = String(reps);
    if (uBtn) { uBtn.textContent = unit; uBtn.classList.toggle('kg', unit === 'kg'); }
  }
}

function moveNextHighlight(exId) {
  const card = document.querySelector(`.exercise-card[data-ex="${exId}"]`);
  if (!card) return;
  card.querySelectorAll('.set-row--next').forEach((r) => r.classList.remove('set-row--next'));
  const next = [...card.querySelectorAll('.set-row')].find((r) => !r.dataset.setId);
  if (next) next.classList.add('set-row--next');
  checkExerciseComplete(exId);
}

function checkExerciseComplete(exId) {
  const card = document.querySelector(`.exercise-card[data-ex="${exId}"]`);
  if (!card) return;
  // Either flavour of "done with this one" counts: --skipped is one you never
  // started, --ended-early one you stopped part-way. Both hide their unlogged
  // rows, so both must keep their undo button on screen.
  const isSkipped = card.classList.contains('exercise-card--skipped')
    || card.classList.contains('exercise-card--ended-early');
  const visibleRows = [...card.querySelectorAll('.set-row')].filter((r) => !r.classList.contains('hidden'));
  const allDone = isSkipped || (visibleRows.length > 0 && visibleRows.every((r) => !!r.dataset.setId));
  card.classList.toggle('exercise-card--complete', allDone);
  const skipBtn = card.querySelector('[data-skip-ex]');
  if (skipBtn) {
    // Hide skip button when fully logged; show "Skipped" undo button when skipped
    if (isSkipped) skipBtn.style.display = '';
    else skipBtn.style.display = allDone ? 'none' : '';
  }
}

async function persistRirChange(row) {
  const setId = Number(row.dataset.setId);
  if (!setId) return;
  const raw = row.dataset.rir;
  const rir = raw === '' || raw == null ? null : Number(raw);
  try {
    const updated = await API.updateSet(setId, { rir });
    // Write the new value back into the in-memory mirror of the logged sets.
    // Without this the PATCH succeeded on the server while workoutState kept
    // the OLD rir, and renderExerciseCard resolves a logged row's pill from
    // `logged?.rir` — so the next full re-render (adding a set on another
    // exercise, toggling a warmup, finishing a rest) silently reverted the
    // value you had just tapped, usually back to blank. The row itself looked
    // right until then, which is why this reads as "sometimes".
    const logged = workoutState?.loggedSets?.find((s) => s.id === setId);
    if (logged) logged.rir = updated && 'rir' in updated ? updated.rir : rir;
  } catch (err) { toast(humanError(err)); }
}

// An undone or deleted set puts its row back to "not logged yet". Weight, unit
// and reps reappear only because their resolution chain happens to fall back
// to the prefill/recommendation (`logged?.weight ?? draft?.w ?? lastLogged
// ?? rec ?? prevSet ?? prefillWeight`). RIR, the note and the per-side reps
// have NO such fallback — their chain ends at `null`/`''` — so they vanished
// the moment the row stopped being logged, taking the RIR you had set with
// them. Seed the draft from the row we are about to un-log so the row keeps
// what was actually on it. clearDraftInput() on the next confirm cleans it up.
function seedDraftFromUnloggedSet(set) {
  if (!workoutState || !set) return;
  const key = `${set.exercise_id}-${set.set_number}`;
  const store = workoutState.draft.inputs;
  // ONLY the fields whose resolution chain ends at null/'' with no fallback.
  // Seeding w/u/r as well (which the first version of this did) pinned the
  // row to the weight you had just undone, silently replacing the behaviour
  // that was already correct: those three fall through to lastLogged -> the
  // progression recommendation -> the prefill. Undoing a set *because the
  // weight was wrong* would then hand you the wrong weight back. `??` skips
  // undefined, so leaving them out keeps that chain intact.
  store[key] = {
    ...(store[key] || {}),
    rir: set.rir ?? null,
    note: set.notes ?? '',
    repsR: set.reps_r ?? '',
    repsL: set.reps_l ?? ''
  };
  saveDraft(workoutState.workout.id, workoutState.draft);
}

// Guards undoLastSet/deleteLoggedSet against a fast double-tap sending two
// DELETE requests for the same set — the second would 404 (already gone)
// and surface a confusing error toast despite the delete having succeeded.
const setsBeingDeleted = new Set();

// ---------- Drop sets (Pat 06/12/2026) ----------
// Under every logged working set sits a small "drop block": the drops already
// logged off it ("↳ Drop 45 kg × 8"), then either a "↓ Drop set" button or,
// once tapped, a mini editor pre-filled ~20% lighter. A drop starts no rest
// timer and doesn't count toward the set target (public/drops.js has the rules).

// Which sets currently have the drop editor open under them (by set id).
const openDropEditors = new Set();

function dropRowsHTML(ex, parent) {
  const chain = dropChain(workoutState.loggedSets, parent.id);
  const tail = chain.length ? chain[chain.length - 1] : parent;   // a new drop continues the last one
  const wLabel = (w, u) => escapeHtml(fmtSetWeight(w, u, !!ex.is_bodyweight, !!ex.is_assisted));
  const done = chain.map((d, i) => `
    <div class="drop-row drop-row--done" data-drop-id="${d.id}">
      <span class="drop-row__label">&#x21B3; Drop${chain.length > 1 ? ` ${i + 1}` : ''}</span>
      <span class="drop-row__val">${wLabel(d.weight, d.weight_unit)} &times; ${Number(d.reps)}</span>
      <button class="drop-row__x" data-drop-del="${d.id}" aria-label="Delete this drop">&times;</button>
    </div>`).join('');
  let tailHTML;
  if (openDropEditors.has(tail.id)) {
    const w = dropPrefillWeight(tail.weight, tail.weight_unit, ex);
    tailHTML = `
    <div class="drop-row drop-row--edit" data-drop-parent="${tail.id}">
      <span class="drop-row__label">&#x21B3; Drop</span>
      <input class="input drop-row__in" data-drop-w type="number" inputmode="decimal" step="any" min="0" value="${w}" aria-label="Drop weight">
      <span class="drop-row__unit">${escapeHtml(tail.weight_unit)} &times;</span>
      <input class="input drop-row__in" data-drop-r type="number" inputmode="numeric" min="1" step="1" value="${Number(tail.reps)}" aria-label="Drop reps">
      <button class="drop-row__save" data-drop-save aria-label="Log this drop">&#x2713;</button>
      <button class="drop-row__x" data-drop-cancel aria-label="Cancel">&times;</button>
    </div>`;
  } else {
    tailHTML = `<button class="drop-add" data-drop-add="${tail.id}">&#x2193; ${chain.length ? 'Another drop' : 'Drop set'}</button>`;
  }
  return `<div class="drop-block" data-drop-parent-set="${parent.id}">${done}${tailHTML}</div>`;
}

// Rebuild just one drop block in place (no full re-render, so nothing else
// on the screen jumps). Returns the new block element.
function redrawDropBlock(el) {
  const block = el.closest('.drop-block');
  if (!block || !workoutState) return null;
  const parent = workoutState.loggedSets.find((s) => s.id === Number(block.dataset.dropParentSet));
  const ex = parent && workoutState.programDay.exercises.find((x) => x.exercise_id === parent.exercise_id);
  if (!parent || !ex) { block.remove(); return null; }
  const tmp = document.createElement('div');
  tmp.innerHTML = dropRowsHTML(ex, parent);
  const fresh = tmp.firstElementChild;
  block.replaceWith(fresh);
  return fresh;
}

async function saveDrop(editor) {
  if (!editor || !workoutState || editor.dataset.saving) return;
  const parentId = Number(editor.dataset.dropParent);
  const parent = workoutState.loggedSets.find((s) => s.id === parentId);
  if (!parent) return;
  const weight = Number(editor.querySelector('[data-drop-w]')?.value);
  const reps = Number(editor.querySelector('[data-drop-r]')?.value);
  if (!Number.isFinite(weight) || weight < 0 || !Number.isInteger(reps) || reps <= 0) {
    toast('Enter a weight and reps for the drop');
    return;
  }
  editor.dataset.saving = '1';   // stops a double-tap logging it twice
  try {
    const res = await API.logSet({
      workout_id: workoutState.workout.id,
      exercise_id: parent.exercise_id,
      set_number: parent.set_number,      // sits with its set; drop_of is what marks it
      weight,
      weight_unit: parent.weight_unit,
      reps,
      is_warmup: 0,
      drop_of: parentId
    });
    if (!workoutState) return;
    workoutState.loggedSets.push(res);
    openDropEditors.delete(parentId);
    haptic(20);
    toast('Drop logged');
    redrawDropBlock(editor);   // deliberately NO rest timer: a drop is continuous
  } catch (err) {
    delete editor.dataset.saving;
    toast(humanError(err));
  }
}

async function deleteDrop(id, el) {
  if (!workoutState || !id || setsBeingDeleted.has(id)) return;
  setsBeingDeleted.add(id);
  try {
    await API.deleteSet(id);   // the server also deletes any drop hanging off this one
    if (!workoutState) return;
    workoutState.loggedSets = withoutSetAndDrops(workoutState.loggedSets, id);
    haptic(20);
    toast('Drop deleted');
    redrawDropBlock(el);
  } catch (err) { toast(humanError(err)); }
  finally { setsBeingDeleted.delete(id); }
}

async function undoLastSet(exId) {
  if (workoutEnding || !workoutState) return;
  const exSets = workoutState.loggedSets.filter((s) => s.exercise_id === exId);
  if (!exSets.length) return;
  const lastSet = exSets.reduce((a, b) => a.set_number > b.set_number ? a : b);
  if (setsBeingDeleted.has(lastSet.id)) return;
  setsBeingDeleted.add(lastSet.id);
  try {
    await API.deleteSet(lastSet.id);
    if (!workoutState) return;
    seedDraftFromUnloggedSet(lastSet);
    workoutState.loggedSets = withoutSetAndDrops(workoutState.loggedSets, lastSet.id);
    haptic(20);
    toast('Set undone');
    renderWorkoutView();
  } catch (err) { toast(humanError(err)); }
  finally { setsBeingDeleted.delete(lastSet.id); }
}

async function deleteLoggedSet(row) {
  if (!workoutState) return;
  const id = Number(row.dataset.setId);
  if (!id || setsBeingDeleted.has(id)) return;
  setsBeingDeleted.add(id);
  const deleted = workoutState.loggedSets.find((s) => s.id === id);
  try {
    await API.deleteSet(id);
    if (!workoutState) return;
    // Same reason as undo: this row stays on screen as an un-logged row, and
    // its RIR/note/per-side would blank out on the next full re-render even
    // though weight and reps come back.
    seedDraftFromUnloggedSet(deleted);
    workoutState.loggedSets = withoutSetAndDrops(workoutState.loggedSets, id);
    if (workoutState.draft.pendingEdits) delete workoutState.draft.pendingEdits[id];
    saveDraft(workoutState.workout.id, workoutState.draft);
    row.parentElement?.querySelector(`.drop-block[data-drop-parent-set="${id}"]`)?.remove();
    row.classList.remove('done', 'swiped');
    row.removeAttribute('data-set-id');
    delete row.dataset.justConfirmed;
    const overlay = row.querySelector('[data-delete]');
    if (overlay) overlay.remove();
    haptic(20);
    toast('Set deleted');
    renderSessionCoverage();
    // Deleting re-ranks the exercise's PRs server-side, so a surviving row
    // may have just inherited the trophy.
    refreshLoggedBadges(Number(row.dataset.ex));
  } catch (err) { toast(humanError(err)); }
  finally { setsBeingDeleted.delete(id); }
}

function toggleRestTimer() {
  if (isRestActive()) cancelRestCountdown();
  else startRestCountdown();
}

function skipRemainingForExercise(exerciseId) {
  const card = document.querySelector(`.exercise-card[data-ex="${exerciseId}"]`);
  if (!card) return;
  const rows = [...card.querySelectorAll('.set-row')];
  const unlogged = rows.filter((r) => !r.dataset.setId);
  if (!unlogged.length) return;

  // Persist skip state so it survives re-renders
  if (!workoutState.draft.skipped) workoutState.draft.skipped = {};
  workoutState.draft.skipped[exerciseId] = true;
  saveDraft(workoutState.workout.id, workoutState.draft);

  unlogged.forEach((r) => r.classList.add('hidden'));
  // Mirrors exerciseCardHTML's rule (see the comment there): an exercise you
  // logged sets on reads as finished, one you never started stays dimmed.
  // This patches the DOM in place rather than re-rendering, so it has to make
  // the same call — otherwise the card looks abandoned until something else
  // forces a full render, then quietly brightens.
  const loggedHere = rows.length - unlogged.length > 0;
  card.classList.add('exercise-card--complete', loggedHere ? 'exercise-card--ended-early' : 'exercise-card--skipped');
  const skipBtn = card.querySelector('[data-skip-ex]');
  if (skipBtn) {
    skipBtn.style.display = '';
    skipBtn.classList.toggle('exercise-card__skip--quiet', loggedHere);
    if (loggedHere) skipBtn.title = 'Bring the remaining sets back';
    skipBtn.innerHTML = loggedHere ? '&#x21A9; Undo' : 'Skipped — tap to undo';
  }

  toast(`Skipped ${unlogged.length} remaining set${unlogged.length > 1 ? 's' : ''}`);
}

// Remove an exercise from the active workout entirely. If it has logged sets,
// those are deleted server-side (with confirmation); otherwise it's just
// dropped from the in-progress list.
async function removeExerciseFromWorkout(exerciseId) {
  const ex = workoutState.programDay.exercises.find((x) => x.exercise_id === exerciseId);
  if (!ex) return;
  const loggedCount = workoutState.loggedSets.filter((s) => s.exercise_id === exerciseId).length;
  const ok = await confirmSheet({
    title: 'Remove exercise',
    message: loggedCount
      ? `Remove "${ex.name}" and delete its ${loggedCount} logged set${loggedCount > 1 ? 's' : ''}? This can't be undone.`
      : `Remove "${ex.name}" from this workout?`,
    confirmText: 'Remove',
    danger: true
  });
  if (!ok) return;
  if (loggedCount) {
    try { await API.removeWorkoutExercise(workoutState.workout.id, exerciseId); }
    catch (err) { return toast(humanError(err)); }
    workoutState.loggedSets = workoutState.loggedSets.filter((s) => s.exercise_id !== exerciseId);
  }
  workoutState.programDay.exercises = workoutState.programDay.exercises.filter((x) => x.exercise_id !== exerciseId);
  // Scrub any per-exercise draft state so it doesn't resurrect on reload.
  if (workoutState.draft.setCounts) delete workoutState.draft.setCounts[exerciseId];
  if (workoutState.draft.skipped) delete workoutState.draft.skipped[exerciseId];
  for (const k of Object.keys(workoutState.draft.inputs || {})) {
    if (k.startsWith(`${exerciseId}-`)) delete workoutState.draft.inputs[k];
  }
  persistExerciseList();
  haptic(20);
  toast(`Removed ${ex.name}`);
  renderWorkoutView();
}

const EQUIPMENT_OPTIONS = [
  { value: 'barbell',    label: equipmentLabel('barbell'), step: 'kg +5 / lbs +10' },
  { value: 'dumbbell',   label: 'Dumbbell',   step: 'kg +2 / lbs +5' },
  { value: 'cable',      label: 'Cable',      step: 'kg +2.5 / lbs +5' },
  { value: 'machine',    label: 'Machine',    step: 'kg +2.5 / lbs +5' },
  { value: 'bodyweight', label: 'Bodyweight', step: 'kg +1' },
];

// Equipment + bar weight + rep-range goal, all in one sheet — the three
// things that were previously scattered (equipment/bar weight only here,
// rep range only reachable via Programs/Settings) and that a mid-workout
// glance at the card is exactly when you'd notice one of them is off.
async function openEquipmentPicker(exerciseId) {
  const ex = workoutState?.programDay?.exercises?.find((e) => e.exercise_id === exerciseId);
  if (!ex) return;
  const sheet = ensureSheet('equipment-picker-sheet');

  const render = () => {
    const current = ex.equipment || 'barbell';
    sheet.innerHTML = `
      <div class="sheet__inner">
        <div class="sheet__head">
          <button class="btn--icon" data-close-sheet>←</button>
          <div class="sheet__title">Exercise settings — ${escapeHtml(ex.name)}</div>
          <span style="width:40px"></span>
        </div>
        <div class="sheet__body">
          <label class="form-label">Equipment</label>
          <div class="card__subtitle" style="margin-bottom:12px">Affects the +/− step size and weight recommendation.</div>
          ${EQUIPMENT_OPTIONS.map((opt) => `
            <button class="equip-option ${opt.value === current ? 'equip-option--active' : ''}" data-equip-pick="${opt.value}">
              <div class="equip-option__label">${opt.label}</div>
              <div class="equip-option__step">${opt.step}</div>
            </button>`).join('')}
          ${current === 'barbell' || current === 'machine' ? `
            <label class="settings-row" style="margin-top:18px">
              <span>${current === 'barbell' ? 'Has a bar?' : 'Has a base weight?'}</span>
              <button class="toggle ${ex.bar_weight_kg != null ? 'toggle--on' : ''}" id="equip-hasbar" aria-pressed="${ex.bar_weight_kg != null}">
                <span class="toggle__dot"></span>
              </button>
            </label>
            <input class="input" type="number" step="0.5" min="0" id="equip-barweight" style="margin-top:10px${ex.bar_weight_kg != null ? '' : ';display:none'}" value="${ex.bar_weight_kg != null ? ex.bar_weight_kg : ''}" placeholder="${current === 'barbell' ? 'e.g. 20 for an Olympic bar' : 'e.g. 20 for the sled/carriage'}"/>
            <div class="card__subtitle" style="margin-top:6px">${current === 'barbell'
              ? 'Shows a plate breakdown (bar + per-side) next to the weight field while logging — doesn\'t change how weight is stored. Remembered for this exercise going forward.'
              : 'Shows a breakdown (loaded weight + base) next to the weight field while logging, for machines whose own weight isn\'t on the number pad — doesn\'t change how weight is stored. Remembered for this exercise going forward.'}</div>
          ` : ''}
          <label class="form-label" style="margin-top:20px">Target rep range (optional)</label>
          <div class="rep-range-inputs">
            <input class="input" type="number" min="1" max="100" step="1" id="equip-repmin" value="${ex.rep_min ?? ''}" placeholder="min"/>
            <span class="rep-range-inputs__dash">–</span>
            <input class="input" type="number" min="1" max="100" step="1" id="equip-repmax" value="${ex.rep_max ?? ''}" placeholder="max"/>
          </div>
          <div class="card__subtitle" style="margin-top:6px">Sets the progression banner's target directly — otherwise it falls back to whichever is higher: 8, or today's slot target.</div>
          <button class="btn btn--block" id="equip-save" style="margin-top:14px">Save</button>
        </div>
      </div>`;

    sheet.querySelector('[data-close-sheet]').onclick = () => hideSheet(sheet);
    sheet.querySelectorAll('[data-equip-pick]').forEach((btn) => {
      btn.onclick = async () => {
        const newEquip = btn.dataset.equipPick;
        if (newEquip === current) return;
        const applyEquipment = async (adminCode) => {
          const payload = { equipment: newEquip };
          if (adminCode) payload.admin_code = adminCode;
          await API.updateExercise(exerciseId, payload);
          ex.equipment = newEquip;
          haptic(20);
          toast(`Equipment updated to ${equipmentLabel(newEquip)}`);
          // Re-render in place (not close) — barbell needs a second field
          // (bar weight) right here, and non-barbell needs that field gone.
          render();
          return true;
        };
        try {
          await applyEquipment();
        } catch (err) {
          // Equipment is a classification field — reclassifying a shared/seed
          // exercise (not one you created) affects every profile's history,
          // so the server asks for the admin code. Same reactive prompt-and-
          // retry as the full edit form, so this picker isn't a dead end for
          // any exercise from the shared catalog.
          if (err.message === 'admin code required to reclassify a shared exercise') {
            try {
              const result = await retryWithAdminCode(applyEquipment, {
                title: 'Admin code',
                label: 'This exercise is shared — enter the admin code to change its equipment',
                confirmText: 'Confirm'
              });
              if (result === undefined) return; // cancelled
            } catch (err2) { toast(humanError(err2)); }
            return;
          }
          toast(humanError(err));
        }
      };
    });
    const hasBarBtn = sheet.querySelector('#equip-hasbar');
    const barWeightInput = sheet.querySelector('#equip-barweight');
    hasBarBtn?.addEventListener('click', () => {
      const nowOn = !hasBarBtn.classList.contains('toggle--on');
      hasBarBtn.classList.toggle('toggle--on', nowOn);
      hasBarBtn.setAttribute('aria-pressed', String(nowOn));
      barWeightInput.style.display = nowOn ? '' : 'none';
      if (nowOn) barWeightInput.focus();
      else barWeightInput.value = '';
    });
    sheet.querySelector('#equip-save').onclick = async () => {
      const barRaw = sheet.querySelector('#equip-barweight')?.value.trim() ?? '';
      if (barRaw && (!Number.isFinite(Number(barRaw)) || Number(barRaw) <= 0)) {
        return toast('Bar weight must be a positive number');
      }
      const bar_weight_kg = barRaw ? Number(barRaw) : null;
      const repRange = readRepRangeInputs(sheet, '#equip-repmin', '#equip-repmax');
      if (!repRange.ok) return toast(repRange.error);
      const payload = { rep_min: repRange.rep_min, rep_max: repRange.rep_max };
      if (current === 'barbell' || current === 'machine') payload.bar_weight_kg = bar_weight_kg;
      try {
        await API.updateExercise(exerciseId, payload);
        // ironlog:exercise-updated (dispatched by API.updateExercise) already
        // patches workoutState and re-renders the card — just close here.
        haptic(20);
        hideSheet(sheet);
        toast('Saved');
      } catch (err) { toast(humanError(err)); }
    };
  };

  render();
  showSheet(sheet);
}

// "How to" sheet: instructions live server-side (deliberately not in the list
// payloads — they're ~1KB each), so fetch the single exercise on demand.
async function openHowToSheet(exerciseId) {
  const ex = workoutState?.programDay.exercises.find((x) => x.exercise_id === exerciseId);
  let full = null;
  try { full = await API.exercise(exerciseId); } catch { /* offline */ }
  if (!full?.instructions) {
    toast('No how-to for this exercise yet');
    return;
  }
  const sheet = ensureSheet('howto-sheet');
  sheet.innerHTML = `
    <div class="sheet__inner">
      <div class="sheet__head">
        <button class="btn--icon" data-close-howto>←</button>
        <div class="sheet__title">${escapeHtml(ex?.name || full.name)}</div>
        <span style="width:40px"></span>
      </div>
      <div class="sheet__body">
        <div class="card__subtitle" style="margin-bottom:10px">${escapeHtml(full.muscle_group)}${full.sub_muscle ? ` · ${escapeHtml(full.sub_muscle)}` : ''} · ${escapeHtml(equipmentLabel(full.equipment))}</div>
        <div class="howto-text">${escapeHtml(full.instructions)}</div>
      </div>
    </div>`;
  sheet.querySelector('[data-close-howto]').onclick = () => hideSheet(sheet);
  showSheet(sheet);
}

// Persists across re-opens (swap/add both use it) within a session — same
// tier as other lightweight UI-only prefs.
let workoutPickerSort = 'frequent';
let workoutPickerSubGroup = false;

// Fields copied from the exercise catalog whenever an exercise is placed (or
// replaced) in workoutState.programDay.exercises — every consumer reads
// these off THIS object, not a live re-fetch (muscleTagHTML's group/sub-muscle
// chip, the per-arm ×2 doubling via weight_mode, the rep-range progression
// hint). Missing one here goes stale silently: wrong muscle tag, wrong
// volume math, or a stuck rep target, all invisible until the user notices.
// Shared by both the swap and add pickers' create-new AND pick-existing paths
// so the four call sites can't drift out of sync with each other again.
function exerciseCatalogFields(ex) {
  return {
    name: ex.name,
    muscle_group: ex.muscle_group,
    sub_muscle: ex.sub_muscle ?? null,
    is_bodyweight: !!ex.is_bodyweight,
    is_assisted: !!ex.is_assisted,
    equipment: ex.equipment || 'barbell',
    // Default to 'combined' (not per-arm) on missing data — under-counting
    // volume is a safer failure than silently doubling it.
    weight_mode: ex.weight_mode || 'combined',
    rep_min: ex.rep_min ?? null,
    rep_max: ex.rep_max ?? null,
    bar_weight_kg: ex.bar_weight_kg ?? null,
    notes: ex.notes || null
  };
}

// Catches exercise edits made from somewhere OTHER than this workout screen
// (Programs, Settings) — those routes have no reason to know a workout is
// even open, so without this an already-rendered card just keeps showing
// whatever it fetched before the edit (equipment, bar weight, and — the
// reported case — rep range, so the progression banner kept aiming for the
// day-slot's target_reps instead of the newly-set range) until something
// else forces a full re-render.
document.addEventListener('ironlog:exercise-updated', (e) => {
  const updated = e.detail;
  const exercises = workoutState?.programDay?.exercises;
  if (!updated?.id || !exercises) return;
  const target = exercises.find((x) => x.exercise_id === updated.id);
  if (!target) return;
  // Mutate the existing object in place rather than replacing the array
  // slot — a sheet/picker open on this exercise (e.g. the equipment/rep-goal
  // one) is holding its own reference to this same object, captured before
  // this event fires. Replacing the slot would leave that reference pointing
  // at a stale, now-detached copy instead of picking up the update.
  Object.assign(target, exerciseCatalogFields(updated));
  renderWorkoutView();
});

async function openSwapPicker(currentExerciseId) {
  const picker = ensureSheet('workout-swap-picker-sheet');
  picker.innerHTML = `<div class="sheet__inner"><div class="sheet__body"><div class="skeleton" style="height:120px"></div></div></div>`;
  showSheet(picker);

  let exercises;
  try { exercises = await API.exerciseStats(); }
  catch (err) {
    picker.innerHTML = `<div class="sheet__inner"><div class="sheet__body"><div class="empty">${escapeHtml(humanError(err))}</div><button class="btn btn--block" data-close-sheet>Close</button></div></div>`;
    return;
  }

  const currentIdx = workoutState.programDay.exercises.findIndex((e) => e.exercise_id === currentExerciseId);
  const currentEx = workoutState.programDay.exercises[currentIdx];
  const inWorkoutElsewhere = new Set(
    workoutState.programDay.exercises.filter((e, i) => i !== currentIdx).map((e) => e.exercise_id)
  );

  const pickRowHTML = (ex, g, showSubTag) => `
    <button class="picker-row ${ex.id === currentExerciseId || inWorkoutElsewhere.has(ex.id) ? 'picker-row--added' : ''}" data-swap-pick="${ex.id}" data-name="${escapeHtml(ex.name).toLowerCase()}">
      <span>${escapeHtml(ex.name)}${showSubTag && ex.sub_muscle ? ` <span class="picker-row__sub mg-title mg-${g}${subMuscleShadeClass(g, ex.sub_muscle)}">${escapeHtml(ex.sub_muscle)}</span>` : ''}</span>
      <span class="picker-row__state">${ex.id === currentExerciseId ? 'current' : inWorkoutElsewhere.has(ex.id) ? 'in workout' : 'pick'}</span>
    </button>`;

  function buildList() {
    // Preserve whichever tab (a muscle group, or "All") was open before this
    // rebuild — sort/split-by-sub-muscle toggles used to always regenerate
    // the chip bar with "All" active, silently resetting it.
    const prevChip = picker.querySelector('.picker-chip--active')?.dataset.chip ?? '';
    const groups = {};
    for (const ex of exercises) {
      if (!groups[ex.muscle_group]) groups[ex.muscle_group] = [];
      groups[ex.muscle_group].push(ex);
    }
    for (const g of Object.keys(groups)) groups[g] = sortExercisesBy(groups[g], workoutPickerSort);
    const keys = [...new Set([...PICKER_GROUP_ORDER, ...Object.keys(groups)])].filter((k) => groups[k]);
    const activeChip = prevChip === '' || keys.includes(prevChip) ? prevChip : '';
    picker.querySelector('#swap-sort').innerHTML = exerciseSortHTML(workoutPickerSort) + subGroupToggleHTML(workoutPickerSubGroup);
    picker.querySelector('#swap-list').innerHTML = pickerChipsHTML(keys, activeChip) + keys.map((g) => `
      <div class="picker-group" data-group="${g}">
        <div class="picker-group__title mg-title mg-${g}">${escapeHtml(g)}</div>
        ${workoutPickerSubGroup
          ? groupBySubMuscle(g, groups[g]).map(({ sub, exercises: exs }) => `
              <div class="picker-subgroup__title mg-title mg-${g}${subMuscleShadeClass(g, sub)}">${escapeHtml(sub || 'General')}</div>
              ${exs.map((ex) => pickRowHTML(ex, g, false)).join('')}
            `).join('')
          : groups[g].map((ex) => pickRowHTML(ex, g, true)).join('')}
      </div>`).join('');
    setupPickerFilter(picker)();
  }

  picker.innerHTML = `
    <div class="sheet__inner">
      <div class="sheet__head">
        <button class="btn--icon" data-close-sheet>←</button>
        <div class="sheet__title">Swap ${escapeHtml(currentEx?.name || 'exercise')}</div>
        <button class="btn--icon" id="swap-create-new" title="Create new exercise" style="font-size:20px;font-weight:700">+</button>
      </div>
      <div class="sheet__body">
        <div class="card__subtitle" style="margin-bottom:10px">Pick a replacement. This only affects today's workout.</div>
        <input class="input" id="swap-search" data-picker-search placeholder="Search exercises…" style="margin-bottom:12px"/>
        <div id="swap-sort"></div>
        <div id="swap-list"></div>
      </div>
    </div>`;
  buildList();

  document.getElementById('swap-create-new').onclick = () => openWorkoutNewExerciseForm(picker, {
    onBack: () => openSwapPicker(currentExerciseId),
    onCreated: (ex) => {
      // Swap the current exercise with the newly created one
      workoutState.programDay.exercises[currentIdx] = {
        ...currentEx,
        exercise_id: ex.id,
        ...exerciseCatalogFields(ex)
      };
      hideSheet(picker);
      toast(`Swapped to ${ex.name}`);
      renderWorkoutView();
    }
  });

  picker.onclick = async (e) => {
    if (e.target.closest('[data-close-sheet]')) return hideSheet(picker);
    const sortBtn = e.target.closest('[data-sort]');
    if (sortBtn) { workoutPickerSort = sortBtn.dataset.sort; buildList(); return; }
    const subgroupBtn = e.target.closest('[data-subgroup-toggle]');
    if (subgroupBtn) { workoutPickerSubGroup = !workoutPickerSubGroup; buildList(); return; }
    const pickBtn = e.target.closest('[data-swap-pick]');
    if (!pickBtn) return;
    const newExId = Number(pickBtn.dataset.swapPick);
    if (newExId === currentExerciseId) { toast('Same exercise — nothing to swap'); return; }
    if (workoutState.programDay.exercises.some((e, i) => i !== currentIdx && e.exercise_id === newExId)) {
      toast('That exercise is already in this workout');
      return;
    }
    const newEx = exercises.find((x) => x.id === newExId);
    if (!newEx) return;

    const logged = workoutState.loggedSets.filter((s) => s.exercise_id === currentExerciseId);
    if (logged.length) {
      const msg = `Delete ${logged.length} logged set${logged.length > 1 ? 's' : ''} for ${currentEx.name} and swap?`;
      const ok = await confirmSheet({ title: 'Swap exercise', message: msg, confirmText: 'Delete & swap', danger: true });
      if (!ok) return;
      try {
        await Promise.all(logged.map((s) => API.deleteSet(s.id)));
        workoutState.loggedSets = workoutState.loggedSets.filter((s) => s.exercise_id !== currentExerciseId);
      } catch (err) { toast(humanError(err)); return; }
    }

    workoutState.programDay.exercises[currentIdx] = {
      ...currentEx,
      exercise_id: newExId,
      ...exerciseCatalogFields(newEx)
    };
    if (workoutState.draft.exerciseOrder?.length) {
      workoutState.draft.exerciseOrder = workoutState.draft.exerciseOrder.map(
        (id) => id === currentExerciseId ? newExId : id
      );
    }
    persistExerciseList();
    hideSheet(picker);
    haptic(20);

    // Offer to persist the swap into the program template — but only when
    // there's a real template slot (currentEx.id) and a real program day
    // (not a quick workout) to write it back to. The swap itself stays
    // local/ephemeral unless the user opts in, so the common "just today"
    // case stays frictionless. Captured now (not re-read from workoutState
    // inside the toast's callback) because the toast can outlive this
    // workout — finishing it nulls out workoutState before the 5s toast expires.
    const { id: dayId, program_id: programId } = workoutState.programDay;
    const canPersist = currentEx.id && dayId && programId;
    if (canPersist) {
      actionToast(`Swapped to ${newEx.name}`, 'Keep for next time', async () => {
        try {
          await API.updateDayExercise(programId, dayId, currentEx.id, { exercise_id: newExId });
          toast(`${newEx.name} saved to this program day`);
        } catch (err) { toast(humanError(err)); }
      });
    } else {
      toast(`Swapped to ${newEx.name}`);
    }
    // Pull the swapped-in exercise's previous numbers so its card shows real
    // history instead of "First time" — workoutState.lastByExercise was only
    // ever fetched for the program day's ORIGINAL exercise list, so a
    // swapped-in exercise has no entry until this backfills it (previously
    // only a full page reload re-fetched it, which is what "First time" was
    // really reporting: no data fetched yet, not no history).
    try {
      const m = await API.lastByExercise([newExId]);
      workoutState.lastByExercise = { ...(workoutState.lastByExercise || {}), ...m };
    } catch { /* optional — render without prefill */ }
    if (!workoutState) return; // workout was finished/cancelled while this was in flight
    renderWorkoutView();
  };
}

async function openWorkoutAddExercisePicker() {
  const picker = ensureSheet('workout-add-picker-sheet');
  picker.innerHTML = `<div class="sheet__inner"><div class="sheet__body"><div class="skeleton" style="height:120px"></div></div></div>`;
  showSheet(picker);

  let exercises;
  try { exercises = await API.exerciseStats(); }
  catch (err) {
    picker.innerHTML = `<div class="sheet__inner"><div class="sheet__body"><div class="empty">${escapeHtml(humanError(err))}</div><button class="btn btn--block" data-close-sheet>Close</button></div></div>`;
    return;
  }

  const inWorkout = new Set(workoutState.programDay.exercises.map((e) => e.exercise_id));

  const addRowHTML = (ex, g, showSubTag) => `
    <button class="picker-row ${inWorkout.has(ex.id) ? 'picker-row--added' : ''}" data-wkadd="${ex.id}" data-name="${escapeHtml(ex.name).toLowerCase()}">
      <span>${escapeHtml(ex.name)}${showSubTag && ex.sub_muscle ? ` <span class="picker-row__sub mg-title mg-${g}${subMuscleShadeClass(g, ex.sub_muscle)}">${escapeHtml(ex.sub_muscle)}</span>` : ''}</span>
      <span class="picker-row__state">${inWorkout.has(ex.id) ? 'added' : 'add'}</span>
    </button>`;

  function buildList() {
    // Preserve whichever tab (a muscle group, or "All") was open before this
    // rebuild — see the identical fix/comment in openSwapPicker's buildList.
    const prevChip = picker.querySelector('.picker-chip--active')?.dataset.chip ?? '';
    const groups = {};
    for (const ex of exercises) {
      if (!groups[ex.muscle_group]) groups[ex.muscle_group] = [];
      groups[ex.muscle_group].push(ex);
    }
    for (const g of Object.keys(groups)) groups[g] = sortExercisesBy(groups[g], workoutPickerSort);
    const keys = [...new Set([...PICKER_GROUP_ORDER, ...Object.keys(groups)])].filter((k) => groups[k]);
    const activeChip = prevChip === '' || keys.includes(prevChip) ? prevChip : '';
    picker.querySelector('#wkadd-sort').innerHTML = exerciseSortHTML(workoutPickerSort) + subGroupToggleHTML(workoutPickerSubGroup);
    picker.querySelector('#wkadd-list').innerHTML = pickerChipsHTML(keys, activeChip) + keys.map((g) => `
      <div class="picker-group" data-group="${g}">
        <div class="picker-group__title mg-title mg-${g}">${escapeHtml(g)}</div>
        ${workoutPickerSubGroup
          ? groupBySubMuscle(g, groups[g]).map(({ sub, exercises: exs }) => `
              <div class="picker-subgroup__title mg-title mg-${g}${subMuscleShadeClass(g, sub)}">${escapeHtml(sub || 'General')}</div>
              ${exs.map((ex) => addRowHTML(ex, g, false)).join('')}
            `).join('')
          : groups[g].map((ex) => addRowHTML(ex, g, true)).join('')}
      </div>`).join('');
    setupPickerFilter(picker)();
  }

  picker.innerHTML = `
    <div class="sheet__inner">
      <div class="sheet__head">
        <button class="btn--icon" data-close-sheet>←</button>
        <div class="sheet__title">Add exercise</div>
        <button class="btn--icon" id="wkadd-create" title="Create new exercise" style="font-size:20px;font-weight:700">+</button>
      </div>
      <div class="sheet__body">
        <input class="input" id="wkadd-search" data-picker-search placeholder="Search exercises…" style="margin-bottom:12px"/>
        <div id="wkadd-sort"></div>
        <div id="wkadd-list"></div>
      </div>
    </div>`;
  buildList();

  document.getElementById('wkadd-create').onclick = () => openWorkoutNewExerciseForm(picker, {
    onBack: () => openWorkoutAddExercisePicker(),
    onCreated: (ex) => {
      workoutState.programDay.exercises.push({
        id: null,
        exercise_id: ex.id,
        ...exerciseCatalogFields(ex),
        target_sets: 2,
        target_reps: 8,
        order_index: workoutState.programDay.exercises.length
      });
      persistExerciseList();
      hideSheet(picker);
      renderWorkoutView();
      offerReorderAfterAdd(ex.name);
    }
  });

  picker.onclick = async (e) => {
    if (e.target.closest('[data-close-sheet]')) return hideSheet(picker);
    const sortBtn = e.target.closest('[data-sort]');
    if (sortBtn) { workoutPickerSort = sortBtn.dataset.sort; buildList(); return; }
    const subgroupBtn = e.target.closest('[data-subgroup-toggle]');
    if (subgroupBtn) { workoutPickerSubGroup = !workoutPickerSubGroup; buildList(); return; }
    const pickBtn = e.target.closest('[data-wkadd]');
    if (!pickBtn) return;
    const exId = Number(pickBtn.dataset.wkadd);
    const newEx = exercises.find((x) => x.id === exId);
    if (!newEx) return;
    if (inWorkout.has(exId)) { toast('Already in this workout'); return; }
    workoutState.programDay.exercises.push({
      id: null,
      exercise_id: exId,
      ...exerciseCatalogFields(newEx),
      target_sets: 2,
      target_reps: 8,
      order_index: workoutState.programDay.exercises.length
    });
    persistExerciseList();
    hideSheet(picker);
    haptic(20);
    // Pull this exercise's previous numbers so prefill + hints show right away.
    try {
      const m = await API.lastByExercise([exId]);
      workoutState.lastByExercise = { ...(workoutState.lastByExercise || {}), ...m };
    } catch { /* optional — render without prefill */ }
    if (!workoutState) return; // workout was finished/cancelled while this was in flight
    renderWorkoutView();
    offerReorderAfterAdd(newEx.name);
  };
}

function startStickyTimer() {
  if (stickyTimerHandle) clearInterval(stickyTimerHandle);
  // A backdated session's started_at is days old ON PURPOSE, so counting up
  // from it is wall-clock time since that day, not time spent training — it
  // opened at "48:00:04" and climbed. There is no live duration to show for a
  // session that already happened, so name the day instead and don't tick.
  if (workoutState?.workout?.is_backdated) {
    const el = $('#sticky-elapsed');
    if (el) el.textContent = formatDateShort(workoutState.startedAt);
    return;
  }
  const tick = () => {
    const el = $('#sticky-elapsed');
    if (!el) return;
    el.textContent = fmtDuration(workoutState.startedAt);
  };
  tick();
  stickyTimerHandle = setInterval(tick, 1000);
}

async function cancelWorkout() {
  if (workoutEnding) return;
  const ok = await confirmSheet({ title: 'Discard workout', message: 'Discard this workout? Every set you logged in it will be deleted.', confirmText: 'Discard workout', cancelText: 'Keep going', danger: true });
  if (!ok) return;
  workoutEnding = true;
  const id = workoutState?.workout?.id;
  if (id) {
    clearDraft(id);
    dropQueuedSetsFor(id);
    try { await API.deleteWorkout(id); } catch { /* sets cascade-delete with workout */ }
  }
  localStorage.removeItem(LS.activeWorkoutId);
  localStorage.removeItem(LS.activeProgramDayId);
  localStorage.removeItem(LS.activeWorkoutStart);
  if (stickyTimerHandle) clearInterval(stickyTimerHandle);
  releaseWakeLock();
  cancelRestCountdown();
  document.dispatchEvent(new CustomEvent('ironlog:switch-tab', { detail: 'programs' }));
}

async function finishWorkout() {
  if (workoutEnding) return;
  const id = workoutState?.workout?.id;
  if (!id) return;
  // Sets logged on no signal have to land BEFORE the workout closes, or the
  // summary, the PRs and everything History shows are computed from a
  // session that's missing them.
  if (queuedSetsFor(id).length) {
    if (await flushSetOutbox({ silent: true })) return renderWorkout();
    const waiting = queuedSetsFor(id).length;
    if (waiting) {
      const ok = await confirmSheet({
        title: 'Still offline',
        message: waiting === 1
          ? "A set logged on this phone hasn't reached the server yet. Finish now and it'll be missing from this session — or keep it open and it'll sync the moment you have signal."
          : `${waiting} sets logged on this phone haven't reached the server yet. Finish now and they'll be missing from this session — or keep it open and they'll sync the moment you have signal.`,
        confirmText: 'Finish anyway',
        cancelText: 'Keep it open',
        danger: true
      });
      if (!ok) return;
      dropQueuedSetsFor(id);
    }
  }
  if ((workoutState.loggedSets || []).length === 0) {
    // Nothing logged — discard instead of saving an empty workout that would
    // just clutter History.
    workoutEnding = true;
    const ok = await confirmSheet({ title: 'Nothing logged', message: 'No sets were logged. Discard this workout?', confirmText: 'Discard', danger: true });
    if (!ok) { workoutEnding = false; return; }
    clearDraft(id);
    dropQueuedSetsFor(id);
    try { await API.deleteWorkout(id); } catch { /* sets cascade with the workout */ }
    localStorage.removeItem(LS.activeWorkoutId);
    localStorage.removeItem(LS.activeProgramDayId);
    localStorage.removeItem(LS.activeWorkoutStart);
    if (stickyTimerHandle) clearInterval(stickyTimerHandle);
    releaseWakeLock();
    cancelRestCountdown();
    toast('Workout discarded');
    document.dispatchEvent(new CustomEvent('ironlog:switch-tab', { detail: 'programs' }));
    return;
  }
  workoutEnding = true;
  try {
    const finishedWorkout = await API.finishWorkout(id);
    if (stickyTimerHandle) clearInterval(stickyTimerHandle);
    releaseWakeLock();
    cancelRestCountdown();

    const sets = await API.workoutSets(id);
    const totalVolume = sets.reduce((acc, s) => {
      if (s.is_warmup) return acc;
      // Bodyweight/assisted go through loadKg (the same helper e1RM uses) so an
      // assisted lift subtracts the assistance instead of adding it — the old
      // inline calc treated assisted as is_bodyweight and ADDED the assistance,
      // inflating the finish-summary volume and disagreeing with History. Only
      // weighted sets take the per-arm multiplier (bodyweight isn't per-arm).
      const kg = s.is_bodyweight
        ? loadKg(s, s)
        : toKg(s.weight, s.weight_unit) * (s.load_multiplier ?? (s.weight_mode === 'per_arm' ? 2 : 1));
      return acc + kg * s.reps;
    }, 0);

    const prs = await API.prs();
    const newPRs = prs.flatMap((g) =>
      g.records
        .filter((r) => {
          const achieved = new Date(r.achieved_at.replace(' ', 'T') + 'Z').getTime();
          const started = new Date(workoutState.startedAt.replace(' ', 'T') + 'Z').getTime();
          return achieved >= started;
        })
        .map((r) => ({ name: g.exercise_name, ...r }))
    );

    // Build template data before clearing workoutState
    const templateExercises = workoutState.programDay.exercises
      .filter((ex) => workoutState.loggedSets.some((s) => s.exercise_id === ex.exercise_id && isWorkingSet(s)))
      .map((ex) => {
        const logged = workoutState.loggedSets.filter((s) => s.exercise_id === ex.exercise_id && isWorkingSet(s));
        const lastSet = logged[logged.length - 1];
        return {
          exercise_id: ex.exercise_id,
          name: ex.name,
          target_sets: Math.max(...logged.map((s) => s.set_number)),
          target_reps: lastSet?.reps || ex.target_reps,
          rest_seconds: ex.rest_seconds || null
        };
      });

    // Capture program/day ids before workoutState is cleared so "Save as
    // template" can overwrite the exact day that was trained (null for a
    // quick workout, which falls back to creating a new program).
    const tmplProgramId = workoutState.programDay.program_id ?? null;
    const tmplDayId = workoutState.workout.program_day_id ?? workoutState.programDay.id ?? null;

    // Which lifts topped their rep range this session (every working set hit
    // the range max)? Same engine as the next-session card hint, fed with
    // TODAY's sets — so the finish screen and the future hint always agree.
    // Also flags plateau/decline for lifts that didn't: same engine as the
    // live hint's badge, with today's best set appended to the trend so a
    // stuck or dropping streak shows up as soon as it happens, not next visit.
    const readyToGoUp = [];
    const goingUp = [];
    const worthALook = [];
    for (const ex of workoutState.programDay.exercises) {
      const logged = workoutState.loggedSets.filter((s) => s.exercise_id === ex.exercise_id && isWorkingSet(s));
      if (!logged.length) continue;
      const rec = recommendForNext(ex, logged);
      if (!rec) continue;
      if (rec.isProgression) { readyToGoUp.push({ name: ex.name, rec }); continue; }
      if (rec.isStale || rec.isFormHeld) continue;
      const todayBest = logged.reduce((best, s) => loadKg(s, ex) >= loadKg(best, ex) ? s : best, logged[0]);
      const status = classifyTrend([...pastTrendFor(ex, lastSetsForExercise(ex.exercise_id)), todayBest], rec);
      if (status === 'up') goingUp.push({ name: ex.name });
      else if (status) worthALook.push({ name: ex.name, status });
    }

    renderSummary({
      workoutId: id,
      sets: sets.length,
      volume: totalVolume,
      // The server caps finish time at last-set + 10 minutes and returns the
      // row it stored, so use ITS finished_at rather than "now". For a
      // backdated session those differ by days (the summary read "48:02:00"
      // for 11 minutes of logging); for a live one it also stops a workout
      // left open in a background tab from inflating the number.
      duration: fmtDuration(workoutState.startedAt, finishedWorkout?.finished_at || new Date().toISOString()),
      newPRs,
      dayLabel: workoutState.programDay.day_label,
      calories: finishedWorkout.calories_burned ?? null,
      templateExercises,
      programId: tmplProgramId,
      dayId: tmplDayId,
      readyToGoUp,
      goingUp,
      worthALook
    });

    clearDraft(id);
    localStorage.removeItem(LS.activeWorkoutId);
    localStorage.removeItem(LS.activeProgramDayId);
    localStorage.removeItem(LS.activeWorkoutStart);
    workoutState = null;
    refreshBadgeFromCalendar();
  } catch (err) {
    workoutEnding = false;
    toast(humanError(err));
  }
}

function renderSummary({ workoutId, sets, volume, duration, newPRs, dayLabel, calories, templateExercises, programId, dayId, readyToGoUp = [], goingUp = [], worthALook = [] }) {
  const root = $('#view-workout');
  const calTile = calories
    ? `<div class="summary__tile"><div class="summary__tile-label">Burned (est.)</div><div class="summary__tile-value">${calories}&nbsp;kcal</div></div>`
    : `<button class="summary__tile summary__tile--nudge" data-log-bw-nudge><div class="summary__tile-label">Burned (est.)</div><div class="summary__tile-value" style="font-size:13px">Log weight to see this →</div></button>`;
  root.innerHTML = `
    <div class="summary">
      <div class="summary__stat">${escapeHtml(dayLabel)}</div>
      <div class="card__subtitle">Workout complete</div>
      <div class="summary__grid">
        <div class="summary__tile"><div class="summary__tile-label">Sets</div><div class="summary__tile-value">${sets}</div></div>
        <div class="summary__tile"><div class="summary__tile-label">Volume (kg)</div><div class="summary__tile-value">${Math.round(volume).toLocaleString()}</div></div>
        <div class="summary__tile"><div class="summary__tile-label">Time</div><div class="summary__tile-value">${duration}</div></div>
        ${calTile}
      </div>
      ${newPRs.length ? `<div class="card" style="text-align:left">
          <div class="card__title">New PRs &#x1F3C6;</div>
          ${newPRs.map((pr) => `<div class="card__subtitle" style="margin-top:6px"><strong style="color:var(--accent)">${escapeHtml(pr.name)}</strong> — ${pr.weight}${pr.weight_unit} × ${pr.reps}</div>`).join('')}
        </div>` : ''}
      ${readyToGoUp.length ? `<div class="card" style="text-align:left">
          <div class="card__title">Ready to go up &#x2B06;</div>
          ${readyToGoUp.map(({ name, rec }) => `<div class="card__subtitle" style="margin-top:6px"><strong style="color:var(--accent)">${escapeHtml(name)}</strong> — hit ${rec.hitReps}+ every set. Next time: <strong>${rec.recDisplay} × ${rec.recReps}</strong></div>`).join('')}
        </div>` : ''}
      ${goingUp.length ? `<div class="card" style="text-align:left">
          <div class="card__title">Trending up &#x1F4C8;</div>
          ${goingUp.map(({ name }) => `<div class="card__subtitle" style="margin-top:6px"><strong style="color:var(--accent)">${escapeHtml(name)}</strong> — 2 sessions in a row of weight increases</div>`).join('')}
        </div>` : ''}
      ${worthALook.length ? `<div class="card" style="text-align:left">
          <div class="card__title">Worth a look</div>
          ${worthALook.map(({ name, status }) => `<div class="card__subtitle" style="margin-top:6px"><strong style="color:${status === 'decline' ? 'var(--danger)' : 'var(--text-dim)'}">${escapeHtml(name)}</strong> — ${status === 'decline' ? 'dropped from last session' : 'stuck at the same weight for 2+ sessions'}</div>`).join('')}
        </div>` : ''}
      <div class="feel-prompt">
        <div class="feel-prompt__label">How did it feel?</div>
        <div class="feel-prompt__options">
          ${FEEL_OPTIONS.map((o) => `
            <button class="feel-btn" data-feel="${o.v}" title="${o.label}">
              <span class="feel-btn__emoji">${o.emoji}</span>
              <span class="feel-btn__label">${o.label}</span>
            </button>`).join('')}
        </div>
      </div>
      ${templateExercises?.length ? `<button class="btn btn--ghost btn--block" data-save-template style="margin-top:8px">&#x1F4CB; ${dayId ? `Update “${escapeHtml(dayLabel)}” template` : 'Save as program template'}</button>` : ''}
      <button class="btn btn--primary btn--block" data-go-programs style="margin-top:8px">Done</button>
    </div>
  `;

  root.onclick = async (e) => {
    if (e.target.closest('[data-go-programs]'))
      return document.dispatchEvent(new CustomEvent('ironlog:switch-tab', { detail: 'programs' }));
    if (e.target.closest('[data-save-template]'))
      return saveAsTemplate(templateExercises, dayLabel, programId, dayId);
    if (e.target.closest('[data-log-bw-nudge]')) return openBodyweightSheet();
    const feelBtn = e.target.closest('[data-feel]');
    if (feelBtn && workoutId) {
      const rating = Number(feelBtn.dataset.feel);
      root.querySelectorAll('.feel-btn').forEach((b) =>
        b.classList.toggle('feel-btn--active', Number(b.dataset.feel) === rating)
      );
      haptic(20);
      try { await API.updateFeel(workoutId, rating); } catch { /* non-critical */ }
    }
  };
}

async function saveAsTemplate(exercises, dayLabel, programId, dayId) {
  const payload = exercises.map((ex) => ({
    exercise_id: ex.exercise_id,
    target_sets: ex.target_sets,
    target_reps: ex.target_reps,
    rest_seconds: ex.rest_seconds
  }));

  // From a program day → overwrite that exact day to match this session.
  if (programId && dayId) {
    const ok = await confirmSheet({
      title: 'Update template',
      message: `Update “${dayLabel}” to match this session? This replaces its exercises, sets, reps and rest with what you just did.`,
      confirmText: 'Update template'
    });
    if (!ok) return;
    try {
      await API.replaceDayExercises(programId, dayId, { exercises: payload });
      haptic(20);
      toast(`Updated “${dayLabel}”`);
    } catch (err) {
      toast(`Couldn't update: ${err.message}`);
    }
    return;
  }

  // Quick workout (no program day) → create a new program.
  const name = await promptSheet({
    title: 'Save as program',
    label: 'Program name',
    value: dayLabel || 'My Program',
    confirmText: 'Save program'
  });
  if (!name || !name.trim()) return;
  try {
    const prog = await API.createProgram({ name: name.trim() });
    const day = await API.addDay(prog.id, { day_label: dayLabel || 'Day 1' });
    await API.replaceDayExercises(prog.id, day.id, { exercises: payload });
    haptic(20);
    toast(`Saved as "${name.trim()}" — find it in Programs`);
  } catch (err) {
    toast(`Couldn't save: ${err.message}`);
  }
}

async function flushWorkoutNotes() {
  const notesEl = document.querySelector('[data-workout-notes]');
  if (notesEl && workoutState?.workout) {
    const value = notesEl.value.trim() || null;
    const current = workoutState.workout.notes || null;
    if (value !== current) {
      try {
        await API.updateWorkout(workoutState.workout.id, { notes: value });
        workoutState.workout.notes = value;
      } catch { /* best-effort */ }
    }
  }
}

// onBack: () => void — returns to the calling picker
// onCreated: (ex) => void — what to do once exercise is created (add vs swap)
function openWorkoutNewExerciseForm(picker, { onBack, onCreated }) {
  renderNewExerciseForm(picker, {
    ctaLabel: 'Create & add to workout',
    onBack,
    onCreated
  });
}

export {
  renderWorkout, workoutState, flushWorkoutNotes,
  userBwKg, syncUserBodyweight, loadKg, e1RMForSet,
  saveAsTemplate, openActivitySheet, ACTIVITY_TYPES,
  // Settings' full scan reuses the same review panel, so a set fixed there
  // behaves exactly like one fixed from the workout card.
  openMislogSheet
};

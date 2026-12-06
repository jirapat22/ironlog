// Drop sets (Pat 06/12/2026, idea "Drop set for 2 sets?").
//
// A drop set = right after a set, you strip some weight and keep going with no
// rest. In Ironlog a drop is its own row in `sets` with `drop_of` pointing at
// the set it continues. Rules Pat picked:
//   - pre-filled about 20% lighter (rounded to the exercise's weight step)
//   - no rest timer, does NOT count toward the set target
//   - adds to volume, but never a PR / "last time" reference
//   - drops can chain (a drop of a drop = triple drop)
//
// This file is the pure logic only (no DOM), so drops.test.js can import it.
// workout.js draws the rows and history.js shows them.
import { stepForExercise } from './utils.js';

// How much lighter the pre-filled drop is.
export const DROP_FRACTION = 0.8;

// A set that counts as "real work" for PRs, progression and set counts:
// not a warm-up and not a drop.
export function isWorkingSet(s) {
  return !s.is_warmup && !s.drop_of;
}

// The pre-filled weight for a drop after `weight`. Rounded DOWN to the
// exercise's step so it is a weight you can actually load (80% of 60kg on a
// barbell = 48 -> 45). Bodyweight and assisted lifts keep the same number:
// "lighter" means something different there (more assistance), so the user
// types it.
export function dropPrefillWeight(weight, unit, ex) {
  const w = Number(weight);
  if (!Number.isFinite(w) || w <= 0) return w || 0;
  if (ex?.is_bodyweight || ex?.is_assisted) return w;
  const target = w * DROP_FRACTION;
  const step = stepForExercise(unit, ex, target, -1) || 1;
  const snapped = Math.floor(target / step + 1e-9) * step;
  // Never pre-fill zero or the same weight: fall back to one step down.
  const out = snapped > 0 && snapped < w ? snapped : Math.max(0, w - step);
  return Math.round(out * 100) / 100;
}

// The chain of drops hanging off set `parentId`, in order:
// parent -> drop 1 -> drop 2 ... (each drop continues the one before it).
export function dropChain(sets, parentId) {
  const chain = [];
  let cur = parentId;
  const seen = new Set();
  for (;;) {
    const next = sets.find((s) => s.drop_of === cur);
    if (!next || seen.has(next.id)) break;   // seen = guard against a bad loop
    seen.add(next.id);
    chain.push(next);
    cur = next.id;
  }
  return chain;
}

// The list with set `id` removed AND every drop that hangs off it (the server
// deletes the same chain, so the screen must match).
export function withoutSetAndDrops(sets, id) {
  const gone = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of sets) {
      if (s.drop_of != null && gone.has(s.drop_of) && !gone.has(s.id)) { gone.add(s.id); grew = true; }
    }
  }
  return sets.filter((s) => !gone.has(s.id));
}

'use strict';

// "Go a bit lighter today" (North Star Stage 1: readiness nudge, 14/12/2026).
// Last night's Polar numbers against Pat's own usual (the 30 nights before).
// Same rule and thresholds as I.O.'s morning brief (IO assistant/polar.py
// `readiness`), so the Discord brief and this app never disagree:
//   - slept under 80% of usual, HRV at or under 85% of usual, resting HR 4+ bpm
//     over usual: two of those three = go lighter;
//   - or under 5 hours of sleep on its own.
// Advice is "same plan, less volume", never a different workout.
// Pure maths on rows already in polar_daily: no AI, nothing leaves the server.

const { db } = require('../db');
const { nzYmd } = require('./nzDate');

const SLEEP_RATIO = 0.8;
const HRV_RATIO = 0.85;
const RHR_OVER = 4;
const VERY_SHORT_S = 5 * 3600;
const BASELINE_MIN = 10;        // nights needed before "your usual" means anything
const BASELINE_DAYS = 30;

// 25200 -> "7h", 20700 -> "5h45" (same format as I.O.)
function hm(seconds) {
  const mins = Math.round(seconds / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

// "2026-12-14" minus n days, as a date string (calendar maths in UTC so DST can't shift it).
function minusDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

// days: polar_daily rows ({date, sleep_s, hrv_ms, rest_hr}); today: "YYYY-MM-DD" (NZ).
// Returns { lighter: false } or { lighter: true, reasons: ["sleep 5h10 (usual 7h20)", ...] }.
function readiness(days, today) {
  const last = days.find((d) => d.date === today);
  if (!last) return { lighter: false };
  const since = minusDays(today, BASELINE_DAYS);
  const base = days.filter((d) => d.date >= since && d.date < today);

  // Average of a field over the baseline nights, or null when there are too few.
  const usual = (field) => {
    const xs = base.map((d) => d[field]).filter((x) => x != null);
    return xs.length >= BASELINE_MIN ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  };

  const reasons = [];
  const sleep = last.sleep_s; const sleepU = usual('sleep_s');
  if (sleep && sleepU && sleep < SLEEP_RATIO * sleepU) reasons.push(`sleep ${hm(sleep)} (usual ${hm(sleepU)})`);
  const hrv = last.hrv_ms; const hrvU = usual('hrv_ms');
  if (hrv != null && hrvU && hrv <= HRV_RATIO * hrvU) reasons.push(`HRV ${Math.round(hrv)} ms (usual ~${Math.round(hrvU)})`);
  const rhr = last.rest_hr; const rhrU = usual('rest_hr');
  if (rhr != null && rhrU && rhr >= rhrU + RHR_OVER) reasons.push(`resting HR ${Math.round(rhr)} (usual ~${Math.round(rhrU)})`);

  const veryShort = !!sleep && sleep < VERY_SHORT_S && sleepU != null;
  if (reasons.length < 2 && !veryShort) return { lighter: false };
  if (veryShort && !reasons.some((r) => r.startsWith('sleep'))) reasons.unshift(`sleep ${hm(sleep)}`);
  return { lighter: true, reasons };
}

// Today's readiness for one profile, read from its own polar_daily rows.
function forProfile(profileId, now = Date.now()) {
  const today = nzYmd(now);
  const rows = db.prepare(
    'SELECT date, sleep_s, hrv_ms, rest_hr FROM polar_daily WHERE profile_id = ? AND date >= ? AND date <= ? ORDER BY date'
  ).all(profileId, minusDays(today, BASELINE_DAYS), today);
  return readiness(rows, today);
}

module.exports = { readiness, forProfile, hm };

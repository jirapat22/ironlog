const express = require('express');
const path = require('path');
const compression = require('compression');
const { init, db } = require('./db');
const push = require('./push');

const exercisesRouter = require('./routes/exercises');
const programsRouter = require('./routes/programs');
const workoutsRouter = require('./routes/workouts');
const setsRouter = require('./routes/sets');
const progressRouter = require('./routes/progress');
const bodyweightRouter = require('./routes/bodyweight');
const pushRouter = require('./routes/push');
const settingsRouter = require('./routes/settings');
const exportRouter = require('./routes/export');
const importRouter = require('./routes/import');
const platedRouter = require('./routes/plated');
const orbitRouter = require('./routes/orbit');
const notesRouter = require('./routes/notes');
const authRouter = require('./routes/auth');
const bugReportRouter = require('./routes/bugReport');
const polarRouter = require('./routes/polar');
const polar = require('./lib/polar');
const { requireProfile, optionalProfile } = require('./auth');
const { recordBugReport, resendUnsent } = require('./lib/bugReports');
const { nzDaysAgo } = require('./lib/nzDate');
const { sweepExpiredSessions } = require('./accounts');

init();
console.log('DB ready');
try {
  push.init();
  console.log('Push ready');
} catch (err) {
  console.warn('Push init failed:', err.message);
}
// Expired-session cleanup — used to piggyback on the (now-removed) nudge
// cron's hourly tick; still needs to run on its own.
setTimeout(sweepExpiredSessions, 30_000);
setInterval(sweepExpiredSessions, 60 * 60 * 1000);
// Polar watch sessions: pull new ones every hour (and once shortly after boot).
// Polar only keeps 30 days, so an hourly copy never misses one.
setTimeout(() => polar.syncAll(), 60_000);
setInterval(() => polar.syncAll(), 60 * 60 * 1000);
// Bug reports / notes Orbit didn't confirm: try again every hour (and 2 min after boot).
setTimeout(() => resendUnsent().catch(() => {}), 120_000);
setInterval(() => resendUnsent().catch(() => {}), 60 * 60 * 1000);

const app = express();
// Railway terminates TLS at a single proxy hop in front of us. Trust exactly
// that one hop so req.ip is the real client address (used by the login
// rate-limiter) instead of the proxy's. Using 1 rather than `true` means a
// client can't spoof X-Forwarded-For to dodge the limit — Express only trusts
// the entry our own proxy appended.
app.set('trust proxy', 1);

// Old address → new domain. Since 18/10/2026 the app lives at
// ironlog.jirapat.dev; a browser visiting the old *.up.railway.app address
// gets a permanent (301) redirect so bookmarks move over by themselves.
// Only page loads (GET/HEAD) are redirected — /api and /health keep working on
// the old address, because a redirect can drop the auth header or turn a POST
// into a GET, which would break other apps, old installed PWAs and monitors.
const CANONICAL_HOST = 'ironlog.jirapat.dev';
app.use((req, res, next) => {
  const onOldHost = (req.get('host') || '').endsWith('.up.railway.app');
  const isPageLoad = req.method === 'GET' || req.method === 'HEAD';
  const isMachinePath = req.path.startsWith('/api') || req.path === '/health';
  if (onOldHost && isPageLoad && !isMachinePath) {
    return res.redirect(301, `https://${CANONICAL_HOST}${req.originalUrl}`);
  }
  next();
});

// Only a backup restore needs a big body: 50mb covers years of workout history.
// Every other route (including the public login) gets 5mb, so nobody on the
// internet can make the server parse 50mb before it even checks a session.
// The first parser to run marks the body as read, so the second one skips it.
app.use('/api/import', express.json({ limit: '50mb' }));
app.use(express.json({ limit: '5mb' }));

// Security headers. CSP locks scripts to same-origin (Chart.js is vendored
// locally, no CDN). 'unsafe-inline' is needed only for style-src because the
// UI renders inline style="" attributes; no inline <script> is used.
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "manifest-src 'self'",
      "worker-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'"
    ].join('; ')
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Gzip compression. The service worker re-fetches the entire app shell over
// the network on every cold launch (network-first, see sw.js), so
// compressing it is worth more here than in a typical app. Brotli was
// benchmarked and rejected: quality 11 (the ratio worth having) costs ~180ms
// synchronously per request on the largest asset, which is too slow without
// an added caching layer — `compression`'s default filter/threshold and gzip
// level match what the previous hand-rolled version did, minus its missing
// `Vary: Accept-Encoding` header (a cache keyed only by URL could otherwise
// serve a gzip'd body to a client that never asked for it).
app.use(compression({ threshold: 1024 }));

// Unauthenticated: uptime probe.
app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// Auth endpoints (login / profile creation / status) must be reachable
// WITHOUT a session, so they are mounted before the requireProfile gate. The
// /me, /logout, /passcode routes guard themselves with requireProfile.
app.use('/api/auth', authRouter);

// Plated integration is machine-to-machine — mounted BEFORE the session gate
// so it can authenticate by per-profile API key instead of a browser session.
app.use('/api/plated', platedRouter);

// Orbit admin feed — read-only cross-profile dashboard. Has its own optional
// API-key gate (ORBIT_API_KEY), so it is mounted before the session gate too.
app.use('/api/orbit', orbitRouter);

// Bug reports — must work even pre-login (lock-screen errors), so mounted
// before the session gate. optionalProfile attaches profile_id if a valid
// session exists, but never rejects.
app.use('/api/bug-report', optionalProfile, bugReportRouter);
// I.O. (Pat's Discord assistant): read-only coach data, its own key (routes/io.js)
app.use('/api/io', require('./routes/io'));

// Polar sends the browser back here after "Allow". Not under /api and not
// session-gated: the random `state` from POST /api/polar/connect says which
// profile asked, and it only works once, within 10 minutes.
app.get('/polar/callback', async (req, res) => {
  const profileId = req.query.state ? polarRouter.takeState(String(req.query.state)) : null;
  if (!profileId || !req.query.code) return res.redirect('/?polar=failed');
  try {
    await polar.connect(profileId, String(req.query.code));
    await polar.sync(profileId).catch(() => {});   // first pull now, so History has it straight away
    res.redirect('/?polar=connected');
  } catch (err) {
    console.warn(`Polar connect failed: ${err.message}`);
    res.redirect('/?polar=failed');
  }
});

// Everything below this line requires a valid per-profile session. The gate is
// scoped to /api so the static app shell + lock screen still load unauthenticated
// (the cookie-based login can't render otherwise). It sets req.profileId for all
// downstream API routes.
app.use('/api', requireProfile);

app.get('/api/orbit-summary', (req, res) => {
  // Activity sessions (walks especially) aren't gym attendance — same
  // exclusion as /api/calendar, so this widget can't report "active today"
  // off a walk.
  const workout = db.prepare(
    `SELECT id, finished_at FROM workouts
     WHERE profile_id = ? AND finished_at IS NOT NULL AND (kind IS NULL OR kind != 'activity')
     ORDER BY finished_at DESC LIMIT 1`
  ).get(req.profileId);

  if (!workout) {
    return res.json({
      label: 'Last workout',
      stat: 'No workouts logged',
      status: 'paused',
      updatedAt: new Date().toISOString()
    });
  }

  const topSet = db.prepare(
    `SELECT s.weight, s.weight_unit, s.reps, e.name AS exercise_name
     FROM sets s
     JOIN exercises e ON e.id = s.exercise_id
     WHERE s.workout_id = ? AND s.is_warmup = 0 AND s.reps > 0
     ORDER BY (CASE WHEN s.weight_unit = 'lbs' THEN s.weight * 0.453592 ELSE s.weight END) DESC
     LIMIT 1`
  ).get(workout.id);

  const finishedMs = new Date(workout.finished_at.replace(' ', 'T') + 'Z').getTime();
  const daysAgo = nzDaysAgo(finishedMs); // NZ calendar days, not 24-hour blocks
  const agoStr = daysAgo === 0 ? 'today' : daysAgo === 1 ? 'yesterday' : `${daysAgo} days ago`;
  const setStr = topSet
    ? `${topSet.exercise_name} ${topSet.weight}${topSet.weight_unit}×${topSet.reps}`
    : 'no sets logged';

  res.json({
    label: 'Last workout',
    stat: `${agoStr} · ${setStr}`,
    status: daysAgo <= 3 ? 'active' : 'paused',
    updatedAt: new Date(workout.finished_at.replace(' ', 'T') + 'Z').toISOString()
  });
});

app.use('/api/exercises', exercisesRouter);
app.use('/api/programs', programsRouter);
app.use('/api/workouts', workoutsRouter);
app.use('/api/sets', setsRouter);
app.use('/api/bodyweight', bodyweightRouter);
app.use('/api/push', pushRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/export', exportRouter);
app.use('/api/import', importRouter);
app.use('/api/notes', notesRouter);
app.use('/api/polar', polarRouter);
app.use('/api', progressRouter);

// Unknown API paths get a JSON 404 instead of falling through to the SPA
// catch-all (which would otherwise return index.html with a 200).
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Global error handler — keeps API failures as JSON. Stack is hidden in
// production (NODE_ENV=production is set in the Dockerfile).
app.use((err, req, res, next) => {
  console.error(err);
  if (!err.status || err.status >= 500) {
    // Route through the shared pipeline so a flapping 500 is deduped (5-min
    // window) instead of inserting a row + Orbit POST on every request.
    recordBugReport({
      profileId: req.profileId || null,
      source: 'backend',
      message: err.message || 'unknown error',
      stack: err.stack || null,
      context: { method: req.method, path: req.originalUrl, kind: 'unhandled' }
    });
  }
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    error: process.env.NODE_ENV === 'production' ? 'internal server error' : err.message
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`IronLog running on port ${PORT}`);
});

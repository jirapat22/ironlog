# IronLog

**A gym tracker you can use with sweaty hands in a basement with no signal.** IronLog is an installable web app
(PWA) for logging sets fast, following a training split, and seeing your strength go up. I built it for my own
training, I use it every gym session, and it runs 24/7 on a home server.

Live: https://ironlog.jirapat.dev (passcode login, private data)

<!-- screenshots: needs Pat (3-5 phone-size shots: workout logging, progress charts, history, programs).
     Take them from a throwaway DB_PATH with demo data, never the real database. -->

## Features

- **Fast logging:** sets pre-fill from your last session, big +/- buttons, one tap to confirm.
- **Works offline:** every tab renders from the last-known data, and sets logged with no signal are queued and
  synced when you're back (nothing is silently lost).
- **Programs:** an editable Push / Pull / Legs split; each day shows when you last trained it.
- **Progressive overload nudges:** hit all your reps last time and it suggests +2.5 kg.
- **Progress:** strength curve per exercise with PRs starred, weekly volume by muscle group, a consistency calendar.
- **Multi-user:** each person has a 4-digit passcode and their own workouts, body weight and settings.
- **Connected:** body weight syncs with my nutrition app (Plated), workouts and Polar watch data (sleep, recovery)
  feed my Discord assistant's weekly coach check-in, and bug reports go to my project hub (Orbit).
- **Push reminders** and a calorie estimate per session (MET x body weight x real set time).

## Tech stack

| Part | What | Why |
| --- | --- | --- |
| Server | Node.js 22 + Express | Small, fast, easy to read |
| Database | SQLite via Node's built-in `node:sqlite` | No native build step, one file, easy backups |
| Frontend | Vanilla JS + CSS, Chart.js (vendored) | No framework or build step; loads fast on a phone |
| Offline | Service worker + a localStorage "outbox" for sets | Gyms have bad signal |
| Hosting | Docker on a Mac mini home server, Cloudflare tunnel | Always on, no cloud bill |

## How it's tested

- **143 automated tests** (`npm test`, Node's built-in test runner), from small units (PR detection, NZ date maths,
  set limits) to **end-to-end API tests** that start the real server on a throwaway database and walk through a
  whole workout: start, log sets, see PRs, finish, find it in History.
- Regression tests for real bugs I hit, for example a workout left open overnight (881 minutes) now gets closed at
  a sensible time, and impossible set numbers are rejected by every writer, including backup restores.

## How it's deployed

- Runs in **Docker Compose** with my other apps on a Mac mini, public through a **Cloudflare tunnel**.
- A deploy script runs the tests first, builds the container, checks `/health` and **rolls back automatically**
  if the new version doesn't come up healthy.
- Nightly database backups, plus an off-site copy.

## What I learned

- Designing for real conditions: offline-first logging, and making sure a queued set is never logged twice.
- SQLite in production: WAL mode, why you never write the file from outside the container, backups and restores.
- Time zones: workouts are bucketed by the NZ calendar day, not UTC (a 9pm session belongs to today).
- Small APIs between my own apps (API keys per profile, versioned payloads) so they can grow separately.
- Writing tests for the bugs I actually hit, so they stay fixed.

## Run it locally

```bash
npm install
npm start                 # http://localhost:3000
npm test                  # all tests
```

The SQLite file defaults to `./data/ironlog.db` and is created on first run, seeded with common exercises and a
sample program. Set `DB_PATH` to use a different file. More detail on how it all fits together:
[ARCHITECTURE.md](ARCHITECTURE.md).

## Adding your own exercises

```bash
curl -X POST http://localhost:3000/api/exercises \
  -H 'Content-Type: application/json' \
  -d '{"name":"Cable Crossover","muscle_group":"chest","notes":"high to low"}'
```

`muscle_group` is free-form, but stick to `chest`, `back`, `shoulders`, `arms`, `legs` if you want them
colour-coded in the weekly volume chart.

## Accounts & auth

- `profiles`: one per person: name, accent colour, scrypt-hashed passcode, and a unique API key
- Logging in with a 4-digit passcode mints a 30-day session (random token in an HttpOnly cookie). Every `/api/*` route requires it and is scoped to `req.profileId`.
- Each profile's API key authenticates the Plated integration (`X-API-Key` or `Authorization: Bearer`) and returns only that profile's data. Manage / regenerate it in Settings → Plated API key.
- On upgrade from the old single-user database, the first profile created adopts all existing data and inherits the previously active Plated key, so the integration keeps working with no changes on Plated's side.

## Data model

- `exercises`: shared library of movements; each carries a `sub_muscle` (e.g. upper/mid/lower pec, front/side/rear delt, lats vs upper back) and a `met` used for the calorie estimate. A row with `created_by_profile_id` set is **private** to that profile; names are globally unique
- `programs` → `program_days` → `program_day_exercises`: per-profile training-split templates; every account is seeded its own editable copy of the defaults on signup
- `workouts`: one per session (per profile), with `started_at` / `finished_at`. `calories_burned` is estimated per-exercise: Σ MET × bodyweight × effective set time (not session duration)
- `sets`: weight/reps/unit for each logged set (per profile)
- `personal_records`: auto-updated on every set (keyed on profile + exercise + reps). A cache: rebuilt from `sets`, and deliberately not restored from a backup
- `bodyweights`: one entry per profile per local day, enforced by all three writers (the app, the Plated push, and the backup restore). `source` is `'manual'` or `'plated'` and decides who may overwrite what: editing the weight by hand takes ownership of that day, and Plated then leaves it alone
- `notes`: a per-profile notes/ideas list, included in the backup

### Plated integration endpoints (per-profile, API-key auth)

- Reads: `GET /api/plated/profile` · `GET /api/plated/bodyweight` · `GET /api/plated/workouts/calories` · `GET /api/plated/workouts/recent` · `GET /api/plated/summary` · `GET /api/plated/whoami`
- Writes: `POST /api/plated/bodyweight {weight_kg, date?}`: lets a caller push body weight into IronLog. Re-pushing the same day corrects that day's Plated-sourced entry (idempotent). If the day already holds a **manual** weigh-in, the push writes nothing and says so (`{ updated: false, skipped: "..." }`): a weight the user typed here is theirs, and inserting alongside it would leave two readings for one day. `POST /api/plated/profile`: writes back the profile fields Plated also collects (`height_cm`, `birth_year`, `sex`, `activity_level`, `goal`), so the user enters them once in either app.
- `GET /api/plated/summary` is `profile` + `calories` + `recent` + `bodyweight` in one round trip, plus a `resolved` block echoing the local date and tz offset it settled on: so the caller can confirm the bucketing agrees rather than re-deriving it.
- **Timezone:** `calories`, `recent` and `summary` accept `tz=<minutes>` (JS `Date.getTimezoneOffset()` convention, e.g. NZ at UTC+12 sends `tz=-720`) so workouts are bucketed by the caller's LOCAL calendar day instead of UTC. `tzOffset=<minutes>` is also accepted and is the OPPOSITE sign: minutes east of UTC, matching the rest of `/api/*`: because that is the spelling every other IronLog route uses. Missing/invalid defaults to UTC, unchanged for existing callers.
- Every payload Plated fetches carries `contract_version` (currently 3) so a caller can tell which shape it is talking to without a round trip. A deployment too old to have it simply omits the field, so `undefined` means "assume the oldest shape".
- `calories_estimated` / `calories_source` say whether a day's figure was measured per-exercise or fell back to the flat 4 kcal/min estimate. `tdee_includes_workouts` on `profile` says whether `tdee_kcal` already prices in training: when true, adding `workouts/calories` on top double-counts.

## Health check

`GET /health` → `{ "status": "ok", "uptime": <seconds> }`: the Docker health check and the server's status page use this.

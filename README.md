# Lift Tracker

A home-screen web app for logging lifting workouts. The phone records sets and reps; the program
itself is edited by an agent (Claude Code or Grok) in a JSON file in Dropbox.

- **Code:** this folder, published to GitHub Pages from the public repo.
- **Data:** `Dropbox/Apps/LiftTracker/` (on the Mac: `~/Library/CloudStorage/Dropbox/Apps/LiftTracker/`).
  The app's Dropbox access is scoped to that folder only.
- `.git/` here carries the Dropbox ignore attribute so Dropbox never syncs it. GitHub is the backup.

## Files in the data folder

| File | Written by | Purpose |
|---|---|---|
| `programs/program-YYYY-MM-DD-HHMM-<agent>.json` | **Agents only, by creating a new file.** Never edit or delete one | Workouts, exercises, working weights, progression rules. The app uses the newest valid file by name |
| `program.json` | Legacy fallback. The app creates it once from `data/program.default.json` if missing and uses it only when `programs/` has no valid file | Same schema |
| `log.json` | **The app only.** Agents read it; they write it only for a one-time history import | Every finished workout |

One writer per file is the whole concurrency model. Keep it that way.

**Why a folder of versions.** Grok's Dropbox access can create files but cannot overwrite one, and
delete-then-recreate leaves a gap the phone could fill. So every program change is a new file. On
sync the app lists `programs/`, tries the ten newest `program-*.json` files by name, and uses the
first that parses and validates. Files it skips are named, with the reason, in Settings and in a
toast. The app never writes to `programs/`.

## program.json

```json
{
  "schema_version": 1,
  "units": "lb",
  "rotation": ["A", "B", "C"],
  "rest_seconds": { "after_success": 90, "after_failure": 300 },
  "defaults": { "increment": 5, "deload_after_failures": 3, "deload_percent": 10, "round_to": 5 },
  "exercises": {
    "bench_press": { "name": "Bench Press", "weight": 180, "weight_set_at": "2026-12-03" }
  },
  "workouts": {
    "C": { "name": "Workout C", "exercises": [ { "exercise": "bench_press", "sets": 5, "reps": 5 } ] }
  }
}
```

- `rotation`: the workouts in play. The next workout is the one finished longest ago (never-done ones
  first, in rotation order), so finishing a workout sends it to the bottom. The workout list on the
  phone shows them in that order, each with the date it was last done.
  Optional `next_workout` (a workout key) forces the next session; the app ignores it once a
  workout logged after `next_workout_set_at` exists.
- `exercises.<id>`: `name`, `weight` (number or `null` for not yet set), `weight_set_at`
  (ISO date or datetime). Optional per-exercise `increment`, `deload_after_failures`,
  `deload_percent`, `round_to` override `defaults`.
- `workouts.<key>.exercises[]`: `exercise` (an id from `exercises`), `sets`, `reps`.
  Optional `rest_seconds` overrides the global rest for that slot. Optional `target` (1–15) with
  `target_set_at` presets the rep goal the circles start at; it applies until he logs that lift
  after `target_set_at`, then his own last goal carries forward.
- **A workout already started on the phone** keeps every set tapped and every edit he made, but a
  lift with no set tapped yet takes an agent's `weight`/`target` when its `*_set_at` is later than
  when the workout was built or than his own edit to that lift.
- `placeholder: true` on a workout shows a "not confirmed" tag in the app.
- **Supersets and rep ranges.** A slot may carry `label` ("A1"), `group` ("A"; consecutive slots
  with the same group are a superset), `reps_min` and `reps_max` instead of `reps`, and a `note`
  shown under the exercise. The app orders sets A1 set 1, A2 set 1, A1 set 2, and starts the rest
  timer (`rest_seconds.after_round`) only when a round is complete. Rep ranges use a number picker
  and double progression: weight goes up only when every set reaches `reps_max`; a set below
  `reps_min` is a miss, and `deload_after_failures` misses in a row at one weight deload.
- `bodyweight: true` (exercise or slot) hides the weight; `per_side: true` labels reps "per side".
- A workout may carry a `note`. Since v0.8.0 the app does not show it (his call); it is for agents.
- Rest length: if he sets his own with −15 / +15 on the rest timer, that length is kept on the phone
  and used for every countdown instead of `rest_seconds`, until he resets it in Settings. It is not
  written to Dropbox.
- `timed: true` on an exercise (or a workout slot) makes `reps` mean seconds per set, with no
  weight. Taps take 5 seconds off.
- `exercises` is the full catalog, including lifts no current workout uses: their ids carry the
  history, so a new workout that reuses an id continues that lift's progression.

### How an agent changes the working weight

Set `weight` and set `weight_set_at` to **now** (`TZ=America/Chicago date -Iseconds`). The app uses
`weight` whenever `weight_set_at` is later than the last logged session of that exercise;
otherwise it computes the weight from the log. So an edit always wins, once, and progression
continues from there.

### Progression the app applies

For each exercise, from its most recent logged session:

1. Every set hit its target reps: next weight = last weight + increment.
2. Otherwise, count consecutive failed sessions at that same weight. At `deload_after_failures`,
   next weight = last weight × (1 − `deload_percent`/100), rounded down to `round_to`.
3. Otherwise repeat the weight.

## log.json

`started_at` is when he tapped **Start**, or, if he never did, when he tapped his first set. Opening
the app, previewing the workout and editing weights or the plan beforehand do not start the clock
(since v0.7.0; before that, the first edit did). `finished_at` is when he tapped Finish.

```json
{
  "schema_version": 1,
  "workouts": [
    {
      "id": "w-1764773000000-k3f9",
      "workout": "C",
      "name": "Workout C",
      "started_at": "2026-12-03T08:10:00-06:00",
      "finished_at": "2026-12-03T09:02:00-06:00",
      "note": "",
      "exercises": [
        { "exercise": "bench_press", "name": "Bench Press", "weight": 180, "target_reps": 5, "sets": [5, 5, 5, 4, 3] }
      ]
    }
  ]
}
```

`sets` holds reps completed per set; a set left untapped is recorded as `0`. `id` is unique and
the app merges by it, so an imported history must give each workout its own id.

## History import

`tools/import_stronglifts.py <export.csv> <out_dir>` turns a StrongLifts CSV export into `log.json`
and an exercise catalog. Keep the CSV and the output out of this public repo. The Dec 3, 2026
import brought in 53 sessions (Mar 2024 to Sept 2026).

## Running it locally

```bash
python3 -m http.server 8765   # run from this folder
```

Without a Dropbox app key in `config.js` the app runs in local mode, keeping everything in the
browser. That is only for testing.

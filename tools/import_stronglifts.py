"""Convert a StrongLifts CSV export into Lift Tracker history.

    python3 tools/import_stronglifts.py <export.csv> <out_dir>

Writes <out_dir>/log.json (every session) and <out_dir>/exercises.json (one catalog entry per
exercise, keyed by snake_case id). No personal data lives in this repo: run it against a CSV kept
outside the repo and write the output outside the repo too.

Rules:
- Exercises marked "Skipped" are left out, so they never count as a missed session.
- A set left blank inside a logged exercise (shown as "-" in the app) is recorded as 0 reps.
- Weight is the heaviest set; target reps is the most reps done in any set of that session.
- Timed exercises (e.g. planks) record seconds per set, flagged "timed": true, with no weight.
- Times are read as US Central, matching the phone the sessions were logged on.
"""
import csv
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

TZ = ZoneInfo("America/Chicago")


def slug(name):
    return re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")


def workout_key(name):
    m = re.fullmatch(r"Workout (\w+)", name)
    return m.group(1) if m else name


def stamp(date, clock):
    if not clock:
        return None
    return datetime.strptime(date + " " + clock, "%Y/%m/%d %I:%M %p").replace(tzinfo=TZ)


def num(x):
    x = (x or "").strip()
    return float(x) if x else None


def clean(n):
    return int(n) if n is not None and float(n).is_integer() else n


def main(src, out_dir):
    rows = list(csv.DictReader(open(src, encoding="utf-8-sig")))
    sessions, catalog = {}, {}
    for r in rows:
        date, num_id = r["Date (yyyy/mm/dd)"], r["Workout"]
        s = sessions.get(num_id)
        if s is None:
            start, end = stamp(date, r["Start Time (h:mm)"]), stamp(date, r["End Time (h:mm)"])
            if start and end and end < start:
                end += timedelta(days=1)
            if end is None:
                end = start or datetime.strptime(date, "%Y/%m/%d").replace(hour=12, tzinfo=TZ)
            s = sessions[num_id] = {
                "id": "sl-" + date.replace("/", "") + "-" + num_id,
                "workout": workout_key(r["Workout Name"]),
                "name": r["Workout Name"],
                "started_at": start.isoformat() if start else None,
                "finished_at": end.isoformat(),
                "note": r["Notes"] or "",
                "source": "stronglifts",
                "exercises": [],
            }
        if r["Sets×Reps"].strip().lower() == "skipped":
            continue
        name = r["Exercise"]
        ex_id = slug(name)
        timed = bool(r["Sets×Time"].strip())
        if timed:
            sets = [clean(num(r[f"Set {i} (Time)"])) for i in range(1, 4) if num(r[f"Set {i} (Time)"]) is not None]
            weight = None
        else:
            sets, lbs = [], []
            for i in range(1, 6):
                reps, lb = num(r[f"Set {i} (Reps)"]), num(r[f"Set {i} (LB)"])
                if reps is None and lb is None:
                    continue
                sets.append(clean(reps or 0))
                if lb is not None:
                    lbs.append(lb)
            weight = clean(max(lbs)) if lbs else None
        if not sets or not any(sets):
            continue
        entry = {"exercise": ex_id, "name": name, "weight": weight, "target_reps": max(sets), "sets": sets}
        if timed:
            entry["timed"] = True
        s["exercises"].append(entry)
        cat = catalog.setdefault(ex_id, {"name": name})
        if timed:
            cat["timed"] = True

    workouts = sorted((s for s in sessions.values() if s["exercises"]), key=lambda s: s["finished_at"])
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    (out / "log.json").write_text(json.dumps({"schema_version": 1, "workouts": workouts}, indent=2) + "\n")
    (out / "exercises.json").write_text(json.dumps(dict(sorted(catalog.items())), indent=2) + "\n")
    print(f"{len(rows)} rows -> {len(workouts)} sessions, {len(catalog)} exercises, "
          f"{sum(len(w['exercises']) for w in workouts)} exercise entries")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])

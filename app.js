// Lift Tracker. The phone logs reps; program.json (edited by agents) says what to lift.
(function () {
  "use strict";
  const VERSION = "0.8.0";
  const K = {
    program: "lt.program",
    log: "lt.log",
    deleted: "lt.deleted",
    session: "lt.session",
    lastSync: "lt.lastSync",
    programName: "lt.programName",
    programWarning: "lt.programWarning",
    restSecs: "lt.restSecs",
  };
  const $ = (id) => document.getElementById(id);
  const load = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
  const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  let program = load(K.program, null);
  let log = load(K.log, { schema_version: 1, workouts: [] });
  let session = load(K.session, null);
  let syncState = "idle";
  let syncError = "";

  // ---------- helpers ----------
  function isoLocal(d = new Date()) {
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" +
      pad(d.getMinutes()) + ":" + pad(d.getSeconds()) + sign + pad(off / 60) + ":" + pad(off % 60);
  }
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const units = () => (program && program.units) || "lb";
  const fmtW = (w) => (w == null ? "" : String(w) + units());
  function fmtDay(iso) {
    const d = new Date(iso);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return "Today";
    return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }
  function toast(msg, ms = 2600) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add("hidden"), ms);
  }
  const sortedLog = () => [...log.workouts].sort((a, b) => new Date(a.finished_at) - new Date(b.finished_at));

  // ---------- program ----------
  function validateProgram(p) {
    if (!p || typeof p !== "object") return "program.json is empty";
    if (!p.workouts || typeof p.workouts !== "object") return "program.json has no workouts";
    if (!p.exercises || typeof p.exercises !== "object") return "program.json has no exercises";
    if (!Array.isArray(p.rotation) || !p.rotation.length) return "program.json has no rotation";
    for (const key of p.rotation) if (!p.workouts[key]) return "rotation names workout " + key + ", which does not exist";
    for (const [key, w] of Object.entries(p.workouts)) {
      if (!Array.isArray(w.exercises)) return "workout " + key + " has no exercise list";
      for (const slot of w.exercises) {
        if (!p.exercises[slot.exercise]) return "workout " + key + " uses unknown exercise " + slot.exercise;
        const repsOk = slot.reps > 0 || (slot.reps_min > 0 && slot.reps_max >= slot.reps_min);
        if (!(slot.sets > 0) || !repsOk) return "workout " + key + ", " + slot.exercise + ": needs sets and reps (or reps_min and reps_max)";
        if (slot.target != null && !(slot.target >= 1 && slot.target <= 15)) return "workout " + key + ", " + slot.exercise + ": target must be 1 to 15";
      }
    }
    return null;
  }

  async function loadDefaultProgram() {
    const res = await fetch("data/program.default.json", { cache: "no-cache" });
    return res.json();
  }

  function exCfg(id) {
    const d = program.defaults || {};
    const e = program.exercises[id] || {};
    return {
      increment: e.increment ?? d.increment ?? 5,
      deloadAfter: e.deload_after_failures ?? d.deload_after_failures ?? 3,
      deloadPct: e.deload_percent ?? d.deload_percent ?? 10,
      roundTo: e.round_to ?? d.round_to ?? 5,
    };
  }

  // Working weight: the agent's weight if set after the last logged session, else progression from the log.
  function weightFor(id) {
    const ex = program.exercises[id];
    const history = [];
    for (const w of sortedLog()) for (const e of w.exercises) if (e.exercise === id) history.push({ ...e, at: w.finished_at });
    const last = history[history.length - 1];
    if (!last || last.weight == null) return ex.weight ?? null;
    if (ex.weight_set_at && new Date(ex.weight_set_at) > new Date(last.at)) return ex.weight ?? null;
    // Fixed reps: every set at target adds weight. Rep range (double progression): every set at the
    // top adds weight; a set below the bottom is a miss, and misses in a row at one weight deload.
    const top = (h) => h.sets.every((r) => r >= h.target_reps);
    const miss = (h) => h.sets.some((r) => r < (h.reps_min ?? h.target_reps));
    const c = exCfg(id);
    if (top(last)) return last.weight + c.increment;
    let fails = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (h.weight !== last.weight || !miss(h)) break;
      fails++;
    }
    if (fails >= c.deloadAfter) return Math.floor((last.weight * (1 - c.deloadPct / 100)) / c.roundTo) * c.roundTo;
    return last.weight;
  }

  // Target reps the circles start at: last session's pick for this lift, the bottom of the range
  // right after a weight increase, and the top of the range (or the fixed reps) with no history.
  function defaultGoal(id, slot) {
    const range = slot.reps_min != null && slot.reps_max != null;
    const fresh = range ? slot.reps_max : slot.reps;
    const ex = program.exercises[id];
    let last = null;
    for (const w of sortedLog()) for (const e of w.exercises) if (e.exercise === id) last = { ...e, at: w.finished_at };
    // A preset target from Grok or Claude wins until a session of this lift is logged after it.
    if (slot.target != null && (!last || (slot.target_set_at && new Date(slot.target_set_at) > new Date(last.at)))) {
      return Math.min(15, Math.max(1, slot.target));
    }
    if (!last || last.goal == null) return fresh;
    if (ex.weight_set_at && new Date(ex.weight_set_at) > new Date(last.at)) return fresh;
    if (range && last.weight != null && last.sets.every((r) => r >= last.target_reps)) return slot.reps_min;
    return Math.min(15, Math.max(1, last.goal));
  }

  function nextWorkoutKey() {
    const done = sortedLog();
    const last = done[done.length - 1];
    if (program.next_workout && program.workouts[program.next_workout]) {
      const setAt = new Date(program.next_workout_set_at || 0);
      if (!done.some((w) => new Date(w.finished_at) > setAt)) return program.next_workout;
    }
    return workoutQueue()[0];
  }

  // When a workout was last finished, or null if never.
  function lastDone(key) {
    let at = null;
    for (const w of sortedLog()) if (w.workout === key) at = w.finished_at;
    return at;
  }

  // Rotation workouts, the one done longest ago first (never done first, in rotation order).
  // Finishing a workout sends it to the bottom, and the top one is next.
  function workoutQueue() {
    const keys = program.rotation.filter((k) => program.workouts[k]);
    const t = (k) => { const at = lastDone(k); return at ? new Date(at).getTime() : -Infinity; };
    return keys.map((k, i) => [k, i]).sort((a, b) => t(a[0]) - t(b[0]) || a[1] - b[1]).map((x) => x[0]);
  }

  function shortDate(iso) {
    const d = new Date(iso);
    return d.getMonth() + 1 + "/" + d.getDate() + "/" + String(d.getFullYear()).slice(2);
  }

  // ---------- session ----------
  function buildSession(key) {
    const w = program.workouts[key];
    return {
      workout: key,
      name: w.name || "Workout " + key,
      placeholder: !!w.placeholder,
      wnote: w.note || "",
      touched: false,
      built_at: isoLocal(),
      started_at: null,
      note: "",
      exercises: w.exercises.map((slot) => {
        const ex = program.exercises[slot.exercise];
        const timed = !!(ex.timed || slot.timed);
        const bodyweight = !!(ex.bodyweight || slot.bodyweight);
        const range = slot.reps_min != null && slot.reps_max != null;
        return {
          exercise: slot.exercise,
          name: ex.name || slot.exercise,
          label: slot.label || null,
          group: slot.group || null,
          note: slot.note || ex.note || "",
          per_side: !!(slot.per_side || ex.per_side),
          timed,
          bodyweight,
          weight: timed || bodyweight ? null : weightFor(slot.exercise),
          target_reps: range ? slot.reps_max : slot.reps,
          reps_min: range ? slot.reps_min : null,
          goal: timed ? slot.reps : defaultGoal(slot.exercise, slot),
          rest_seconds: slot.rest_seconds || null,
          sets: Array(slot.sets).fill(null),
        };
      }),
    };
  }

  function ensureSession() {
    if (!program) return;
    if (session && session.touched && program.workouts[session.workout]) { refreshSession(); return; }
    const key = session && program.workouts[session.workout] && session.chosen ? session.workout : nextWorkoutKey();
    const chosen = session && session.chosen && key === session.workout;
    session = buildSession(key);
    if (chosen) session.chosen = true;
    save(K.session, session);
  }

  // A started workout keeps what he tapped and edited, but a lift with no set tapped yet takes an
  // agent's weight or target if it was set after the workout was built or after his own edit.
  function refreshSession() {
    const w = program.workouts[session.workout];
    const slots = w.exercises;
    let changed = false;
    if (w.name && w.name !== session.name) { session.name = w.name; changed = true; }
    const base = session.built_at || session.started_at || 0;
    const newer = (agentAt, mineAt) => agentAt && new Date(agentAt) > new Date(mineAt || base);
    session.exercises.forEach((e, i) => {
      const slot = slots[i];
      if (!slot || slot.exercise !== e.exercise || e.sets.some((r) => r != null)) return;
      const ex = program.exercises[e.exercise];
      if (!ex) return;
      if (!e.timed && !e.bodyweight && newer(ex.weight_set_at, e.weight_at)) {
        e.weight = weightFor(e.exercise); e.weight_at = isoLocal(); changed = true;
      }
      if (!e.timed && slot.target != null && newer(slot.target_set_at, e.goal_at)) {
        e.goal = defaultGoal(e.exercise, slot); e.goal_at = isoLocal(); changed = true;
      }
    });
    if (changed) save(K.session, session);
  }

  // Marks the workout as changed. Only Start or the first set tapped starts the clock, so editing
  // weights or the plan while warming up is not counted as workout time.
  function touch(start = false) {
    session.touched = true;
    if (start && !session.started_at) session.started_at = isoLocal();
    save(K.session, session);
  }

  // ---------- render ----------
  function render() {
    if (!program) { $("workout").innerHTML = '<div class="banner">Loading program…</div>'; return; }
    ensureSession();
    $("title-name").textContent = session.name;
    $("title-sub").textContent = session.started_at ? fmtDay(session.started_at) : "Next up";
    let html = "";
    if (session.placeholder) html += '<div class="banner">This workout is a placeholder until your history is imported or your program is set.</div>';
    let lastGroup = null;
    session.exercises.forEach((e, ei) => {
      if (e.group !== lastGroup) {
        const n = session.exercises.filter((x) => x.group && x.group === e.group).length;
        if (e.group) html += '<div class="group">' + (n > 1 ? "Superset " : "") + esc(e.group) + "</div>";
        lastGroup = e.group;
      }
      const noWeight = e.timed || e.bodyweight;
      const wt = noWeight ? "" : e.weight == null ? '<span class="unset">set weight</span>' : esc(fmtW(e.weight));
      const unit = e.timed ? "s" : "";
      const plan = e.sets.length + "×" + e.goal + unit;
      const sub = [e.reps_min != null ? "Range " + e.reps_min + "–" + e.target_reps + (e.per_side ? " per side" : "") : e.per_side ? "Per side" : "", e.note]
        .filter(Boolean).join(" · ");
      html += '<section class="ex' + (e.group ? " in-group" : "") + '"><div class="ex-head"><div class="ex-name">' +
        (e.label ? '<span class="lbl">' + esc(e.label) + "</span>" : "") + esc(e.name) + "</div>" +
        '<div class="ex-plan">' + (e.timed ? plan : '<button data-p="' + ei + '">' + plan + "</button>") +
        (noWeight ? "" : ' <button data-w="' + ei + '">' + wt + "</button>") + "</div></div>" +
        (sub ? '<div class="ex-note">' + esc(sub) + "</div>" : "") +
        '<div class="sets">' +
        e.sets.map((r, si) => {
          const cls = r == null ? "" : r >= e.goal ? "done" : "short";
          const face = r == null ? e.goal + unit : r + unit;
          return '<button class="set ' + cls + '" data-e="' + ei + '" data-s="' + si + '" aria-label="' + esc(e.name) + " set " + (si + 1) + '">' +
            face + "</button>";
        }).join("") +
        "</div></section>";
    });
    $("workout").innerHTML = html;
    $("btn-note").textContent = session.note ? "Note ✓" : "Note";
    renderElapsed();
    renderSyncDot();
  }

  function renderElapsed() {
    const started = !!(session && session.started_at);
    $("btn-start").classList.toggle("hidden", started);
    $("elapsed").classList.toggle("hidden", !started);
    $("btn-finish").classList.toggle("primary", started);
    if (!started) { $("elapsed").textContent = "0m"; return; }
    const m = Math.floor((Date.now() - new Date(session.started_at)) / 60000);
    $("elapsed").textContent = m >= 60 ? Math.floor(m / 60) + "h " + (m % 60) + "m" : m + "m";
  }

  function renderSyncDot() {
    const dot = $("sync-dot");
    dot.className = "sync-dot";
    if (!DBX.connected()) { dot.classList.add("hidden"); return; }
    const pending = log.workouts.some((w) => w._pending) || load(K.deleted, []).length;
    dot.classList.add(syncState === "error" ? "err" : pending || syncState === "busy" ? "pending" : "ok");
  }

  // ---------- set tapping and rest timer ----------
  $("workout").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    if (b.dataset.w != null) return editWeight(Number(b.dataset.w));
    if (b.dataset.p != null) return editPlan(Number(b.dataset.p));
    if (b.dataset.s == null) return;
    const e = session.exercises[Number(b.dataset.e)];
    const si = Number(b.dataset.s);
    unlockAudio();
    keepAwake();
    const r = e.sets[si];
    const step = e.timed ? 5 : 1; // timed sets come off in 5-second steps
    setReps(e, si, r == null ? e.goal : r > 0 ? Math.max(0, r - step) : null);
  });

  function setReps(e, si, value) {
    e.sets[si] = value;
    touch(true);
    render();
    if (value != null) startRest(e, si); else stopRest();
  }

  // Sets and target reps for this exercise, chosen once; the circles then count down from the target.
  function editPlan(ei) {
    const e = session.exercises[ei];
    let sets = e.sets.length, goal = e.goal;
    const draw = () => {
      let setBtns = "", repBtns = "";
      for (let n = 1; n <= 5; n++) setBtns += '<button data-s="' + n + '" class="' + (n === sets ? "picked" : "") + '">' + n + "</button>";
      for (let n = 1; n <= 15; n++) {
        const inRange = e.reps_min != null ? n >= e.reps_min && n <= e.target_reps : n === e.target_reps;
        repBtns += '<button data-r="' + n + '" class="' + (inRange ? "in-range" : "") + (n === goal ? " picked" : "") + '">' + n + "</button>";
      }
      openSheet((e.label ? e.label + " " : "") + e.name,
        '<p class="hint">Sets</p><div class="picker">' + setBtns + "</div>" +
        '<p class="hint">Target reps' + (e.per_side ? " per side" : "") +
        (e.reps_min != null ? " (range " + e.reps_min + "–" + e.target_reps + ")" : "") + "</p>" +
        '<div class="picker">' + repBtns + "</div>" +
        '<div class="btn-row"><button class="pill primary" id="plan-save">Done</button></div>',
        (body) => {
          body.querySelectorAll("[data-s]").forEach((b) => b.addEventListener("click", () => { sets = Number(b.dataset.s); draw(); }));
          body.querySelectorAll("[data-r]").forEach((b) => b.addEventListener("click", () => { goal = Number(b.dataset.r); draw(); }));
          $("plan-save").addEventListener("click", () => {
            e.goal = goal;
            e.goal_at = isoLocal();
            e.sets = e.sets.slice(0, sets).concat(Array(Math.max(0, sets - e.sets.length)).fill(null));
            touch();
            closeSheet();
            render();
          });
        });
    };
    draw();
  }

  // Order sets are done in: within a superset, A1 set 1, A2 set 1, A1 set 2, ...
  function nextSet() {
    const groups = [];
    session.exercises.forEach((x, i) => {
      const g = x.group || "#" + i;
      let cur = groups[groups.length - 1];
      if (!cur || cur.g !== g) { cur = { g, items: [] }; groups.push(cur); }
      cur.items.push(x);
    });
    for (const G of groups) {
      const n = Math.max(...G.items.map((x) => x.sets.length));
      for (let s = 0; s < n; s++) for (const x of G.items) if (s < x.sets.length && x.sets[s] == null) return { x, s };
    }
    return null;
  }

  let restTimer = null;
  let restStart = 0, restLen = 0, restEnd = 0, restBeeped = false, restNext = "";
  const programRest = () => { const rs = (program && program.rest_seconds) || {}; return rs.after_round ?? rs.after_success ?? 90; };
  const clock = (a) => Math.floor(a / 60) + ":" + String(a % 60).padStart(2, "0");
  function startRest(e, si) {
    const nx = nextSet();
    if (!nx) return stopRest();
    const next = (nx.x.label ? nx.x.label + " " : "") + nx.x.name + ", set " + (nx.s + 1);
    const rs = program.rest_seconds || {};
    const partners = e.group ? session.exercises.filter((x) => x.group === e.group) : [e];
    const roundDone = partners.every((x) => si >= x.sets.length || x.sets[si] != null);
    clearInterval(restTimer);
    $("rest").classList.remove("hidden", "over", "counting-up");
    if (!roundDone) {
      $("rest").classList.add("counting-up");
      // Mid-superset: no rest, just point at the partner exercise and count up.
      const t0 = Date.now();
      $("rest-label").textContent = "Superset. Next: " + next;
      const up = () => { const a = Math.round((Date.now() - t0) / 1000); $("rest-time").textContent = Math.floor(a / 60) + ":" + String(a % 60).padStart(2, "0"); };
      up();
      restTimer = setInterval(up, 500);
      return;
    }
    const ok = partners.every((x) => si >= x.sets.length || x.sets[si] >= x.goal);
    // His own rest length, set with the -15/+15 buttons, wins over the program's.
    const secs = load(K.restSecs, null) || e.rest_seconds || (e.group && partners.length > 1 ? programRest() : ok ? rs.after_success ?? 90 : rs.after_failure ?? 300);
    restStart = Date.now(); restLen = secs; restEnd = restStart + secs * 1000; restBeeped = false; restNext = next;
    $("rest-label").textContent = (ok || partners.length > 1 ? "Rest" : "Missed reps, rest longer") + ". Next: " + next;
    restTick();
    restTimer = setInterval(restTick, 500);
  }
  function restTick() {
    const left = Math.round((restEnd - Date.now()) / 1000);
    $("rest-time").textContent = (left < 0 ? "+" : "") + clock(Math.abs(left));
    if (left <= 0 && !restBeeped) {
      restBeeped = true;
      $("rest").classList.add("over");
      $("rest-label").textContent = "Go" + (restNext ? ". " + restNext : "");
      beep();
    }
  }
  // Changes this rest by 15 seconds and keeps the new length for every rest after it.
  function adjustRest(d) {
    if (!restEnd || $("rest").classList.contains("counting-up")) return;
    restLen = Math.min(600, Math.max(15, restLen + d));
    restEnd = restStart + restLen * 1000;
    save(K.restSecs, restLen);
    if (restEnd > Date.now() && restBeeped) {
      restBeeped = false;
      $("rest").classList.remove("over");
      $("rest-label").textContent = "Rest. Next: " + restNext;
    }
    restTick();
    toast("Rest " + clock(restLen));
  }
  $("rest-minus").addEventListener("click", () => adjustRest(-15));
  $("rest-plus").addEventListener("click", () => adjustRest(15));
  // Pad the page by the dock's height so nothing scrolls under the timer or the buttons.
  new ResizeObserver(() => document.documentElement.style.setProperty("--dock-h", $("dock").offsetHeight + "px")).observe($("dock"));
  function stopRest() { clearInterval(restTimer); restEnd = 0; $("rest").classList.add("hidden"); }
  $("rest-close").addEventListener("click", stopRest);

  let audio = null;
  function unlockAudio() {
    try {
      if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === "suspended") audio.resume();
    } catch {}
  }
  function beep() {
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    if (!audio) return;
    [0, 0.35].forEach((t) => {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.25, audio.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + t + 0.25);
      o.connect(g).connect(audio.destination);
      o.start(audio.currentTime + t);
      o.stop(audio.currentTime + t + 0.3);
    });
  }

  let wakeLock = null;
  async function keepAwake() {
    try { if ("wakeLock" in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => (wakeLock = null)); } } catch {}
  }

  // ---------- sheets ----------
  function openSheet(title, html, bind) {
    $("sheet-title").textContent = title;
    $("sheet-body").innerHTML = html;
    $("sheet").classList.remove("hidden");
    if (bind) bind($("sheet-body"));
  }
  function closeSheet() { $("sheet").classList.add("hidden"); $("sheet-body").innerHTML = ""; }
  $("sheet-close").addEventListener("click", closeSheet);
  $("sheet").addEventListener("click", (ev) => { if (ev.target.id === "sheet") closeSheet(); });

  function editWeight(ei) {
    const e = session.exercises[ei];
    const step = exCfg(e.exercise).roundTo;
    openSheet(e.name,
      '<p class="hint">Weight for this session only. To change your program, ask Claude or Grok.</p>' +
      '<input id="wt" class="field" type="number" inputmode="decimal" step="any" value="' + (e.weight ?? "") + '">' +
      '<div class="btn-row"><button class="pill" data-d="-' + step + '">−' + step + '</button><button class="pill" data-d="' + step + '">+' + step + "</button></div>" +
      '<div class="btn-row"><button class="pill primary" id="wt-save">Use this weight</button></div>',
      (body) => {
        body.querySelectorAll("[data-d]").forEach((b) => b.addEventListener("click", () => {
          const f = $("wt");
          f.value = Math.max(0, (Number(f.value) || 0) + Number(b.dataset.d));
        }));
        $("wt-save").addEventListener("click", () => {
          const v = $("wt").value.trim();
          e.weight = v === "" ? null : Number(v);
          e.weight_at = isoLocal();
          touch();
          closeSheet();
          render();
        });
      });
  }

  $("btn-note").addEventListener("click", () => {
    openSheet("Note",
      '<textarea id="note" class="field" placeholder="How did it go?">' + esc(session.note) + "</textarea>" +
      '<div class="btn-row"><button class="pill primary" id="note-save">Save note</button></div>',
      () => $("note-save").addEventListener("click", () => {
        session.note = $("note").value;
        if (session.note) touch(); else save(K.session, session);
        closeSheet();
        render();
      }));
  });

  $("btn-title").addEventListener("click", () => {
    if (!program) return;
    const queue = workoutQueue();
    const keys = queue.concat(Object.keys(program.workouts).filter((k) => !queue.includes(k)));
    const next = nextWorkoutKey();
    const warn = session.touched ? '<p class="hint danger">Switching discards the sets tapped so far.</p>' : "";
    openSheet("Choose workout", warn + '<div class="list">' +
      keys.map((k) => '<button data-k="' + esc(k) + '"><span>' + esc(program.workouts[k].name || k) +
        '<span class="meta"> - ' + (lastDone(k) ? shortDate(lastDone(k)) + " last" : "not done yet") + "</span>" +
        (program.workouts[k].placeholder ? '<span class="tag">placeholder</span>' : "") + "</span>" +
        (k === session.workout ? '<span class="check">✓</span>' : k === next ? '<span class="meta">next</span>' : "") + "</button>").join("") +
      "</div>",
      (body) => body.querySelectorAll("[data-k]").forEach((b) => b.addEventListener("click", () => {
        session = buildSession(b.dataset.k);
        session.chosen = true;
        save(K.session, session);
        stopRest();
        closeSheet();
        render();
      })));
  });

  $("btn-start").addEventListener("click", () => {
    unlockAudio();
    keepAwake();
    touch(true);
    render();
  });

  $("btn-finish").addEventListener("click", () => {
    if (!session.touched || session.exercises.every((e) => e.sets.every((r) => r == null))) return toast("Tap a set first");
    const open = session.exercises.reduce((n, e) => n + e.sets.filter((r) => r == null).length, 0);
    const msg = open ? '<p class="hint">' + open + " set" + (open > 1 ? "s" : "") + " not tapped will be logged as 0 reps, which counts as a missed session for that lift.</p>" : '<p class="hint">Log this workout?</p>';
    openSheet("Finish " + session.name, msg + '<div class="btn-row"><button class="pill" id="fin-no">Keep going</button><button class="pill primary" id="fin-yes">Finish</button></div>',
      () => {
        $("fin-no").addEventListener("click", closeSheet);
        $("fin-yes").addEventListener("click", finishWorkout);
      });
  });

  function finishWorkout() {
    const entry = {
      id: "w-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      workout: session.workout,
      name: session.name,
      started_at: session.started_at,
      finished_at: isoLocal(),
      note: session.note || "",
      exercises: session.exercises.map((e) => ({
        exercise: e.exercise, name: e.name, weight: e.weight, target_reps: e.target_reps,
        ...(e.reps_min != null ? { reps_min: e.reps_min } : {}),
        ...(e.goal != null ? { goal: e.goal } : {}),
        ...(e.label ? { label: e.label } : {}),
        ...(e.timed ? { timed: true } : {}),
        ...(e.bodyweight ? { bodyweight: true } : {}),
        sets: e.sets.map((r) => (r == null ? 0 : r)),
      })),
      _pending: true,
    };
    log.workouts.push(entry);
    save(K.log, log);
    session = null;
    localStorage.removeItem(K.session);
    stopRest();
    closeSheet();
    if (wakeLock) wakeLock.release().catch(() => {});
    render();
    toast("Saved. Next: " + session.name);
    sync();
  }

  // ---------- history ----------
  $("btn-history").addEventListener("click", showHistory);
  function showHistory() {
    const items = sortedLog().reverse();
    const html = items.length ? '<div class="list">' + items.map((w) => {
      const mins = w.started_at ? Math.round((new Date(w.finished_at) - new Date(w.started_at)) / 60000) : null;
      return '<button class="hist-item" data-id="' + esc(w.id) + '"><div class="row1"><span>' + esc(w.name) + "</span>" +
        '<span class="meta">' + esc(fmtDay(w.finished_at)) + (mins != null ? " · " + mins + "m" : "") + (w._pending && DBX.connected() ? " · not synced" : "") + "</span></div>" +
        w.exercises.map((e) => '<div class="hist-ex">' + esc(e.name) + (e.timed || e.weight == null ? "" : " " + esc(fmtW(e.weight))) + " · " + e.sets.map((x) => x + (e.timed ? "s" : "")).join("/") + "</div>").join("") +
        (w.note ? '<div class="hist-ex">“' + esc(w.note) + "”</div>" : "") + "</button>";
    }).join("") + "</div>" : '<p class="hint">No workouts logged yet.</p>';
    openSheet("History", html, (body) => body.querySelectorAll("[data-id]").forEach((b) => b.addEventListener("click", () => confirmDelete(b.dataset.id))));
  }
  function confirmDelete(id) {
    const w = log.workouts.find((x) => x.id === id);
    if (!w) return;
    openSheet("Delete workout?", '<p class="hint">' + esc(w.name) + ", " + esc(fmtDay(w.finished_at)) + ". This removes it from the log and changes the next weights.</p>" +
      '<div class="btn-row"><button class="pill" id="del-no">Cancel</button><button class="pill danger" id="del-yes">Delete</button></div>',
      () => {
        $("del-no").addEventListener("click", showHistory);
        $("del-yes").addEventListener("click", () => {
          log.workouts = log.workouts.filter((x) => x.id !== id);
          save(K.log, log);
          if (!w._pending) save(K.deleted, [...load(K.deleted, []), id]);
          if (!session || !session.touched) session = null;
          render();
          showHistory();
          sync();
        });
      });
  }

  // ---------- settings and Dropbox ----------
  $("btn-settings").addEventListener("click", showSettings);
  function showSettings() {
    let html = "";
    if (!DBX.enabled()) {
      html += '<div class="banner">Local mode. No Dropbox app key is set in config.js, so workouts stay in this browser only.</div>';
    } else if (!DBX.connected()) {
      html += '<p class="hint">Connect once. Dropbox will show a code; copy it, come back here, and paste it.</p>' +
        '<div class="btn-row"><a class="pill primary" id="dbx-open" target="_blank" rel="noopener" style="text-decoration:none">1. Open Dropbox</a></div>' +
        '<input id="dbx-code" class="field" style="margin-top:12px" placeholder="2. Paste the code here" autocomplete="off" autocapitalize="off">' +
        '<div class="btn-row"><button class="pill primary" id="dbx-done">3. Connect</button></div>';
    } else {
      const last = load(K.lastSync, null);
      html += '<div class="list"><div><span>Dropbox</span><span class="meta">' +
        (syncState === "error" ? "Error: " + esc(syncError) : syncState === "busy" ? "Syncing…" : last ? "Synced " + esc(new Date(last).toLocaleString()) : "Connected") +
        "</span></div></div>" +
        '<div class="btn-row"><button class="pill primary" id="dbx-sync">Sync now</button></div>';
    }
    const mine = load(K.restSecs, null);
    html += '<div class="list" style="margin-top:18px"><div><span>Rest between rounds</span><span class="meta">' +
      clock(mine || programRest()) + (mine ? " (yours)" : " (program)") + "</span></div>" +
      (mine ? '<button id="rest-reset"><span style="color:var(--accent)">Use program rest (' + clock(programRest()) + ")</span></button>" : "") +
      "</div>" + '<p class="hint">Change it with −15 / +15 on the rest timer.</p>';
    html += '<div class="list" style="margin-top:18px">' +
      '<button id="discard"><span class="danger">Discard current workout</span></button>' +
      (DBX.connected() ? '<button id="dbx-off"><span class="danger">Disconnect Dropbox</span></button>' : "") +
      "</div>" +
      '<p class="hint">Version ' + VERSION + ". Program: " + esc(load(K.programName, "built-in default")) + " in Dropbox/Apps/LiftTracker" +
      (load(K.programWarning, "") ? '. <span class="danger">' + esc(load(K.programWarning, "")) + "</span>" : "") + ".</p>";
    openSheet("Settings", html, () => {
      const on = (id, fn) => $(id) && $(id).addEventListener("click", fn);
      // A real link, prepared before the tap: Safari blocks tabs opened after an async step.
      if ($("dbx-open")) DBX.startAuth().then((url) => { if ($("dbx-open")) $("dbx-open").href = url; });
      on("dbx-done", async () => {
        const code = $("dbx-code").value;
        if (!code.trim()) return toast("Paste the code first");
        try { await DBX.finishAuth(code); toast("Connected"); closeSheet(); await sync(); } catch (e) { toast(e.message, 5000); }
      });
      on("dbx-sync", async () => { closeSheet(); await sync(true); });
      on("dbx-off", () => { DBX.disconnect(); closeSheet(); render(); toast("Disconnected"); });
      on("rest-reset", () => { localStorage.removeItem(K.restSecs); closeSheet(); toast("Rest " + clock(programRest())); });
      on("discard", () => { session = null; localStorage.removeItem(K.session); stopRest(); closeSheet(); render(); });
    });
  }

  function mergeLogs(remote, local, deleted) {
    const byId = new Map();
    for (const w of remote?.workouts || []) byId.set(w.id, w);
    for (const w of local.workouts) if (!byId.has(w.id)) byId.set(w.id, w);
    for (const id of deleted) byId.delete(id);
    const workouts = [...byId.values()].map(({ _pending, ...w }) => w)
      .sort((a, b) => new Date(a.finished_at) - new Date(b.finished_at));
    return { schema_version: 1, workouts };
  }

  let syncing = null;
  function sync(loud) {
    if (!DBX.connected() || !navigator.onLine) { renderSyncDot(); return Promise.resolve(); }
    if (!syncing) syncing = doSync(loud).finally(() => (syncing = null));
    return syncing;
  }
  async function doSync(loud) {
    syncState = "busy"; renderSyncDot();
    try {
      // Program: the newest valid programs/program-*.json (agents only ever create new files there),
      // falling back to the legacy program.json. A broken file is skipped, never used.
      const skipped = [];
      let chosen = null;
      const files = (await DBX.listFolder("/programs"))
        .filter((f) => /^program-.+\.json$/i.test(f.name))
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const f of files.slice(0, 10)) {
        let d = null;
        try { d = await DBX.download(f.path); } catch (e) { skipped.push(f.name + ": " + e.message); continue; }
        if (!d) continue;
        const problem = validateProgram(d.data);
        if (problem) { skipped.push(f.name + ": " + problem); continue; }
        chosen = { data: d.data, name: f.name };
        break;
      }
      if (!chosen) {
        let p = await DBX.download("/program.json");
        if (!p) {
          const def = program || (await loadDefaultProgram());
          try { await DBX.upload("/program.json", def, null); } catch (e) { if (!e.conflict) throw e; }
          p = { data: def };
        }
        const problem = validateProgram(p.data);
        if (problem) skipped.push("program.json: " + problem);
        else chosen = { data: p.data, name: "program.json" };
      }
      const warning = skipped.length ? "Skipped " + skipped.join("; ") : "";
      save(K.programWarning, warning);
      if (warning) toast(warning + (chosen ? ". Using " + chosen.name : ". Kept the last good program"), 7000);
      if (chosen) {
        program = chosen.data;
        save(K.program, program);
        save(K.programName, chosen.name);
      }

      // log.json: the phone is the only writer. Merge by id, upload against the rev just read.
      for (let attempt = 0; attempt < 3; attempt++) {
        const remote = await DBX.download("/log.json");
        const deleted = load(K.deleted, []);
        const merged = mergeLogs(remote && remote.data, log, deleted);
        const remoteIds = new Set((remote?.data?.workouts || []).map((w) => w.id));
        const need = !remote || log.workouts.some((w) => !remoteIds.has(w.id)) || deleted.some((id) => remoteIds.has(id));
        if (need) {
          try { await DBX.upload("/log.json", merged, remote ? remote.rev : null); } catch (e) { if (e.conflict) continue; throw e; }
        }
        log = merged;
        save(K.log, log);
        localStorage.removeItem(K.deleted);
        break;
      }
      save(K.lastSync, Date.now());
      syncState = "ok"; syncError = "";
      if (loud) toast("Synced");
    } catch (e) {
      syncState = "error"; syncError = e.message;
      if (loud || !/fetch/i.test(e.message)) toast(e.message, 5000);
    }
    render();
  }

  // ---------- boot ----------
  async function boot() {
    if (!program) {
      try { program = await loadDefaultProgram(); save(K.program, program); } catch { toast("Could not load the program"); }
    }
    render();
    sync();
    setInterval(renderElapsed, 15000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") { sync(); if (session && session.touched) keepAwake(); }
    });
    window.addEventListener("online", () => sync());
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  // Exposed for tests in the browser console.
  window.LT = { weightFor: (id) => weightFor(id), nextWorkoutKey: () => nextWorkoutKey(), mergeLogs, validateProgram, version: VERSION,
    sync: () => sync(true), session: () => session };
  boot();
})();

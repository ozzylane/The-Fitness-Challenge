/* The Fitness Challenge — 365-day progressive group tracker.
 * With supabase-config.js filled in, state lives in a shared Supabase DB and
 * localStorage is only a cache; otherwise it runs local-only. */

const STORAGE_KEY = "pushup-challenge:v1";
const TOTAL_DAYS = 365;
const PLAN_WEEKS = 52;
const CHALLENGE_START = "2026-09-01"; // official Day 1

const DEFAULT_STATE = () => ({
  people: [],   // [{ id, name, since: "YYYY-MM-DD" }]
  entries: [],  // [{ id, personId, date: "YYYY-MM-DD", reps }]
  // Day-completed check-ins: { [personId]: { "YYYY-MM-DD": true } }
  checkins: {},
  // Penalty payments recorded against what people owe: [{ id, personId, amount, date, note }]
  payments: [],
  // penalty: $ owed for each missed (non-Sunday, in-window) day with no check-in.
  config: { start: CHALLENGE_START, penalty: 20 },
});

/* ---------- the year plan ----------
 * A fixed, cumulative 52-week progression. Each exercise is "introduced" on a
 * given week at a starting amount, then ramps as slowly as possible up to 100
 * by week 52. Weeks 1-3 hold at the intro amounts:
 *   Week 1: 20 push-ups
 *   Week 2: + 10 sit-ups
 *   Week 3: + 10 squats
 * The daily prescription is cumulative — you do every exercise that's in play. */
const EXERCISES = [
  { key: "pushups", label: "Push-ups", intro: 1, base: 20 },
  { key: "situps", label: "Sit-ups", intro: 2, base: 10 },
  { key: "squats", label: "Squats", intro: 3, base: 10 },
];
const PLAN_TARGET = 100; // where every exercise lands by week 52
const PLAN_HOLD_WEEK = 3; // intro amounts hold through this week, then ramp

function planForWeek(week) {
  const w = Math.max(1, Math.min(PLAN_WEEKS, Math.round(week)));
  const out = {};
  for (const ex of EXERCISES) {
    if (w < ex.intro) {
      out[ex.key] = 0;
    } else if (w <= PLAN_HOLD_WEEK) {
      out[ex.key] = ex.base;
    } else {
      // linear ramp base -> PLAN_TARGET across weeks PLAN_HOLD_WEEK..PLAN_WEEKS
      const t = (w - PLAN_HOLD_WEEK) / (PLAN_WEEKS - PLAN_HOLD_WEEK);
      out[ex.key] = Math.round(ex.base + (PLAN_TARGET - ex.base) * t);
    }
  }
  return out;
}

/** Total reps prescribed per day for a given week (sum of all exercises). */
function planTotal(week) {
  const p = planForWeek(week);
  return EXERCISES.reduce((s, ex) => s + p[ex.key], 0);
}

/** Short human string, e.g. "20 push-ups + 10 sit-ups + 10 squats". */
function planText(week) {
  const p = planForWeek(week);
  return EXERCISES.filter((ex) => p[ex.key] > 0)
    .map((ex) => `${p[ex.key]} ${ex.label.toLowerCase()}`)
    .join(" + ");
}

// Roster, alphabetical. Seeded on first run (or into an untouched save).
const SEED_PEOPLE = [
  "Adeeb", "Alen", "Antonio", "Blake", "Carlos", "Drew", "Eileen", "Jeff",
  "Jim", "Johnny", "Jorge", "Kati", "Mo", "Ozzy", "Rafael", "Simon", "Vince",
];

function seedRoster(startDate) {
  return SEED_PEOPLE.map((name) => ({ id: uid(), name, since: startDate }));
}

function seededState() {
  const s = DEFAULT_STATE();
  s.people = seedRoster(s.config.start);
  return s;
}

let state = load();
save();

/* ---------- shared backend (Supabase) ----------
 * When supabase-config.js holds real values, all data reads/writes go to a
 * shared Postgres DB so every visitor sees everyone's check-ins. Otherwise
 * the app runs local-only against localStorage (current behaviour). */

const SB_URL = String((typeof window !== "undefined" && window.SUPABASE_URL) || "").trim();
const SB_KEY = String((typeof window !== "undefined" && window.SUPABASE_ANON_KEY) || "").trim();
let SB = null;

function hasBackend() {
  return !!SB;
}

function initSupabase() {
  const configured =
    SB_URL && SB_KEY && !SB_URL.includes("YOUR-") && !SB_KEY.includes("YOUR-");
  if (!configured) return null;
  if (!window.supabase || !window.supabase.createClient) {
    console.warn("supabase-js did not load; running local-only.");
    return null;
  }
  try {
    return window.supabase.createClient(SB_URL, SB_KEY, {
      auth: { persistSession: false },
    });
  } catch (e) {
    console.warn("Supabase init failed; running local-only.", e);
    return null;
  }
}

/** Fetch every row of a table. PostgREST caps one response at 1000 rows, so
 *  anything bigger (check-ins passed that in Nov 2026) silently lost its
 *  newest rows unless we page through. */
async function selectAll(table, cols) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const r = await SB.from(table).select(cols).order("id").range(from, from + PAGE - 1);
    if (r.error) throw r.error;
    const batch = r.data || [];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }
  return rows;
}

/** Pull the whole shared state from Supabase into our in-memory shape. */
async function backendLoad() {
  const [cfg, ppl, chkRows, payRows] = await Promise.all([
    SB.from("config").select("*").eq("id", 1).maybeSingle(),
    SB.from("participants").select("id,name,since,quit_date"),
    selectAll("checkins", "participant_id,day"),
    selectAll("payments", "id,participant_id,amount,day,note"),
  ]);
  for (const r of [cfg, ppl]) if (r.error) throw r.error;

  const config = cfg.data
    ? { start: cfg.data.start_date, penalty: cfg.data.penalty }
    : { start: CHALLENGE_START, penalty: 20 };

  const people = (ppl.data || []).map((p) => {
    const rec = { id: p.id, name: p.name, since: p.since };
    if (p.quit_date) rec.quitDate = p.quit_date;
    return rec;
  });

  const checkins = {};
  for (const c of chkRows) {
    if (!checkins[c.participant_id]) checkins[c.participant_id] = {};
    checkins[c.participant_id][c.day] = true;
  }

  const payments = payRows.map((p) => ({
    id: p.id,
    personId: p.participant_id,
    amount: p.amount,
    date: p.day,
    note: p.note || "",
  }));

  return { people, entries: [], checkins, payments, config };
}

let refreshTimer = null;
async function backendRefresh() {
  if (!hasBackend()) return;
  try {
    state = await backendLoad();
    save(); // keep a local cache for instant paint / offline read
    render();
    setSyncStatus("synced");
  } catch (e) {
    console.warn("backend refresh failed", e);
    setSyncStatus("offline");
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(backendRefresh, 250);
}

function subscribeRealtime() {
  SB.channel("challenge")
    .on("postgres_changes", { event: "*", schema: "public" }, scheduleRefresh)
    .subscribe((status) => {
      if (status === "SUBSCRIBED") {
        setSyncStatus("synced");
        // Fires on every (re)join. Realtime doesn't replay what happened while
        // a sleeping phone was disconnected, so pull the board fresh.
        scheduleRefresh();
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        setSyncStatus("offline");
      }
    });
}

/** Report a failed write and pull the authoritative state back. */
function syncFail(err) {
  console.warn("shared-board write failed", err);
  setSyncStatus("offline");
  backendRefresh();
}

/** Fire a Supabase write and reconcile on error. `q` is a PostgREST builder. */
function push(q) {
  if (!hasBackend()) return Promise.resolve();
  return Promise.resolve(q).then((r) => {
    if (r && r.error) syncFail(r.error);
    return r;
  }, syncFail);
}

function setSyncStatus(kind) {
  const el = document.getElementById("sync-status");
  if (!el) return;
  const map = {
    connecting: ["connecting", "● Connecting to the shared board…"],
    synced: ["synced", "● Shared board — everyone's check-ins, live"],
    local: ["local", "● Local only — not shared (see SETUP.md)"],
    offline: ["offline", "● Offline — your latest change may not be saved"],
  };
  const [cls, text] = map[kind] || map.local;
  el.className = "sync-status " + cls;
  el.textContent = text;
}

/* ---------- persistence ---------- */

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return seededState();
    const parsed = JSON.parse(raw);
    const base = DEFAULT_STATE();
    const merged = { ...base, ...parsed };
    merged.config = { ...base.config, ...(parsed.config || {}) };
    merged.checkins = parsed.checkins && typeof parsed.checkins === "object" ? parsed.checkins : {};
    merged.payments = Array.isArray(parsed.payments) ? parsed.payments : [];
    // Migrate the old { goal: { start } } shape.
    if (!parsed.config && parsed.goal && parsed.goal.start) {
      merged.config.start = parsed.goal.start;
    }
    delete merged.goal;
    // Seed the roster if this save has never had anything entered in it.
    if (
      merged.people.length === 0 &&
      merged.entries.length === 0 &&
      Object.keys(merged.checkins).length === 0
    ) {
      merged.people = seedRoster(merged.config.start);
    }
    // Back-fill "since" for older saves: treat them as founding members.
    for (const p of merged.people) {
      if (!p.since) p.since = merged.config.start;
    }
    // Snap not-yet-started saves to the official start date.
    const noActivity =
      Object.keys(merged.checkins).length === 0 && merged.payments.length === 0;
    if (noActivity && merged.config.start !== CHALLENGE_START) {
      const old = merged.config.start;
      merged.config.start = CHALLENGE_START;
      for (const p of merged.people) {
        if (!p.since || p.since === old) p.since = CHALLENGE_START;
      }
    }
    return merged;
  } catch (err) {
    console.warn("Could not read saved data, starting fresh.", err);
    return seededState();
  }
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    alert("Could not save data: " + err.message);
  }
}

/* ---------- date / challenge math ---------- */

function todayStr(d = new Date()) {
  const tz = d.getTimezoneOffset() * 60000;
  return new Date(d - tz).toISOString().slice(0, 10);
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** 1 on the start date, 0 or negative before it, > TOTAL_DAYS once finished. */
function challengeDay(dateStr = todayStr()) {
  const start = new Date(state.config.start + "T00:00:00");
  const now = new Date(dateStr + "T00:00:00");
  return Math.floor((now - start) / 86400000) + 1;
}

function challengeWeek(day = challengeDay()) {
  return Math.max(1, Math.ceil(day / 7));
}

/** Sort: people still in first, dropouts at the bottom; A–Z within each group. */
function activeFirstByName(a, b) {
  return Number(!!a.quitDate) - Number(!!b.quitDate) || a.name.localeCompare(b.name);
}

function isQuit(personId) {
  const p = state.people.find((x) => x.id === personId);
  return !!(p && p.quitDate);
}

/** Participants still in the challenge (not dropped out). */
function activePeople() {
  return state.people.filter((p) => !p.quitDate);
}

/** Sunday is a rest day — no activity, cells blocked out. */
function isSunday(dateStr) {
  return new Date(dateStr + "T00:00:00").getDay() === 0;
}

function ymd(year, monthIdx, day) {
  return `${year}-${String(monthIdx + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function daysInMonth(year, monthIdx) {
  return new Date(year, monthIdx + 1, 0).getDate();
}

function isActive(day = challengeDay()) {
  return day >= 1 && day <= TOTAL_DAYS;
}

function personName(id) {
  const p = state.people.find((x) => x.id === id);
  return p ? p.name : "(removed)";
}

/* ---------- check-ins ---------- */

function isChecked(personId, dateStr) {
  return !!(state.checkins[personId] && state.checkins[personId][dateStr]);
}

function setCheckin(personId, dateStr, val) {
  if (val) {
    if (!state.checkins[personId]) state.checkins[personId] = {};
    state.checkins[personId][dateStr] = true;
  } else if (state.checkins[personId]) {
    delete state.checkins[personId][dateStr];
    if (Object.keys(state.checkins[personId]).length === 0) delete state.checkins[personId];
  }
}

function toggleCheckin(personId, dateStr) {
  // A check-in is final: nobody can uncheck it from the app (people were
  // unchecking each other). Mistakes get fixed by the admin in the database.
  if (isChecked(personId, dateStr)) {
    alert(`${personName(personId)} is checked in for ${dateStr}. Check-ins are locked once made.`);
    return;
  }
  setCheckin(personId, dateStr, true);
  save();
  render();
  if (hasBackend()) {
    push(
      SB.from("checkins").upsert(
        { participant_id: personId, day: dateStr },
        { onConflict: "participant_id,day", ignoreDuplicates: true }
      )
    );
  }
}

function checkinCount(personId, fromStr, toStr) {
  const days = state.checkins[personId] || {};
  return Object.keys(days).filter((d) => d >= fromStr && d <= toStr).length;
}

/** Consecutive completed days ending today; Sundays are skipped, not counted. */
function checkinStreak(personId) {
  const cur = new Date(todayStr() + "T00:00:00");
  const back = () => cur.setDate(cur.getDate() - 1);
  if (cur.getDay() === 0) back();
  if (!isChecked(personId, todayStr(cur))) {
    back();
    if (cur.getDay() === 0) back();
  }
  let streak = 0;
  while (challengeDay(todayStr(cur)) >= 1) {
    if (cur.getDay() === 0) { back(); continue; }
    if (!isChecked(personId, todayStr(cur))) break;
    streak += 1;
    back();
  }
  return streak;
}

/* ---------- penalties ---------- */

function penaltyPerDay() {
  const p = Number(state.config.penalty);
  return Number.isFinite(p) && p >= 0 ? p : 20;
}

/** The date penalties start counting for a person: their join date, or the
 *  challenge start if that's later — whichever means they were "in". */
function penaltyStartFor(personId) {
  const person = state.people.find((p) => p.id === personId);
  const since = person && person.since ? person.since : state.config.start;
  return since > state.config.start ? since : state.config.start;
}

/** Past days (not today, not future) that were missed: in the challenge window,
 *  not a Sunday, and with no check-in. Stops accruing on the day someone quits. */
function missedDaysFor(personId) {
  const today = todayStr();
  const person = state.people.find((p) => p.id === personId);
  const stop = person && person.quitDate && person.quitDate < today ? person.quitDate : today;
  const cur = new Date(penaltyStartFor(personId) + "T00:00:00");
  const end = new Date(stop + "T00:00:00"); // the stop day itself is not counted
  let missed = 0;
  while (cur < end) {
    const ds = todayStr(cur);
    const cd = challengeDay(ds);
    if (cd >= 1 && cd <= TOTAL_DAYS && !isSunday(ds) && !isChecked(personId, ds)) {
      missed += 1;
    }
    cur.setDate(cur.getDate() + 1);
  }
  return missed;
}

function owedBy(personId) {
  return missedDaysFor(personId) * penaltyPerDay();
}

function paidBy(personId) {
  return state.payments
    .filter((p) => p.personId === personId)
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
}

function outstandingBy(personId) {
  return owedBy(personId) - paidBy(personId);
}

function money(n) {
  const v = Math.round(Number(n) || 0);
  return (v < 0 ? "-$" : "$") + fmt(Math.abs(v));
}

/* ---------- rendering ---------- */

function render() {
  renderPeopleSelects();
  renderBanner();
  renderTeamStats();
  renderTodayProgress();
  renderYearPlan();
  renderGrid();
  renderPenalties();
  renderLeaderboard();
  renderPeopleList();
}

function renderBanner() {
  const el = document.getElementById("banner");
  const day = challengeDay();

  if (day < 1) {
    const starts = 1 - day;
    el.className = "banner pre";
    el.innerHTML = `
      <div class="banner-top">Challenge starts in ${starts} day${starts === 1 ? "" : "s"}</div>
      <div class="banner-mission">Week 1 &middot; <strong>${planText(1)}</strong> per day</div>
      <div class="year-bar"><span style="width:0%"></span></div>
      <div class="banner-sub">Day 1 is ${state.config.start} &middot; goal: ${PLAN_TARGET} / ${PLAN_TARGET} / ${PLAN_TARGET} by week ${PLAN_WEEKS}</div>`;
    return;
  }

  if (day > TOTAL_DAYS) {
    el.className = "banner done";
    el.innerHTML = `
      <div class="banner-top">&#127937; Challenge complete &middot; ${TOTAL_DAYS} / ${TOTAL_DAYS} days</div>
      <div class="banner-mission">You made it &mdash; <strong>${planText(PLAN_WEEKS)}</strong> a day</div>
      <div class="year-bar"><span style="width:100%"></span></div>`;
    return;
  }

  const week = Math.min(PLAN_WEEKS, challengeWeek(day));
  const left = TOTAL_DAYS - day;
  const pct = (day / TOTAL_DAYS) * 100;
  const dayOfWeek = ((day - 1) % 7) + 1;

  // what next week adds on top of this week
  const nowP = planForWeek(week);
  const nextP = planForWeek(week + 1);
  const adds = EXERCISES.map((ex) => {
    const d = nextP[ex.key] - nowP[ex.key];
    return d > 0 ? `+${d} ${ex.label.toLowerCase()}` : null;
  }).filter(Boolean);
  const nextLine =
    week >= PLAN_WEEKS
      ? `final week &middot; goal reached`
      : adds.length
      ? `next week: ${adds.join(", ")}`
      : `next week: same as this week`;

  el.className = "banner";
  el.innerHTML = `
    <div class="banner-top">
      <span class="day-num">Day ${day}</span><span class="day-of"> of ${TOTAL_DAYS}</span>
      <span class="banner-count">${left} day${left === 1 ? "" : "s"} left</span>
    </div>
    <div class="banner-mission">Week ${week} &middot; <strong>${planText(week)}</strong> &mdash; every day</div>
    <div class="year-bar"><span style="width:${pct.toFixed(2)}%"></span></div>
    <div class="banner-sub">Day ${dayOfWeek} of 7 this week &middot; ${nextLine}</div>`;
}

function renderPeopleSelects() {
  const byName = (a, b) => a.name.localeCompare(b.name);
  const opt = (p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`;
  const activeOpts = activePeople().slice().sort(byName).map(opt).join("");

  const sel = document.getElementById("quit-who");
  if (sel) {
    const prev = sel.value;
    sel.innerHTML =
      activeOpts || `<option value="" disabled selected>No active participants</option>`;
    if (prev && activePeople().some((p) => p.id === prev)) sel.value = prev;
  }
}

function renderTeamStats() {
  const active = activePeople();
  const dropped = state.people.length - active.length;
  const start = state.config.start;
  const today = todayStr();

  const totalDone = state.people.reduce((s, p) => s + checkinCount(p.id, start, today), 0);
  document.getElementById("stat-team-total").textContent = fmt(totalDone);

  document.getElementById("stat-participants").innerHTML =
    active.length + (dropped ? ` <span class="stat-sub">(${dropped} out)</span>` : "");

  const bestStreak = active.reduce((m, p) => Math.max(m, checkinStreak(p.id)), 0);
  document.getElementById("stat-today-total").textContent = bestStreak ? bestStreak + "🔥" : "0";

  const checkedInEl = document.getElementById("stat-checkedin");
  if (active.length === 0) {
    checkedInEl.textContent = "—";
  } else {
    const checked = active.filter((p) => isChecked(p.id, todayStr())).length;
    checkedInEl.textContent = `${checked}/${active.length}`;
  }

  const outstanding = state.people.reduce((s, p) => s + Math.max(0, outstandingBy(p.id)), 0);
  document.getElementById("stat-pot").textContent = money(outstanding);
}

function renderTodayProgress() {
  const day = challengeDay();
  const active = activePeople();
  const detail = document.getElementById("goal-detail");
  const fill = document.getElementById("progress-fill");

  if (!isActive(day)) {
    detail.textContent = day < 1 ? "Challenge hasn't started yet" : "Challenge complete";
    fill.style.width = day < 1 ? "0%" : "100%";
    return;
  }
  if (isSunday(todayStr())) {
    detail.textContent = "Sunday — rest day";
    fill.style.width = "0%";
    return;
  }
  const done = active.filter((p) => isChecked(p.id, todayStr())).length;
  const total = Math.max(1, active.length);
  const pct = (done / total) * 100;
  detail.textContent = `${done} / ${active.length} checked in — today's workout: ${planText(
    Math.min(PLAN_WEEKS, challengeWeek(day))
  )}`;
  fill.style.width = pct.toFixed(1) + "%";
}

function renderYearPlan() {
  const tbody = document.getElementById("year-plan-rows");
  if (!tbody) return;
  const day = challengeDay();
  const curWeek = day >= 1 && day <= TOTAL_DAYS ? Math.min(PLAN_WEEKS, challengeWeek(day)) : 0;

  let rows = "";
  for (let w = 1; w <= PLAN_WEEKS; w++) {
    const p = planForWeek(w);
    const prev = w > 1 ? planForWeek(w - 1) : { pushups: 0, situps: 0, squats: 0 };
    const cell = (ex) => {
      const v = p[ex.key];
      const up = v > prev[ex.key];
      return `<td class="${v === 0 ? "muted" : ""}${up ? " bump" : ""}">${v || "—"}</td>`;
    };
    rows += `<tr class="${w === curWeek ? "cur" : ""}">
      <td class="pt-name">Week ${w}${w === curWeek ? " &larr; now" : ""}</td>
      ${EXERCISES.map(cell).join("")}
      <td>${planTotal(w)}</td>
    </tr>`;
  }
  tbody.innerHTML = rows;
}

/* Month being shown in the check-in grid (not persisted). */
let gridYear, gridMonth;
(function initGridMonth() {
  const t = todayStr();
  gridYear = Number(t.slice(0, 4));
  gridMonth = Number(t.slice(5, 7)) - 1;
})();

function renderGrid() {
  const table = document.getElementById("checkgrid");
  const label = document.getElementById("month-label");
  label.textContent = new Date(gridYear, gridMonth, 1).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });

  if (state.people.length === 0) {
    table.innerHTML = `<tbody><tr><td class="empty">Add participants to build the grid.</td></tr></tbody>`;
    return;
  }

  const today = todayStr();
  const dowLetter = ["Su", "M", "T", "W", "T", "F", "S"];
  const n = daysInMonth(gridYear, gridMonth);
  const days = [];
  for (let d = 1; d <= n; d++) {
    const ds = ymd(gridYear, gridMonth, d);
    const dow = new Date(gridYear, gridMonth, d).getDay();
    const cd = challengeDay(ds);
    days.push({
      d,
      ds,
      dow,
      sunday: dow === 0,
      future: ds > today,
      inWindow: cd >= 1 && cd <= TOTAL_DAYS,
      isToday: ds === today,
    });
  }

  let head = `<thead><tr><th class="corner">Participant</th>`;
  for (const day of days) {
    const cls = [day.sunday ? "blocked" : "", day.isToday ? "today-col" : ""].join(" ").trim();
    head += `<th class="${cls}"><span class="dnum">${day.d}</span><span class="dow">${
      dowLetter[day.dow]
    }</span></th>`;
  }
  head += `<th class="mtd" title="Days completed this month">✓</th></tr></thead>`;

  const people = state.people.slice().sort(activeFirstByName);
  let body = "<tbody>";
  for (const p of people) {
    let mtd = 0;
    const out = !!p.quitDate;
    body += `<tr class="${out ? "quit" : ""}"><th class="name" scope="row" title="${escapeHtml(
      p.name
    )}">${escapeHtml(p.name)}${out ? ` <span class="tag-out">OUT</span>` : ""}</th>`;
    const pStart = penaltyStartFor(p.id);
    for (const day of days) {
      if (day.sunday) {
        body += `<td class="blocked" aria-hidden="true"></td>`;
        continue;
      }
      const done = isChecked(p.id, day.ds);
      if (done) mtd++;
      const clickable = day.inWindow && day.isToday && !out; // only today, only if still in
      const past = day.inWindow && !day.future && !day.isToday;
      const missed =
        past && !done && day.ds >= pStart && (!p.quitDate || day.ds < p.quitDate);
      const cls = [
        "cell",
        done ? "done" : "",
        day.isToday ? "today-col" : "",
        missed ? "missed" : "",
        clickable ? "" : "locked",
      ]
        .join(" ")
        .trim();
      const title = missed
        ? `${day.ds} · missed (${money(penaltyPerDay())})`
        : done
        ? `${day.ds} · done`
        : day.ds;
      const attrs = clickable
        ? ` role="button" tabindex="0" data-person="${p.id}" data-date="${day.ds}" title="${escapeHtml(
            p.name
          )} · ${day.ds}"`
        : ` title="${title}"`;
      body += `<td class="${cls}"${attrs}>${done ? "✓" : missed ? "✕" : ""}</td>`;
    }
    body += `<td class="mtd">${mtd}</td></tr>`;
  }
  body += "</tbody>";
  table.innerHTML = head + body;

  // Bring today into view when the month first opens (not on every check-in).
  const key = gridYear + "-" + gridMonth;
  if (key !== renderGrid._lastKey) {
    renderGrid._lastKey = key;
    const scroller = document.querySelector(".grid-scroll");
    const todayCell = table.querySelector("tbody .today-col");
    if (scroller && todayCell) {
      scroller.scrollLeft = Math.max(0, todayCell.offsetLeft - scroller.clientWidth / 2);
    }
  }
}

function shiftGridMonth(delta) {
  gridMonth += delta;
  while (gridMonth < 0) {
    gridMonth += 12;
    gridYear -= 1;
  }
  while (gridMonth > 11) {
    gridMonth -= 12;
    gridYear += 1;
  }
  renderGrid();
}

function renderPenalties() {
  const summary = document.getElementById("penalty-summary");
  const tbody = document.getElementById("penalty-rows");
  const payEl = document.getElementById("payments-list");
  const paySelect = document.getElementById("pay-who");

  const rows = state.people
    .map((p) => {
      const owed = owedBy(p.id);
      const paid = paidBy(p.id);
      return {
        id: p.id,
        name: p.name,
        quit: !!p.quitDate,
        missed: missedDaysFor(p.id),
        owed,
        paid,
        outstanding: owed - paid,
      };
    })
    .sort((a, b) => b.outstanding - a.outstanding || a.name.localeCompare(b.name));

  const totOwed = rows.reduce((s, r) => s + r.owed, 0);
  const totPaid = rows.reduce((s, r) => s + r.paid, 0);
  const totOut = rows.reduce((s, r) => s + Math.max(0, r.outstanding), 0);

  summary.innerHTML =
    `The pot: <strong>${money(totOwed)}</strong> penalties &middot; ` +
    `<strong>${money(totPaid)}</strong> collected &middot; ` +
    `<strong class="out">${money(totOut)}</strong> outstanding ` +
    `<span class="muted">(${money(penaltyPerDay())} per missed day)</span>`;

  if (state.people.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty">No participants yet.</td></tr>`;
  } else {
    tbody.innerHTML = rows
      .map(
        (r) => `
        <tr class="${r.quit ? "quit " : ""}${
          r.outstanding > 0 ? "owes" : r.owed > 0 ? "settled" : ""
        }">
          <td class="pt-name">${escapeHtml(r.name)}${
          r.quit ? ` <span class="tag-out">OUT</span>` : ""
        }</td>
          <td>${r.missed}</td>
          <td>${money(r.owed)}</td>
          <td>${money(r.paid)}</td>
          <td class="pt-out">${money(r.outstanding)}</td>
        </tr>`
      )
      .join("");
  }

  // payment recorder — participant dropdown
  const prev = paySelect.value;
  paySelect.innerHTML = state.people
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`)
    .join("");
  if (prev && state.people.some((p) => p.id === prev)) paySelect.value = prev;

  // recent payments
  const pays = state.payments
    .slice()
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, 30);
  payEl.innerHTML = pays.length
    ? pays
        .map(
          (p) => `
        <li>
          <span class="h-date">${p.date} · ${escapeHtml(personName(p.personId))}${
            p.note ? " · " + escapeHtml(p.note) : ""
          }</span>
          <span class="h-reps">${money(p.amount)}</span>
        </li>`
        )
        .join("")
    : `<li class="empty">No payments recorded yet.</li>`;
}

function renderLeaderboard() {
  const el = document.getElementById("leaderboard");
  if (state.people.length === 0) {
    el.innerHTML = `<li class="empty">No participants yet.</li>`;
    return;
  }
  const start = state.config.start;
  const today = todayStr();
  const rows = state.people
    .map((p) => ({
      id: p.id,
      name: p.name,
      quit: !!p.quitDate,
      done: checkinCount(p.id, start, today), // workout days completed
      missed: missedDaysFor(p.id),
      checkedToday: isChecked(p.id, todayStr()),
      streak: checkinStreak(p.id),
      outstanding: outstandingBy(p.id),
    }))
    // active first, then by days completed
    .sort(
      (a, b) =>
        Number(a.quit) - Number(b.quit) ||
        b.done - a.done ||
        a.missed - b.missed ||
        a.name.localeCompare(b.name)
    );

  const max = Math.max(1, rows[0].done);
  const medals = ["🥇", "🥈", "🥉"];
  let activeRank = 0;

  el.innerHTML = rows
    .map((r) => {
      const barPct = (r.done / max) * 100;
      const rank = r.quit ? "&nbsp;" : (activeRank++, medals[activeRank - 1] || `${activeRank}.`);
      const parts = [];
      if (r.quit) parts.push("dropped out");
      if (r.checkedToday) parts.push("✓ done today");
      if (r.streak > 1) parts.push(`${r.streak}🔥`);
      if (r.missed > 0) parts.push(`${r.missed} missed`);
      if (r.outstanding > 0) parts.push(`owes ${money(r.outstanding)}`);
      return `
      <li class="lb-row${r.checkedToday ? " hit" : ""}${r.quit ? " quit" : ""}">
        <span class="lb-rank">${rank}</span>
        <span class="lb-name">${escapeHtml(r.name)}</span>
        <span class="lb-bar"><span style="width:${barPct}%"></span></span>
        <span class="lb-total">${fmt(r.done)}</span>
        <span class="lb-meta muted">${parts.join(" · ")}</span>
      </li>`;
    })
    .join("");
}

function renderPeopleList() {
  const el = document.getElementById("people-list");
  if (state.people.length === 0) {
    el.innerHTML = `<li class="empty">No participants yet. Add up to ~15 people above.</li>`;
    return;
  }
  el.innerHTML = state.people
    .slice()
    .sort(activeFirstByName)
    .map((p) => {
      const out = !!p.quitDate;
      const label = out
        ? `${escapeHtml(p.name)} <span class="dropped">DROPPED OUT · ${p.quitDate}</span>`
        : escapeHtml(p.name);
      // No remove button: deleting a person takes their whole history with them,
      // and the shared DB refuses it anyway. Leaving is the quit flow below.
      const rightBtn = out
        ? `<button class="h-del readmit" data-readmit="${p.id}" title="Re-admit ${escapeHtml(
            p.name
          )}">↩</button>`
        : "";
      return `
      <li class="${out ? "quit" : ""}">
        <span class="h-date">${label}</span>
        <span class="h-reps" title="workout days completed">${fmt(
          checkinCount(p.id, state.config.start, todayStr())
        )}</span>
        ${rightBtn}
      </li>`;
    })
    .join("");
}

/* ---------- utils ---------- */

function fmt(n) {
  return Number(n).toLocaleString();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

/* ---------- actions ---------- */

function addPerson(name) {
  const trimmed = name.trim();
  if (!trimmed) return;
  if (state.people.some((p) => p.name.toLowerCase() === trimmed.toLowerCase())) {
    alert(`"${trimmed}" is already on the list.`);
    return;
  }
  const since = todayStr();
  if (hasBackend()) {
    push(
      SB.from("participants").insert({ name: trimmed, since }).select("id,name,since").single()
    ).then((r) => {
      if (r && r.data) {
        state.people.push({ id: r.data.id, name: r.data.name, since: r.data.since });
        save();
        render();
      }
    });
  } else {
    state.people.push({ id: uid(), name: trimmed, since });
    save();
    render();
  }
}

function quitPerson(personId) {
  const p = state.people.find((x) => x.id === personId);
  if (!p || p.quitDate) return;
  p.quitDate = todayStr();
  save();
  render();
  if (hasBackend())
    push(SB.from("participants").update({ quit_date: p.quitDate }).eq("id", personId));
}

function readmitPerson(personId) {
  const p = state.people.find((x) => x.id === personId);
  if (!p || !p.quitDate) return;
  if (!confirm(`Bring ${p.name} back into the challenge?`)) return;
  delete p.quitDate;
  save();
  render();
  if (hasBackend())
    push(SB.from("participants").update({ quit_date: null }).eq("id", personId));
}

function addPayment(personId, amount, note) {
  amount = Math.round(Number(amount));
  if (!personId || !state.people.some((p) => p.id === personId)) {
    alert("Pick a participant.");
    return;
  }
  if (!Number.isFinite(amount) || amount === 0) {
    alert("Enter a payment amount (use a negative number to correct a mistake).");
    return;
  }
  const row = { participant_id: personId, amount, day: todayStr(), note: (note || "").trim() };
  if (hasBackend()) {
    push(SB.from("payments").insert(row).select("id,participant_id,amount,day,note").single()).then(
      (r) => {
        if (r && r.data) {
          state.payments.push({
            id: r.data.id,
            personId: r.data.participant_id,
            amount: r.data.amount,
            date: r.data.day,
            note: r.data.note || "",
          });
          save();
          render();
        }
      }
    );
  } else {
    state.payments.push({ id: uid(), personId, amount, date: row.day, note: row.note });
    save();
    render();
  }
}

// Payments are never deleted (the shared DB refuses it — a stray tap on a phone
// once wiped a real $40). A wrong entry is corrected with a negative amount.

function exportJson() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `pushup-challenge-${todayStr()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function importJson(file) {
  if (hasBackend()) {
    alert(
      "This board is shared through Supabase — import is disabled so nobody wipes it by " +
        "accident. To bulk-load data, use the Supabase dashboard."
    );
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!Array.isArray(data.people)) {
        throw new Error("File doesn't look like a Fitness Challenge export.");
      }
      if (!confirm("Replace all current data with the imported file?")) return;
      const base = DEFAULT_STATE();
      state = { ...base, ...data, config: { ...base.config, ...(data.config || {}) } };
      if (!state.checkins || typeof state.checkins !== "object") state.checkins = {};
      if (!Array.isArray(state.payments)) state.payments = [];
      if (!Array.isArray(state.entries)) state.entries = [];
      for (const p of state.people) if (!p.since) p.since = state.config.start;
      delete state.goal;
      save();
      render();
    } catch (err) {
      alert("Import failed: " + err.message);
    }
  };
  reader.readAsText(file);
}

/* ---------- wire up ---------- */

document.getElementById("add-person-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = document.getElementById("person-name");
  addPerson(input.value);
  input.value = "";
  input.focus();
});

document.getElementById("people-list").addEventListener("click", (e) => {
  const re = e.target.closest("button[data-readmit]");
  if (re) readmitPerson(re.dataset.readmit);
});

/* quit the challenge */
document.getElementById("quit-btn").addEventListener("click", () => {
  const id = document.getElementById("quit-who").value;
  const person = state.people.find((p) => p.id === id);
  if (!person) {
    alert("Pick who's quitting first.");
    return;
  }
  if (person.quitDate) {
    alert(`${person.name} already dropped out.`);
    return;
  }
  const sure = confirm(
    `Are you sure you want to QUIT The Fitness Challenge?\n\n` +
      `This is permanent. "${person.name}" stays on the board marked DROPPED OUT, ` +
      `and any penalties owed up to today still stand.`
  );
  if (!sure) return;
  const typed = prompt(`Type "${person.name}" exactly to confirm you are dropping out:`);
  if (typed === null) return;
  if (typed.trim().toLowerCase() !== person.name.toLowerCase()) {
    alert("That didn't match your name — you're still in. Keep going.");
    return;
  }
  quitPerson(id);
  alert(`${person.name} has dropped out of The Fitness Challenge.`);
});

/* penalties */
document.getElementById("pay-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const who = document.getElementById("pay-who").value;
  const amt = document.getElementById("pay-amount").value;
  const note = document.getElementById("pay-note").value;
  addPayment(who, amt, note);
  document.getElementById("pay-amount").value = "";
  document.getElementById("pay-note").value = "";
});

/* check-in grid */
function handleGridActivate(e) {
  const cell = e.target.closest("td.cell[data-person]");
  if (!cell) return;
  if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault();
  toggleCheckin(cell.dataset.person, cell.dataset.date);
}
document.getElementById("checkgrid").addEventListener("click", handleGridActivate);
document.getElementById("checkgrid").addEventListener("keydown", handleGridActivate);
document.getElementById("month-prev").addEventListener("click", () => shiftGridMonth(-1));
document.getElementById("month-next").addEventListener("click", () => shiftGridMonth(1));
document.getElementById("month-today").addEventListener("click", () => {
  const t = todayStr();
  gridYear = Number(t.slice(0, 4));
  gridMonth = Number(t.slice(5, 7)) - 1;
  renderGrid._lastKey = null; // force re-scroll to today
  renderGrid();
});

/* settings dialog */
const goalDialog = document.getElementById("goal-dialog");
const cfgStart = document.getElementById("cfg-start");
const cfgPenalty = document.getElementById("cfg-penalty");

document.getElementById("edit-goal").addEventListener("click", () => {
  if (hasBackend()) {
    alert("The start date and penalty are managed by the admin in the Supabase dashboard.");
    return;
  }
  cfgStart.value = state.config.start;
  cfgPenalty.value = penaltyPerDay();
  goalDialog.showModal();
});

goalDialog.querySelector("form").addEventListener("submit", (e) => {
  // The form uses method="dialog"; it still closes itself after this handler.
  const action = e.submitter ? e.submitter.value : goalDialog.returnValue;
  if (action !== "save") return;
  const oldStart = state.config.start;
  const newStart = cfgStart.value || todayStr();
  state.config = {
    start: newStart,
    penalty: Math.max(0, Math.floor(Number(cfgPenalty.value)) || 0),
  };
  // Founding members (joined on the old Day 1) follow the start date when it moves.
  const moved = [];
  if (newStart !== oldStart) {
    for (const p of state.people) {
      if (!p.since || p.since === oldStart) {
        p.since = newStart;
        moved.push(p.id);
      }
    }
  }
  save();
  render();
  if (hasBackend()) {
    push(SB.from("config").update({ start_date: newStart, penalty: state.config.penalty }).eq("id", 1));
    for (const id of moved) push(SB.from("participants").update({ since: newStart }).eq("id", id));
  }
});

/* data buttons */
document.getElementById("export-btn").addEventListener("click", exportJson);
document.getElementById("import-btn").addEventListener("click", () =>
  document.getElementById("import-file").click()
);
document.getElementById("import-file").addEventListener("change", (e) => {
  if (e.target.files[0]) importJson(e.target.files[0]);
  e.target.value = "";
});
document.getElementById("reset-btn").addEventListener("click", () => {
  if (hasBackend()) {
    alert(
      "This board is shared — Reset is disabled here so nobody wipes it for everyone. " +
        "Clear the tables from the Supabase dashboard if you really mean to."
    );
    return;
  }
  if (!confirm("Erase all participants, sets, and challenge settings?")) return;
  state = DEFAULT_STATE();
  save();
  render();
});

/* motivation hero: hide the frame if the image is missing, rotate a daily line */
const heroImg = document.getElementById("hero-img");
function hideHeroMedia() {
  document.querySelector(".hero-media").style.display = "none";
  document.querySelector(".hero").classList.add("no-media");
}
heroImg.addEventListener("error", hideHeroMedia);
if (heroImg.complete && heroImg.naturalWidth === 0) hideHeroMedia();
const HERO_LINES = [
  "The spear is earned one rep at a time.",
  "Show up on the days you don't feel like it.",
  "Rest on Sunday. Hunt the other six.",
  "Every checked box is armor.",
  "The warrior isn't born on day 365 — he's built by day 12.",
  "Weak reps still count. Skipped days don't.",
  "Hold the line. The chain is watching.",
];
(function setHeroLine() {
  const day = Math.max(1, challengeDay());
  document.getElementById("hero-quote").textContent =
    "“" + HERO_LINES[day % HERO_LINES.length] + "”";
})();

/* When the date rolls over (midnight), yesterday locks and its misses become
   penalties — re-render so an open tab stays correct. */
let lastSeenDate = todayStr();
setInterval(() => {
  const t = todayStr();
  if (t !== lastSeenDate) {
    lastSeenDate = t;
    renderGrid._lastKey = null;
    render();
    if (hasBackend()) backendRefresh();
  }
}, 30000);

/* Phones drop the live connection when they sleep. Re-pull the board whenever
   the page comes back into view so nobody acts on a stale copy. */
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && hasBackend()) scheduleRefresh();
});
window.addEventListener("pageshow", () => {
  if (hasBackend()) scheduleRefresh();
});

render();

/* Connect to the shared board (if configured), then keep it live. */
SB = initSupabase();
if (hasBackend()) {
  setSyncStatus("connecting");
  // Admin-only on the shared board — done from the Supabase dashboard instead.
  for (const id of ["edit-goal", "import-btn", "reset-btn"]) {
    const b = document.getElementById(id);
    if (b) b.style.display = "none";
  }
  backendRefresh().then(subscribeRealtime);
} else {
  setSyncStatus("local");
}

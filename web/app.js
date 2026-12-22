// Postdated's page: no framework, no build step, no outside requests.
// The pure helpers at the top are exported and unit-tested; the DOM part runs only in a browser.

export const STATES = ["not_tested", "running", "passed", "failed", "fixed", "false_alarm", "void"];

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------- date maths

/** `YYYY-MM-DD` of a UTC year, month (1 to 12) and day. */
export function isoDay(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Same day of the month `n` months on, kept inside the month (31 January + 1 month = 28 or 29 February). */
export function addMonths(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return isoDay(first.getUTCFullYear(), first.getUTCMonth() + 1, Math.min(d, last));
}

/** Monday is 0, Sunday is 6. */
export function weekdayIndex(day) {
  return (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
}

/** The weeks of a month, Monday first: each week is 7 days or nulls before the first and after the last. */
export function monthGrid(year, month) {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells = Array.from({ length: weekdayIndex(isoDay(year, month, 1)) }, () => null);
  for (let d = 1; d <= days; d++) cells.push(isoDay(year, month, d));
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/** `5 August 2027`. */
export function longDate(day) {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

export function monthName(month) {
  return MONTHS[month - 1];
}

/** The calendar of a window: the first year whose 1 January is in it, its strip of earlier days, later years. */
export function calendarPlan(firstDay, lastDay) {
  const start = Number(firstDay.slice(0, 4));
  let year = start;
  if (firstDay.slice(5) !== "01-01" && `${start + 1}-01-01` <= lastDay) year = start + 1;
  const strip = [];
  for (let d = firstDay; d < `${year}-01-01` && d <= lastDay; d = addDays(d, 1)) strip.push(d);
  const years = [];
  for (let y = year; `${y}-01-01` <= lastDay || y === year; y++) years.push(y);
  return { strip, years };
}

/**
 * The months shown for `year`, in one continuous grid: for the first year, the strip's months come first, so
 * a partial month takes one cell like the others. `heading` marks the first month of each year.
 */
export function calendarMonths(plan, year) {
  const months = [];
  if (year === plan.years[0]) {
    for (const m of new Set(plan.strip.map((d) => d.slice(0, 7)))) {
      months.push({ year: Number(m.slice(0, 4)), month: Number(m.slice(5)) });
    }
  }
  for (let m = 1; m <= 12; m++) months.push({ year, month: m });
  return months.map((m, i) => ({ ...m, heading: i === 0 || months[i - 1].year !== m.year }));
}

/** The Year Map's key: what each mark means, in plain words. */
export const LEGEND = [
  "Grey number in an empty box: not tested yet",
  "Dashed box: being tested now",
  "Blue tick: every test passed on that day",
  "Red cross and a number: tests fail on that day; the number says how many",
  "Red cross with a blue FIXED stamp: the day failed, and a fix for it was merged; the bug page says if the bug is really gone",
  "Grey ~: it failed only on a false alarm that was dismissed",
  "?: no answer for that day: the tests could not run, timed out, or gave a different answer when run again",
];

/** Where a key moves the focus from `day`, kept inside the window; undefined for other keys. */
export function moveDay(day, key, firstDay, lastDay) {
  const moves = {
    ArrowLeft: () => addDays(day, -1),
    ArrowRight: () => addDays(day, 1),
    ArrowUp: () => addDays(day, -7),
    ArrowDown: () => addDays(day, 7),
    PageUp: () => addMonths(day, -1),
    PageDown: () => addMonths(day, 1),
    Home: () => addDays(day, -weekdayIndex(day)),
    End: () => addDays(day, 6 - weekdayIndex(day)),
  };
  const move = moves[key];
  if (!move) return undefined;
  const next = move();
  if (next < firstDay) return firstDay;
  if (next > lastDay) return lastDay;
  return next;
}

// ---------------------------------------------------------------- day states

const STATE_WORDS = {
  not_tested: "not tested",
  running: "being tested now",
  passed: "passed",
  failed: "failed",
  fixed: "failed, fixed",
  false_alarm: "fails only on a dismissed false alarm",
  void: "no verdict",
};

/** What a day shows: its mark (a shape, never colour alone), the count, and the stamp. */
export function dayView(entry) {
  const state = entry && STATES.includes(entry.state) ? entry.state : "not_tested";
  const failing = entry?.failedTests ?? 0;
  const view = { state, mark: "none", count: "", stamp: false, opens: false };
  if (state === "passed") view.mark = "tick";
  if (state === "running") view.mark = "dash";
  if (state === "void") view.mark = "question";
  if (state === "false_alarm") {
    view.mark = "tilde";
    view.opens = Boolean(entry.bombIds?.length);
  }
  if (state === "failed" || state === "fixed") {
    view.mark = "cross";
    view.count = failing > 0 ? String(failing) : "";
    view.opens = Boolean(entry.bombIds?.length);
  }
  if (state === "fixed") view.stamp = true;
  return view;
}

function testsWord(n) {
  return `${n} ${n === 1 ? "test" : "tests"}`;
}

/** The full label a screen reader hears: `5 August 2027, failed, 12 tests`. */
export function dayLabel(day, entry) {
  const view = dayView(entry);
  const parts = [longDate(day), STATE_WORDS[view.state]];
  if (view.state === "void" && entry?.flaky) parts[1] = "flaky, dismissed";
  if (view.mark === "cross" && entry.failedTests > 0) parts.push(testsWord(entry.failedTests));
  if (view.state === "failed" && entry.fixedTests > 0) parts.push(`${count(entry.fixedTests)} already fixed`);
  if (view.opens) parts.push("opens the bomb page");
  return parts.join(", ");
}

/** `1,234`. */
export function count(n) {
  return Number(n ?? 0).toLocaleString("en-US");
}

/** The typewriter line under the masthead. */
export function headerLine(shift) {
  if (!shift) return "No shift yet";
  const restarts = shift.restarts === 1 ? "1 restart" : `${count(shift.restarts)} restarts`;
  return `Shift ${shift.startedAt.slice(0, 10)} · ${count(shift.sweep.decided)} of ${count(shift.sweep.planned)} probes · ${count(shift.repeated)} repeated · ${restarts}`;
}

/** Tonight's numbers; days that fail only on a dismissed false alarm are counted apart. */
export function tonightNumbers(shift, bombs, days = []) {
  const real = bombs.filter((b) => b.status !== "dismissed" && b.status !== "suspected");
  return {
    decided: shift.sweep.decided,
    // The API's number (every bomb confirmed this shift, whatever its state now), so page, heartbeat and report agree.
    confirmed: shift.bombsConfirmed ?? real.length,
    fixed: bombs.filter((b) => b.status === "merged").length,
    falseAlarm: days.filter((d) => d.state === "false_alarm").length,
    // Counted by the API with the report's own rule.
    needsYou: shift.needsYou ?? 0,
  };
}

/** `HH:MM` in the viewer's time. */
export function clock(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The restart strip, from the newest `shift.back` event, for one minute after it. */
export function restartText(events, nowMs) {
  const back = [...events].reverse().find((e) => e.kind === "shift.back");
  if (!back?.data || nowMs - Date.parse(back.at) > 60_000 || nowMs < Date.parse(back.at)) return undefined;
  const { kept = 0, repeated = 0, interrupted = 0 } = back.data;
  return `Power came back at ${clock(back.at)}. ${count(kept)} days kept, ${count(repeated)} repeated, ${count(interrupted)} interrupted days run again.`;
}

/** The empty or proud line over the calendar, or undefined while there is a story to tell. */
export function mapMessage(shift, days) {
  if (!shift)
    return { kind: "start", text: "No shift has run yet. Start one with:", command: "postdated shift --hours 8" };
  const decided = days.filter((d) => d.state !== "not_tested" && d.state !== "running").length;
  const bad = days.some((d) => d.state === "failed" || d.state === "fixed");
  if (decided === days.length && days.length > 0 && !bad) {
    return { kind: "proud", text: `${count(days.length)} days tested. Nothing breaks.` };
  }
  return undefined;
}

/** The target of a bomb in the paper, with a planted sample labelled, as the Markdown report does. */
export function targetText(x) {
  return x.planted ? `${x.target} (planted sample)` : x.target;
}

/** Bomb states that two bisects confirmed, as `CONFIRMED_STATUSES` in src/ledger.ts. */
const CONFIRMED = ["confirmed", "diagnosed", "fixing", "gated", "merged", "parked", "needs_human"];

/** The summary strip, as `summaryNumbers` in src/report.ts: found = fixed + merged but not fixed + waiting + working. */
export function summaryNumbers(facts) {
  const found = Object.entries(facts.bombs ?? {})
    .filter(([s]) => CONFIRMED.includes(s))
    .reduce((sum, [, n]) => sum + n, 0);
  return {
    found,
    fixed: facts.merged?.length ?? 0,
    mergedNotFixed: facts.mergedNotFixed?.length ?? 0,
    waiting: facts.needsYou?.length ?? 0,
    working: facts.inProgress?.length ?? 0,
  };
}

/** The four numbers of the strip with their labels; `merged but not fixed` only when above 0. */
export function summaryItems(facts) {
  const s = summaryNumbers(facts);
  const items = [
    { kind: "found", label: "date bugs found", value: s.found },
    { kind: "fixed", label: "fixed", value: s.fixed },
  ];
  if (s.mergedNotFixed > 0) items.push({ kind: "bad", label: "merged but not fixed", value: s.mergedNotFixed });
  items.push({ kind: "waiting", label: "waiting for you", value: s.waiting });
  return items;
}

/** Days answered by a run already in the ledger (`keptText` in src/report.ts). */
export function keptText(kept) {
  return kept > 0
    ? ` (${count(kept)} of them answered by a test run already on record, for example from pinning down a bug or checking a fix)`
    : "";
}

/** The sentence over the summary strip (`coverageLine` in src/report.ts). */
export function coverageLine(facts) {
  const n = facts.targets?.length ?? 0;
  if (n === 0 || !facts.window || !facts.days) return undefined;
  const projects = `${count(n)} ${n === 1 ? "project" : "projects"}`;
  const until = longDate(facts.window.lastDay);
  const done = facts.days.decided + facts.days.void;
  if (done >= facts.days.total) return `The crew ran the tests of ${projects} on every day up to ${until}.`;
  const each = n > 1 ? " (each project's days counted apart)" : "";
  const sofar = facts.status === "running" ? " so far" : "";
  return `The crew ran the tests of ${projects} on ${count(done)} of ${count(facts.days.total)} days up to ${until}${sofar}${each}.`;
}

/** The numbers table of the paper, the same rows as report.md (`numbersRows` in src/report.ts). */
export function numbersRows(facts) {
  const s = facts.probeSplit;
  const checks = s && s.timeGate > 0 ? ` (${count(s.timeGate)} to check fixes)` : "";
  return [
    ["Days checked", `${count(facts.days.decided)} of ${count(facts.days.total)}${keptText(facts.days.kept ?? 0)}`],
    ["Test runs", `${count(facts.probes)}${checks}`],
    ["Stopped half-way and run again", s ? count(s.interrupted) : "–"],
    ["Run twice", count(facts.repeated)],
    ["Fixes tried", count(facts.tries)],
    ["Restarts", count(facts.restarts)],
  ];
}

/** `1 March 2027, 00:00 UTC`, with the seconds when they are not zero (`breakText` in src/report.ts). */
export function breakLabel(iso) {
  const time = iso.slice(17, 19) === "00" ? iso.slice(11, 16) : iso.slice(11, 19);
  return `${longDate(iso.slice(0, 10))}, ${time} UTC`;
}

/** The first two sentences of a text. */
export function twoSentences(text) {
  const first = text.indexOf(". ");
  const second = first >= 0 ? text.indexOf(". ", first + 2) : -1;
  return (second >= 0 ? text.slice(0, second + 1) : text).trim();
}

/** The line for a report delivered before its shift ended (`lateNote` in src/report.ts), or undefined. */
export function lateNote(deliveredAt, endedAt, time = clock) {
  if (!endedAt || !(Date.parse(deliveredAt) < Date.parse(endedAt))) return undefined;
  return `The words were written at ${time(deliveredAt)}, before the shift ended. The numbers are the final ones.`;
}

/** `2 false alarms were dismissed.` */
export function falseAlarmCount(n) {
  return n === 1 ? "1 false alarm was dismissed." : `${count(n)} false alarms were dismissed.`;
}

export const WEATHER_INTRO =
  "Each month shows when its tests would first fail if nothing were fixed: a red umbrella means the tests would fail from that day on.";

const STATUS_SENTENCES = {
  suspected: "Suspected: a second search has not confirmed it yet.",
  confirmed: "Confirmed: the crew has not started a fix yet.",
  diagnosed: "The cause is found; no fix has been written yet.",
  fixing: "The crew is writing a fix.",
  gated: "A fix passed the checks and waits to be merged.",
  merged: "Fixed: the fix was merged.",
  parked: "Put aside: the crew stopped, and a person must take it on.",
  needs_human: "Waiting for a person: the crew will not finish this by itself.",
  dismissed: "Dismissed as a false alarm.",
};

/** A bomb's status as a sentence; a merge whose bug is still in the product is not called fixed. */
export function statusSentence(bomb) {
  if (bomb.status === "merged" && bomb.bugStillInProduct) {
    return "Merged, but not fixed: the fix changed only tests, and the bug is still in the product code.";
  }
  return STATUS_SENTENCES[bomb.status] ?? `Status: ${String(bomb.status).replace("_", " ")}.`;
}

/** One weather cell: a mark and a word under it. Off (outside the window), clear, false alarm, or a storm. */
export function weatherCell(m) {
  const short = monthName(Number(m.month.slice(5))).slice(0, 3);
  if (!m.inWindow) return { short, kind: "off", mark: "–", text: "–", label: "not in the window" };
  if (m.firstBreak) {
    const day = Number(m.firstBreak.slice(8));
    return { short, kind: "storm", mark: "☂", text: `from ${day}`, label: `storm from the ${day}` };
  }
  if (m.falseAlarm) return { short, kind: "false-alarm", mark: "~", text: "alarm", label: "false alarm only" };
  return { short, kind: "clear", mark: "☀", text: "clear", label: "clear" };
}

/** `pull request #2` from its URL; `pull request` when it has no number. */
export function pullText(url) {
  const n = /\/pull\/(\d+)\/?$/.exec(url ?? "")?.[1];
  return n ? `pull request #${n}` : "pull request";
}

/** A text cut at raw pull request URLs: strings, and `{ url, text }` for each link. */
export function linkParts(text) {
  const out = [];
  const re = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
  let last = 0;
  for (const m of (text ?? "").matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ url: m[0], text: pullText(m[0]) });
    last = m.index + m[0].length;
  }
  if (last < (text ?? "").length) out.push(text.slice(last));
  return out;
}

/** `3.25 h`. */
function hoursText(h) {
  return `${Number(h).toFixed(2)} h`;
}

/** The Plug test rows: what a judge checks first. `repeated` must read 0. */
export function plugRows(plug) {
  if (!plug) return [];
  const quiet = plug.quiet
    ? `${hoursText(plug.quiet.hours)}, ${plug.quiet.startAt.replace("T", " ").slice(0, 16)} to ${plug.quiet.endAt.replace("T", " ").slice(0, 16)} UTC`
    : "none recorded";
  const crashes = plug.restarts - (plug.afterStop ?? 0);
  return [
    [
      "Restarts",
      `${count(plug.restarts)} (${count(crashes)} after a crash, ${count(plug.afterStop ?? 0)} after a stop)`,
    ],
    ["Probes interrupted and run again", count(plug.interrupted)],
    ["Probes repeated (must read 0)", count(plug.repeated)],
    ["Days kept across restarts", count(plug.kept)],
    ["Longest quiet stretch", quiet],
    ["Heartbeat gaps over 10 min", count(plug.heartbeatGaps)],
  ];
}

/** `Monday 22 December 2026, 07:00` in the reader's time. */
export function deliveredText(iso) {
  const d = new Date(iso);
  const day = (d.getDay() + 6) % 7;
  return `${WEEKDAY_NAMES[day]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${clock(iso)}`;
}

// ---------------------------------------------------------------- routes and data

/** The page of a path relative to the site's root: `report/`, `proof`, `bombs/b123/`, or the Year Map. */
export function routeOf(rel) {
  const path = rel.split(/[?#]/)[0].replace(/^\/+/, "").replace(/\/+$/, "");
  if (path === "report") return { page: "report" };
  if (path === "proof") return { page: "proof" };
  const bomb = /^bombs\/([a-z0-9-]{1,40})$/.exec(path);
  if (bomb) return { page: "bomb", id: bomb[1] };
  if (path === "" || path === "index.html") return { page: "map" };
  return { page: "missing" };
}

/** In a recording, the file that holds an API answer: `api/shifts/s1/days?target=gym` → `data/shifts/s1/days-gym.json`. */
export function dataPath(apiPath) {
  const [path, query = ""] = apiPath.replace(/^\/+/, "").split("?");
  const target = new URLSearchParams(query).get("target");
  const rest = path.replace(/^api\//, "");
  return `data/${rest}${target ? `-${target}` : ""}.json`;
}

/** The replay of a recorded night: days in the order they were decided, then stamps in the order merged. */
export function replaySteps(events, days, bombs) {
  const finals = new Map(days.map((d) => [d.date, d]));
  const seen = new Set();
  const steps = [];
  for (const e of events) {
    const day = e.kind === "day" ? e.data?.day : undefined;
    if (!day || seen.has(day) || !finals.has(day)) continue;
    seen.add(day);
    const final = finals.get(day);
    steps.push({ day, entry: final.state === "fixed" ? { ...final, state: "failed" } : final });
  }
  const merged = bombs.filter((b) => b.mergedAt).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  for (const b of merged) {
    for (const d of days) {
      if (d.state === "fixed" && d.bombIds.includes(b.id)) steps.push({ day: d.date, entry: d, stamp: true });
    }
  }
  return steps;
}

// ---------------------------------------------------------------- the browser

const SVG = "http://www.w3.org/2000/svg";

/** Builds an element; strings become text nodes, never HTML. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function markSvg(mark) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("class", "mark");
  svg.setAttribute("aria-hidden", "true");
  const line = (points) => {
    const p = document.createElementNS(SVG, "polyline");
    p.setAttribute("points", points);
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "2.6");
    p.setAttribute("stroke-linecap", "square");
    svg.append(p);
  };
  if (mark === "tick") line("3,11 8,16 17,4");
  if (mark === "cross") {
    line("4,4 16,16");
    line("16,4 4,16");
  }
  return svg;
}

const app = {
  mode: "live",
  shift: undefined,
  shifts: [],
  bombs: [],
  days: [],
  target: "",
  year: undefined,
  focus: undefined,
  events: [],
  lastAnnounce: 0,
};

async function api(path) {
  const url = app.mode === "recording" ? dataPath(path) : path;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) {
    let message = `${res.status}`;
    try {
      message = (await res.json()).error?.message ?? message;
    } catch {
      // not JSON
    }
    const error = new Error(message);
    error.status = res.status;
    throw error;
  }
  return res.json();
}

function main() {
  return document.getElementById("main");
}

function show(...children) {
  main().replaceChildren(...children.filter((c) => c !== null && c !== undefined));
}

function errorLine(error) {
  if (error?.status === 404)
    return h("p", { class: "notice error" }, `Not found: ${error.message}. Go back to the Year Map.`);
  if (app.mode === "recording")
    return h(
      "p",
      { class: "notice error" },
      "This part of the recording is missing. The export may be incomplete; export it again.",
    );
  return h(
    "p",
    { class: "notice error" },
    "Could not reach Postdated's server on this machine. Start it with postdated shift, then reload this page.",
  );
}

function siteRelative() {
  const base = document.baseURI;
  const here = location.href;
  return here.startsWith(base) ? here.slice(base.length) : location.pathname;
}

function markNav(page) {
  for (const a of document.querySelectorAll("nav a[data-route]")) {
    if (a.dataset.route === page) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

// ---------------------------------------------------------------- year map

function dayButton(day, entry, inWindow, tabbable) {
  const sunday = weekdayIndex(day) === 6;
  const [, , d] = day.split("-").map(Number);
  if (!inWindow)
    return h(
      "span",
      { class: `day out${sunday ? " sun" : ""}`, "aria-hidden": "true" },
      h("span", { class: "num" }, d),
    );
  const view = dayView(entry);
  const button = h(
    "button",
    {
      type: "button",
      class: `day s-${view.state}${sunday ? " sun" : ""}`,
      "data-date": day,
      "aria-label": dayLabel(day, entry),
      title: view.state === "false_alarm" ? dayLabel(day, entry) : undefined,
      tabindex: tabbable ? "0" : "-1",
    },
    h("span", { class: "num", "aria-hidden": "true" }, d),
  );
  if (view.mark === "tick" || view.mark === "cross") button.append(markSvg(view.mark));
  if (view.mark === "question") button.append(h("span", { class: "mark", "aria-hidden": "true" }, "?"));
  if (view.mark === "tilde") button.append(h("span", { class: "mark", "aria-hidden": "true" }, "~"));
  if (view.count) button.append(h("span", { class: "count", "aria-hidden": "true" }, view.count));
  if (view.stamp) button.append(h("span", { class: "stamp", "aria-hidden": "true" }, "FIXED"));
  return button;
}

function monthTable(year, month, byDate, w) {
  const table = h("table", { class: "month" }, h("caption", {}, `${monthName(month)} ${year}`));
  table.append(
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        WEEKDAYS.map((wd, i) =>
          h("th", { scope: "col", class: i === 6 ? "sun" : undefined }, h("abbr", { title: WEEKDAY_NAMES[i] }, wd)),
        ),
      ),
    ),
  );
  const body = h("tbody");
  for (const week of monthGrid(year, month)) {
    const tr = h("tr");
    for (const day of week) {
      if (!day) {
        tr.append(h("td"));
        continue;
      }
      const inWindow = day >= w.firstDay && day <= w.lastDay;
      tr.append(h("td", {}, dayButton(day, byDate.get(day), inWindow, day === app.focus)));
    }
    body.append(tr);
  }
  table.append(body);
  return table;
}

function renderCalendar() {
  const holder = document.getElementById("calendar");
  if (!holder) return;
  const w = app.shift?.window ?? fallbackWindow();
  const plan = calendarPlan(w.firstDay, w.lastDay);
  app.year ??= plan.years[0];
  const byDate = new Map(app.days.map((d) => [d.date, d]));
  const inside = (d) => d >= w.firstDay && d <= w.lastDay;
  if (!app.focus || !inside(app.focus)) app.focus = app.days.find((d) => d.state === "failed")?.date ?? w.firstDay;
  if (!app.focus.startsWith(String(app.year)) && !plan.strip.includes(app.focus)) {
    const first = `${app.year}-01-01`;
    app.focus = inside(first) ? first : w.firstDay;
  }
  const parts = [];
  if (plan.years.length > 1) {
    parts.push(
      h(
        "div",
        { class: "year-switch", role: "group", "aria-label": "Year" },
        "Year:",
        plan.years.map((y) =>
          h(
            "button",
            {
              type: "button",
              "aria-pressed": y === app.year ? "true" : "false",
              onclick: () => {
                app.year = y;
                renderCalendar();
              },
            },
            y,
          ),
        ),
      ),
    );
  }
  // One continuous grid: a partial first month takes one cell, and each year's heading sits over its first month.
  const months = h("div", { class: "months" });
  for (const m of calendarMonths(plan, app.year)) {
    months.append(
      h(
        "div",
        { class: "month-cell" },
        m.heading ? h("h2", { class: "year-title" }, m.year) : null,
        monthTable(m.year, m.month, byDate, w),
      ),
    );
  }
  parts.push(months);
  holder.replaceChildren(...parts);
}

function fallbackWindow() {
  const y = new Date().getUTCFullYear() + 1;
  return { firstDay: `${y}-01-01`, lastDay: `${y}-12-31`, days: 365, targets: [] };
}

function onCalendarKey(event) {
  const button = event.target.closest?.("button.day");
  if (!button) return;
  const w = app.shift?.window;
  if (!w) return;
  if (event.key === "Enter" || event.key === " ") return;
  const next = moveDay(button.dataset.date, event.key, w.firstDay, w.lastDay);
  if (!next) return;
  event.preventDefault();
  app.focus = next;
  const year = Number(next.slice(0, 4));
  const plan = calendarPlan(w.firstDay, w.lastDay);
  if (!plan.strip.includes(next) && plan.years.includes(year) && year !== app.year) {
    app.year = year;
    renderCalendar();
  } else if (plan.strip.includes(next) && app.year !== plan.years[0]) {
    app.year = plan.years[0];
    renderCalendar();
  }
  for (const b of document.querySelectorAll("button.day")) b.tabIndex = b.dataset.date === next ? 0 : -1;
  document.querySelector(`button.day[data-date="${next}"]`)?.focus();
}

function onCalendarClick(event) {
  const button = event.target.closest?.("button.day");
  if (!button) return;
  app.focus = button.dataset.date;
  for (const b of document.querySelectorAll("button.day")) b.tabIndex = b.dataset.date === app.focus ? 0 : -1;
  const entry = app.days.find((d) => d.date === button.dataset.date);
  const view = dayView(entry);
  if (view.opens) location.href = new URL(`bombs/${entry.bombIds[0]}/`, document.baseURI).href;
}

async function loadDays() {
  const q = app.target ? `?target=${encodeURIComponent(app.target)}` : "";
  app.days = await api(`api/shifts/${app.shift.id}/days${q}`);
}

function renderTonight() {
  const holder = document.getElementById("tonight");
  if (!holder || !app.shift) return;
  const n = tonightNumbers(app.shift, app.bombs, app.days);
  const item = (label, value, cls) => h("div", { class: cls }, h("dt", {}, label), h("dd", {}, count(value)));
  holder.replaceChildren(
    item("Days decided", n.decided),
    item("Bombs confirmed", n.confirmed),
    item("Fixes merged", n.fixed),
    item("False-alarm days", n.falseAlarm, "alarm"),
    item("Needs you", n.needsYou, "needs"),
  );
}

function renderMessage() {
  const holder = document.getElementById("map-message");
  if (!holder) return;
  const m = mapMessage(app.shift, app.days);
  if (!m) return holder.replaceChildren();
  if (m.kind === "start")
    return holder.replaceChildren(h("p", { class: "state-line" }, m.text, " ", h("code", {}, m.command)));
  holder.replaceChildren(h("p", { class: "state-line proud" }, m.text));
}

function tabs(targets) {
  const list = h("div", { class: "tabs", role: "tablist", "aria-label": "Targets" });
  const all = [{ id: "", label: "All targets" }, ...targets.map((t) => ({ id: t, label: t }))];
  const select = async (id) => {
    app.target = id;
    for (const b of list.querySelectorAll("button")) {
      const on = b.dataset.target === id;
      b.setAttribute("aria-selected", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
    }
    try {
      await loadDays();
      renderTonight();
      renderCalendar();
      renderMessage();
    } catch (error) {
      document.getElementById("calendar").replaceChildren(errorLine(error));
    }
  };
  all.forEach((t, i) => {
    list.append(
      h(
        "button",
        {
          type: "button",
          role: "tab",
          id: `tab-${t.id || "all"}`,
          "data-target": t.id,
          "aria-selected": t.id === app.target ? "true" : "false",
          "aria-controls": "calendar",
          tabindex: t.id === app.target ? "0" : "-1",
          onclick: () => select(t.id),
          onkeydown: (e) => {
            const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            if (!step) return;
            e.preventDefault();
            const next = all[(i + step + all.length) % all.length];
            list.querySelector(`[data-target="${next.id}"]`)?.focus();
            select(next.id);
          },
        },
        t.label,
      ),
    );
  });
  return list;
}

function setTicker(event) {
  const ticker = document.getElementById("ticker");
  const live = document.getElementById("ticker-live");
  if (!ticker || !event) return;
  ticker.textContent = `${clock(event.at)}  ${event.message}`;
  const now = Date.now();
  if (live && now - app.lastAnnounce >= 60_000) {
    live.textContent = `${clock(event.at)} ${event.message}`;
    app.lastAnnounce = now;
  }
}

function setRestartStrip(nowMs) {
  const holder = document.getElementById("restart-strip");
  if (!holder) return;
  const text = restartText(app.events, nowMs);
  holder.hidden = !text;
  holder.textContent = text ?? "";
  if (text) setTimeout(() => setRestartStrip(Date.now()), 61_000);
}

let refresh;
function scheduleRefresh() {
  if (refresh) return;
  refresh = setTimeout(async () => {
    refresh = undefined;
    try {
      const [shift, bombs] = await Promise.all([
        api(`api/shifts/${app.shift.id}`),
        api(`api/shifts/${app.shift.id}/bombs`),
      ]);
      const before = new Map(app.days.map((d) => [d.date, d.state]));
      app.shift = shift;
      app.bombs = bombs;
      await loadDays();
      renderTonight();
      renderCalendar();
      renderMessage();
      header();
      for (const d of app.days) {
        if (d.state === "fixed" && before.get(d.date) !== "fixed") {
          document.querySelector(`button.day[data-date="${d.date}"] .stamp`)?.classList.add("landing");
        }
      }
    } catch {
      // the next event tries again
    }
  }, 3_000);
}

function connectLive() {
  if (app.mode !== "live" || !app.shift || typeof EventSource === "undefined") return;
  const paused = document.getElementById("paused");
  let lastAt = new Date().toISOString();
  const source = new EventSource(`api/shifts/${app.shift.id}/events`);
  const take = (e) => {
    const event = JSON.parse(e.data);
    app.events.push(event);
    if (app.events.length > 500) app.events.shift();
    lastAt = event.at;
    return event;
  };
  source.addEventListener("log", (e) => {
    const event = take(e);
    setTicker(event);
    if (event.kind === "shift.back") setRestartStrip(Date.now());
    if (event.kind.startsWith("bomb.") || event.kind === "heartbeat") scheduleRefresh();
  });
  source.addEventListener("state", (e) => {
    take(e);
    scheduleRefresh();
  });
  source.addEventListener("open", () => {
    if (paused) paused.hidden = true;
  });
  source.addEventListener("error", () => {
    if (!paused) return;
    paused.hidden = false;
    paused.textContent = `Live view paused. Last update ${clock(lastAt)}. Reconnecting by itself.`;
  });
}

async function renderMap() {
  markNav("map");
  const calendar = h("div", { id: "calendar", onkeydown: onCalendarKey, onclick: onCalendarClick });
  show(
    h("h1", { class: "visually-hidden" }, "Year Map"),
    h("div", { id: "tabs-holder" }),
    h("dl", { class: "tonight", id: "tonight" }),
    h("div", { id: "map-message" }),
    h("p", { class: "notice", id: "paused", hidden: true, role: "status" }),
    h("p", { class: "restart-strip", id: "restart-strip", hidden: true }),
    calendar,
    h(
      "ul",
      { class: "legend", "aria-label": "Key" },
      LEGEND.map((line) => h("li", {}, line)),
    ),
    h("p", { class: "ticker", id: "ticker", "aria-hidden": "true" }, "Waiting for the night's first line."),
    h("p", { class: "visually-hidden", id: "ticker-live", "aria-live": "polite" }),
  );
  renderCalendar();
  if (!app.shift) {
    renderMessage();
    return;
  }
  document.getElementById("tabs-holder").replaceChildren(tabs(app.shift.window.targets));
  try {
    await loadDays();
  } catch (error) {
    calendar.replaceChildren(errorLine(error));
    return;
  }
  app.year = undefined;
  renderTonight();
  renderCalendar();
  renderMessage();
  if (app.mode === "live") {
    connectLive();
  } else {
    try {
      app.events = await api(`api/shifts/${app.shift.id}/events`);
      setTicker(app.events.at(-1));
    } catch {
      // a recording without events still shows the calendar
    }
  }
}

// ---------------------------------------------------------------- pages

function header() {
  document.getElementById("shift-line").textContent = headerLine(app.shift);
}

function section(title, ...body) {
  return h("section", {}, h("h2", {}, title), ...body);
}

/** A table whose cells carry their column's name, so a narrow screen can stack each row with its labels. */
function plainTable(head, rows, cls = "") {
  return h(
    "table",
    { class: `plain${cls ? ` ${cls}` : ""}` },
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        head.map((c) => h("th", { scope: "col" }, c)),
      ),
    ),
    h(
      "tbody",
      {},
      rows.map((r) =>
        h(
          "tr",
          {},
          r.map((c, i) => h("td", { "data-label": head[i] }, c)),
        ),
      ),
    ),
  );
}

/** A text with each raw pull request URL as a short link (`pull request #2`). */
function linked(text) {
  return linkParts(text).map((p) => (typeof p === "string" ? p : h("a", { href: p.url }, p.text)));
}

async function renderReport() {
  markNav("report");
  if (!app.shift)
    return show(
      h(
        "p",
        { class: "state-line" },
        "No shift has run yet, so there is no paper. Start one with: ",
        h("code", {}, "postdated shift --hours 8"),
      ),
    );
  let r;
  try {
    r = await api(`api/shifts/${app.shift.id}/report`);
  } catch (error) {
    return show(errorLine(error));
  }
  const f = r.facts;
  const late = lateNote(r.deliveredAt, f.endedAt);
  show(
    h(
      "article",
      { class: "paper" },
      h(
        "header",
        { class: "paper-head" },
        h("p", { class: "paper-title" }, "The Postdate"),
        h("p", { class: "paper-date" }, r.masthead),
        h("p", { class: "paper-delivered" }, `Delivered ${deliveredText(r.deliveredAt)} · shift ${r.shiftId}`),
      ),
      h("h1", {}, r.headline),
      h("p", { class: "lead" }, linked(r.lead)),
      summaryStrip(f),
      section("Needs you", ...needsBody(f)),
      section("Fixed overnight", ...fixedBody(f)),
      section("What went wrong", ...wrongBody(f)),
      section("The weather", h("p", {}, WEATHER_INTRO), h("p", {}, r.weatherLine), weatherStrip(f), weatherLegend()),
      section(
        "The numbers",
        plainRows(numbersRows(f), "numbers"),
        h("p", { class: "byline" }, r.writerNote),
        late ? h("p", { class: "late" }, late) : null,
      ),
    ),
  );
}

function pullLink(url, n, prefix = "") {
  return h("a", { href: url }, `${prefix}${n ? `pull request #${n}` : pullText(url)}`);
}

function detailsLink(id) {
  return h("a", { href: `bombs/${id}/`, title: `Bomb ${id}` }, "See the details");
}

/** A table of row labels and values. */
function plainRows(rows, cls) {
  return h(
    "table",
    { class: `plain rows ${cls}` },
    h(
      "tbody",
      {},
      rows.map(([k, v]) => h("tr", {}, h("th", { scope: "row" }, k), h("td", {}, v))),
    ),
  );
}

function summaryStrip(f) {
  const s = summaryNumbers(f);
  const coverage = coverageLine(f);
  return h(
    "div",
    { class: "summary-holder" },
    coverage ? h("p", { class: "coverage" }, coverage) : null,
    h(
      "dl",
      { class: "summary", "aria-label": "The night in numbers" },
      summaryItems(f).map((i) =>
        h("div", { class: `sum ${i.kind}` }, h("dt", {}, i.label), h("dd", {}, count(i.value))),
      ),
    ),
    s.working > 0 ? h("p", { class: "summary-note" }, `${count(s.working)} still being worked on by the crew.`) : null,
  );
}

function needsCard(n) {
  const about = [targetText(n), `breaks on ${breakLabel(n.breakUtc)}`];
  if (typeof n.tests === "number") about.push(testsWord(n.tests));
  return h(
    "li",
    { class: "needs-card" },
    // A report saved before titles existed has only the step.
    h("h3", {}, n.title ?? linked(n.nextStep)),
    h("p", { class: "needs-about" }, about.join(" · ")),
    n.cause ? h("p", {}, twoSentences(n.cause)) : null,
    // A report saved before `why` existed shows its one step instead.
    n.title && !n.why ? h("p", {}, linked(n.nextStep)) : null,
    n.why ? h("p", { class: "needs-why" }, `Why you: ${n.why}`) : null,
    n.command ? h("p", {}, "Run ", h("code", {}, n.command), ".") : null,
    h(
      "p",
      { class: "needs-links" },
      n.pullRequest ? [pullLink(n.pullRequest, n.pullNumber, "Open "), " · "] : null,
      detailsLink(n.bombId),
    ),
  );
}

function needsBody(f) {
  const body = [
    f.needsYou.length ? h("ol", { class: "needs-cards" }, f.needsYou.map(needsCard)) : h("p", {}, "Nothing needs you."),
  ];
  if (f.inProgress?.length) {
    body.push(
      h("p", {}, "Still being worked on by the crew, nothing to do yet:"),
      h(
        "ul",
        { class: "plain-list" },
        f.inProgress.map((b) =>
          h("li", {}, `${targetText(b)} · breaks on ${breakLabel(b.breakUtc)} · `, detailsLink(b.bombId)),
        ),
      ),
    );
  }
  return body;
}

function fixedBody(f) {
  if (!f.merged.length) return [h("p", {}, "Nothing was fixed tonight.")];
  // Real projects first; a report saved before the order was kept may hold them mixed.
  const rows = [...f.merged].sort((a, b) => Number(Boolean(a.planted)) - Number(Boolean(b.planted)));
  const table = plainTable(
    ["Project", "Breaks on", "Tests", "Fix", "Details"],
    rows.map((m) => [
      h("span", {}, m.target, m.planted ? [" ", h("span", { class: "tag" }, "planted test")] : null),
      breakLabel(m.breakUtc),
      h("span", { class: "figure" }, count(m.tests.length)),
      m.pullRequest ? pullLink(m.pullRequest, m.pullNumber) : "–",
      detailsLink(m.bombId),
    ]),
    "fixed",
  );
  const planted = rows.some((m) => m.planted)
    ? h(
        "p",
        { class: "note" },
        "A planted test is a bug we put in ourselves, in our own sample project, to test the crew.",
      )
    : null;
  return [table, planted];
}

function notFixedItem(m) {
  return h(
    "li",
    {},
    `The fix for the bug in ${targetText(m)} that breaks on ${longDate(m.breakUtc.slice(0, 10))} was merged`,
    m.pullRequest ? [" in ", pullLink(m.pullRequest, m.pullNumber)] : null,
    ", but it only changed the test. The bug is still in ",
    m.file ? h("code", {}, m.file) : "the product code",
    ": a person must fix it. ",
    detailsLink(m.bombId),
  );
}

function alarmItem(a) {
  return h(
    "li",
    {},
    a.text,
    a.tests.length || a.moments?.length
      ? h(
          "details",
          {},
          h("summary", {}, "Which tests"),
          h(
            "ul",
            {},
            a.tests.map((t) => h("li", {}, t)),
          ),
          a.moments?.length ? h("p", {}, `Moments found: ${a.moments.join(", then ")}.`) : null,
        )
      : null,
  );
}

function wrongBody(f) {
  const list = (items, item = (t) => h("li", {}, t)) => h("ul", { class: "plain-list" }, items.map(item));
  const w = f.wrong;
  if (!w) {
    // A report saved before the groups existed: its corrections as they were.
    const old = f.corrections ?? [];
    return [old.length ? list(old) : h("p", {}, "Nothing went wrong.")];
  }
  const body = [];
  const group = (title, ...nodes) => body.push(h("h3", {}, title), ...nodes);
  const bad = f.mergedNotFixed ?? [];
  if (bad.length) group("Merged, but the bug is still there", list(bad, notFixedItem));
  if (w.turnedDown.length) {
    group(
      "Fixes we turned down",
      list(w.turnedDown),
      h("p", { class: "note" }, "The full detail of each try is on its bomb page."),
    );
  }
  if (w.falseAlarms.items.length) {
    group("False alarms", h("p", {}, falseAlarmCount(w.falseAlarms.count)), list(w.falseAlarms.items, alarmItem));
  }
  if (w.night.length) group("The night itself", list(w.night));
  return body.length ? body : [h("p", {}, "Nothing went wrong.")];
}

function weatherStrip(f) {
  return h(
    "ol",
    { class: "weather", "aria-label": `Weather for ${f.weather.year}` },
    f.weather.months.map((m) => {
      const c = weatherCell(m);
      return h(
        "li",
        { class: `w-cell ${c.kind}`, title: `${monthName(Number(m.month.slice(5)))}: ${c.label}` },
        h("span", { class: "w-month" }, c.short),
        h("span", { class: "w-mark", "aria-hidden": "true" }, c.mark),
        h("span", { class: "w-word", "aria-hidden": "true" }, c.text),
        h("span", { class: "visually-hidden" }, `: ${c.label}`),
      );
    }),
  );
}

function weatherLegend() {
  return h(
    "p",
    { class: "weather-legend", "aria-hidden": "true" },
    "☂ tests fail from that day · ~ a false alarm only · ☀ clear · – not checked",
  );
}

/** Diff lines with their kind: added, removed, or context (headers `+++`/`---` are context). */
export function diffLines(text) {
  return (text ?? "").split("\n").map((line) => {
    if (line.startsWith("+++") || line.startsWith("---")) return { kind: "ctx", line };
    if (line.startsWith("+")) return { kind: "add", line };
    if (line.startsWith("-")) return { kind: "del", line };
    return { kind: "ctx", line };
  });
}

/** `09:29:59 UTC, 14 March 2027`. */
export function instantLabel(iso) {
  return `${iso.slice(11, 19)} UTC, ${longDate(iso.slice(0, 10))}`;
}

async function renderBomb(route) {
  markNav("");
  let b;
  try {
    b = await api(`api/bombs/${route.id}`);
  } catch (error) {
    return show(errorLine(error));
  }
  const cause =
    b.cause ??
    (b.dismissReason
      ? `Dismissed: ${b.dismissReason}.`
      : "No cause found yet: the Detective has not looked at this bomb.");
  const diff = b.diff
    ? h(
        "pre",
        { class: "diff", tabindex: "0", "aria-label": "The fix as a diff" },
        diffLines(b.diff).map((l) => h("span", { class: l.kind }, `${l.line}\n`)),
      )
    : h("p", {}, "No diff: no fix try produced one.");
  const links = [
    b.pullRequest ? h("li", {}, h("a", { href: b.pullRequest }, "Pull request")) : null,
    b.sonarIssue ? h("li", {}, h("a", { href: b.sonarIssue }, "SonarQube issue")) : null,
  ].filter(Boolean);
  const stillThere = b.status === "merged" && b.bugStillInProduct;
  show(
    stillThere
      ? h(
          "p",
          { class: "notice alert" },
          "Merged, but the bug is still there: the fix only changed the test. The bug is still in ",
          b.file ? h("code", {}, b.file) : "the product code",
          ", and a person must fix it.",
        )
      : null,
    h("p", { class: "state-line" }, `Date bug ${b.id} in ${b.target}. ${statusSentence(b)}`),
    h("h1", { class: "cause" }, cause),
    h(
      "div",
      { class: "before-after", role: "group", "aria-label": "The second before and the break" },
      h("div", {}, h("p", { class: "t passed" }, "PASSED"), h("p", {}, instantLabel(b.before.atUtc))),
      h(
        "div",
        {},
        h("p", { class: "t failed" }, `FAILED · ${testsWord(b.after.failedTests)}`),
        h("p", {}, instantLabel(b.after.atUtc)),
      ),
    ),
    h("h2", {}, "Failing tests"),
    h(
      "ul",
      {},
      b.failingTests.map((t) => h("li", {}, h("strong", {}, t.id), t.message ? ` — ${t.message}` : "")),
    ),
    h("h2", {}, "Bisects"),
    h(
      "p",
      {},
      b.bisects.map((x) => `Search ${x.number}: ${x.breakUtc ? instantLabel(x.breakUtc) : "not run"}`).join(" · "),
    ),
    h("h2", {}, "The fix"),
    diff,
    h("h2", {}, b.gates.try ? `Gates of try ${b.gates.try}` : "Gates"),
    h(
      "ul",
      { class: "gates" },
      b.gates.stamps.map((g) =>
        h(
          "li",
          { class: g.result.split(" ")[0] },
          h("span", { class: "g-stamp" }, `${g.id} ${g.result}`),
          // A recording made before the gates had names shows the stamp alone.
          g.name ? h("span", { class: "g-name" }, g.name) : null,
          h("small", {}, g.detail),
        ),
      ),
    ),
    h("h2", {}, "Tries"),
    b.tries.length
      ? plainTable(
          ["Try", "Outcome", "Reason", "Lines", "Finished"],
          b.tries.map((t) => [
            t.number,
            t.outcome,
            t.reason ?? "–",
            t.linesChanged ?? "–",
            t.finishedAt ? instantLabel(t.finishedAt) : "running",
          ]),
        )
      : h("p", {}, "No try yet."),
    h("h2", {}, "Links"),
    links.length ? h("ul", {}, links) : h("p", {}, "No pull request or SonarQube issue yet."),
  );
}

/** `1.2 s`, `3 min 4 s`, or a dash. */
export function durationText(ms) {
  if (ms === null || ms === undefined) return "–";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** The line under the trace: were the spans also sent to Future AGI? */
export function futureAgiText(on) {
  if (on === true) return "These traces were also sent to Future AGI (FI_API_KEY and FI_SECRET_KEY were set).";
  if (on === false) return "These traces were not sent to Future AGI: FI_API_KEY and FI_SECRET_KEY were not set.";
  return "This shift did not record whether its traces were sent to Future AGI.";
}

function copyButton(command) {
  return h(
    "button",
    {
      type: "button",
      class: "copy",
      onclick: async (e) => {
        try {
          await navigator.clipboard.writeText(command);
          e.target.textContent = "Copied";
        } catch {
          e.target.textContent = "Select and copy";
        }
      },
    },
    "Copy",
  );
}

function plugSection(plug) {
  if (!plug) return section("Plug test", h("p", {}, "No shift has run yet, so there is nothing to check."));
  return section(
    "Plug test",
    h("p", {}, "From the ledger's events: what happened when the crew was stopped or lost power."),
    h(
      "table",
      { class: "plain plug" },
      h(
        "tbody",
        {},
        plugRows(plug).map(([k, v]) =>
          h(
            "tr",
            { class: k.startsWith("Probes repeated") && plug.repeated !== 0 ? "plug-bad" : undefined },
            h("th", { scope: "row" }, k),
            h("td", {}, v),
          ),
        ),
      ),
    ),
  );
}

function forecastSection(forecast) {
  const items = forecast?.items ?? [];
  const planted = forecast?.planted ?? [];
  const body = [
    h(
      "p",
      {},
      "Every confirmed bomb on a real project. Once its instant has passed, run the command in a checkout of the pinned commit, with a normal clock: the tests fail.",
    ),
  ];
  body.push(
    items.length
      ? plainTable(
          ["Target", "Pinned commit", "Break instant", "Failing tests", "Check after the instant"],
          items.map((i) => [
            i.target,
            h("code", {}, (i.commit ?? "unknown").slice(0, 12)),
            h("span", { class: "nowrap" }, i.breakUtc),
            count(i.failingTests),
            h("span", {}, h("code", {}, i.command), " ", copyButton(i.command)),
          ]),
        )
      : h("p", {}, "No confirmed bomb on a real project yet: nothing to forecast."),
  );
  if (planted.length) {
    body.push(
      h(
        "p",
        { class: "byline" },
        `Left out: ${planted.length} ${planted.length === 1 ? "bomb" : "bombs"} on planted samples (${[...new Set(planted.map((p) => p.target))].join(", ")}), put there on purpose to show the crew at work.`,
      ),
    );
  }
  return section("Forecast", ...body);
}

/** The trace's rows: sweep probes come grouped per target from the API, so the agents stay in view. */
function traceRows(steps) {
  return steps.map((s) => [
    clock(s.at),
    s.agent,
    s.subject,
    s.outcome,
    durationText(s.durationMs),
    s.tokens === null ? "–" : count(s.tokens),
    s.costUsd === null ? "–" : `$${s.costUsd.toFixed(4)}`,
  ]);
}

async function renderProof() {
  markNav("proof");
  const forecast = await api("api/forecast").catch(() => undefined);
  const parts = [h("h1", { class: "year-title" }, "Proof"), plugSection(app.shift?.plug), forecastSection(forecast)];
  if (!app.shift) {
    parts.push(section("Agent trace", h("p", {}, "No shift has run yet, so there is no trace.")));
    return show(...parts);
  }
  let trace;
  try {
    trace = await api(`api/shifts/${app.shift.id}/trace`);
  } catch (error) {
    parts.push(section("Agent trace", errorLine(error)));
    return show(...parts);
  }
  const raw =
    app.mode === "recording" ? dataPath(`api/shifts/${app.shift.id}/trace`) : `api/shifts/${app.shift.id}/trace`;
  parts.push(
    section(
      "Agent trace",
      trace.steps.length
        ? plainTable(
            ["Time", "Agent", "Bomb or target", "Outcome", "Duration", "Tokens", "Cost"],
            traceRows(trace.steps),
          )
        : h("p", {}, "No agent step was traced in this shift."),
      h(
        "p",
        {},
        h("a", { href: raw }, "The trace as JSON"),
        " (steps only: briefs, prompts and keys are never included).",
      ),
      h("p", { class: "byline" }, futureAgiText(trace.futureAgi)),
    ),
  );
  show(...parts);
}

const PAGES = {
  map: renderMap,
  report: renderReport,
  bomb: renderBomb,
  proof: renderProof,
  missing: async () => show(h("p", { class: "notice error" }, "There is no such page. Go back to the Year Map.")),
};

async function boot() {
  app.mode = document.documentElement.dataset.mode === "recording" ? "recording" : "live";
  const route = routeOf(siteRelative());
  document.body.dataset.page = route.page;
  if (route.page === "map") {
    // Loading: the empty calendar at once.
    show(h("div", { id: "calendar" }));
    renderCalendar();
    app.year = undefined;
    app.focus = undefined;
  }
  try {
    app.shifts = await api("api/shifts");
    const wanted = new URLSearchParams(location.search).get("shift");
    app.shift = app.shifts.find((s) => s.id === wanted) ?? app.shifts[0];
    if (app.shift) {
      [app.shift, app.bombs] = await Promise.all([
        api(`api/shifts/${app.shift.id}`),
        api(`api/shifts/${app.shift.id}/bombs`),
      ]);
    }
  } catch (error) {
    header();
    show(errorLine(error));
    return;
  }
  header();
  if (app.mode === "recording") setupRecording();
  await (PAGES[route.page] ?? PAGES.missing)(route);
}

/** `21–22 December 2026`: the dates of the recorded night. */
export function nightDates(startedAt, endedAt) {
  const a = startedAt.slice(0, 10);
  const b = (endedAt ?? startedAt).slice(0, 10);
  if (a === b) return longDate(a);
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  if (ay === by && am === bm) return `${ad}–${bd} ${monthName(am)} ${ay}`;
  return `${longDate(a)} – ${longDate(b)}`;
}

const REPLAY_MS = 60_000;

async function replay(button) {
  if (routeOf(siteRelative()).page !== "map") {
    location.href = new URL("./", document.baseURI).href;
    return;
  }
  button.disabled = true;
  const final = app.days;
  const steps = replaySteps(app.events, final, app.bombs);
  app.days = final.map((d) => ({ ...d, state: "not_tested", failedTests: 0, bombIds: [] }));
  renderCalendar();
  const pause = Math.max(10, Math.floor(REPLAY_MS / Math.max(1, steps.length)));
  const byDate = new Map(app.days.map((d, i) => [d.date, i]));
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  for (const step of steps) {
    await new Promise((done) => setTimeout(done, pause));
    const i = byDate.get(step.day);
    if (i === undefined) continue;
    app.days[i] = step.entry;
    const old = document.querySelector(`button.day[data-date="${step.day}"]`);
    if (!old) continue;
    const fresh = dayButton(step.day, step.entry, true, old.tabIndex === 0);
    old.replaceWith(fresh);
    if (step.stamp && !reduced) fresh.querySelector(".stamp")?.classList.add("landing");
  }
  app.days = final;
  renderCalendar();
  button.disabled = false;
}

function setupRecording() {
  const label = document.getElementById("recording");
  if (!label || !app.shift) return;
  const button = h("button", { type: "button", onclick: () => replay(button) }, "▶ Play the night (one minute)");
  label.replaceChildren(h("span", {}, `Recording of ${nightDates(app.shift.startedAt, app.shift.endedAt)}`), button);
  label.hidden = false;
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  boot();
}

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { secondBefore } from "./agents.js";
import { addDays, parseDay, windowDays } from "./calendar.js";
import type { Config } from "./config.js";
import {
  type BombRow,
  type BombStatus,
  CONFIRMED_STATUSES,
  confirmedAndDismissed,
  FLAKY_REASON,
  type GateRow,
  type Ledger,
  MAX_HEARTBEAT_GAP_MS,
  type ShiftRow,
  testOnlyFixOfProductBug,
} from "./ledger.js";
import { readTraceFile, summarizeTrace, type TraceStep } from "./tracing.js";

/** Ids in a URL: shifts, targets and bombs. */
export const ID_PATTERN = /^[a-z0-9-]{1,40}$/;

/** A request the server refuses, with the status and code it answers with. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What the read-only API needs: the ledger, the config's limits and the data folder. */
export interface ApiContext {
  ledger: Ledger;
  config: Pick<Config, "limits" | "model">;
  dataDir: string;
}

export function checkId(value: string, parameter: string): string {
  if (!ID_PATTERN.test(value)) {
    throw new HttpError(
      400,
      "bad_parameter",
      `${parameter} must be 1 to 40 of a-z, 0-9 and -, got "${value.slice(0, 60)}"`,
    );
  }
  return value;
}

/** `YYYY-MM-DD` that is a real calendar day, or a 400 naming the parameter. */
export function checkDate(value: string, parameter: string): string {
  try {
    parseDay(value);
    return value;
  } catch {
    throw new HttpError(
      400,
      "bad_parameter",
      `${parameter} must be a real calendar date YYYY-MM-DD, got "${value.slice(0, 60)}"`,
    );
  }
}

// ---------------------------------------------------------------- shifts

const windowSchema = z.object({
  firstDay: z.string(),
  days: z.number().int().nonnegative(),
  targets: z.array(z.string()),
  workers: z.number().int().positive().optional(),
});

export interface ShiftWindow {
  firstDay: string;
  lastDay: string;
  days: number;
  targets: string[];
  workers: number | null;
}

export function shiftWindow(shift: ShiftRow): ShiftWindow {
  let parsed: z.infer<typeof windowSchema> | undefined;
  try {
    parsed = windowSchema.parse(JSON.parse(shift.config_json));
  } catch {
    parsed = undefined;
  }
  const firstDay = parsed?.firstDay ?? shift.started_at.slice(0, 10);
  const days = parsed?.days ?? 0;
  return {
    firstDay,
    lastDay: days > 0 ? addDays(firstDay, days - 1) : firstDay,
    days,
    targets: parsed?.targets ?? [],
    workers: parsed?.workers ?? null,
  };
}

function getShift(ledger: Ledger, id: string): ShiftRow {
  const shift = ledger.getShift(checkId(id, "shift id"));
  if (!shift) throw new HttpError(404, "not_found", `No shift ${id}`);
  return shift;
}

/** Times of the shift's restarts (`shift.resume` events), oldest first. */
export function restartTimes(ledger: Ledger, shiftId: string): string[] {
  return (
    ledger.db
      .prepare("SELECT at FROM events WHERE shift_id = ? AND kind = 'shift.resume' ORDER BY id")
      .all(shiftId) as { at: string }[]
  ).map((r) => r.at);
}

export function probeCount(ledger: Ledger, shiftId: string): number {
  return (ledger.db.prepare("SELECT COUNT(*) AS n FROM probes WHERE shift_id = ?").get(shiftId) as { n: number }).n;
}

/** The finished probes of a shift that the time gate ran; the rest of `probeCount` are sweep and pinning. */
export function gateProbeCount(ledger: Ledger, shiftId: string): number {
  const row = ledger.db
    .prepare("SELECT COUNT(*) AS n FROM probes WHERE shift_id = ? AND purpose = 'gate'")
    .get(shiftId) as { n: number };
  return row.n;
}

export interface ShiftSummary {
  id: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  plannedHours: number;
  restarts: number;
  window: ShiftWindow;
  sweep: { planned: number; decided: number; void: number; failing: number; kept: number };
  probes: number;
  repeated: number;
  interrupted: number;
}

export function shiftSummary(ledger: Ledger, shift: ShiftRow): ShiftSummary {
  const s = ledger.shiftStats(shift.id);
  return {
    id: shift.id,
    status: shift.status,
    startedAt: shift.started_at,
    endedAt: shift.ended_at,
    plannedHours: shift.planned_hours,
    restarts: shift.restarts,
    window: shiftWindow(shift),
    sweep: { planned: s.days, decided: s.decided, void: s.void, failing: s.failing, kept: s.kept },
    probes: probeCount(ledger, shift.id),
    repeated: s.repeated,
    interrupted: s.interrupted,
  };
}

/** Every shift, newest first. */
export function listShifts(ledger: Ledger): ShiftSummary[] {
  const rows = ledger.db
    .prepare("SELECT * FROM shifts ORDER BY started_at DESC, rowid DESC")
    .all() as unknown as ShiftRow[];
  return rows.map((r) => shiftSummary(ledger, r));
}

export interface FalseMerge {
  pullRequest: string;
  /** `pull request #1`, from its URL. */
  pullText: string;
  mergedAt: string;
  tryNumber: number;
  tryStartedAt: string;
  /** What the reader is told instead of the merge. */
  reason: string;
}

/**
 * A merge the ledger records but the try did not make: the bomb is `merged`, yet its pull request was merged before
 * the try it belongs to started (an old pull request reused). Undefined for every true merge, kept ones included.
 */
export function falseMerge(ledger: Ledger, bombId: string): FalseMerge | undefined {
  const bomb = ledger.getBomb(bombId);
  if (bomb?.status !== "merged") return undefined;
  const pull = ledger.pullOfBomb(bombId);
  if (!pull?.merged_at) return undefined;
  const attempt = ledger.attemptsOf(bombId).find((a) => a.id === pull.attempt_id);
  if (!attempt || !(Date.parse(pull.merged_at) < Date.parse(attempt.started_at))) return undefined;
  const n = /\/pull\/(\d+)\/?$/.exec(pull.url)?.[1];
  const pullText = n ? `pull request #${n}` : "the pull request";
  return {
    pullRequest: pull.url,
    pullText,
    mergedAt: pull.merged_at,
    tryNumber: attempt.number,
    tryStartedAt: attempt.started_at,
    reason: `the crew logged a merge, but ${pullText} was merged before this try started, so the fix is not on main`,
  };
}

/**
 * A bomb as every count, page, report and export shows it: a false merge (see `falseMerge`) is left for a person,
 * not merged. The ledger row itself stays as it is.
 */
export function shownBomb(ledger: Ledger, bomb: BombRow): BombRow {
  const f = bomb.status === "merged" ? falseMerge(ledger, bomb.id) : undefined;
  return f ? { ...bomb, status: "needs_human", dismiss_reason: f.reason } : bomb;
}

/**
 * A true merge whose merged try changes only tests while the Detective put the bug in product code (the rule
 * `testOnlyFixOfProductBug`): merged, but not fixed. Every page, report and export says so instead of "fixed".
 */
export function bugStillInProduct(ledger: Ledger, bombId: string): boolean {
  const bomb = ledger.getBomb(bombId);
  if (bomb?.status !== "merged" || falseMerge(ledger, bombId)) return false;
  const pull = ledger.pullOfBomb(bombId);
  const mergedTry = pull ? ledger.attemptsOf(bombId).find((a) => a.id === pull.attempt_id) : undefined;
  return testOnlyFixOfProductBug(bomb, mergedTry);
}

/**
 * The bombs of a shift: those it found, and those found earlier that hold its failing days (a shift run again
 * over the same window keeps its days and finds no new bomb). By break instant.
 */
export function shiftBombs(ledger: Ledger, shift: ShiftRow): BombRow[] {
  const out = ledger.bombsOfShift(shift.id).map((b) => shownBomb(ledger, b));
  const ids = new Set(out.map((b) => b.id));
  for (const day of shiftDays(ledger, shift)) {
    for (const id of day.bombIds) {
      const bomb = ids.has(id) ? undefined : ledger.getBomb(id);
      if (!bomb) continue;
      ids.add(id);
      out.push(shownBomb(ledger, bomb));
    }
  }
  return out.sort((a, b) => a.break_utc.localeCompare(b.break_utc) || a.id.localeCompare(b.id));
}

export function bombCountsByStatus(ledger: Ledger, shift: ShiftRow): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of shiftBombs(ledger, shift)) out[b.status] = (out[b.status] ?? 0) + 1;
  return out;
}

/**
 * "Bombs confirmed" of a shift, as the heartbeat, the API, the page and the report all say it: every bomb of
 * the shift confirmed, whatever its state now (fixing, gated, merged, needs_human...), dismissed ones apart.
 */
export function shiftBombNumbers(ledger: Ledger, shiftId: string): { confirmed: number; dismissed: number } {
  const shift = ledger.getShift(shiftId);
  return shift ? confirmedAndDismissed(bombCountsByStatus(ledger, shift)) : ledger.bombCounts(shiftId);
}

/**
 * Whether a bomb is the reader's to act on ("Needs you"), the one rule of the report, the API and the page: left to
 * a person or parked, always; confirmed but unfinished, once no crew is running that could still finish it.
 */
export function needsReader(status: BombStatus, shiftRunning: boolean): boolean {
  if (status === "needs_human" || status === "parked") return true;
  return CONFIRMED_STATUSES.includes(status) && status !== "merged" && !shiftRunning;
}

export function shiftDetail(ctx: ApiContext, id: string) {
  const { ledger, config } = ctx;
  const shift = getShift(ledger, id);
  const summary = shiftSummary(ledger, shift);
  const endedMs = shift.ended_at ? Date.parse(shift.ended_at) : Date.now();
  const usedHours = Math.max(0, (endedMs - Date.parse(shift.started_at)) / 3_600_000);
  return {
    ...summary,
    targets: summary.window.targets.map((t) => {
      const row = ledger.getTarget(t);
      return {
        id: t,
        commit: row?.commit_sha ?? null,
        runner: row?.runner ?? null,
        timeZone: row?.time_zone ?? null,
        suiteMs: row?.suite_ms ?? null,
        mirrorRepo: row?.mirror_repo ?? null,
      };
    }),
    limits: {
      hours: { limit: config.limits.hours, planned: shift.planned_hours, used: Math.round(usedHours * 100) / 100 },
      workers: { limit: config.limits.workers, used: summary.window.workers },
      modelBudgetUsd: {
        limit: config.limits.modelBudgetUsd,
        used: Math.round(ledger.modelSpendUsd() * 10_000) / 10_000,
      },
      rebisectMinutes: config.limits.rebisectMinutes,
    },
    restartTimes: restartTimes(ledger, shift.id),
    bombs: bombCountsByStatus(ledger, shift),
    bombsConfirmed: shiftBombNumbers(ledger, shift.id).confirmed,
    needsYou: shiftBombs(ledger, shift).filter((b) => needsReader(b.status, shift.status === "running")).length,
    plug: plugTest(ledger, shift.id),
  };
}

// ---------------------------------------------------------------- days

export const DAY_STATES = ["not_tested", "running", "passed", "failed", "fixed", "false_alarm", "void"] as const;
export type DayState = (typeof DAY_STATES)[number];

/** Worse first: what "All targets" shows when targets disagree. */
const WORST: readonly DayState[] = ["failed", "fixed", "false_alarm", "void", "running", "not_tested", "passed"];

export function worstState(states: readonly DayState[]): DayState {
  for (const s of WORST) if (states.includes(s)) return s;
  return "not_tested";
}

export interface DayEntry {
  date: string;
  state: DayState;
  probes: number;
  failedTests: number;
  bombIds: string[];
  /** Void because every failing test was dismissed as flaky. */
  flaky?: boolean;
  /** On a failed day: failing tests that a merged fix already covers (others still fail). */
  fixedTests?: number;
}

/** The day events of a shift, in order; the plan of this query must use `events_shift_id`. */
export const DAY_EVENTS_SQL = `SELECT kind, target_id AS targetId, json_extract(data_json, '$.day') AS day,
  json_extract(data_json, '$.state') AS state, json_extract(data_json, '$.failing') AS failing,
  json_extract(data_json, '$.targetId') AS dataTarget, json_extract(data_json, '$.probeKey') AS probeKey, message
  FROM events WHERE shift_id = ? AND kind IN ('day', 'probe.start', 'probe.finish') ORDER BY id`;

export const DAY_PROBES_SQL = `SELECT target_id AS targetId, substr(at_utc, 1, 10) AS day, COUNT(*) AS n
  FROM probes WHERE shift_id = ? GROUP BY target_id, day`;

/** SQLite's plan for the days queries, one detail line per step. */
export function daysQueryPlan(ledger: Ledger): string[] {
  return [DAY_EVENTS_SQL, DAY_PROBES_SQL].flatMap((sql) =>
    (ledger.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("x") as { detail: string }[]).map((r) => r.detail),
  );
}

export interface DayEventTarget {
  targetId: string | null;
  dataTarget?: unknown;
  probeKey?: unknown;
  message?: string | null;
}

/**
 * The target of a day event. Shifts before M7 wrote failing and void days without `target_id`: their target is
 * the first field of the probe key, or else the first word of the line (`gym-pass stays void on ...`).
 */
export function dayEventTarget(r: DayEventTarget): string | undefined {
  if (r.targetId) return r.targetId;
  if (typeof r.dataTarget === "string" && r.dataTarget) return r.dataTarget;
  if (typeof r.probeKey === "string" && r.probeKey.includes("|")) return r.probeKey.slice(0, r.probeKey.indexOf("|"));
  const word = (r.message ?? "").split(" ")[0];
  return word && ID_PATTERN.test(word) ? word : undefined;
}

interface DayTrack {
  last: "day" | "probe.start" | "probe.finish";
  state?: string;
  failing: string[];
}

interface BombWithTests extends BombRow {
  tests: Set<string>;
}

function parseFailing(text: unknown): string[] {
  if (typeof text !== "string") return [];
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * One target's day: failed; fixed (every failing test held by a merged bomb, or a false alarm); false_alarm
 * (every failing test held only by a dismissed bomb or dismissed as flaky, at least one a false alarm); or
 * void when all were flaky. A false alarm's instant is not trusted (it may move with the start time), so a
 * dismissed bomb holds its tests on any day that no live bomb holds them.
 */
export function classifyFailingDay(
  date: string,
  failing: readonly string[],
  bombs: readonly BombWithTests[],
  shiftId: string,
): { state: DayState; bombIds: string[]; flaky: boolean; fixedTests?: number } {
  const at = `${date}T12:00:00Z`;
  const bombIds = new Set<string>();
  let flakyCount = 0;
  let alarmCount = 0;
  let mergedCount = 0;
  for (const test of failing) {
    const flaky = bombs.some(
      (b) =>
        b.shift_id === shiftId && b.status === "dismissed" && b.dismiss_reason === FLAKY_REASON && b.tests.has(test),
    );
    if (flaky) {
      flakyCount++;
      continue;
    }
    const holders = bombs.filter(
      (b) =>
        b.status !== "dismissed" && b.tests.has(test) && b.break_utc <= at && (b.end_utc === null || b.end_utc > at),
    );
    if (holders.length === 0) {
      const alarms = bombs.filter(
        (b) => b.status === "dismissed" && b.dismiss_reason !== FLAKY_REASON && b.tests.has(test),
      );
      if (alarms.length > 0) {
        alarmCount++;
        for (const b of alarms) bombIds.add(b.id);
        continue;
      }
    }
    for (const b of holders) bombIds.add(b.id);
    if (holders.some((b) => b.status === "merged")) mergedCount++;
  }
  const ids = [...bombIds].sort((a, b) => a.localeCompare(b));
  const real = failing.length - flakyCount - alarmCount;
  if (failing.length > 0 && real === 0) {
    if (alarmCount > 0) return { state: "false_alarm", bombIds: ids, flaky: false };
    return { state: "void", bombIds: [], flaky: true };
  }
  const state: DayState = real > 0 && mergedCount === real ? "fixed" : "failed";
  // A day that still fails on open bombs says how many of its failing tests a merged fix already covers.
  if (state === "failed" && mergedCount > 0) return { state, bombIds: ids, flaky: false, fixedTests: mergedCount };
  return { state, bombIds: ids, flaky: false };
}

/**
 * One entry per day of the shift's window. With `target`, that target's days; without, the worst state
 * across the shift's targets (probes and failing tests added up).
 */
export function shiftDays(
  ledger: Ledger,
  shift: ShiftRow,
  options: { target?: string | undefined; from?: string | undefined; to?: string | undefined } = {},
): DayEntry[] {
  const w = shiftWindow(shift);
  const targets = options.target ? [options.target] : w.targets;
  const tracks = new Map<string, DayTrack>();
  const rows = ledger.db.prepare(DAY_EVENTS_SQL).all(shift.id) as unknown as (DayEventTarget & {
    kind: DayTrack["last"];
    day: string | null;
    state: string | null;
    failing: string | null;
  })[];
  for (const r of rows) {
    const target = dayEventTarget(r);
    if (!target || !r.day) continue;
    const key = `${target}|${r.day}`;
    const before = tracks.get(key);
    if (r.kind === "day") {
      tracks.set(key, { last: "day", state: r.state ?? "void", failing: parseFailing(r.failing) });
    } else if (before?.state === undefined) {
      tracks.set(key, { last: r.kind, failing: [] });
    } else {
      tracks.set(key, { ...before, last: r.kind });
    }
  }
  const probes = new Map<string, number>();
  for (const r of ledger.db.prepare(DAY_PROBES_SQL).all(shift.id) as { targetId: string; day: string; n: number }[]) {
    probes.set(`${r.targetId}|${r.day}`, r.n);
  }
  const bombsOf = new Map<string, BombWithTests[]>();
  for (const t of targets) {
    bombsOf.set(
      t,
      ledger.bombsOfTarget(t).map((b) => ({ ...shownBomb(ledger, b), tests: new Set(ledger.testsOfBomb(b.id)) })),
    );
  }
  const running = shift.status === "running";
  const out: DayEntry[] = [];
  for (const date of windowDays(w.firstDay, w.days)) {
    if (options.from && date < options.from) continue;
    if (options.to && date > options.to) continue;
    const perTarget: DayEntry[] = targets.map((t) => {
      const key = `${t}|${date}`;
      const track = tracks.get(key);
      const n = probes.get(key) ?? 0;
      const base = { date, probes: n, failedTests: 0, bombIds: [] as string[] };
      if (track?.state === undefined) {
        return { ...base, state: running && track?.last === "probe.start" ? "running" : "not_tested" };
      }
      if (track.state === "pass") return { ...base, state: "passed" };
      if (track.state !== "fail") return { ...base, state: "void" };
      const c = classifyFailingDay(date, track.failing, bombsOf.get(t) ?? [], shift.id);
      return {
        ...base,
        state: c.state,
        failedTests: track.failing.length,
        bombIds: c.bombIds,
        ...(c.flaky ? { flaky: true } : {}),
        ...(c.fixedTests ? { fixedTests: c.fixedTests } : {}),
      };
    });
    const state = worstState(perTarget.map((e) => e.state));
    const entry: DayEntry = {
      date,
      state,
      probes: perTarget.reduce((sum, e) => sum + e.probes, 0),
      failedTests: perTarget.reduce((sum, e) => sum + e.failedTests, 0),
      bombIds: [...new Set(perTarget.flatMap((e) => e.bombIds))].sort((a, b) => a.localeCompare(b)),
    };
    if (state === "void" && perTarget.some((e) => e.flaky)) entry.flaky = true;
    const fixedTests = perTarget.reduce((sum, e) => sum + (e.fixedTests ?? 0), 0);
    if (state === "failed" && fixedTests > 0) entry.fixedTests = fixedTests;
    out.push(entry);
  }
  return out;
}

export function daysOf(
  ctx: ApiContext,
  id: string,
  query: { target?: string | null; from?: string | null; to?: string | null },
): DayEntry[] {
  const shift = getShift(ctx.ledger, id);
  let target: string | undefined;
  if (query.target !== null && query.target !== undefined) {
    target = checkId(query.target, "target");
    if (!shiftWindow(shift).targets.includes(target)) {
      throw new HttpError(404, "not_found", `Shift ${shift.id} has no target ${target}`);
    }
  }
  const from = query.from === null || query.from === undefined ? undefined : checkDate(query.from, "from");
  const to = query.to === null || query.to === undefined ? undefined : checkDate(query.to, "to");
  return shiftDays(ctx.ledger, shift, { target, from, to });
}

// ---------------------------------------------------------------- bombs

export function sonarIssueUrl(sonarKey: string | null | undefined, issue: string | null): string | null {
  if (!sonarKey || !issue) return null;
  return `https://sonarcloud.io/project/issues?id=${encodeURIComponent(sonarKey)}&open=${encodeURIComponent(issue)}`;
}

export function bombSummary(ledger: Ledger, b: BombRow) {
  const pull = ledger.pullOfBomb(b.id);
  return {
    id: b.id,
    target: b.target_id,
    breakUtc: b.break_utc,
    endUtc: b.end_utc,
    status: b.status,
    tests: ledger.testsOfBomb(b.id).length,
    cause: b.root_cause,
    pullRequest: pull?.url ?? null,
    // A false merge was not merged by this bomb's fix: no stamp lands for it.
    mergedAt: falseMerge(ledger, b.id) ? null : (pull?.merged_at ?? null),
    bugStillInProduct: bugStillInProduct(ledger, b.id),
    sonarIssue: sonarIssueUrl(ledger.getTarget(b.target_id)?.sonar_key, b.sonar_issue),
  };
}

export function bombsOf(ctx: ApiContext, id: string) {
  const shift = getShift(ctx.ledger, id);
  return shiftBombs(ctx.ledger, shift).map((b) => bombSummary(ctx.ledger, b));
}

export const GATE_IDS = ["G1", "G2", "G3", "G4", "G5", "G6", "G7"] as const;
export const DIFF_CAP_BYTES = 100 * 1024;

/** The gates in plain words: the one place the report, report.md and the bomb page take them from. */
export const GATE_WORDS: Readonly<Record<(typeof GATE_IDS)[number], string>> = {
  G1: "the whole suite passes today",
  G2: "passes one second before and after the break",
  G3: "no new failure on risky days",
  G4: "still passes 100 years ahead",
  G5: "the fix obeys the rules for diffs",
  // Not built yet: every try records it as not run.
  G6: "a second fixer reviews the fix",
  G7: "SonarQube's quality gate",
};

/** SonarQube quality gate condition keys in plain words. */
export const CONDITION_WORDS: Readonly<Record<string, string>> = {
  new_coverage: "test coverage of the new code",
  new_reliability_rating: "reliability of the new code",
};

/** A gate's short name in words; an unknown id as it is. */
export function gateName(id: string): string {
  return Object.hasOwn(GATE_WORDS, id) ? GATE_WORDS[id as keyof typeof GATE_WORDS] : id;
}

/** A text with each known SonarQube condition key in words; an unknown key is left as it is. */
export function withConditionWords(text: string): string {
  return text.replace(/\b[a-z]+(?:_[a-z]+)+\b/g, (key) =>
    Object.hasOwn(CONDITION_WORDS, key) ? (CONDITION_WORDS[key] as string) : key,
  );
}

/** G1 to G7 of one try, each PASSED, FAILED or NOT RUN with its name in words; a check with no row was not reached. */
export function gateStamps(rows: readonly GateRow[]) {
  return GATE_IDS.map((id) => {
    const name = GATE_WORDS[id];
    const row = rows.find((r) => r.check_id === id);
    if (!row) return { id, name, result: "NOT RUN", detail: "not reached" };
    const result = row.result === "pass" ? "PASSED" : row.result === "fail" ? "FAILED" : "NOT RUN";
    return { id, name, result, detail: withConditionWords(row.detail ?? "") };
  });
}

function readDiff(path: string | null): string | null {
  if (!path || !existsSync(path)) return null;
  try {
    if (!statSync(path).isFile()) return null;
    const text = readFileSync(path, "utf8");
    return text.length > DIFF_CAP_BYTES ? `${text.slice(0, DIFF_CAP_BYTES)}\n… (cut at 100 KB)` : text;
  } catch {
    return null;
  }
}

export function bombDetail(ctx: ApiContext, id: string) {
  const { ledger } = ctx;
  const row = ledger.getBomb(checkId(id, "bomb id"));
  if (!row) throw new HttpError(404, "not_found", `No bomb ${id}`);
  const bomb = shownBomb(ledger, row);
  const tests = ledger.testsOfBomb(bomb.id);
  const failures = new Map(ledger.failuresAt(bomb.target_id, bomb.break_utc, tests).map((f) => [f.testId, f]));
  const tries = ledger.attemptsOf(bomb.id).map((a) => ({
    number: a.number,
    outcome: a.outcome,
    reason: a.reason,
    filesChanged: a.files_changed,
    linesChanged: a.lines_changed,
    touchesProduct: a.touches_product === null ? null : a.touches_product === 1,
    startedAt: a.started_at,
    finishedAt: a.finished_at,
    gates: gateStamps(ledger.gatesOf(a.id)),
    gated: ledger.gatesOf(a.id).length > 0,
    diffPath: a.diff_path,
  }));
  const gatedTry = [...tries].reverse().find((t) => t.gated);
  const diffTry = [...tries].reverse().find((t) => t.diffPath);
  return {
    ...bombSummary(ledger, bomb),
    shift: bomb.shift_id,
    class: bomb.class,
    file: bomb.file,
    line: bomb.line,
    inTest: bomb.in_test === null ? null : bomb.in_test === 1,
    strategy: bomb.strategy,
    confidence: bomb.confidence,
    dismissReason: bomb.dismiss_reason,
    bisects: [bomb.bisect_1, bomb.bisect_2].map((at, i) => ({ number: i + 1, breakUtc: at })),
    before: { atUtc: secondBefore(bomb.break_utc), state: "passed" },
    after: { atUtc: bomb.break_utc, state: "failed", failedTests: tests.length },
    failingTests: tests.map((t) => ({ id: t, message: failures.get(t)?.message ?? null })),
    tries: tries.map(({ diffPath: _d, gated: _g, ...rest }) => rest),
    gates: gatedTry ? { try: gatedTry.number, stamps: gatedTry.gates } : { try: null, stamps: gateStamps([]) },
    diff: readDiff(diffTry?.diffPath ?? null),
  };
}

// ---------------------------------------------------------------- events

/** Kinds the page sees: human log lines and state changes. Probe bookkeeping stays out. */
const HIDDEN_SQL = "'probe.start', 'probe.finish'";

export interface PageEvent {
  id: number;
  at: string;
  kind: string;
  level: string;
  target: string | null;
  bomb: string | null;
  message: string;
  data?: Record<string, unknown>;
}

const DATA_FIELDS: Readonly<Record<string, readonly string[]>> = {
  day: ["day", "state"],
  "shift.back": ["kept", "repeated", "interrupted"],
  "shift.resume": ["restarts"],
  heartbeat: ["decided", "days", "failing", "void", "starts", "repeated"],
};

export function pageEvent(row: {
  id: number;
  at: string;
  kind: string;
  level: string;
  target_id: string | null;
  bomb_id: string | null;
  message: string;
  data_json: string | null;
}): PageEvent {
  const out: PageEvent = {
    id: row.id,
    at: row.at,
    kind: row.kind,
    level: row.level,
    target: row.target_id,
    bomb: row.bomb_id,
    message: row.message,
  };
  const fields = DATA_FIELDS[row.kind];
  if (fields && row.data_json) {
    try {
      const raw = JSON.parse(row.data_json) as Record<string, unknown>;
      const data: Record<string, unknown> = {};
      for (const f of fields) if (f in raw) data[f] = raw[f];
      if (row.kind === "day" && Array.isArray(raw.failing)) data.failedTests = raw.failing.length;
      out.data = data;
      if (row.kind === "day" && !out.target) {
        const target = dayEventTarget({
          targetId: null,
          dataTarget: raw.targetId,
          probeKey: raw.probeKey,
          message: row.message,
        });
        if (target) out.target = target;
      }
    } catch {
      // a broken data_json is left out
    }
  }
  return out;
}

/** The page's events of a shift after `afterId`, oldest first. */
export function eventsAfter(ledger: Ledger, shiftId: string, afterId: number, limit = 500): PageEvent[] {
  const rows = ledger.db
    .prepare(`SELECT * FROM events WHERE shift_id = ? AND id > ? AND kind NOT IN (${HIDDEN_SQL}) ORDER BY id LIMIT ?`)
    .all(shiftId, afterId, limit) as unknown as Parameters<typeof pageEvent>[0][];
  return rows.map(pageEvent);
}

/** The id just before the newest `n` page events: where a first connection starts. */
export function tailStart(ledger: Ledger, shiftId: string, n: number): number {
  const row = ledger.db
    .prepare(
      `SELECT MIN(id) AS id FROM (SELECT id FROM events WHERE shift_id = ? AND kind NOT IN (${HIDDEN_SQL}) ORDER BY id DESC LIMIT ?)`,
    )
    .get(shiftId, n) as { id: number | null };
  return row.id === null ? 0 : row.id - 1;
}

/** `Last-Event-ID` (or `?lastEventId=`): a whole number, else a 400. */
export function checkEventId(value: string, parameter: string): number {
  if (!/^\d{1,15}$/.test(value)) {
    throw new HttpError(400, "bad_parameter", `${parameter} must be a whole number, got "${value.slice(0, 60)}"`);
  }
  return Number(value);
}

export function shiftOf(ctx: ApiContext, id: string): ShiftRow {
  return getShift(ctx.ledger, id);
}

/** Every page event of a shift (the export's recording). */
export function allEvents(ledger: Ledger, shiftId: string): PageEvent[] {
  const out: PageEvent[] = [];
  let after = 0;
  for (;;) {
    const page = eventsAfter(ledger, shiftId, after, 1_000);
    if (page.length === 0) return out;
    out.push(...page);
    after = (page.at(-1) as PageEvent).id;
  }
}

export function shiftDir(dataDir: string, shiftId: string): string {
  return join(dataDir, checkId(shiftId, "shift id"));
}

const SWEEP_AGENT = "crew job: sweep probe";

/**
 * Sweep probes folded into one row per target: how many, and their real time from the ledger (the probe that
 * decided each day; the job span itself only waits on the queue). Days kept from an earlier shift say so.
 * Every other step stays as it is, so the Detective, Tirion and the Editor are not buried under the sweep.
 */
export function groupSweepSteps(ledger: Ledger, shiftId: string, steps: readonly TraceStep[]): TraceStep[] {
  const durations = new Map<string, { ms: number; kept: boolean }>();
  const rows = ledger.db
    .prepare(
      // The probe named by the day event, or else (older events carry no key) the newest decided sweep probe of
      // that target at noon of that day.
      `WITH d AS (
         SELECT e.id, e.target_id AS targetId, json_extract(e.data_json, '$.targetId') AS dataTarget,
           json_extract(e.data_json, '$.day') AS day, json_extract(e.data_json, '$.probeKey') AS probeKey
         FROM events e WHERE e.shift_id = ? AND e.kind = 'day')
       SELECT d.targetId, d.dataTarget, d.day, p.duration_ms AS ms, p.shift_id AS probeShift
       FROM d JOIN probes p ON p.id = COALESCE(
         (SELECT k.id FROM probes k WHERE k.probe_key = d.probeKey),
         (SELECT s.id FROM probes s WHERE s.target_id = COALESCE(d.targetId, d.dataTarget)
            AND s.at_utc = d.day || 'T12:00:00Z' AND s.purpose = 'sweep' AND s.status IN ('pass', 'fail')
            ORDER BY s.finished_at DESC LIMIT 1))
       ORDER BY d.id`,
    )
    .all(shiftId) as {
    targetId: string | null;
    dataTarget: unknown;
    day: string;
    ms: number | null;
    probeShift: string;
  }[];
  for (const r of rows) {
    const target = dayEventTarget({ targetId: r.targetId, dataTarget: r.dataTarget });
    if (target) durations.set(`${target} ${r.day}`, { ms: r.ms ?? 0, kept: r.probeShift !== shiftId });
  }
  const groups = new Map<string, TraceStep & { count: number; kept: number }>();
  const out: TraceStep[] = [];
  for (const s of steps) {
    if (s.agent !== SWEEP_AGENT) {
      out.push(s);
      continue;
    }
    const target = s.subject.split(" ")[0] ?? s.subject;
    const known = durations.get(s.subject);
    const ms = known ? known.ms : (s.durationMs ?? 0);
    const g = groups.get(target);
    if (g) {
      g.count++;
      g.durationMs = (g.durationMs ?? 0) + ms;
      if (known?.kept) g.kept++;
    } else {
      const row = { ...s, subject: target, durationMs: ms, count: 1, kept: known?.kept ? 1 : 0 };
      groups.set(target, row);
      out.push(row);
    }
  }
  return out.map((s) => {
    if (!("count" in s)) return s;
    const { count: n, kept, ...rest } = s as TraceStep & { count: number; kept: number };
    const keptText = kept > 0 ? `, ${kept} kept from earlier` : "";
    return { ...rest, agent: `${SWEEP_AGENT}s`, outcome: `${n} ${n === 1 ? "probe" : "probes"}${keptText}` };
  });
}

/** The Proof page's agent trace of a shift: the steps (never briefs or keys) and whether Future AGI got them. */
export function traceOf(ctx: ApiContext, id: string) {
  const shift = getShift(ctx.ledger, id);
  const steps = groupSweepSteps(
    ctx.ledger,
    shift.id,
    summarizeTrace(readTraceFile(join(ctx.dataDir, shift.id, "trace.json"))),
  );
  const sink = ctx.ledger.db
    .prepare(
      "SELECT json_extract(data_json, '$.futureAgi') AS on_ FROM events WHERE shift_id = ? AND kind = 'trace.sink' ORDER BY id DESC LIMIT 1",
    )
    .get(shift.id) as { on_: number | null } | undefined;
  return {
    shift: shift.id,
    steps,
    futureAgi: sink === undefined || sink.on_ === null ? null : sink.on_ === 1,
  };
}

export const NOT_RUN = { status: "not_run", items: [] as unknown[] };

// ---------------------------------------------------------------- the plug test

export interface PlugTest {
  /** Times the crew came back (`shift.resume`), after a crash or a stop. */
  restarts: number;
  /** Of them, the ones after a `postdated stop`; the rest followed a crash or a pulled plug. */
  afterStop: number;
  /** Probes started and never finished before a restart: run again. */
  interrupted: number;
  /** Probes started again after they had finished: must be 0. */
  repeated: number;
  /** Days the crew kept across restarts (the most any comeback kept). */
  kept: number;
  quiet: { hours: number; startAt: string; endAt: string } | null;
  /** Heartbeats further apart than {@link MAX_HEARTBEAT_GAP_MS}. */
  heartbeatGaps: number;
}

/** The plug test of a shift, from its ledger events only. */
export function plugTest(ledger: Ledger, shiftId: string): PlugTest {
  const rows = ledger.db
    .prepare(
      "SELECT kind, at, data_json FROM events WHERE shift_id = ? AND kind IN ('shift.resume', 'shift.stop', 'shift.back', 'heartbeat') ORDER BY id",
    )
    .all(shiftId) as { kind: string; at: string; data_json: string | null }[];
  let restarts = 0;
  let afterStop = 0;
  let stopped = false;
  let kept = 0;
  let gaps = 0;
  let lastBeat: number | undefined;
  for (const r of rows) {
    if (r.kind === "shift.stop") stopped = true;
    if (r.kind === "shift.resume") {
      restarts++;
      if (stopped) afterStop++;
      stopped = false;
      lastBeat = undefined;
    }
    if (r.kind === "shift.back") {
      try {
        const n = (JSON.parse(r.data_json ?? "{}") as { kept?: unknown }).kept;
        if (typeof n === "number" && n > kept) kept = n;
      } catch {
        // a broken data_json keeps nothing
      }
    }
    if (r.kind === "heartbeat") {
      const at = Date.parse(r.at);
      if (lastBeat !== undefined && at - lastBeat > MAX_HEARTBEAT_GAP_MS) gaps++;
      lastBeat = at;
    }
  }
  const stats = ledger.shiftStats(shiftId);
  const quiet = ledger.longestQuietStretch(shiftId);
  return {
    restarts,
    afterStop,
    interrupted: stats.interrupted,
    repeated: stats.repeated,
    kept,
    quiet: quiet
      ? { hours: Math.round((quiet.ms / 3_600_000) * 100) / 100, startAt: quiet.startAt, endAt: quiet.endAt }
      : null,
    heartbeatGaps: gaps,
  };
}

// ---------------------------------------------------------------- the forecast

/** A target Postdated ships with as a planted sample (`local:samples/...`): its bombs were put there on purpose. */
export function isPlantedSample(origin: string | null | undefined): boolean {
  return typeof origin === "string" && /^local:samples?(\/|$)/.test(origin);
}

/** Bomb states that mean the instant was confirmed by two bisects. */
const CONFIRMED: readonly string[] = CONFIRMED_STATUSES;

export interface ForecastItem {
  bomb: string;
  target: string;
  commit: string | null;
  breakUtc: string;
  failingTests: number;
  /** Checks the bomb with a normal clock once the instant has passed, in a checkout of the pinned commit. */
  command: string;
}

/** The command that runs the failing tests' files; vitest for TypeScript-looking files or ids, else `node --test`. */
export function checkCommand(files: readonly string[], testIds: readonly string[]): string {
  // Paths such as `[id]/route.test.ts` are quoted so no shell expands them.
  const quote = (f: string) => (/^[\w./-]+$/.test(f) ? f : `'${f.replaceAll("'", "'\\''")}'`);
  const list = files.length > 0 ? files.map(quote).join(" ") : "";
  const vitest = files.some((f) => /\.(c|m)?tsx?$/.test(f)) || testIds.some((t) => t.includes(" > "));
  if (vitest) return `npx vitest run${list ? ` ${list}` : ""}`;
  return list ? `node --test ${list}` : "npm test";
}

/**
 * The forecast: every confirmed bomb of a real project (not a planted sample), with a command anyone can run
 * after its instant, with a normal clock, to see it go off. Planted samples are listed apart, never forecast.
 */
export function forecastOf(ledger: Ledger) {
  const rows = ledger.db.prepare("SELECT * FROM bombs ORDER BY break_utc, id").all() as unknown as BombRow[];
  const items: ForecastItem[] = [];
  const planted: { bomb: string; target: string; breakUtc: string }[] = [];
  for (const b of rows) {
    if (!CONFIRMED.includes(b.status)) continue;
    const target = ledger.getTarget(b.target_id);
    if (isPlantedSample(target?.origin)) {
      planted.push({ bomb: b.id, target: b.target_id, breakUtc: b.break_utc });
      continue;
    }
    const tests = ledger.testsOfBomb(b.id);
    const files = [...new Set(ledger.filesOf(b.target_id, tests).values())].sort((x, y) => x.localeCompare(y));
    const commit = target?.commit_sha ?? null;
    const run = checkCommand(files, tests);
    items.push({
      bomb: b.id,
      target: b.target_id,
      commit,
      breakUtc: b.break_utc,
      failingTests: tests.length,
      command: commit ? `git checkout ${commit} && ${run}` : run,
    });
  }
  return { status: items.length > 0 ? "ready" : "empty", items, planted };
}

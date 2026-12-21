import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { secondBefore } from "./agents.js";
import { addDays, parseDay, windowDays } from "./calendar.js";
import type { Config } from "./config.js";
import { type BombRow, FLAKY_REASON, type GateRow, type Ledger, type ShiftRow } from "./ledger.js";
import { readTraceFile, summarizeTrace } from "./tracing.js";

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

/**
 * The bombs of a shift: those it found, and those found earlier that hold its failing days (a shift run again
 * over the same window keeps its days and finds no new bomb). By break instant.
 */
export function shiftBombs(ledger: Ledger, shift: ShiftRow): BombRow[] {
  const out = ledger.bombsOfShift(shift.id);
  const ids = new Set(out.map((b) => b.id));
  for (const day of shiftDays(ledger, shift)) {
    for (const id of day.bombIds) {
      const bomb = ids.has(id) ? undefined : ledger.getBomb(id);
      if (!bomb) continue;
      ids.add(id);
      out.push(bomb);
    }
  }
  return out.sort((a, b) => a.break_utc.localeCompare(b.break_utc) || a.id.localeCompare(b.id));
}

export function bombCountsByStatus(ledger: Ledger, shift: ShiftRow): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of shiftBombs(ledger, shift)) out[b.status] = (out[b.status] ?? 0) + 1;
  return out;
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
  };
}

// ---------------------------------------------------------------- days

export const DAY_STATES = ["not_tested", "running", "passed", "failed", "fixed", "void"] as const;
export type DayState = (typeof DAY_STATES)[number];

/** Worse first: what "All targets" shows when targets disagree. */
const WORST: readonly DayState[] = ["failed", "fixed", "void", "running", "not_tested", "passed"];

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

/** One target's day: failed, fixed (every failing test held by a merged bomb), or void when all were flaky. */
export function classifyFailingDay(
  date: string,
  failing: readonly string[],
  bombs: readonly BombWithTests[],
  shiftId: string,
): { state: DayState; bombIds: string[]; flaky: boolean } {
  const at = `${date}T12:00:00Z`;
  const bombIds = new Set<string>();
  let flakyCount = 0;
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
    for (const b of holders) bombIds.add(b.id);
    if (holders.some((b) => b.status === "merged")) mergedCount++;
  }
  const real = failing.length - flakyCount;
  if (failing.length > 0 && real === 0) return { state: "void", bombIds: [], flaky: true };
  const state: DayState = real > 0 && mergedCount === real ? "fixed" : "failed";
  return { state, bombIds: [...bombIds].sort((a, b) => a.localeCompare(b)), flaky: false };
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
      ledger.bombsOfTarget(t).map((b) => ({ ...b, tests: new Set(ledger.testsOfBomb(b.id)) })),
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
    mergedAt: pull?.merged_at ?? null,
    sonarIssue: sonarIssueUrl(ledger.getTarget(b.target_id)?.sonar_key, b.sonar_issue),
  };
}

export function bombsOf(ctx: ApiContext, id: string) {
  const shift = getShift(ctx.ledger, id);
  return shiftBombs(ctx.ledger, shift).map((b) => bombSummary(ctx.ledger, b));
}

export const GATE_IDS = ["G1", "G2", "G3", "G4", "G5", "G6", "G7"] as const;
export const DIFF_CAP_BYTES = 100 * 1024;

/** G1 to G7 of one try, each PASSED, FAILED or NOT RUN; a check with no row was not reached. */
export function gateStamps(rows: readonly GateRow[]) {
  return GATE_IDS.map((id) => {
    const row = rows.find((r) => r.check_id === id);
    if (!row) return { id, result: "NOT RUN", detail: "not reached" };
    const result = row.result === "pass" ? "PASSED" : row.result === "fail" ? "FAILED" : "NOT RUN";
    return { id, result, detail: row.detail ?? "" };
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
  const bomb = ledger.getBomb(checkId(id, "bomb id"));
  if (!bomb) throw new HttpError(404, "not_found", `No bomb ${id}`);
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

/** The Proof page's agent trace of a shift: the steps (never briefs or keys) and whether Future AGI got them. */
export function traceOf(ctx: ApiContext, id: string) {
  const shift = getShift(ctx.ledger, id);
  const steps = summarizeTrace(readTraceFile(join(ctx.dataDir, shift.id, "trace.json")));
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

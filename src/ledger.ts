import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ProbePurpose = "placebo" | "sweep" | "recheck" | "bisect" | "gate" | "backtest" | "check";
export type ProbeStatus = "pass" | "fail" | "void" | "timeout";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shifts (
  id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, planned_hours REAL, status TEXT,
  restarts INTEGER, config_json TEXT
);
CREATE TABLE IF NOT EXISTS targets (
  id TEXT PRIMARY KEY, origin TEXT, commit_sha TEXT, licence TEXT, image_id TEXT, suite_ms INTEGER,
  time_zone TEXT, runner TEXT, mirror_repo TEXT, sonar_key TEXT, excluded_tests_json TEXT
);
CREATE TABLE IF NOT EXISTS probes (
  id TEXT PRIMARY KEY, probe_key TEXT UNIQUE, shift_id TEXT, target_id TEXT, tree_sha TEXT, at_utc TEXT,
  purpose TEXT CHECK (purpose IN ('placebo','sweep','recheck','bisect','gate','backtest','check')),
  scope TEXT, repetition INTEGER,
  status TEXT CHECK (status IN ('pass','fail','void','timeout')),
  tests INTEGER, failed INTEGER, duration_ms INTEGER, clock_seen TEXT, container_id TEXT,
  started_at TEXT, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS probes_target_at ON probes (target_id, at_utc);
CREATE INDEX IF NOT EXISTS probes_shift_status ON probes (shift_id, status);
CREATE TABLE IF NOT EXISTS failures (
  probe_id TEXT REFERENCES probes (id), test_id TEXT, message TEXT, PRIMARY KEY (probe_id, test_id)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, shift_id TEXT, at TEXT, level TEXT, kind TEXT, target_id TEXT,
  bomb_id TEXT, message TEXT, data_json TEXT
);
CREATE INDEX IF NOT EXISTS events_shift_id ON events (shift_id, id);
CREATE INDEX IF NOT EXISTS events_probe_key ON events (json_extract(data_json, '$.probeKey'), id)
  WHERE kind IN ('probe.start', 'probe.finish');
CREATE TABLE IF NOT EXISTS schedule (id TEXT PRIMARY KEY, last_run_at TEXT);
CREATE TABLE IF NOT EXISTS procs (pgid INTEGER PRIMARY KEY, shift_id TEXT, probe_key TEXT, started_at TEXT);
`;

export type ShiftStatus = "running" | "stopped" | "finished";

export interface ShiftRow {
  id: string;
  started_at: string;
  ended_at: string | null;
  planned_hours: number;
  status: ShiftStatus;
  restarts: number;
  config_json: string;
}

export interface EventRow {
  id: number;
  shift_id: string | null;
  at: string;
  level: string;
  kind: string;
  target_id: string | null;
  bomb_id: string | null;
  message: string;
  data_json: string | null;
}

/** Every probe of one family differs only in its repetition. */
export interface ProbeFamily {
  targetId: string;
  treeSha: string;
  atUtc: string;
  timeZone: string;
  scope?: readonly string[] | undefined;
}

export interface FamilySummary {
  /** The first pass or fail, if any. */
  decisive: ProbeRow | undefined;
  /** Void and timeout probes. */
  voids: number;
  /** All probes of the family: the next repetition number. */
  count: number;
}

export interface ShiftStats {
  days: number;
  decided: number;
  kept: number;
  failing: number;
  void: number;
  starts: number;
  finishes: number;
  repeated: number;
  interrupted: number;
}

export interface QuietStretch {
  startAt: string;
  endAt: string;
  ms: number;
}

export interface ProcRow {
  pgid: number;
  shift_id: string;
  probe_key: string;
  started_at: string;
}

/** Heartbeats further apart than this break a quiet stretch: nobody can prove the crew was alive. */
export const MAX_HEARTBEAT_GAP_MS = 10 * 60_000;

const KEY = "json_extract(data_json, '$.probeKey')";

export interface TargetRow {
  id: string;
  origin: string;
  commit_sha: string | null;
  licence: string;
  image_id: string | null;
  suite_ms: number | null;
  time_zone: string;
  runner: string;
  mirror_repo: string | null;
  sonar_key: string | null;
  excluded_tests_json: string;
}

export interface ProbeRow {
  id: string;
  probe_key: string;
  shift_id: string;
  target_id: string;
  tree_sha: string;
  at_utc: string;
  purpose: ProbePurpose;
  scope: string;
  repetition: number;
  status: ProbeStatus;
  tests: number;
  failed: number;
  duration_ms: number;
  clock_seen: string | null;
  container_id: string | null;
  started_at: string;
  finished_at: string;
}

export interface FailureRow {
  testId: string;
  message: string | null;
}

export interface EventInput {
  shiftId: string | null;
  at?: string;
  level: "info" | "warn" | "error";
  kind: string;
  targetId?: string;
  bombId?: string;
  message: string;
  data?: unknown;
}

export interface ProbeKeyParts {
  targetId: string;
  treeSha: string;
  atUtc: string;
  timeZone: string;
  scope?: readonly string[] | undefined;
  repetition: number;
}

/** Same inputs, same key: target, tree, instant, zone, sorted scope and repetition, joined with `|`. */
export function probeKey(p: ProbeKeyParts): string {
  return [p.targetId, p.treeSha, p.atUtc, p.timeZone, scopeText(p.scope), String(p.repetition)].join("|");
}

export interface Ledger {
  db: DatabaseSync;
  upsertTarget(row: TargetRow): void;
  getTarget(id: string): TargetRow | undefined;
  recordProbe(probe: ProbeRow, failures: FailureRow[]): { inserted: boolean };
  findProbe(key: string): ProbeRow | undefined;
  failuresOf(probeId: string): FailureRow[];
  addEvent(event: EventInput): number;
  /** Called with each event row right after it is written. */
  onEvent(listener: ((row: EventRow) => void) | undefined): void;
  /** One `manual` event for a command a person typed, attached to the running or newest shift. */
  addManual(command: string, options: Record<string, unknown>): number;
  newestShift(): ShiftRow | undefined;
  getShift(id: string): ShiftRow | undefined;
  insertShift(row: ShiftRow): void;
  updateShift(id: string, change: Partial<Pick<ShiftRow, "status" | "restarts" | "ended_at">>): void;
  family(family: ProbeFamily): FamilySummary;
  shiftStats(shiftId: string): ShiftStats;
  longestQuietStretch(shiftId: string): QuietStretch | undefined;
  getScheduleLastRun(id: string): string | undefined;
  setScheduleLastRun(id: string, lastRunAt: string): void;
  addProc(row: ProcRow): void;
  removeProc(pgid: number): void;
  listProcs(): ProcRow[];
  close(): void;
}

function scopeText(scope: readonly string[] | undefined): string {
  return [...(scope ?? [])].sort((a, b) => a.localeCompare(b)).join(",");
}

function windowSize(configJson: string): number {
  try {
    const c = JSON.parse(configJson) as { days?: unknown; targets?: unknown };
    const days = typeof c.days === "number" ? c.days : 0;
    const targets = Array.isArray(c.targets) ? c.targets.length : 0;
    return days * targets;
  } catch {
    return 0;
  }
}

export function openLedger(file: string): Ledger {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // FULL: a ledger commit is on disk before the queue lease is completed (the crash rule).
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);

  const upsertTarget = db.prepare(`
    INSERT INTO targets (id, origin, commit_sha, licence, image_id, suite_ms, time_zone, runner, mirror_repo,
      sonar_key, excluded_tests_json)
    VALUES (:id, :origin, :commit_sha, :licence, :image_id, :suite_ms, :time_zone, :runner, :mirror_repo,
      :sonar_key, :excluded_tests_json)
    ON CONFLICT (id) DO UPDATE SET origin = excluded.origin, commit_sha = excluded.commit_sha,
      licence = excluded.licence, image_id = excluded.image_id, suite_ms = excluded.suite_ms,
      time_zone = excluded.time_zone, runner = excluded.runner, mirror_repo = excluded.mirror_repo,
      sonar_key = excluded.sonar_key, excluded_tests_json = excluded.excluded_tests_json`);
  const getTarget = db.prepare("SELECT * FROM targets WHERE id = ?");
  const insertProbe = db.prepare(`
    INSERT INTO probes (id, probe_key, shift_id, target_id, tree_sha, at_utc, purpose, scope, repetition, status,
      tests, failed, duration_ms, clock_seen, container_id, started_at, finished_at)
    VALUES (:id, :probe_key, :shift_id, :target_id, :tree_sha, :at_utc, :purpose, :scope, :repetition, :status,
      :tests, :failed, :duration_ms, :clock_seen, :container_id, :started_at, :finished_at)
    ON CONFLICT (probe_key) DO NOTHING`);
  const insertFailure = db.prepare("INSERT OR IGNORE INTO failures (probe_id, test_id, message) VALUES (?, ?, ?)");
  const findProbe = db.prepare("SELECT * FROM probes WHERE probe_key = ?");
  const failuresOf = db.prepare("SELECT test_id AS testId, message FROM failures WHERE probe_id = ? ORDER BY test_id");
  const insertEvent = db.prepare(`
    INSERT INTO events (shift_id, at, level, kind, target_id, bomb_id, message, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const getEvent = db.prepare("SELECT * FROM events WHERE id = ?");
  const newestShift = db.prepare("SELECT * FROM shifts ORDER BY started_at DESC, rowid DESC LIMIT 1");
  const runningShift = db.prepare(
    "SELECT * FROM shifts WHERE status = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1",
  );
  const getShift = db.prepare("SELECT * FROM shifts WHERE id = ?");
  const insertShift = db.prepare(`
    INSERT INTO shifts (id, started_at, ended_at, planned_hours, status, restarts, config_json)
    VALUES (:id, :started_at, :ended_at, :planned_hours, :status, :restarts, :config_json)`);
  const familyProbes = db.prepare(`
    SELECT * FROM probes WHERE target_id = ? AND tree_sha = ? AND at_utc = ? AND scope = ?
      AND probe_key LIKE ? ESCAPE '\\' ORDER BY repetition, started_at`);
  const dayStats = db.prepare(`
    WITH latest AS (
      SELECT data_json FROM events WHERE id IN (
        SELECT MAX(id) FROM events WHERE shift_id = ? AND kind = 'day'
        GROUP BY target_id, json_extract(data_json, '$.day')))
    SELECT
      COALESCE(SUM(json_extract(data_json, '$.state') IN ('pass', 'fail')), 0) AS decided,
      COALESCE(SUM(json_extract(data_json, '$.kept') = 1), 0) AS kept,
      COALESCE(SUM(json_extract(data_json, '$.state') = 'fail'), 0) AS failing,
      COALESCE(SUM(json_extract(data_json, '$.state') = 'void'), 0) AS void
    FROM latest`);
  const probeEventStats = db.prepare(`
    SELECT
      COALESCE(SUM(s.kind = 'probe.start'), 0) AS starts,
      COALESCE(SUM(s.kind = 'probe.finish'), 0) AS finishes,
      COALESCE(SUM(s.kind = 'probe.start' AND EXISTS (
        SELECT 1 FROM events f WHERE f.kind IN ('probe.start', 'probe.finish') AND f.kind = 'probe.finish'
          AND ${KEY.replace("data_json", "f.data_json")} = ${KEY.replace("data_json", "s.data_json")}
          AND f.id < s.id)), 0) AS repeated,
      COALESCE(SUM(s.kind = 'probe.start' AND (
        SELECT n.kind FROM events n WHERE n.kind IN ('probe.start', 'probe.finish')
          AND ${KEY.replace("data_json", "n.data_json")} = ${KEY.replace("data_json", "s.data_json")}
          AND n.id > s.id ORDER BY n.id LIMIT 1) IS NOT 'probe.finish'), 0) AS interrupted
    FROM events s WHERE s.shift_id = ? AND s.kind IN ('probe.start', 'probe.finish')`);
  const quietEvents = db.prepare(
    "SELECT kind, at FROM events WHERE shift_id = ? AND kind IN ('heartbeat', 'manual') ORDER BY id",
  );
  const getSchedule = db.prepare("SELECT last_run_at FROM schedule WHERE id = ?");
  const setSchedule = db.prepare(
    "INSERT INTO schedule (id, last_run_at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET last_run_at = excluded.last_run_at",
  );
  const addProc = db.prepare(
    "INSERT OR REPLACE INTO procs (pgid, shift_id, probe_key, started_at) VALUES (:pgid, :shift_id, :probe_key, :started_at)",
  );
  const removeProc = db.prepare("DELETE FROM procs WHERE pgid = ?");
  const listProcs = db.prepare("SELECT * FROM procs ORDER BY pgid");

  let listener: ((row: EventRow) => void) | undefined;
  const addEvent = (e: EventInput): number => {
    const id = Number(
      insertEvent.run(
        e.shiftId,
        e.at ?? new Date().toISOString(),
        e.level,
        e.kind,
        e.targetId ?? null,
        e.bombId ?? null,
        e.message,
        e.data === undefined ? null : JSON.stringify(e.data),
      ).lastInsertRowid,
    );
    if (listener) listener(getEvent.get(id) as unknown as EventRow);
    return id;
  };

  return {
    db,
    upsertTarget: (row) => {
      upsertTarget.run({ ...row });
    },
    getTarget: (id) => getTarget.get(id) as TargetRow | undefined,
    recordProbe: (probe, failures) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const { changes } = insertProbe.run({ ...probe });
        if (changes === 0) {
          db.exec("ROLLBACK");
          return { inserted: false };
        }
        for (const f of failures) insertFailure.run(probe.id, f.testId, f.message);
        db.exec("COMMIT");
        return { inserted: true };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    findProbe: (key) => findProbe.get(key) as ProbeRow | undefined,
    failuresOf: (probeId) => failuresOf.all(probeId) as unknown as FailureRow[],
    addEvent,
    onEvent: (fn) => {
      listener = fn;
    },
    addManual: (command, options) => {
      const shift = (runningShift.get() ?? newestShift.get()) as ShiftRow | undefined;
      return addEvent({
        shiftId: shift?.id ?? null,
        level: "info",
        kind: "manual",
        message: `postdated ${command}`,
        data: { command, options },
      });
    },
    newestShift: () => newestShift.get() as ShiftRow | undefined,
    getShift: (id) => getShift.get(id) as ShiftRow | undefined,
    insertShift: (row) => {
      insertShift.run({ ...row });
    },
    updateShift: (id, change) => {
      for (const [column, value] of Object.entries(change)) {
        if (!["status", "restarts", "ended_at"].includes(column)) throw new Error(`Cannot update shifts.${column}`);
        db.prepare(`UPDATE shifts SET ${column} = ? WHERE id = ?`).run(value as string | number | null, id);
      }
    },
    family: (f) => {
      const keyPrefix = probeKey({ ...f, repetition: 0 })
        .replace(/0$/, "")
        .replaceAll(/[\\%_]/g, "\\$&");
      const rows = familyProbes.all(
        f.targetId,
        f.treeSha,
        f.atUtc,
        scopeText(f.scope),
        `${keyPrefix}%`,
      ) as unknown as ProbeRow[];
      return {
        decisive: rows.find((r) => r.status === "pass" || r.status === "fail"),
        voids: rows.filter((r) => r.status === "void" || r.status === "timeout").length,
        count: rows.length,
      };
    },
    shiftStats: (shiftId) => {
      const shift = getShift.get(shiftId) as ShiftRow | undefined;
      const d = dayStats.get(shiftId) as Record<string, number>;
      const p = probeEventStats.get(shiftId) as Record<string, number>;
      return {
        days: shift ? windowSize(shift.config_json) : 0,
        decided: d.decided as number,
        kept: d.kept as number,
        failing: d.failing as number,
        void: d.void as number,
        starts: p.starts as number,
        finishes: p.finishes as number,
        repeated: p.repeated as number,
        interrupted: p.interrupted as number,
      };
    },
    longestQuietStretch: (shiftId) => {
      let best: QuietStretch | undefined;
      let start: number | undefined;
      let last: number | undefined;
      for (const e of quietEvents.all(shiftId) as { kind: string; at: string }[]) {
        if (e.kind === "manual") {
          start = undefined;
          last = undefined;
          continue;
        }
        const at = Date.parse(e.at);
        if (start === undefined || last === undefined || at - last > MAX_HEARTBEAT_GAP_MS) start = at;
        last = at;
        if (!best || last - start > best.ms) {
          best = { startAt: new Date(start).toISOString(), endAt: new Date(last).toISOString(), ms: last - start };
        }
      }
      return best;
    },
    getScheduleLastRun: (id) => (getSchedule.get(id) as { last_run_at: string } | undefined)?.last_run_at,
    setScheduleLastRun: (id, lastRunAt) => {
      setSchedule.run(id, lastRunAt);
    },
    addProc: (row) => {
      addProc.run({ ...row });
    },
    removeProc: (pgid) => {
      removeProc.run(pgid);
    },
    listProcs: () => listProcs.all() as unknown as ProcRow[],
    close: () => db.close(),
  };
}

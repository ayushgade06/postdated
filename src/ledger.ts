import { createHash } from "node:crypto";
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
  probe_id TEXT REFERENCES probes (id), test_id TEXT, message TEXT, file TEXT, PRIMARY KEY (probe_id, test_id)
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
CREATE TABLE IF NOT EXISTS bombs (
  id TEXT PRIMARY KEY, shift_id TEXT, target_id TEXT, break_utc TEXT, end_utc TEXT,
  status TEXT CHECK (status IN ('suspected','confirmed','dismissed','diagnosed','fixing','gated','merged','parked',
    'needs_human')),
  class TEXT, root_cause TEXT, file TEXT, line INTEGER, in_test INTEGER, strategy TEXT, confidence REAL,
  needs_human INTEGER, sonar_issue TEXT, bisect_1 TEXT, bisect_2 TEXT, dismiss_reason TEXT, created_at TEXT,
  updated_at TEXT, UNIQUE (target_id, break_utc)
);
CREATE INDEX IF NOT EXISTS bombs_status ON bombs (status);
CREATE TABLE IF NOT EXISTS bomb_tests (
  bomb_id TEXT REFERENCES bombs (id), test_id TEXT, PRIMARY KEY (bomb_id, test_id)
);
`;

export type BombStatus =
  "suspected" | "confirmed" | "dismissed" | "diagnosed" | "fixing" | "gated" | "merged" | "parked" | "needs_human";

/** The reason a flaky test is dismissed with; such a dismissal covers the test for the rest of its shift. */
export const FLAKY_REASON = "passes on re-run";

export interface BombRow {
  id: string;
  shift_id: string;
  target_id: string;
  break_utc: string;
  end_utc: string | null;
  status: BombStatus;
  class: string | null;
  root_cause: string | null;
  file: string | null;
  line: number | null;
  in_test: number | null;
  strategy: string | null;
  confidence: number | null;
  needs_human: number | null;
  sonar_issue: string | null;
  bisect_1: string | null;
  bisect_2: string | null;
  dismiss_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface BombInput {
  shiftId: string;
  targetId: string;
  breakUtc: string;
  status: BombStatus;
  tests: readonly string[];
  bisect1?: string | undefined;
  dismissReason?: string | undefined;
  at: string;
}

export type BombChange = Partial<Pick<BombRow, "status" | "end_utc" | "bisect_1" | "bisect_2" | "dismiss_reason">>;

/** One instant the ledger knows for a set of tests: did any of them fail there? */
export interface KnownVerdict {
  atUtc: string;
  fails: boolean;
}

/** `b` and the first 6 hex of sha256(`<target>|<break_utc>`). */
export function bombId(targetId: string, breakUtc: string): string {
  return `b${createHash("sha256").update(`${targetId}|${breakUtc}`).digest("hex").slice(0, 6)}`;
}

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
  /** The test file, when the JUnit report named one. */
  file?: string | null;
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
  /** Inserts the bomb, or adds the tests to the bomb already at that target and instant. */
  saveBomb(input: BombInput): { bomb: BombRow; created: boolean };
  updateBomb(id: string, change: BombChange, at: string): void;
  getBomb(id: string): BombRow | undefined;
  bombsOfShift(shiftId: string): BombRow[];
  bombsOfTarget(targetId: string): BombRow[];
  testsOfBomb(id: string): string[];
  /**
   * A failing test at an instant is covered when a bomb of the target (any status) holds it, broke at or
   * before the instant and has not ended by then; or when it was dismissed as flaky in this shift.
   */
  isCovered(q: { shiftId: string; targetId: string; testId: string; atUtc: string }): boolean;
  bombCounts(shiftId: string): { confirmed: number; dismissed: number };
  /** The file of each test, from any failure that named one; tests never seen with a file are missing. */
  filesOf(targetId: string, testIds: readonly string[]): Map<string, string>;
  /**
   * Every instant where a decided probe of the target and tree ran the given files (scope empty, or
   * holding all of them), oldest first, with whether any of the tests failed there. Bisect probes are left
   * out: a bisect replayed after a crash must start from the same bounds, so it asks the same instants.
   */
  knownVerdicts(q: {
    targetId: string;
    treeSha: string;
    testIds: readonly string[];
    files?: readonly string[] | undefined;
  }): KnownVerdict[];
  /** The newest placebo instant of a target. */
  lastPlacebo(targetId: string): string | undefined;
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
  const failureColumns = db.prepare("PRAGMA table_info(failures)").all() as { name: string }[];
  if (!failureColumns.some((c) => c.name === "file")) db.exec("ALTER TABLE failures ADD COLUMN file TEXT");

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
  const insertFailure = db.prepare(
    "INSERT OR IGNORE INTO failures (probe_id, test_id, message, file) VALUES (?, ?, ?, ?)",
  );
  const findProbe = db.prepare("SELECT * FROM probes WHERE probe_key = ?");
  const failuresOf = db.prepare(
    "SELECT test_id AS testId, message, file FROM failures WHERE probe_id = ? ORDER BY test_id",
  );
  const insertBomb = db.prepare(`
    INSERT INTO bombs (id, shift_id, target_id, break_utc, status, bisect_1, dismiss_reason, created_at, updated_at)
    VALUES (:id, :shift_id, :target_id, :break_utc, :status, :bisect_1, :dismiss_reason, :at, :at)
    ON CONFLICT (target_id, break_utc) DO NOTHING`);
  const bombAt = db.prepare("SELECT * FROM bombs WHERE target_id = ? AND break_utc = ?");
  const insertBombTest = db.prepare("INSERT OR IGNORE INTO bomb_tests (bomb_id, test_id) VALUES (?, ?)");
  const getBomb = db.prepare("SELECT * FROM bombs WHERE id = ?");
  const bombsOfShift = db.prepare("SELECT * FROM bombs WHERE shift_id = ? ORDER BY break_utc, id");
  const bombsOfTarget = db.prepare("SELECT * FROM bombs WHERE target_id = ? ORDER BY break_utc, id");
  const testsOfBomb = db.prepare("SELECT test_id FROM bomb_tests WHERE bomb_id = ? ORDER BY test_id");
  const covered = db.prepare(`
    SELECT 1 FROM bombs b JOIN bomb_tests t ON t.bomb_id = b.id
    WHERE b.target_id = :target AND t.test_id = :test AND (
      (b.break_utc <= :at AND (b.end_utc IS NULL OR b.end_utc > :at))
      OR (b.shift_id = :shift AND b.status = 'dismissed' AND b.dismiss_reason = :flaky))
    LIMIT 1`);
  const bombCounts = db.prepare(`
    SELECT COALESCE(SUM(status = 'confirmed'), 0) AS confirmed, COALESCE(SUM(status = 'dismissed'), 0) AS dismissed
    FROM bombs WHERE shift_id = ?`);
  const filesOf = db.prepare(`
    SELECT f.test_id AS testId, MAX(f.file) AS file FROM failures f JOIN probes p ON p.id = f.probe_id
    WHERE p.target_id = ? AND f.file IS NOT NULL AND f.test_id IN (SELECT value FROM json_each(?))
    GROUP BY f.test_id`);
  const verdicts = db.prepare(`
    SELECT p.at_utc AS atUtc, p.scope AS scope, EXISTS (
      SELECT 1 FROM failures f WHERE f.probe_id = p.id AND f.test_id IN (SELECT value FROM json_each(?))) AS fails
    FROM probes p WHERE p.target_id = ? AND p.tree_sha = ? AND p.status IN ('pass', 'fail') AND p.purpose <> 'bisect'
    ORDER BY p.at_utc`);
  const lastPlacebo = db.prepare(
    "SELECT MAX(at_utc) AS at FROM probes WHERE target_id = ? AND purpose = 'placebo' AND status IN ('pass', 'fail')",
  );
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
        for (const f of failures) insertFailure.run(probe.id, f.testId, f.message, f.file ?? null);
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
    saveBomb: (b) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const { changes } = insertBomb.run({
          id: bombId(b.targetId, b.breakUtc),
          shift_id: b.shiftId,
          target_id: b.targetId,
          break_utc: b.breakUtc,
          status: b.status,
          bisect_1: b.bisect1 ?? null,
          dismiss_reason: b.dismissReason ?? null,
          at: b.at,
        });
        const bomb = bombAt.get(b.targetId, b.breakUtc) as unknown as BombRow;
        for (const test of b.tests) insertBombTest.run(bomb.id, test);
        db.exec("COMMIT");
        return { bomb, created: changes > 0 };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    updateBomb: (id, change, at) => {
      const allowed = ["status", "end_utc", "bisect_1", "bisect_2", "dismiss_reason"];
      for (const [column, value] of Object.entries(change)) {
        if (!allowed.includes(column)) throw new Error(`Cannot update bombs.${column}`);
        db.prepare(`UPDATE bombs SET ${column} = ?, updated_at = ? WHERE id = ?`).run(value ?? null, at, id);
      }
    },
    getBomb: (id) => getBomb.get(id) as BombRow | undefined,
    bombsOfShift: (shiftId) => bombsOfShift.all(shiftId) as unknown as BombRow[],
    bombsOfTarget: (targetId) => bombsOfTarget.all(targetId) as unknown as BombRow[],
    testsOfBomb: (id) => (testsOfBomb.all(id) as { test_id: string }[]).map((r) => r.test_id),
    isCovered: (q) =>
      covered.get({ target: q.targetId, test: q.testId, at: q.atUtc, shift: q.shiftId, flaky: FLAKY_REASON }) !==
      undefined,
    bombCounts: (shiftId) => {
      const r = bombCounts.get(shiftId) as { confirmed: number; dismissed: number };
      return { confirmed: r.confirmed, dismissed: r.dismissed };
    },
    filesOf: (targetId, testIds) =>
      new Map(
        (filesOf.all(targetId, JSON.stringify(testIds)) as { testId: string; file: string }[]).map((r) => [
          r.testId,
          r.file,
        ]),
      ),
    knownVerdicts: (q) => {
      const rows = verdicts.all(JSON.stringify(q.testIds), q.targetId, q.treeSha) as {
        atUtc: string;
        scope: string;
        fails: number;
      }[];
      const needed = q.files ?? [];
      const byInstant = new Map<string, boolean>();
      for (const r of rows) {
        const scope = r.scope === "" ? undefined : new Set(r.scope.split(","));
        if (scope && (needed.length === 0 || needed.some((f) => !scope.has(f)))) continue;
        byInstant.set(r.atUtc, (byInstant.get(r.atUtc) ?? false) || r.fails === 1);
      }
      return [...byInstant].map(([atUtc, fails]) => ({ atUtc, fails }));
    },
    lastPlacebo: (targetId) => (lastPlacebo.get(targetId) as { at: string | null }).at ?? undefined,
    close: () => db.close(),
  };
}

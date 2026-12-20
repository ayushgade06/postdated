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
`;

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
  shiftId: string;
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
  const scope = [...(p.scope ?? [])].sort((a, b) => a.localeCompare(b)).join(",");
  return [p.targetId, p.treeSha, p.atUtc, p.timeZone, scope, String(p.repetition)].join("|");
}

export interface Ledger {
  db: DatabaseSync;
  upsertTarget(row: TargetRow): void;
  getTarget(id: string): TargetRow | undefined;
  recordProbe(probe: ProbeRow, failures: FailureRow[]): { inserted: boolean };
  findProbe(key: string): ProbeRow | undefined;
  failuresOf(probeId: string): FailureRow[];
  addEvent(event: EventInput): number;
  close(): void;
}

export function openLedger(file: string): Ledger {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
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
    addEvent: (e) =>
      Number(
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
      ),
    close: () => db.close(),
  };
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Ledger, openLedger, type ProbeRow, probeKey } from "../src/ledger.js";

const dirs: string[] = [];
const ledgers: Ledger[] = [];

function fresh(): Ledger {
  const dir = mkdtempSync(join(tmpdir(), "pd-ledger-"));
  dirs.push(dir);
  const ledger = openLedger(join(dir, "sub", "postdated.db"));
  ledgers.push(ledger);
  return ledger;
}

afterEach(() => {
  for (const l of ledgers.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function probe(over: Partial<ProbeRow> = {}): ProbeRow {
  return {
    id: "p1",
    probe_key: "gym|abc|2027-03-14T09:30:00Z|UTC||0",
    shift_id: "s1",
    target_id: "gym",
    tree_sha: "abc",
    at_utc: "2027-03-14T09:30:00Z",
    purpose: "check",
    scope: "",
    repetition: 0,
    status: "fail",
    tests: 6,
    failed: 1,
    duration_ms: 1200,
    clock_seen: "2027-03-14T09:30:00Z",
    container_id: null,
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:01.200Z",
    ...over,
  };
}

describe("openLedger", () => {
  it("creates every table and index, with WAL and foreign keys on", () => {
    const { db } = fresh();
    const names = (type: string) =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").all(type) as { name: string }[])
        .map((r) => r.name)
        .filter((n) => !n.startsWith("sqlite_"));
    expect(names("table")).toEqual([
      "attempts",
      "bomb_tests",
      "bombs",
      "events",
      "failures",
      "gates",
      "model_calls",
      "probes",
      "procs",
      "pulls",
      "schedule",
      "shifts",
      "targets",
    ]);
    expect(names("index")).toEqual([
      "bombs_status",
      "events_probe_key",
      "events_shift_id",
      "probes_shift_status",
      "probes_target_at",
    ]);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    const cols = (db.prepare("PRAGMA table_info(probes)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual([
      "id",
      "probe_key",
      "shift_id",
      "target_id",
      "tree_sha",
      "at_utc",
      "purpose",
      "scope",
      "repetition",
      "status",
      "tests",
      "failed",
      "duration_ms",
      "clock_seen",
      "container_id",
      "started_at",
      "finished_at",
    ]);
  });

  it("works in memory and can be opened twice on one file", () => {
    const mem = openLedger(":memory:");
    mem.close();
    const dir = mkdtempSync(join(tmpdir(), "pd-ledger-"));
    dirs.push(dir);
    openLedger(join(dir, "a.db")).close();
    const again = openLedger(join(dir, "a.db"));
    ledgers.push(again);
    expect(again.findProbe("x")).toBeUndefined();
  });
});

describe("recordProbe", () => {
  it("inserts a probe with its failures once; the same key twice inserts nothing", () => {
    const ledger = fresh();
    const failures = [{ testId: "test/pass.test.js > valid", message: "expired" }];
    expect(ledger.recordProbe(probe(), failures)).toEqual({ inserted: true });
    expect(ledger.recordProbe(probe({ id: "p2" }), failures)).toEqual({ inserted: false });
    expect(ledger.db.prepare("SELECT COUNT(*) AS n FROM probes").get()).toEqual({ n: 1 });
    expect(ledger.failuresOf("p1")).toEqual(failures.map((f) => ({ file: null, ...f })));
    expect(ledger.failuresOf("p2")).toEqual([]);
    expect(ledger.findProbe(probe().probe_key)).toMatchObject({ id: "p1", status: "fail", tests: 6 });
  });

  it("rolls back the probe when a failure row cannot be written", () => {
    const ledger = fresh();
    ledger.db.exec("CREATE TRIGGER no_fail BEFORE INSERT ON failures BEGIN SELECT RAISE(ABORT, 'nope'); END");
    expect(() => ledger.recordProbe(probe(), [{ testId: "t", message: null }])).toThrow(/nope/);
    expect(ledger.findProbe(probe().probe_key)).toBeUndefined();
  });

  it("rejects an unknown purpose or status", () => {
    const ledger = fresh();
    expect(() => ledger.recordProbe(probe({ status: "maybe" as never }), [])).toThrow();
    expect(() => ledger.recordProbe(probe({ purpose: "fun" as never }), [])).toThrow();
  });
});

describe("targets and events", () => {
  it("upserts a target", () => {
    const ledger = fresh();
    const row = {
      id: "gym",
      origin: "local:samples/gym-pass",
      commit_sha: null,
      licence: "Apache-2.0",
      image_id: "sha256:1",
      suite_ms: 900,
      time_zone: "UTC",
      runner: "docker",
      mirror_repo: null,
      sonar_key: null,
      excluded_tests_json: "[]",
    };
    ledger.upsertTarget(row);
    ledger.upsertTarget({ ...row, suite_ms: 1000, excluded_tests_json: '["a"]' });
    expect(ledger.getTarget("gym")).toEqual({ ...row, suite_ms: 1000, excluded_tests_json: '["a"]' });
    expect(ledger.getTarget("nope")).toBeUndefined();
  });

  it("appends events in order", () => {
    const ledger = fresh();
    const a = ledger.addEvent({ shiftId: "s1", level: "info", kind: "start", message: "go" });
    const b = ledger.addEvent({
      shiftId: "s1",
      at: "2026-12-20T00:00:00Z",
      level: "warn",
      kind: "bomb",
      targetId: "gym",
      bombId: "b1",
      message: "found",
      data: { day: "2027-03-14" },
    });
    expect(b).toBe(a + 1);
    const rows = ledger.db.prepare("SELECT * FROM events ORDER BY id").all();
    expect(rows[1]).toMatchObject({ target_id: "gym", bomb_id: "b1", data_json: '{"day":"2027-03-14"}' });
    expect(rows[0]).toMatchObject({ target_id: null, data_json: null });
  });
});

describe("probeKey", () => {
  it("sorts the scope and joins with |", () => {
    const parts = { targetId: "gym", treeSha: "abc", atUtc: "2027-01-01T12:00:00Z", timeZone: "UTC", repetition: 2 };
    expect(probeKey({ ...parts, scope: ["b.js", "a.js"] })).toBe("gym|abc|2027-01-01T12:00:00Z|UTC|a.js,b.js|2");
    expect(probeKey(parts)).toBe("gym|abc|2027-01-01T12:00:00Z|UTC||2");
  });
});

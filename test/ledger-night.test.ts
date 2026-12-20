import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type EventRow, type Ledger, openLedger, type ProbeRow, probeKey, type ShiftRow } from "../src/ledger.js";
import { attachEventLog } from "../src/nightlog.js";

const dirs: string[] = [];
const ledgers: Ledger[] = [];

function fresh(): { ledger: Ledger; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pd-ledger-night-"));
  dirs.push(dir);
  const ledger = openLedger(join(dir, "postdated.db"));
  ledgers.push(ledger);
  return { ledger, dir };
}

afterEach(() => {
  for (const l of ledgers.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function shift(over: Partial<ShiftRow> = {}): ShiftRow {
  return {
    id: "s1",
    started_at: "2026-12-20T20:00:00.000Z",
    ended_at: null,
    planned_hours: 8,
    status: "running",
    restarts: 0,
    config_json: JSON.stringify({ firstDay: "2026-12-20", days: 30, targets: ["gym", "other"], workers: 2 }),
    ...over,
  };
}

const FAMILY = { targetId: "gym", treeSha: "abc", atUtc: "2027-01-01T12:00:00Z", timeZone: "UTC" };

function probe(repetition: number, status: ProbeRow["status"], over: Partial<ProbeRow> = {}): ProbeRow {
  return {
    id: `p${repetition}${over.target_id ?? ""}${over.tree_sha ?? ""}`,
    probe_key: probeKey({ ...FAMILY, repetition, ...(over.tree_sha ? { treeSha: over.tree_sha } : {}) }),
    shift_id: "s1",
    target_id: "gym",
    tree_sha: "abc",
    at_utc: FAMILY.atUtc,
    purpose: "sweep",
    scope: "",
    repetition,
    status,
    tests: 6,
    failed: status === "fail" ? 1 : 0,
    duration_ms: 1000,
    clock_seen: FAMILY.atUtc,
    container_id: null,
    started_at: "2026-12-20T20:00:00.000Z",
    finished_at: "2026-12-20T20:00:01.000Z",
    ...over,
  };
}

function ev(ledger: Ledger, shiftId: string, kind: string, data?: unknown, at?: string): number {
  return ledger.addEvent({ shiftId, level: "info", kind, message: kind, data, ...(at ? { at } : {}) });
}

describe("shifts", () => {
  it("finds the newest shift, inserts and updates only the allowed columns", () => {
    const { ledger } = fresh();
    expect(ledger.newestShift()).toBeUndefined();
    ledger.insertShift(shift());
    ledger.insertShift(shift({ id: "s2", started_at: "2026-12-21T20:00:00.000Z", status: "finished" }));
    expect(ledger.newestShift()?.id).toBe("s2");
    ledger.updateShift("s1", { status: "stopped", restarts: 2, ended_at: "x" });
    expect(ledger.getShift("s1")).toMatchObject({ status: "stopped", restarts: 2, ended_at: "x" });
    expect(() => ledger.updateShift("s1", { id: "evil" } as never)).toThrow(/Cannot update shifts.id/);
    expect(ledger.getShift("nope")).toBeUndefined();
  });
});

describe("family", () => {
  it("finds the decisive probe of a family and counts void and timeout ones", () => {
    const { ledger } = fresh();
    expect(ledger.family(FAMILY)).toEqual({ decisive: undefined, voids: 0, count: 0 });
    ledger.recordProbe(probe(0, "void"), []);
    ledger.recordProbe(probe(1, "timeout"), []);
    expect(ledger.family(FAMILY)).toEqual({ decisive: undefined, voids: 2, count: 2 });
    ledger.recordProbe(probe(2, "fail"), [{ testId: "t", message: null }]);
    const f = ledger.family(FAMILY);
    expect(f.decisive?.repetition).toBe(2);
    expect(f.count).toBe(3);
  });

  it("does not mix other trees, zones, instants or scopes into the family", () => {
    const { ledger } = fresh();
    ledger.recordProbe(probe(0, "pass", { tree_sha: "def" }), []);
    ledger.recordProbe(
      probe(0, "pass", { id: "pz", probe_key: probeKey({ ...FAMILY, timeZone: "Europe/Berlin", repetition: 0 }) }),
      [],
    );
    ledger.recordProbe(
      probe(0, "pass", { id: "ps", scope: "a.js", probe_key: probeKey({ ...FAMILY, scope: ["a.js"], repetition: 0 }) }),
      [],
    );
    expect(ledger.family(FAMILY).count).toBe(0);
    expect(ledger.family({ ...FAMILY, scope: ["a.js"] }).count).toBe(1);
    expect(ledger.family({ ...FAMILY, timeZone: "Europe/Berlin" }).count).toBe(1);
  });

  it("treats LIKE wildcards in a time zone as plain text", () => {
    const { ledger } = fresh();
    const zone = "America/New_York";
    ledger.recordProbe(probe(0, "pass", { probe_key: probeKey({ ...FAMILY, timeZone: zone, repetition: 0 }) }), []);
    expect(ledger.family({ ...FAMILY, timeZone: "America/NewXYork" }).count).toBe(0);
    expect(ledger.family({ ...FAMILY, timeZone: zone }).count).toBe(1);
  });
});

describe("shiftStats", () => {
  it("counts days from the latest day event of each day, and probe events", () => {
    const { ledger } = fresh();
    ledger.insertShift(shift());
    const day = (targetId: string, d: string, state: string, kept = false) =>
      ledger.addEvent({
        shiftId: "s1",
        level: "info",
        kind: "day",
        targetId,
        message: d,
        data: { day: d, state, kept },
      });
    day("gym", "2027-01-01", "void");
    day("gym", "2027-01-01", "fail"); // the later event wins
    day("gym", "2027-01-02", "pass", true);
    day("other", "2027-01-02", "void");
    day("other", "2027-01-03", "pass");
    ev(ledger, "s1", "probe.start", { probeKey: "k1" });
    ev(ledger, "s1", "probe.finish", { probeKey: "k1" });
    expect(ledger.shiftStats("s1")).toEqual({
      days: 60,
      decided: 3,
      kept: 1,
      failing: 1,
      void: 1,
      starts: 1,
      finishes: 1,
      repeated: 0,
      interrupted: 0,
    });
  });

  it("is all zero for an unknown shift", () => {
    const { ledger } = fresh();
    expect(ledger.shiftStats("nope")).toMatchObject({ days: 0, decided: 0, starts: 0, repeated: 0 });
  });

  it("counts a start whose key already finished (in any shift) as repeated", () => {
    const { ledger } = fresh();
    ledger.insertShift(shift());
    ev(ledger, "old", "probe.start", { probeKey: "k1" });
    ev(ledger, "old", "probe.finish", { probeKey: "k1" });
    ev(ledger, "s1", "probe.start", { probeKey: "k1" }); // repeated: k1 finished before
    ev(ledger, "s1", "probe.finish", { probeKey: "k1" });
    ev(ledger, "s1", "probe.start", { probeKey: "k2" });
    ev(ledger, "s1", "probe.finish", { probeKey: "k2" });
    expect(ledger.shiftStats("s1")).toMatchObject({ starts: 2, finishes: 2, repeated: 1, interrupted: 0 });
  });

  it("counts a start with no finish before the next start of its key, or none at all, as interrupted", () => {
    const { ledger } = fresh();
    ledger.insertShift(shift());
    ev(ledger, "s1", "probe.start", { probeKey: "k1" }); // killed
    ev(ledger, "s1", "probe.start", { probeKey: "k2" }); // killed, never ran again
    ev(ledger, "s1", "probe.start", { probeKey: "k1" }); // the rerun
    ev(ledger, "s1", "probe.finish", { probeKey: "k1" });
    ev(ledger, "s1", "probe.start", { probeKey: "k3" });
    ev(ledger, "s1", "heartbeat", { probeKey: "k3" }); // other kinds do not count
    ev(ledger, "s1", "probe.finish", { probeKey: "k3" });
    expect(ledger.shiftStats("s1")).toMatchObject({ starts: 4, finishes: 2, repeated: 0, interrupted: 2 });
  });

  it("reads a broken config_json as zero days", () => {
    const { ledger } = fresh();
    ledger.insertShift(shift({ config_json: "{" }));
    expect(ledger.shiftStats("s1").days).toBe(0);
  });
});

describe("manual events and the quiet stretch", () => {
  it("attaches a manual event to the running shift, else the newest, else none", () => {
    const { ledger } = fresh();
    ledger.addManual("doctor", {});
    ledger.insertShift(shift({ status: "finished" }));
    ledger.insertShift(shift({ id: "s0", started_at: "2026-12-19T00:00:00.000Z", status: "running" }));
    ledger.addManual("stop", { port: "2027" });
    ledger.updateShift("s0", { status: "finished" });
    ledger.addManual("check", { date: "2027-01-01" });
    const rows = ledger.db.prepare("SELECT shift_id, data_json FROM events WHERE kind = 'manual' ORDER BY id").all();
    expect(rows).toEqual([
      { shift_id: null, data_json: '{"command":"doctor","options":{}}' },
      { shift_id: "s0", data_json: '{"command":"stop","options":{"port":"2027"}}' },
      { shift_id: "s1", data_json: '{"command":"check","options":{"date":"2027-01-01"}}' },
    ]);
  });

  it("finds the longest span of heartbeats with no manual event and no gap over 10 minutes", () => {
    const { ledger } = fresh();
    const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 20, 0) + min * 60_000).toISOString();
    expect(ledger.longestQuietStretch("s1")).toBeUndefined();
    ev(ledger, "s1", "manual", {}, at(0));
    for (const m of [0, 5, 10, 15]) ev(ledger, "s1", "heartbeat", {}, at(m)); // 15 min
    ev(ledger, "s1", "manual", {}, at(16));
    for (const m of [20, 25, 30]) ev(ledger, "s1", "heartbeat", {}, at(m));
    for (const m of [41, 46, 51, 56, 61, 66]) ev(ledger, "s1", "heartbeat", {}, at(m)); // gap of 11 min before: 25 min
    ev(ledger, "other", "manual", {}, at(50)); // another shift does not count
    expect(ledger.longestQuietStretch("s1")).toEqual({ startAt: at(41), endAt: at(66), ms: 25 * 60_000 });
  });
});

describe("schedule, procs and the event listener", () => {
  it("keeps one last_run_at per schedule", () => {
    const { ledger } = fresh();
    expect(ledger.getScheduleLastRun("n")).toBeUndefined();
    ledger.setScheduleLastRun("n", "a");
    ledger.setScheduleLastRun("n", "b");
    expect(ledger.getScheduleLastRun("n")).toBe("b");
  });

  it("adds, lists and removes process groups", () => {
    const { ledger } = fresh();
    ledger.addProc({ pgid: 42, shift_id: "s1", probe_key: "k", started_at: "t" });
    ledger.addProc({ pgid: 7, shift_id: "s1", probe_key: "k2", started_at: "t" });
    expect(ledger.listProcs().map((p) => p.pgid)).toEqual([7, 42]);
    ledger.removeProc(42);
    expect(ledger.listProcs()).toEqual([{ pgid: 7, shift_id: "s1", probe_key: "k2", started_at: "t" }]);
  });

  it("hands each written event row to the listener, and the event log appends it to the shift's log.jsonl", () => {
    const { ledger, dir } = fresh();
    const seen: EventRow[] = [];
    ledger.onEvent((row) => seen.push(row));
    ev(ledger, "s1", "heartbeat", { n: 1 });
    expect(seen[0]).toMatchObject({ shift_id: "s1", kind: "heartbeat", data_json: '{"n":1}' });
    attachEventLog(ledger, dir);
    ev(ledger, "s1", "heartbeat");
    ledger.addEvent({ shiftId: null, level: "info", kind: "manual", message: "x" });
    ledger.addEvent({ shiftId: "../evil", level: "info", kind: "x", message: "x" });
    const lines = readFileSync(join(dir, "s1", "log.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines.map((l) => JSON.parse(l).kind)).toEqual(["heartbeat"]);
    ledger.onEvent(undefined);
    ev(ledger, "s1", "heartbeat");
    expect(
      readFileSync(join(dir, "s1", "log.jsonl"), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(1);
  });
});

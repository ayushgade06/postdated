import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { bombId, confirmedAndDismissed, FLAKY_REASON, type Ledger, openLedger, type ProbeRow } from "../src/ledger.js";

const dirs: string[] = [];
const ledgers: Ledger[] = [];

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "pd-bombs-"));
  dirs.push(d);
  return d;
}

function fresh(file = join(dir(), "postdated.db")): Ledger {
  const ledger = openLedger(file);
  ledgers.push(ledger);
  return ledger;
}

afterEach(() => {
  for (const l of ledgers.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AT = "2026-12-20T20:00:00.000Z";

function probe(id: string, over: Partial<ProbeRow> = {}): ProbeRow {
  return {
    id,
    probe_key: `key-${id}`,
    shift_id: "s1",
    target_id: "gym",
    tree_sha: "tree",
    at_utc: "2027-01-01T12:00:00Z",
    purpose: "sweep",
    scope: "",
    repetition: 0,
    status: "pass",
    tests: 6,
    failed: 0,
    duration_ms: 1,
    clock_seen: null,
    container_id: null,
    started_at: AT,
    finished_at: AT,
    ...over,
  };
}

describe("bombs", () => {
  it("ids a bomb by target and instant", () => {
    expect(bombId("gym-pass", "2027-03-14T09:30:00Z")).toMatch(/^b[0-9a-f]{6}$/);
    expect(bombId("gym-pass", "2027-03-14T09:30:00Z")).toBe(bombId("gym-pass", "2027-03-14T09:30:00Z"));
    expect(bombId("gym-pass", "2027-03-14T09:30:01Z")).not.toBe(bombId("gym-pass", "2027-03-14T09:30:00Z"));
  });

  it("creates a bomb once and merges tests into it at the same target and instant", () => {
    const l = fresh();
    const a = l.saveBomb({
      shiftId: "s1",
      targetId: "gym",
      breakUtc: "2027-01-01T00:00:00Z",
      status: "suspected",
      tests: ["t1"],
      bisect1: "2027-01-01T00:00:00Z",
      at: AT,
    });
    expect(a.created).toBe(true);
    expect(a.bomb).toMatchObject({ id: bombId("gym", "2027-01-01T00:00:00Z"), status: "suspected", end_utc: null });
    const b = l.saveBomb({
      shiftId: "s1",
      targetId: "gym",
      breakUtc: "2027-01-01T00:00:00Z",
      status: "suspected",
      tests: ["t2", "t1"],
      at: AT,
    });
    expect(b.created).toBe(false);
    expect(l.testsOfBomb(a.bomb.id)).toEqual(["t1", "t2"]);
    expect(l.getBomb("nope")).toBeUndefined();
  });

  it("rolls back a bomb that cannot be saved", () => {
    const l = fresh();
    expect(() =>
      l.saveBomb({
        shiftId: "s1",
        targetId: "gym",
        breakUtc: "2027-01-01T00:00:00Z",
        status: "exploded" as never,
        tests: ["t1"],
        at: AT,
      }),
    ).toThrow();
    expect(l.bombsOfTarget("gym")).toEqual([]);
  });

  it("updates only the allowed columns and lists bombs by shift and by target", () => {
    const l = fresh();
    const save = (shiftId: string, targetId: string, breakUtc: string) =>
      l.saveBomb({ shiftId, targetId, breakUtc, status: "suspected", tests: ["t"], at: AT }).bomb.id;
    const one = save("s1", "gym", "2027-03-01T00:00:00Z");
    save("s1", "gym", "2027-01-01T00:00:00Z");
    save("s2", "gym", "2028-01-01T00:00:00Z");
    save("s1", "other", "2027-02-01T00:00:00Z");
    l.updateBomb(one, { status: "confirmed", bisect_2: "2027-03-01T00:00:00Z" }, "2026-12-20T21:00:00.000Z");
    expect(l.getBomb(one)).toMatchObject({
      status: "confirmed",
      bisect_2: "2027-03-01T00:00:00Z",
      updated_at: "2026-12-20T21:00:00.000Z",
    });
    expect(() => l.updateBomb(one, { shift_id: "x" } as never, AT)).toThrow(/Cannot update bombs.shift_id/);
    l.updateBomb(one, { sonar_issue: "AZ-issue" }, AT);
    expect(l.getBomb(one)?.sonar_issue).toBe("AZ-issue");
    l.updateBomb(one, { class: "fixed_date", in_test: 1, line: 12, confidence: 0.9 }, AT);
    expect(l.getBomb(one)).toMatchObject({ class: "fixed_date", in_test: 1, line: 12, confidence: 0.9 });
    expect(l.bombsOfShift("s1").map((b) => [b.target_id, b.break_utc])).toEqual([
      ["gym", "2027-01-01T00:00:00Z"],
      ["other", "2027-02-01T00:00:00Z"],
      ["gym", "2027-03-01T00:00:00Z"],
    ]);
    expect(l.bombsOfTarget("gym").map((b) => b.break_utc)).toEqual([
      "2027-01-01T00:00:00Z",
      "2027-03-01T00:00:00Z",
      "2028-01-01T00:00:00Z",
    ]);
    l.updateBomb(one, { status: "dismissed" }, AT);
    expect(l.bombCounts("s1")).toEqual({ confirmed: 0, dismissed: 1 });
    expect(l.bombCounts("none")).toEqual({ confirmed: 0, dismissed: 0 });
  });

  it("counts a bomb as confirmed whatever its state since (fixing, gated, merged, needs_human), not dismissed", () => {
    const l = fresh();
    const statuses = ["confirmed", "diagnosed", "fixing", "gated", "merged", "parked", "needs_human"] as const;
    statuses.forEach((status, i) => {
      const id = l.saveBomb({
        shiftId: "s1",
        targetId: "gym",
        breakUtc: `2027-0${i + 1}-01T00:00:00Z`,
        status: "suspected",
        tests: ["t"],
        at: AT,
      }).bomb.id;
      l.updateBomb(id, { status }, AT);
    });
    l.saveBomb({
      shiftId: "s1",
      targetId: "gym",
      breakUtc: "2028-01-01T00:00:00Z",
      status: "suspected",
      tests: ["t"],
      at: AT,
    });
    expect(l.bombCounts("s1")).toEqual({ confirmed: 7, dismissed: 0 });
    expect(confirmedAndDismissed({ fixing: 2, merged: 1, suspected: 4, dismissed: 3 })).toEqual({
      confirmed: 3,
      dismissed: 3,
    });
  });
});

describe("isCovered", () => {
  it("covers a test from its bomb's break until its end, for any status", () => {
    const l = fresh();
    const { bomb } = l.saveBomb({
      shiftId: "s1",
      targetId: "gym",
      breakUtc: "2027-01-01T00:00:00Z",
      status: "dismissed",
      tests: ["card"],
      dismissReason: "instant moves",
      at: AT,
    });
    const q = (testId: string, atUtc: string, targetId = "gym", shiftId = "s2") =>
      l.isCovered({ shiftId, targetId, testId, atUtc });
    expect(q("card", "2026-12-31T23:59:59Z")).toBe(false);
    expect(q("card", "2027-01-01T00:00:00Z")).toBe(true);
    expect(q("card", "2030-01-01T00:00:00Z")).toBe(true);
    expect(q("other-test", "2027-01-02T00:00:00Z")).toBe(false);
    expect(q("card", "2027-01-02T00:00:00Z", "other")).toBe(false);
    l.updateBomb(bomb.id, { end_utc: "2027-01-04T00:00:00Z" }, AT);
    expect(q("card", "2027-01-03T23:59:59Z")).toBe(true);
    expect(q("card", "2027-01-04T00:00:00Z")).toBe(false);
  });

  it("covers a flaky test at any instant, but only in the shift that dismissed it", () => {
    const l = fresh();
    l.saveBomb({
      shiftId: "s1",
      targetId: "gym",
      breakUtc: "2027-05-01T12:00:00Z",
      status: "dismissed",
      tests: ["flaky"],
      dismissReason: FLAKY_REASON,
      at: AT,
    });
    expect(l.isCovered({ shiftId: "s1", targetId: "gym", testId: "flaky", atUtc: "2027-01-01T12:00:00Z" })).toBe(true);
    expect(l.isCovered({ shiftId: "s2", targetId: "gym", testId: "flaky", atUtc: "2027-01-01T12:00:00Z" })).toBe(false);
  });
});

describe("what the ledger knows for bisects", () => {
  it("names test files from failures that had one", () => {
    const l = fresh();
    l.recordProbe(probe("p1", { status: "fail", failed: 2 }), [
      { testId: "a", message: null, file: "test/a.test.js" },
      { testId: "b", message: null, file: null },
    ]);
    const files = l.filesOf("gym", ["a", "b", "c"]);
    expect([...files]).toEqual([["a", "test/a.test.js"]]);
  });

  it("lists decided instants whose probe ran the files, with whether any of the tests failed", () => {
    const l = fresh();
    const at = (d: string) => `2027-01-0${d}T12:00:00Z`;
    l.recordProbe(probe("p1", { at_utc: at("1") }), []);
    l.recordProbe(probe("p2", { at_utc: at("2"), status: "fail" }), [{ testId: "a", message: null }]);
    l.recordProbe(probe("p3", { at_utc: at("3"), status: "fail" }), [{ testId: "z", message: null }]);
    l.recordProbe(probe("p4", { at_utc: at("4"), status: "void" }), []);
    l.recordProbe(probe("p5", { at_utc: at("5"), scope: "test/b.js" }), []);
    l.recordProbe(probe("p6", { at_utc: at("6"), scope: "test/a.js,test/b.js", status: "fail" }), [
      { testId: "a", message: null },
    ]);
    l.recordProbe(probe("p7", { at_utc: at("7"), tree_sha: "older" }), []);
    l.recordProbe(probe("p9", { at_utc: at("8"), purpose: "bisect" }), []);
    // The same instant twice (a whole-suite pass and a scoped fail): the fail wins.
    l.recordProbe(probe("p8", { at_utc: at("6"), repetition: 1 }), []);
    const q = { targetId: "gym", treeSha: "tree", testIds: ["a"] };
    expect(l.knownVerdicts({ ...q, files: ["test/a.js"] })).toEqual([
      { atUtc: at("1"), fails: false },
      { atUtc: at("2"), fails: true },
      { atUtc: at("3"), fails: false },
      { atUtc: at("6"), fails: true },
    ]);
    // Without known files only whole-suite probes count.
    expect(l.knownVerdicts(q).map((v) => v.atUtc)).toEqual([at("1"), at("2"), at("3"), at("6")]);
    expect(l.knownVerdicts({ ...q, files: [] }).map((v) => v.atUtc)).toEqual([at("1"), at("2"), at("3"), at("6")]);
  });

  it("finds the newest decided placebo of a target", () => {
    const l = fresh();
    expect(l.lastPlacebo("gym")).toBeUndefined();
    l.recordProbe(probe("p1", { purpose: "placebo", at_utc: "2026-12-19T10:00:00Z" }), []);
    l.recordProbe(probe("p2", { purpose: "placebo", at_utc: "2026-12-20T10:00:00Z" }), []);
    l.recordProbe(probe("p3", { purpose: "placebo", at_utc: "2026-12-21T10:00:00Z", status: "void" }), []);
    expect(l.lastPlacebo("gym")).toBe("2026-12-20T10:00:00Z");
  });

  it("adds the file column to a ledger made before it existed", () => {
    const file = join(dir(), "old.db");
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE failures (probe_id TEXT, test_id TEXT, message TEXT, PRIMARY KEY (probe_id, test_id))");
    old.close();
    const l = fresh(file);
    const cols = (l.db.prepare("PRAGMA table_info(failures)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("file");
  });
});

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "../src/config.js";
import { homeLabel, isOurProbeGroup, newShiftId, parseExcluded, shiftEnd, sweepJobs } from "../src/crew.js";
import { probeKey } from "../src/ledger.js";
import type { ProbeRequest } from "../src/probe.js";
import { SWEEP } from "../src/queue.js";
import { closeWorlds, failing, logLines, result, START, type World, world } from "./crew-harness.js";

afterEach(closeWorlds);

const tick = () => new Promise((done) => setImmediate(done));
const days = (w: World, day: string) => w.probes.filter((p) => p.atUtc.startsWith(day));
const iso = (ms: number) => new Date(ms).toISOString();

function insertShift(w: World, id: string, over: Record<string, unknown> = {}) {
  w.ledger.insertShift({
    id,
    started_at: iso(START),
    ended_at: null,
    planned_hours: 1,
    status: "running",
    restarts: 0,
    config_json: JSON.stringify({ firstDay: "2026-12-20", days: 3, targets: ["gym"], workers: 1 }),
    ...over,
  });
}

describe("pure helpers", () => {
  it("labels an install by its absolute data folder", () => {
    expect(homeLabel("/data/a")).toMatch(/^[0-9a-f]{8}$/);
    expect(homeLabel("/data/a")).not.toBe(homeLabel("/data/b"));
  });

  it("names a shift after its UTC start and computes its end", () => {
    expect(newShiftId(Date.parse("2026-12-20T20:05:09.123Z"))).toBe("s-20261220-200509");
    expect(shiftEnd({ started_at: "2026-12-20T20:00:00.000Z", planned_hours: 0.5 })).toBe(
      Date.parse("2026-12-20T20:30:00Z"),
    );
  });

  it("bands the days: risky high, every seventh normal, the rest low, in sweep order", () => {
    const jobs = sweepJobs("2026-12-20", 14);
    expect(jobs.slice(0, 4)).toEqual([
      { day: "2026-12-31", priority: "high" },
      { day: "2027-01-01", priority: "high" },
      { day: "2026-12-20", priority: "normal" },
      { day: "2026-12-27", priority: "normal" },
    ]);
    expect(jobs).toHaveLength(14);
    expect(jobs.slice(4).every((j) => j.priority === "low")).toBe(true);
    expect(sweepJobs("2026-12-20", 0)).toEqual([]);
  });

  it("reads excluded tests leniently", () => {
    expect([...parseExcluded('["a", 1]')]).toEqual(["a"]);
    expect(parseExcluded("{").size).toBe(0);
    expect(parseExcluded("{}").size).toBe(0);
    expect(parseExcluded(null).size).toBe(0);
  });

  it("only calls a process group ours when its leader runs our script or a member has our probe env", () => {
    const files: Record<string, string> = {
      "/proc/100/cmdline": 'sh\0-c\0echo "PD_CLOCK $(date)"',
      "/proc/200/cmdline": "vim\0notes",
      "/proc/301/stat": "301 (node) S 1 300 300 0",
      "/proc/301/environ": "PATH=/bin\0FAKETIME=2027-01-01 12:00:00\0TMPDIR=/tmp/pd-probe-abc\0",
      "/proc/401/stat": "401 (my (odd) name) S 1 400 400 0",
      "/proc/401/environ": "PATH=/bin\0",
    };
    const proc = { pids: () => [301, 401], read: (p: string) => files[p], killGroup: () => {} };
    expect(isOurProbeGroup(100, proc)).toBe(true);
    expect(isOurProbeGroup(200, proc)).toBe(false);
    expect(isOurProbeGroup(300, proc)).toBe(true);
    expect(isOurProbeGroup(400, proc)).toBe(false);
    expect(isOurProbeGroup(500, proc)).toBe(false);
  });
});

describe("a fresh shift", () => {
  it("sweeps every day in band order, ledger first, and writes both logs", async () => {
    const w = world({
      excluded: ["flaky"],
      probe: (req) =>
        req.atUtc.startsWith("2027-01-01")
          ? failing(req, ["bomb", "flaky"])
          : req.atUtc.startsWith("2027-01-02")
            ? failing(req, ["flaky"])
            : result(req),
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    expect(outcome).toEqual({ code: 0, shiftId: "s-20261220-200000", status: "finished" });
    const id = "s-20261220-200000";
    const sweeps = () => w.probes.filter((p) => p.purpose === "sweep");
    expect(
      sweeps()
        .map((p) => p.atUtc.slice(0, 10))
        .slice(0, 4),
    ).toEqual(["2026-12-31", "2027-01-01", "2026-12-20", "2026-12-27"]);
    expect(w.probes[0]).toMatchObject({
      purpose: "sweep",
      repetition: 0,
      shiftId: id,
      treeSha: "tree",
      image: "postdated/gym:tree",
      home: homeLabel(w.dataDir),
      atUtc: "2026-12-31T12:00:00Z",
    });
    // 14 sweep probes; the failing day is rechecked (3 runs at noon), bisected from the day before (17 new: both
    // ends are sweep probes), bisected again (18 new: hi reuses the first recheck run, repetition 1), and its end
    // is found between noon on 1 and 2 January (17 new).
    expect(w.probes.length).toBe(14 + 3 + 17 + 18 + 17);
    expect(w.ledger.shiftStats(id)).toEqual({
      days: 14,
      decided: 14,
      kept: 0,
      failing: 1,
      void: 0,
      starts: w.probes.length,
      finishes: w.probes.length,
      repeated: 0,
      interrupted: 0,
    });
    expect(w.ledger.bombsOfShift(id)).toMatchObject([
      { break_utc: "2027-01-01T00:00:00Z", status: "confirmed", bisect_1: "2027-01-01T00:00:00Z" },
    ]);
    const log = w.nightLog(id);
    expect(log).toMatch(/^\d\d:\d\d {2}system {7}shift s-20261220-200000 started: gym, 14 days from 2026-12-20/m);
    expect(log).toMatch(
      /^\d\d:\d\d {2}traveller {4}gym fails on 2027-01-01 \(12:00 UTC\): 1 test, container 3f2a9c1e$/m,
    );
    const lines = logLines(log);
    expect(lines[0]).toContain("1 worker, ends 2026-12-20T21:00:00.000Z (times here are ");
    expect(lines).toContain(
      "system       heartbeat: 0 of 14 days decided, 0 failing, 0 void, 0 travellers busy, 0 bombs confirmed, 0 dismissed",
    );
    expect(lines).toContain("system       gym prepared: suite 1,369 ms, 1 excluded test");
    expect(lines.filter((l) => l.includes("fails on"))).toHaveLength(1); // the excluded-only failure is a pass
    expect(lines.at(-1)).toMatch(
      /^system {7}finished \(every day done\): 14 of 14 days decided, 1 failing, 0 void, 0 kept, 69 probes run, 0 repeated, 0 interrupted, longest quiet stretch 0\.17 h; 1 bomb confirmed, 0 dismissed$/,
    );
    const bomb = w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(lines).toEqual(
      expect.arrayContaining([
        "traveller    gym 2027-01-01 fails (1 test), hands it to the rechecker",
        "traveller    gym 2027-01-01 still fails after 3 re-runs (1 test), hands it to the bisector",
        `traveller    gym breaks at 2027-01-01 00:00:00 UTC (${bomb}, 1 test, 19 probes). Second bisect after 10 min`,
        `traveller    gym breaks at 2027-01-01 00:00:00 UTC, same second twice. Confirmed ${bomb}`,
        `traveller    gym ${bomb} passes again from 2027-01-02 00:00:00 UTC (19 probes)`,
      ]),
    );
    const jsonl = readFileSync(join(w.dataDir, id, "log.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(jsonl.map((l) => JSON.parse(l).kind)).toContain("probe.finish");
    expect(jsonl.map((l) => JSON.parse(l).kind)[0]).toBe("shift.start");
    expect(w.ledger.getShift(id)).toMatchObject({ status: "finished", restarts: 0 });
    expect(w.out.some((l) => l.includes("fails on 2027-01-01"))).toBe(true);

    // The same command again: a new shift whose days are all kept, no probe runs.
    w.clock.t += 60_000;
    const before = w.probes.length;
    const again = await w.shift({ days: 14, targets: ["gym"], workers: 2 });
    expect(again.shiftId).not.toBe(id);
    expect(w.probes).toHaveLength(before); // the failing day is covered by the bomb: no crew job either
    expect(w.ledger.shiftStats(again.shiftId as string)).toMatchObject({
      decided: 14,
      kept: 14,
      failing: 1,
      starts: 0,
      repeated: 0,
    });
    expect(w.nightLog(again.shiftId as string)).toContain(
      "gym fails on 2027-01-01 (12:00 UTC): 1 test, kept from an earlier probe",
    );
  });

  it("refuses more hours than limits.hours and unknown targets", async () => {
    const w = world();
    await expect(w.shift({ hours: 9 })).rejects.toBeInstanceOf(ConfigError);
    await expect(w.shift({ targets: ["nope"] })).rejects.toThrow(/No target nope/);
    expect(w.ledger.newestShift()).toBeUndefined();
  });

  it("exits 1 with the message when the port is taken", async () => {
    const w = world({ portBusy: true });
    expect(await w.shift({})).toEqual({ code: 1, status: "busy" });
    expect(w.out).toEqual(["Another Postdated is already running (port 2027 is in use). Stop it with: postdated stop"]);
    expect(w.ledger.newestShift()).toBeUndefined();
  });

  it("skips a target that fails to prepare and goes on with the others", async () => {
    const w = world({ prepareFails: ["gym"] });
    await w.shift({ days: 3 });
    expect(new Set(w.probes.map((p) => p.target.id))).toEqual(new Set(["other"]));
    const id = w.ledger.newestShift()?.id as string;
    expect(logLines(w.nightLog(id))).toContain("system       gym skipped for this shift: image build failed:");
    expect(w.ledger.shiftStats(id)).toMatchObject({ days: 6, decided: 3 });
  });

  it("discards a queued job of another shift without probing it", async () => {
    const w = world();
    w.queue.enqueueSweep({ shiftId: "s-old", targetId: "gym", day: "2026-12-20" }, "high");
    await w.shift({ days: 1, targets: ["gym"] });
    expect(w.probes).toHaveLength(1);
    expect(w.queue.raw.list({ state: "failed" }).map((i) => i.lastError)).toEqual(["belongs to shift s-old"]);
  });
});

describe("the crash rule", () => {
  it("a job whose result is already in the ledger completes without a probe", async () => {
    const w = world();
    w.ledger.recordProbe(
      {
        id: "p-check",
        probe_key: probeKey({
          targetId: "gym",
          treeSha: "tree",
          atUtc: "2026-12-20T12:00:00Z",
          timeZone: "UTC",
          repetition: 0,
        }),
        shift_id: "check",
        target_id: "gym",
        tree_sha: "tree",
        at_utc: "2026-12-20T12:00:00Z",
        purpose: "check",
        scope: "",
        repetition: 0,
        status: "pass",
        tests: 6,
        failed: 0,
        duration_ms: 1,
        clock_seen: null,
        container_id: null,
        started_at: "x",
        finished_at: "x",
      },
      [],
    );
    await w.shift({ days: 2, targets: ["gym"] });
    expect(w.probes.map((p) => p.atUtc)).toEqual(["2026-12-21T12:00:00Z"]);
    expect(w.ledger.shiftStats(w.ledger.newestShift()?.id as string)).toMatchObject({ decided: 2, kept: 1, starts: 1 });
  });

  it("ledger written but lease never completed: the lease expires, the job comes back and completes without a probe", async () => {
    const w = world();
    insertShift(w, "s-x", {
      config_json: JSON.stringify({ firstDay: "2026-12-20", days: 1, targets: ["gym"], workers: 1 }),
    });
    w.queue.enqueueSweep({ shiftId: "s-x", targetId: "gym", day: "2026-12-20" }, "normal");
    const held = w.queue.lease("crew-that-died", SWEEP);
    expect(held).toBeDefined();
    const key = probeKey({
      targetId: "gym",
      treeSha: "tree",
      atUtc: "2026-12-20T12:00:00Z",
      timeZone: "UTC",
      repetition: 0,
    });
    w.ledger.addEvent({ shiftId: "s-x", level: "info", kind: "probe.start", message: "x", data: { probeKey: key } });
    w.ledger.recordProbe(
      {
        id: "p1",
        probe_key: key,
        shift_id: "s-x",
        target_id: "gym",
        tree_sha: "tree",
        at_utc: "2026-12-20T12:00:00Z",
        purpose: "sweep",
        scope: "",
        repetition: 0,
        status: "fail",
        tests: 6,
        failed: 1,
        duration_ms: 1,
        clock_seen: null,
        container_id: "pd-s-x-aaaabbbb",
        started_at: "x",
        finished_at: "x",
      },
      [{ testId: "bomb", message: "boom" }],
    );
    w.clock.t += 46_000; // the lease expires on the fake clock
    expect(w.queue.raw.expireLeases().map((i) => i.attempts)).toEqual([1]);
    const outcome = await w.shift({});
    expect(outcome).toMatchObject({ shiftId: "s-x", status: "finished" });
    expect(w.probes.filter((p) => p.purpose === "sweep")).toHaveLength(0);
    expect(w.queue.raw.list({ state: "done" })).toHaveLength(1);
    expect(w.ledger.shiftStats("s-x")).toMatchObject({ decided: 1, kept: 1, failing: 1, repeated: 0, interrupted: 1 });
    expect(logLines(w.nightLog("s-x"))).toContain(
      "system       back on. 0 days kept, 0 repeated, 1 interrupted days run again",
    );
  });

  it("reclaims leases of a crew that died, without waiting for them to expire", async () => {
    const w = world();
    insertShift(w, "s-x", {
      config_json: JSON.stringify({ firstDay: "2026-12-20", days: 1, targets: ["gym"], workers: 1 }),
    });
    w.queue.enqueueSweep({ shiftId: "s-x", targetId: "gym", day: "2026-12-20" }, "normal");
    w.queue.lease("crew-that-died", SWEEP);
    await w.shift({});
    expect(w.probes).toHaveLength(1);
    const kinds = w.ledger.db.prepare("SELECT kind FROM events WHERE kind = 'reclaimed'").all();
    expect(kinds).toHaveLength(1);
  });
});

describe("resume", () => {
  it("resumes a stopped shift before its end with the same window, and prints the back-on line", async () => {
    let stopped = false;
    const w = world({
      probe: (req, wd) => {
        if (!stopped) {
          stopped = true;
          writeFileSync(wd.stopFile, "now");
        }
        return result(req);
      },
    });
    const first = await w.shift({ days: 5, targets: ["gym"], workers: 1 });
    expect(first.status).toBe("stopped");
    expect(existsSync(w.stopFile)).toBe(false);
    const id = first.shiftId as string;
    const before = w.ledger.shiftStats(id);
    expect(before.decided).toBeGreaterThan(0);
    expect(before.decided).toBeLessThan(5);
    expect(logLines(w.nightLog(id)).at(-1)).toMatch(/^system {7}stopped: \d of 5 days decided/);

    w.clock.t = START + 24 * 60_000;
    const again = await w.shift({ days: 99, targets: ["other"], workers: 2 });
    expect(again).toMatchObject({ shiftId: id, status: "finished" });
    expect(w.ledger.getShift(id)).toMatchObject({ restarts: 1, status: "finished" });
    expect(w.probes.every((p) => p.target.id === "gym")).toBe(true);
    expect(w.probes.map((p) => p.atUtc.slice(0, 10)).sort()).toEqual([
      "2026-12-20",
      "2026-12-21",
      "2026-12-22",
      "2026-12-23",
      "2026-12-24",
    ]);
    const lines = logLines(w.nightLog(id));
    expect(lines.some((l) => l.startsWith(`system       shift ${id} resumed (restart 1)`))).toBe(true);
    expect(lines).toContain(
      `system       back on. ${before.decided} days kept, 0 repeated, 0 interrupted days run again`,
    );
  });

  it("starts a new shift once the old one's end has passed, and after a finished one", async () => {
    const w = world();
    insertShift(w, "s-old", { status: "stopped" });
    w.clock.t = START + 2 * 3_600_000;
    const a = await w.shift({ days: 1, targets: ["gym"] });
    expect(a.shiftId).toBe("s-20261220-220000");
    w.clock.t += 1_000;
    const b = await w.shift({ days: 1, targets: ["gym"] });
    expect(b.shiftId).not.toBe(a.shiftId);
  });

  it("the back-on line takes its numbers from handmade events", async () => {
    const w = world();
    insertShift(w, "s-x");
    const ev = (kind: string, data: Record<string, unknown>) =>
      w.ledger.addEvent({ shiftId: "s-x", level: "info", kind, targetId: "gym", message: kind, data });
    ev("probe.start", { probeKey: "k1" });
    ev("probe.finish", { probeKey: "k1" });
    ev("probe.start", { probeKey: "k1" }); // repeated
    ev("probe.finish", { probeKey: "k1" });
    ev("probe.start", { probeKey: "k2" }); // interrupted
    ev("probe.start", { probeKey: "k3" }); // interrupted
    ev("day", { day: "2026-12-20", state: "pass", kept: false });
    ev("day", { day: "2026-12-21", state: "fail", kept: false });
    ev("day", { day: "2026-12-22", state: "void", kept: false });
    await w.shift({});
    expect(logLines(w.nightLog("s-x"))).toContain(
      "system       back on. 3 days kept, 1 repeated, 2 interrupted days run again",
    );
  });

  it("rejects a resumable shift whose config_json is broken", async () => {
    const w = world();
    insertShift(w, "s-x", { config_json: '{"days": "many"}' });
    await expect(w.shift({})).rejects.toThrow(/broken config_json/);
  });
});

describe("the end of a shift", () => {
  it("stops leasing at the planned end and lets the running probe finish", async () => {
    const w = world({
      probe: (req, wd) => {
        wd.clock.t += 10 * 60_000;
        return result(req);
      },
    });
    const outcome = await w.shift({ hours: 0.5, days: 30, targets: ["gym"], workers: 1, untilDone: false });
    expect(outcome.status).toBe("finished");
    const s = w.ledger.shiftStats(outcome.shiftId as string);
    expect(s.decided).toBeGreaterThanOrEqual(3);
    expect(s.decided).toBeLessThan(30);
    expect(s.interrupted).toBe(0);
    expect(logLines(w.nightLog(outcome.shiftId as string)).at(-1)).toContain("finished (end of shift)");
  });

  it("keeps the heartbeat going while targets are prepared, with no gap over heartbeatMs", async () => {
    const w = world();
    const prepare = w.deps.prepare;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      // Two targets, 12 minutes each, neither a whole number of heartbeats.
      w.deps.prepare = async (...args) => {
        for (let minute = 0; minute < 12; minute++) {
          w.clock.t += 60_000;
          await vi.advanceTimersByTimeAsync(w.deps.timings.tickMs);
        }
        return prepare(...args);
      };
      const outcome = await w.shift({ hours: 1, days: 1, untilDone: false });
      const id = outcome.shiftId as string;
      const beats = (
        w.ledger.db.prepare("SELECT at FROM events WHERE shift_id = ? AND kind = 'heartbeat' ORDER BY id").all(id) as {
          at: string;
        }[]
      ).map((e) => Date.parse(e.at));
      const { heartbeatMs } = w.deps.timings;
      expect(beats.slice(0, 5)).toEqual([0, 1, 2, 3, 4].map((n) => START + n * heartbeatMs));
      const gaps = beats.slice(1).map((at, i) => at - (beats[i] as number));
      expect(Math.max(...gaps.slice(0, 4))).toBeLessThanOrEqual(heartbeatMs);
      // The first beat of the shift's own loop follows on: the wait is not started afresh after the preparation.
      expect(gaps[4]).toBeLessThan(heartbeatMs + 60_000);
      expect(w.ledger.longestQuietStretch(id)?.startAt).toBe(iso(START));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without --until-done it idles with a heartbeat every 5 minutes until the end", async () => {
    const w = world();
    const outcome = await w.shift({ hours: 0.5, days: 2, targets: ["gym"], untilDone: false });
    expect(w.clock.t).toBeGreaterThanOrEqual(START + 30 * 60_000);
    const beats = logLines(w.nightLog(outcome.shiftId as string)).filter((l) => l.includes("heartbeat"));
    expect(beats.length).toBeGreaterThanOrEqual(6);
    expect(beats.at(-1)).toBe(
      "system       heartbeat: 2 of 2 days decided, 0 failing, 0 void, 0 travellers busy, 0 bombs confirmed, 0 dismissed",
    );
    const quiet = w.ledger.longestQuietStretch(outcome.shiftId as string);
    expect(quiet?.ms).toBeGreaterThanOrEqual(25 * 60_000);
  });

  it("with --until-done it finishes as soon as no job is queued or leased", async () => {
    const w = world();
    const outcome = await w.shift({ hours: 8, days: 2, targets: ["gym"] });
    expect(outcome.status).toBe("finished");
    expect(w.clock.t).toBeLessThan(START + 5 * 60_000);
  });
});

describe("void probes", () => {
  it("runs a void day once more after a minute, then calls it void; a void then a pass is a pass", async () => {
    const seen = new Map<string, number>();
    const w = world({
      probe: (req) => {
        const day = req.atUtc.slice(0, 10);
        seen.set(day, (seen.get(day) ?? 0) + 1);
        if (day === "2026-12-20") return result(req, { status: "void", voidReason: "clock proof failed" });
        if (day === "2026-12-21" && seen.get(day) === 1) return result(req, { status: "timeout" });
        return result(req);
      },
    });
    const outcome = await w.shift({ days: 2, targets: ["gym"] });
    expect(days(w, "2026-12-20").map((p) => p.repetition)).toEqual([0, 1]);
    expect(days(w, "2026-12-21").map((p) => p.repetition)).toEqual([0, 1]);
    const id = outcome.shiftId as string;
    expect(w.ledger.shiftStats(id)).toMatchObject({ decided: 1, void: 1, starts: 4, repeated: 0 });
    expect(logLines(w.nightLog(id))).toContain(
      "traveller    gym stays void on 2026-12-20 (12:00 UTC): 2 probes were void or timed out",
    );

    // A later shift keeps the void day without probing it again.
    w.clock.t += 60_000;
    const again = await w.shift({ days: 2, targets: ["gym"] });
    expect(w.probes).toHaveLength(4);
    expect(w.ledger.shiftStats(again.shiftId as string)).toMatchObject({ void: 1, decided: 1, kept: 2 });
  });

  it("a probe that cannot run is retried after a minute", async () => {
    let calls = 0;
    const w = world({
      probe: (req) => {
        calls++;
        if (calls === 1) throw new Error("no image");
        return result(req);
      },
    });
    const outcome = await w.shift({ days: 1, targets: ["gym"] });
    expect(calls).toBe(2);
    expect(w.ledger.shiftStats(outcome.shiftId as string)).toMatchObject({ decided: 1, interrupted: 1 });
    expect(w.out.some((l) => l.includes("probe of gym on 2026-12-20 could not run: no image"))).toBe(true);
  });
});

describe("disk", () => {
  it("pauses leasing below minFreeGb, says so once, and resumes", async () => {
    let calls = 0;
    const w = world({
      freeBytes: async () => {
        calls++;
        return (calls <= 4 ? 1 : 100) * 1024 ** 3;
      },
    });
    const outcome = await w.shift({ days: 2, targets: ["gym"], workers: 2 });
    const lines = logLines(w.nightLog(outcome.shiftId as string));
    expect(lines.filter((l) => l.includes("Leasing paused"))).toEqual([
      "system       disk: 1.0 GB free, below 3 GB. Leasing paused",
    ]);
    expect(lines.filter((l) => l.includes("Leasing resumed"))).toEqual([
      "system       disk: 100.0 GB free again. Leasing resumed",
    ]);
    expect(w.ledger.shiftStats(outcome.shiftId as string).decided).toBe(2);
  });

  it("goes on with one warning when free space cannot be read", async () => {
    const w = world({
      freeBytes: async () => {
        throw new Error("EACCES");
      },
    });
    await w.shift({ days: 2, targets: ["gym"] });
    expect(w.out.filter((l) => l.startsWith("warning: cannot read free space"))).toHaveLength(1);
    expect(w.probes).toHaveLength(2);
  });
});

describe("stop", () => {
  const hanging = (trigger: (w: World) => void) => (req: ProbeRequest, w: World) => {
    trigger(w);
    return new Promise<ReturnType<typeof result>>((done) => {
      req.signal?.addEventListener("abort", () => done(result(req, { status: "timeout", aborted: true })));
    });
  };

  it("the stop file stops leasing, kills a probe that outlives the grace time, marks the shift stopped", async () => {
    let first = true;
    const w = world({
      probe: (req, wd) => {
        if (!first) return result(req);
        first = false;
        return hanging((x) => writeFileSync(x.stopFile, "now"))(req, wd);
      },
    });
    const outcome = await w.shift({ days: 3, targets: ["gym"], workers: 1 });
    expect(outcome.status).toBe("stopped");
    expect(existsSync(w.stopFile)).toBe(false);
    const id = outcome.shiftId as string;
    expect(w.ledger.getShift(id)?.status).toBe("stopped");
    expect(w.ledger.shiftStats(id)).toMatchObject({ starts: 1, finishes: 0, interrupted: 1, decided: 0 });
    expect(w.ledger.db.prepare("SELECT COUNT(*) AS n FROM probes WHERE purpose = 'sweep'").get()).toEqual({ n: 0 });
    expect(w.queue.raw.list({ state: "queued" })).toHaveLength(3); // deferred, not failed

    const again = await w.shift({});
    expect(again).toMatchObject({ shiftId: id, status: "finished" });
    expect(logLines(w.nightLog(id))).toContain(
      "system       back on. 0 days kept, 0 repeated, 1 interrupted days run again",
    );
    expect(w.ledger.shiftStats(id)).toMatchObject({ decided: 3, repeated: 0, interrupted: 1 });
  });

  it("SIGINT and SIGTERM take the same path", async () => {
    const w = world({ probe: hanging((x) => x.signal?.()) });
    const outcome = await w.shift({ days: 2, targets: ["gym"], workers: 1 });
    expect(outcome.status).toBe("stopped");
    expect(w.signal).toBeUndefined(); // unsubscribed
  });
});

describe("leftovers", () => {
  it("removes this install's containers by its home label", async () => {
    const w = world({
      run: async (command, args) => {
        w.runs.push([command, ...args]);
        return { code: 0, stdout: args[0] === "ps" ? "abc123def456\n0123456789ab\n" : "", stderr: "" };
      },
    });
    const outcome = await w.shift({ days: 1, targets: ["gym"] });
    expect(w.runs).toEqual([
      ["docker", "ps", "-aq", "--filter", `label=postdated.home=${homeLabel(w.dataDir)}`],
      ["docker", "rm", "-f", "abc123def456", "0123456789ab"],
    ]);
    expect(logLines(w.nightLog(outcome.shiftId as string))).toContain(
      "system       removed 2 leftover containers and 0 probe process groups",
    );
  });

  it("warns when docker cannot be asked", async () => {
    const w = world({
      run: async () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon\nmore" }),
    });
    await w.shift({ days: 1, targets: ["gym"] });
    expect(w.out).toContain("warning: could not look for leftover containers: Cannot connect to the Docker daemon");
  });

  it("warns when docker rm fails", async () => {
    const w = world({
      run: async (_c, args) =>
        args[0] === "ps" ? { code: 0, stdout: "abc123def456\n", stderr: "" } : { code: 1, stdout: "", stderr: "" },
    });
    await w.shift({ days: 1, targets: ["gym"] });
    expect(w.out).toContain("warning: could not look for leftover containers: docker rm failed");
  });

  it("on Linux kills only process groups that are still probes of ours, and tracks new ones", async () => {
    const killed: number[] = [];
    const files: Record<string, string> = { "/proc/100/cmdline": "sh\0-c\0PD_CLOCK", "/proc/200/cmdline": "vim" };
    let seenDuringProbe: number[] = [];
    const w = world({
      runner: "process",
      platform: "linux",
      procfs: { pids: () => [], read: (p) => files[p], killGroup: (g) => killed.push(g) },
      probe: (req, wd) => {
        req.onProcessGroup?.(4242);
        seenDuringProbe = wd.ledger.listProcs().map((p) => p.pgid);
        return result(req);
      },
    });
    for (const pgid of [100, 200]) w.ledger.addProc({ pgid, shift_id: "s-old", probe_key: "k", started_at: "t" });
    const outcome = await w.shift({ days: 1, targets: ["gym"] });
    expect(killed).toEqual([100]);
    expect(w.runs).toEqual([]); // no docker target, no docker call
    expect(seenDuringProbe).toEqual([4242]);
    expect(w.ledger.listProcs()).toEqual([]);
    expect(logLines(w.nightLog(outcome.shiftId as string))).toContain(
      "system       removed 0 leftover containers and 1 probe process group",
    );
  });
});

describe("leases and health", () => {
  it("logs a failed lease renewal and carries on", async () => {
    const w = world({
      timings: { renewMs: 1 },
      probe: async (req) => {
        await new Promise((done) => setTimeout(done, 30));
        return result(req);
      },
    });
    const queue = w.queue;
    w.deps.openQueue = () => ({
      ...queue,
      renew: () => {
        throw new Error("lease lost");
      },
      close: () => {},
    });
    const outcome = await w.shift({ days: 1, targets: ["gym"] });
    expect(w.out.some((l) => l === "warning: lease renewal failed for gym 2026-12-20: lease lost")).toBe(true);
    expect(w.ledger.shiftStats(outcome.shiftId as string).decided).toBe(1);
  });

  it("logs a lease that cannot be completed; the ledger already has the answer", async () => {
    const w = world();
    const queue = w.queue;
    w.deps.openQueue = () => ({
      ...queue,
      complete: () => {
        throw new Error("stale lease");
      },
      close: () => {},
    });
    const run = w.shift({ hours: 0.2, days: 1, targets: ["gym"] });
    await run;
    expect(w.out).toContain("warning: complete: stale lease");
    expect(w.probes).toHaveLength(1);
  });

  it("uses a shared lock server and queue, reports the shift and last heartbeat, and names the shift once", async () => {
    const w = world();
    let started = 0;
    w.deps.startServer = async () => {
      started++;
      return { port: 1, close: async () => {} };
    };
    const health = { shift: null as string | null, lastHeartbeat: null as string | null };
    const named: string[] = [];
    const outcome = await w.shift(
      { days: 1, targets: ["gym"], manual: { command: "shift", options: { hours: "1" } } },
      { server: { port: 1, close: async () => {} }, queue: w.queue, health, onShift: (id) => named.push(id) },
    );
    expect(started).toBe(0);
    expect(health.shift).toBe(outcome.shiftId);
    expect(health.lastHeartbeat).toBe(iso(START));
    expect(named).toEqual([outcome.shiftId]);
    const manual = w.ledger.db.prepare("SELECT shift_id FROM events WHERE kind = 'manual'").all();
    expect(manual).toEqual([{ shift_id: outcome.shiftId }]);
    await tick();
  });

  it("a fixed shift id that is already over is finished and not run again", async () => {
    const w = world();
    insertShift(w, "night-2026-12-20");
    w.clock.t = START + 2 * 3_600_000;
    const named: string[] = [];
    const outcome = await w.shift({ shiftId: "night-2026-12-20" }, { onShift: (id) => named.push(id) });
    expect(outcome).toEqual({ code: 0, shiftId: "night-2026-12-20", status: "finished" });
    expect(named).toEqual(["night-2026-12-20"]);
    expect(w.ledger.getShift("night-2026-12-20")?.status).toBe("finished");
    expect(w.probes).toHaveLength(0);
  });
});

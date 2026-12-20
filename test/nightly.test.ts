import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import {
  localStamp,
  mostRecentAt,
  nightShiftId,
  parseAt,
  runNightly,
  SCHEDULE_ID,
  seedLastRun,
  triggerNightly,
} from "../src/nightly.js";
import { NIGHT } from "../src/queue.js";
import { closeWorlds, type World, world } from "./crew-harness.js";

afterEach(closeWorlds);

const local = (d: number, h: number, m = 0, s = 0) => new Date(2026, 11, d, h, m, s).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe("times", () => {
  it("parses HH:MM and nothing else", () => {
    expect(parseAt("22:05")).toEqual({ hour: 22, minute: 5 });
    expect(parseAt("00:00")).toEqual({ hour: 0, minute: 0 });
    for (const bad of ["24:00", "7:00", "22:60", "22-00", ""]) expect(() => parseAt(bad)).toThrow(ConfigError);
  });

  it("finds the most recent --at in host time", () => {
    expect(mostRecentAt("22:00", local(20, 23, 30))).toBe(local(20, 22));
    expect(mostRecentAt("23:45", local(20, 23, 30))).toBe(local(19, 23, 45));
    expect(mostRecentAt("23:30", local(20, 23, 30))).toBe(local(20, 23, 30));
  });

  it("seeds lastRunAt so tonight is due, unless tonight's window is already over", () => {
    expect(seedLastRun("22:00", 10, local(20, 23, 30))).toBe(iso(local(19, 22)));
    expect(seedLastRun("22:00", 1, local(20, 23, 30))).toBe(iso(local(20, 22)));
    expect(seedLastRun("22:00", 1.5, local(20, 23, 30))).toBe(iso(local(20, 22))); // ends exactly now
  });

  it("names the night after the local date of its due time", () => {
    expect(nightShiftId(local(20, 22))).toBe("night-2026-12-20");
    expect(nightShiftId(local(21, 0, 30))).toBe("night-2026-12-21");
    expect(localStamp(local(5, 7, 3))).toBe("2026-12-05 07:03");
  });
});

describe("triggerNightly", () => {
  it("queues one night job per due time, however often it is triggered", async () => {
    const w = world();
    w.ledger.setScheduleLastRun(SCHEDULE_ID, iso(local(19, 22)));
    expect(await triggerNightly(w.ledger, w.queue, local(20, 22, 0, 5))).toBe(1);
    expect(await triggerNightly(w.ledger, w.queue, local(20, 23, 59))).toBe(0);
    const jobs = w.queue.raw.list({ kind: NIGHT });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload).toEqual({ dueAt: iso(local(20, 22)) });
    expect(jobs[0]?.idempotencyKey).toContain("postdated-nightly::shift::");
  });

  it("is not due before lastRunAt + 24 h", async () => {
    const w = world();
    w.ledger.setScheduleLastRun(SCHEDULE_ID, iso(local(20, 22)));
    expect(await triggerNightly(w.ledger, w.queue, local(21, 21, 59))).toBe(0);
    expect(w.queue.raw.list({ kind: NIGHT })).toHaveLength(0);
  });

  it("moves the schedule on when the due night was already handed out and done", async () => {
    const w = world();
    w.ledger.setScheduleLastRun(SCHEDULE_ID, iso(local(19, 22)));
    await triggerNightly(w.ledger, w.queue, local(20, 22, 1));
    const lease = w.queue.lease("x", NIGHT);
    w.queue.complete(lease?.leaseId as string);
    expect(await triggerNightly(w.ledger, w.queue, local(20, 22, 30))).toBe(0);
    expect(w.ledger.getScheduleLastRun(SCHEDULE_ID)).toBe(iso(local(20, 22)));
  });
});

function nightly(w: World, over: Partial<Parameters<typeof runNightly>[1]> = {}) {
  return runNightly(
    { config: w.config, baseDir: w.base, ledger: w.ledger },
    { at: "22:00", hours: 1, days: 2, targets: ["gym"], untilDone: true, ...over },
    w.deps,
  );
}

/** Writes the stop file as soon as the nightly says when the next night is. */
function stopWhenWaiting(w: World): void {
  const out = w.deps.out;
  w.deps.out = (line) => {
    out(line);
    if (line.startsWith("next night shift")) writeFileSync(w.stopFile, "now");
  };
}

describe("runNightly", () => {
  it("runs tonight's shift, sets last_run_at to the due time, then waits; two triggers give one shift", async () => {
    const w = world();
    w.clock.t = local(20, 22, 0, 10);
    stopWhenWaiting(w);
    expect(await nightly(w)).toBe(0);
    expect(w.ledger.getShift("night-2026-12-20")).toMatchObject({ status: "finished" });
    expect(w.ledger.getScheduleLastRun(SCHEDULE_ID)).toBe(iso(local(20, 22)));
    expect(w.out).toContain("night due at 2026-12-20 22:00: shift night-2026-12-20");
    expect(w.out).toContain("next night shift at 2026-12-21 22:00 (host time)");
    expect(w.out.at(-1)).toBe("nightly stopped");
    expect(w.queue.raw.list({ kind: NIGHT, state: "done" })).toHaveLength(1);
    const shifts = w.ledger.db.prepare("SELECT id FROM shifts").all();
    expect(shifts).toEqual([{ id: "night-2026-12-20" }]);

    // Started again the same night, with last_run_at lost: still one shift.
    w.ledger.setScheduleLastRun(SCHEDULE_ID, iso(local(19, 22)));
    w.clock.t = local(20, 23, 30);
    expect(await nightly(w)).toBe(0);
    expect(w.ledger.db.prepare("SELECT id FROM shifts").all()).toEqual([{ id: "night-2026-12-20" }]);
    expect(w.probes).toHaveLength(2);
  });

  it("seeds lastRunAt on first use so a night whose window is over waits for tomorrow", async () => {
    const w = world();
    w.clock.t = local(20, 23, 30);
    stopWhenWaiting(w);
    expect(await nightly(w, { hours: 1 })).toBe(0);
    expect(w.ledger.getScheduleLastRun(SCHEDULE_ID)).toBe(iso(local(20, 22)));
    expect(w.ledger.newestShift()).toBeUndefined();
  });

  it("resumes a running night shift first and then moves the schedule to its due time", async () => {
    const w = world();
    w.clock.t = local(20, 22, 30);
    w.ledger.setScheduleLastRun(SCHEDULE_ID, iso(local(19, 22)));
    w.ledger.insertShift({
      id: "night-2026-12-20",
      started_at: iso(local(20, 22, 0, 5)),
      ended_at: null,
      planned_hours: 1,
      status: "running",
      restarts: 0,
      config_json: JSON.stringify({
        firstDay: "2026-12-20",
        days: 2,
        targets: ["gym"],
        workers: 1,
        dueAt: iso(local(20, 22)),
      }),
    });
    stopWhenWaiting(w);
    expect(await nightly(w)).toBe(0);
    expect(w.ledger.getShift("night-2026-12-20")).toMatchObject({ status: "finished", restarts: 1 });
    expect(w.ledger.getScheduleLastRun(SCHEDULE_ID)).toBe(iso(local(20, 22)));
  });

  it("stops with the shift when the shift is stopped", async () => {
    const w = world({
      probe: (req, wd) => {
        wd.signal?.();
        return new Promise((done) =>
          req.signal?.addEventListener("abort", () =>
            done({
              status: "timeout",
              tests: 0,
              failed: 0,
              failures: [],
              clockSeen: null,
              durationMs: 0,
              tail: "",
              startedAt: "x",
              finishedAt: "x",
              aborted: true,
            }),
          ),
        );
      },
    });
    w.clock.t = local(20, 22, 0, 10);
    expect(await nightly(w)).toBe(0);
    expect(w.ledger.getShift("night-2026-12-20")?.status).toBe("stopped");
  });

  it("discards a night job whose payload is broken", async () => {
    const w = world();
    w.clock.t = local(20, 12);
    w.ledger.setScheduleLastRun(SCHEDULE_ID, iso(local(20, 11)));
    w.queue.raw.enqueue({ idempotencyKey: "bad", kind: NIGHT, payload: { when: "now" }, tenantId: "nightly" });
    stopWhenWaiting(w);
    expect(await nightly(w)).toBe(0);
    expect(w.queue.raw.list({ state: "failed" }).map((i) => i.lastError)).toEqual([
      "payload does not match the schema",
    ]);
  });

  it("exits 1 when the port is taken, and refuses too many hours", async () => {
    const busy = world({ portBusy: true });
    expect(await nightly(busy)).toBe(1);
    expect(busy.out[0]).toContain("Another Postdated is already running (port 2027 is in use)");
    await expect(nightly(world(), { hours: 11 })).rejects.toBeInstanceOf(ConfigError);
    await expect(nightly(world(), { at: "25:00" })).rejects.toBeInstanceOf(ConfigError);
  });

  it("passes on errors other than a taken port", async () => {
    const w = world();
    w.deps.startServer = async () => {
      throw new Error("boom");
    };
    await expect(nightly(w)).rejects.toThrow("boom");
  });
});

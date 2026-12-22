import { afterEach, describe, expect, it } from "vitest";
import { toSeconds } from "../src/bisect.js";
import { type CrewContext, deadJobCheck, type Prepared, type ProbeAsk, runStep, type Seen } from "../src/bisector.js";
import { type BombStatus, FLAKY_REASON, type ProbeRow } from "../src/ledger.js";
import { CREW, type CrewPayload } from "../src/queue.js";
import { closeWorlds, logLines, START, type World, world } from "./crew-harness.js";

afterEach(closeWorlds);

const SHIFT = "s1";
const PLACEBO = "2026-12-20T20:00:00Z";
const DAY = "2027-01-02";
const HI = "2027-01-02T12:00:00Z";

type Answer = Seen | "abort" | "boom";
const fails = (...ids: string[]): Seen => ({ status: ids.length > 0 ? "fail" : "pass", failing: new Set(ids) });
const VOID: Seen = { status: "void", failing: new Set() };

function probeRow(id: string, atUtc: string, over: Partial<ProbeRow> = {}): ProbeRow {
  return {
    id,
    probe_key: `k-${id}`,
    shift_id: SHIFT,
    target_id: "gym",
    tree_sha: "tree",
    at_utc: atUtc,
    purpose: "sweep",
    scope: "",
    repetition: 0,
    status: "pass",
    tests: 1,
    failed: 0,
    duration_ms: 1,
    clock_seen: null,
    container_id: null,
    started_at: "x",
    finished_at: "x",
    ...over,
  };
}

/** A crew context with stand-in probes: `answer` gets each ask (instant, purpose, repetition). */
function setup(answer: (ask: ProbeAsk) => Answer, o: { placebo?: boolean } = {}) {
  const w = world();
  const target = w.config.targets[0] as Prepared["target"];
  const prep: Prepared = { target, treeSha: "tree", excluded: new Set() };
  if (o.placebo !== false) w.ledger.recordProbe(probeRow("placebo", PLACEBO, { purpose: "placebo" }), []);
  const said: string[] = [];
  const asks: ProbeAsk[] = [];
  const ctx: CrewContext = {
    shiftId: SHIFT,
    ledger: w.ledger,
    crew: w.crewQueue,
    sweep: w.queue,
    prepared: new Map([["gym", prep]]),
    rebisectMs: 600_000,
    now: () => w.clock.t,
    say: (_who, what) => said.push(what),
    probe: async (_p, ask) => {
      asks.push(ask);
      const a = answer(ask);
      if (a === "abort") {
        const { AbortedStep } = await import("../src/bisector.js");
        throw new AbortedStep("stopped");
      }
      if (a === "boom") throw new Error("docker went away");
      return a;
    },
  };
  const step = async (payload: CrewPayload | Record<string, unknown>, key = "k") => {
    w.crewQueue.raw.enqueue({ idempotencyKey: key, kind: CREW, payload: payload as never, tenantId: "gym" });
    const leased = w.crewQueue.lease("w1", CREW);
    if (!leased) throw new Error("nothing to lease");
    await runStep(ctx, leased);
    return w.crewQueue.raw.get(leased.item.id);
  };
  return { w, ctx, said, asks, step };
}

const failsFrom = (from: string) => (ask: ProbeAsk) => (toSeconds(ask.atUtc) >= toSeconds(from) ? fails("t") : fails());

describe("runStep refuses jobs it cannot run", () => {
  it("discards a bad payload, another shift's job and an unprepared target", async () => {
    const { step } = setup(() => fails());
    expect((await step({ step: "nope" }, "a"))?.state).toBe("failed");
    expect(
      (await step({ step: "recheck", shiftId: "old", targetId: "gym", day: DAY, tests: ["t"] }, "b"))?.lastError,
    ).toBe("belongs to shift old");
    expect(
      (await step({ step: "recheck", shiftId: SHIFT, targetId: "other", day: DAY, tests: ["t"] }, "c"))?.lastError,
    ).toBe("other is not prepared in this run");
  });

  it("defers a stopped step, fails a void one for later, and fails and rethrows a broken one", async () => {
    let mode: Answer = "abort";
    const { step, w } = setup(() => mode);
    const job = { step: "recheck", shiftId: SHIFT, targetId: "gym", day: DAY, tests: ["t"] } as const;
    expect((await step(job, "a"))?.state).toBe("queued");
    mode = VOID;
    const voided = await step(job, "b");
    expect(voided).toMatchObject({ state: "queued", lastError: `recheck of gym ${DAY} was void` });
    expect(voided?.notBefore).toBe(w.clock.t + 60_000);
    mode = "boom";
    await expect(step(job, "c")).rejects.toThrow("docker went away");
    expect(w.crewQueue.raw.list({ state: "queued" }).length).toBe(3);
  });
});

/** Queues a crew job and fails it until it is out of attempts. */
function killJob(w: World, payload: CrewPayload, reason: string): void {
  w.crewQueue.enqueueCrew(`dead-${payload.step}`, payload, "high");
  for (;;) {
    const leased = w.crewQueue.lease("w1", CREW);
    if (!leased) throw new Error("nothing to lease");
    if (w.crewQueue.fail(leased.leaseId, reason).state === "dead") return;
  }
}

describe("jobs out of attempts", () => {
  const base = { shiftId: SHIFT, targetId: "gym" };
  function bombIn(w: World, status: BombStatus): string {
    return w.ledger.saveBomb({ ...base, breakUtc: "2027-01-01T00:00:00Z", status, tests: ["t"], at: "x" }).bomb.id;
  }

  it.each([
    ["rebisect", "suspected", { lo: PLACEBO, hi: HI }],
    ["end", "confirmed", {}],
    ["diagnose", "confirmed", {}],
    ["fix", "diagnosed", { try: 1 }],
    ["gate", "fixing", { try: 2 }],
    ["publish", "gated", { try: 2 }],
    ["sonar", "gated", { try: 2, since: 0 }],
    ["merge", "gated", { try: 2 }],
  ] as const)("leaves the bomb of a dead %s job to a person, and says so once", (step, status, more) => {
    const { w, ctx, said } = setup(() => fails());
    const bombId = bombIn(w, status);
    killJob(w, { step, ...base, bombId, ...more } as CrewPayload, "it broke\nstack");
    const check = deadJobCheck(ctx);
    check();
    check();
    const what = `gave up on the ${step} of ${bombId} after 6 tries: it broke`;
    expect(w.ledger.getBomb(bombId)).toMatchObject({ status: "needs_human", dismiss_reason: what });
    expect(said).toEqual([`${what}; left for a person`]);
  });

  it.each([
    ["recheck", {}],
    ["bisect", { hi: HI }],
  ] as const)("says a dead %s job by its day: it has no bomb yet", (step, more) => {
    const { w, ctx, said } = setup(() => fails());
    killJob(w, { step, ...base, day: DAY, tests: ["t"], ...more } as CrewPayload, "it was void");
    deadJobCheck(ctx)();
    expect(said).toEqual([`gave up on the ${step} of gym ${DAY} after 6 tries: it was void; left for a person`]);
    expect(w.ledger.bombsOfShift(SHIFT)).toEqual([]);
  });

  it("leaves a bomb whose story is over, another shift's job and a broken payload alone", () => {
    const { w, ctx, said } = setup(() => fails());
    const bombId = bombIn(w, "merged");
    killJob(w, { step: "end", ...base, bombId }, "void");
    killJob(w, { step: "diagnose", ...base, shiftId: "old", bombId }, "void");
    killJob(w, { step: "nope", ...base } as unknown as CrewPayload, "void");
    deadJobCheck(ctx)();
    expect(w.ledger.getBomb(bombId)?.status).toBe("merged");
    expect(said).toHaveLength(1);
  });

  it("gives up a job that died before the crew was started again, once over two restarts", async () => {
    const w = world();
    const config = { firstDay: "2026-12-20", days: 1, targets: ["gym"], workers: 1 };
    w.ledger.insertShift({
      id: SHIFT,
      started_at: new Date(START).toISOString(),
      ended_at: null,
      planned_hours: 8,
      status: "stopped",
      restarts: 0,
      config_json: JSON.stringify(config),
    });
    const bombId = bombIn(w, "fixing");
    killJob(w, { step: "gate", ...base, bombId, try: 2 }, "git reset failed");
    expect((await w.shift({ hours: 8 })).shiftId).toBe(SHIFT);
    expect(w.ledger.getBomb(bombId)?.status).toBe("needs_human");
    w.ledger.updateShift(SHIFT, { status: "stopped" });
    expect((await w.shift({ hours: 8 })).shiftId).toBe(SHIFT);
    expect(logLines(w.nightLog(SHIFT)).filter((l) => l.includes("gave up"))).toEqual([
      `gatekeeper   gave up on the gate of ${bombId} after 6 tries: git reset failed; left for a person`,
    ]);
  });
});

describe("recheck", () => {
  it("completes at once when another job covered the tests meanwhile", async () => {
    const { step, w, asks } = setup(() => fails("t"));
    w.ledger.saveBomb({
      shiftId: SHIFT,
      targetId: "gym",
      breakUtc: "2027-01-01T00:00:00Z",
      status: "suspected",
      tests: ["t"],
      at: "x",
    });
    const done = await step({ step: "recheck", shiftId: SHIFT, targetId: "gym", day: DAY, tests: ["t"] });
    expect(done?.result).toEqual({ covered: true });
    expect(asks).toEqual([]);
  });

  it("stops re-running once every test has passed once", async () => {
    const { step, w, said, asks } = setup(() => fails());
    await step({ step: "recheck", shiftId: SHIFT, targetId: "gym", day: DAY, tests: ["t"] });
    expect(asks.map((a) => [a.purpose, a.repetition, a.atUtc, a.scope])).toEqual([["recheck", 1, HI, undefined]]);
    expect(w.ledger.bombsOfShift(SHIFT)).toMatchObject([{ status: "dismissed", dismiss_reason: FLAKY_REASON }]);
    expect(said).toEqual([`gym flaky test dismissed: ${FLAKY_REASON}. t`]);
    expect(w.crewQueue.raw.list({ state: "queued" })).toHaveLength(0);
  });

  it("scopes the re-runs to the tests' files when every file is known", async () => {
    const { step, w, asks } = setup(() => fails("t"));
    w.ledger.recordProbe(probeRow("p1", HI, { status: "fail" }), [
      { testId: "t", message: null, file: "test/[id]/t.js" },
    ]);
    await step({ step: "recheck", shiftId: SHIFT, targetId: "gym", day: DAY, tests: ["t"] });
    expect(asks.map((a) => a.scope)).toEqual([["test/[id]/t.js"], ["test/[id]/t.js"], ["test/[id]/t.js"]]);
    expect(w.crewQueue.raw.list({ state: "queued" }).map((i) => i.payload)).toEqual([
      { step: "bisect", shiftId: SHIFT, targetId: "gym", day: DAY, tests: ["t"], hi: HI },
    ]);
  });
});

describe("bisect", () => {
  const job = { step: "bisect", shiftId: SHIFT, targetId: "gym", day: DAY, tests: ["t"], hi: HI } as const;

  it("bisects from the latest passing instant in the ledger, else the placebo", async () => {
    const one = setup(failsFrom("2027-01-01T00:00:00Z"));
    await one.step(job);
    expect(one.asks[1]?.atUtc).toBe(PLACEBO);
    const two = setup(failsFrom("2027-01-01T00:00:00Z"));
    two.w.ledger.recordProbe(probeRow("p1", "2026-12-31T12:00:00Z"), []);
    two.w.ledger.recordProbe(probeRow("p2", "2027-01-01T12:00:00Z", { status: "fail" }), [
      { testId: "t", message: null },
    ]);
    await two.step(job);
    expect(two.asks[1]?.atUtc).toBe("2026-12-31T12:00:00Z");
    expect(two.w.ledger.bombsOfShift(SHIFT)).toMatchObject([
      { break_utc: "2027-01-01T00:00:00Z", status: "suspected", bisect_1: "2027-01-01T00:00:00Z" },
    ]);
    const rebisect = two.w.crewQueue.raw.list({ state: "queued" })[0];
    expect(rebisect?.payload).toMatchObject({ step: "rebisect", lo: "2026-12-31T12:00:00Z", hi: HI });
    expect(rebisect?.notBefore).toBe(START + 600_000);
  });

  it("dismisses when nothing before hi is known to pass", async () => {
    const { step, w, said } = setup(() => fails("t"), { placebo: false });
    await step(job);
    expect(w.ledger.bombsOfShift(SHIFT)[0]?.dismiss_reason).toBe(`no instant before ${HI} where these tests pass`);
    expect(said).toEqual([`gym ${DAY} dismissed: no passing instant to bisect from`]);
  });

  it("dismisses as flaky when hi passes now", async () => {
    const { step, w, said } = setup(() => fails());
    await step(job);
    expect(w.ledger.bombsOfShift(SHIFT)[0]).toMatchObject({ break_utc: HI, dismiss_reason: FLAKY_REASON });
    expect(said).toEqual([`gym flaky test dismissed: ${FLAKY_REASON}. t`]);
  });

  it("retries a lower bound that fails from the placebo once, then dismisses", async () => {
    const { step, w, asks, said } = setup((a) => (a.atUtc === PLACEBO ? fails() : fails("t")));
    w.ledger.recordProbe(probeRow("p1", "2026-12-31T12:00:00Z"), []);
    await step(job);
    // From the placebo the bisect works: the bomb sits right after the sweep's wrong passing day.
    expect(asks.filter((a) => a.atUtc === PLACEBO)).toHaveLength(1);
    expect(w.ledger.bombsOfShift(SHIFT)[0]?.status).toBe("suspected");

    const again = setup(() => fails("t"));
    again.w.ledger.recordProbe(probeRow("p1", "2026-12-31T12:00:00Z"), []);
    await again.step(job);
    expect(again.w.ledger.bombsOfShift(SHIFT)[0]?.dismiss_reason).toBe(
      `fails already at ${PLACEBO}, where the target passed before`,
    );
    expect(again.said[0]).toBe(
      `gym false alarm dismissed: fails already at ${PLACEBO}, where the target passed before. t`,
    );
    expect(said[0]).toMatch(/^gym breaks at /);
  });

  it("fails the job for later when a probe in the middle stays void", async () => {
    const { step } = setup((a) => (a.atUtc === HI ? fails("t") : a.atUtc === PLACEBO ? fails() : VOID));
    const item = await step(job);
    expect(item?.lastError).toMatch(/^bisect probe of gym at .* was void twice$/);
  });

  it("saves nothing twice: tests another bisect pinned meanwhile are left out, the rest go on", async () => {
    const { step, w, ctx } = setup((a) =>
      toSeconds(a.atUtc) >= toSeconds("2027-01-01T00:00:00Z") ? fails("t", "u") : fails(),
    );
    const realProbe = ctx.probe;
    let pinned = false;
    ctx.probe = async (p, ask, lease) => {
      if (!pinned) {
        pinned = true;
        w.ledger.saveBomb({
          shiftId: SHIFT,
          targetId: "gym",
          breakUtc: "2026-12-25T00:00:00Z",
          status: "confirmed",
          tests: ["t"],
          at: "x",
        });
      }
      return realProbe(p, ask, lease);
    };
    const done = await step({ ...job, tests: ["t"] });
    expect(done?.result).toEqual({ covered: true });
    expect(w.ledger.bombsOfShift(SHIFT)).toHaveLength(1);
  });
});

describe("rebisect", () => {
  function withBomb(answer: (ask: ProbeAsk) => Answer) {
    const s = setup(answer);
    const { bomb } = s.w.ledger.saveBomb({
      shiftId: SHIFT,
      targetId: "gym",
      breakUtc: "2027-01-01T00:00:00Z",
      status: "suspected",
      tests: ["t"],
      bisect1: "2027-01-01T00:00:00Z",
      at: "x",
    });
    const job = { step: "rebisect", shiftId: SHIFT, targetId: "gym", bombId: bomb.id, lo: PLACEBO, hi: HI } as const;
    return { ...s, bomb, job };
  }

  it("confirms the same second, with repetition 1, and queues the end search", async () => {
    const { step, w, bomb, job, asks, said } = withBomb(failsFrom("2027-01-01T00:00:00Z"));
    await step(job);
    expect(asks.every((a) => a.repetition === 1 && a.purpose === "bisect")).toBe(true);
    expect(w.ledger.getBomb(bomb.id)).toMatchObject({ status: "confirmed", bisect_2: "2027-01-01T00:00:00Z" });
    expect(said).toEqual([`gym breaks at 2027-01-01 00:00:00 UTC, same second twice. Confirmed ${bomb.id}`]);
    expect(w.crewQueue.raw.list({ state: "queued" }).map((i) => i.payload)).toEqual([
      { step: "end", shiftId: SHIFT, targetId: "gym", bombId: bomb.id },
    ]);
  });

  it("dismisses when hi no longer fails", async () => {
    const { step, w, bomb, job, said } = withBomb(() => fails());
    await step(job);
    expect(w.ledger.getBomb(bomb.id)).toMatchObject({
      status: "dismissed",
      dismiss_reason: `no longer fails at ${HI}, the instant moved`,
    });
    expect(said).toEqual([`gym false alarm dismissed: no longer fails at ${HI}, the instant moved. t`]);
  });

  it("dismisses when lo fails now", async () => {
    const { step, w, bomb, job } = withBomb(() => fails("t"));
    await step(job);
    expect(w.ledger.getBomb(bomb.id)?.dismiss_reason).toBe(
      `fails at ${PLACEBO} on the second bisect, the instant moved`,
    );
  });

  it("dismisses a moved instant and names both, without repeating the date", async () => {
    const { step, w, bomb, job, said } = withBomb(failsFrom("2027-01-01T00:10:00Z"));
    await step(job);
    expect(w.ledger.getBomb(bomb.id)).toMatchObject({
      status: "dismissed",
      bisect_2: "2027-01-01T00:10:00Z",
      dismiss_reason: "instant moves with the start time: 2027-01-01T00:00:00Z, then 2027-01-01T00:10:00Z",
    });
    expect(said).toEqual([
      "gym false alarm dismissed: instant moves with the start time (2027-01-01 00:00:00 UTC, then 00:10:00 UTC). t",
    ]);
  });

  it("skips a bomb that is no longer suspected, and fails a void bisect for later", async () => {
    const a = withBomb(() => fails());
    a.w.ledger.updateBomb(a.bomb.id, { status: "dismissed" }, "x");
    expect((await a.step(a.job))?.result).toEqual({ skipped: true });
    const b = withBomb(() => VOID);
    expect((await b.step(b.job))?.lastError).toMatch(/^second bisect probe of gym at .* was void twice$/);
  });
});

describe("end of an interval", () => {
  function confirmed(answer: (ask: ProbeAsk) => Answer) {
    const s = setup(answer);
    const { bomb } = s.w.ledger.saveBomb({
      shiftId: SHIFT,
      targetId: "gym",
      breakUtc: "2027-01-01T00:00:00Z",
      status: "confirmed",
      tests: ["t"],
      at: "x",
    });
    const job = { step: "end", shiftId: SHIFT, targetId: "gym", bombId: bomb.id } as const;
    return { ...s, bomb, job };
  }
  const window = (a: ProbeAsk) =>
    toSeconds(a.atUtc) >= toSeconds("2027-01-01T00:00:00Z") && toSeconds(a.atUtc) < toSeconds("2027-01-04T00:00:00Z")
      ? fails("t")
      : fails();

  it("finds the end between the last failing and the first passing day, and hands later failing days back", async () => {
    const { step, w, bomb, job, said } = confirmed(window);
    w.ledger.recordProbe(probeRow("p1", "2027-01-03T12:00:00Z", { status: "fail" }), [{ testId: "t", message: null }]);
    w.ledger.recordProbe(probeRow("p2", "2027-01-04T12:00:00Z"), []);
    w.ledger.recordProbe(probeRow("p3", "2028-01-01T12:00:00Z", { status: "fail" }), [{ testId: "t", message: null }]);
    await step(job);
    expect(w.ledger.getBomb(bomb.id)?.end_utc).toBe("2027-01-04T00:00:00Z");
    expect(said[0]).toMatch(
      new RegExp(
        `^gym ${bomb.id} passes again from 2027-01-04 00:00:00 UTC \\(\\d+ probes\\); 1 later failing day back to the rechecker$`,
      ),
    );
    expect(w.crewQueue.raw.list({ state: "queued" }).map((i) => i.payload)).toEqual([
      { step: "recheck", shiftId: SHIFT, targetId: "gym", day: "2028-01-01", tests: ["t"], after: bomb.id },
    ]);
  });

  it("waits for the sweep while no later day passes, then leaves the end empty", async () => {
    const { step, w, job } = confirmed(window);
    w.queue.enqueueSweep({ shiftId: SHIFT, targetId: "gym", day: "2027-02-01" }, "low");
    const waiting = await step(job, "e1");
    expect(waiting).toMatchObject({ state: "queued", notBefore: START + 5 * 60_000 });
    const sweep = w.queue.lease("w", "sweep");
    w.queue.complete(sweep?.leaseId as string);
    expect((await step(job, "e2"))?.result).toEqual({ end: "none" });
  });

  it("leaves the end empty when the end search goes wrong, and skips a bomb that already has one", async () => {
    const a = confirmed(() => fails("t"));
    a.w.ledger.recordProbe(probeRow("p2", "2027-01-04T12:00:00Z"), []);
    expect((await a.step(a.job))?.result).toEqual({ end: "none", why: "first_pass_fails" });
    const b = confirmed(() => VOID);
    b.w.ledger.recordProbe(probeRow("p2", "2027-01-04T12:00:00Z"), []);
    expect((await b.step(b.job))?.lastError).toMatch(/^end probe of gym at .* was void twice$/);
    a.w.ledger.updateBomb(a.bomb.id, { end_utc: "2027-01-04T00:00:00Z" }, "x");
    expect((await a.step(a.job, "again"))?.result).toEqual({ skipped: true });
  });
});

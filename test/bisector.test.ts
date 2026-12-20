import { afterEach, describe, expect, it } from "vitest";
import { toSeconds } from "../src/bisect.js";
import { bisectKey, recheckKey, scopeOf, testsText, uncovered, utcText } from "../src/bisector.js";
import { runShift } from "../src/crew.js";
import { FLAKY_REASON } from "../src/ledger.js";
import type { ProbeRequest } from "../src/probe.js";
import { closeWorlds, failing, logLines, result, START, type World, world } from "./crew-harness.js";
import { CACHE, gymProbe } from "./gym-formula.js";

afterEach(closeWorlds);

const s = (instant: string) => toSeconds(instant);

function bombsOf(w: World, shiftId: string) {
  return w.ledger.bombsOfShift(shiftId).map((b) => ({
    break: b.break_utc,
    end: b.end_utc,
    status: b.status,
    tests: w.ledger.testsOfBomb(b.id),
  }));
}

describe("the gym-pass sample, by formula", () => {
  it("pins every planted instant to the second and dismisses the file-age false alarm", async () => {
    const w = world({ probe: gymProbe, limits: { hours: 10 } });
    const outcome = await w.shift({ hours: 10, days: 400, targets: ["gym"], workers: 2 });
    const id = outcome.shiftId as string;
    expect(outcome.status).toBe("finished");
    const bombs = bombsOf(w, id);
    const confirmed = bombs.filter((b) => b.status === "confirmed").map((b) => [b.break, b.end, b.tests]);
    expect(confirmed).toEqual([
      ["2027-01-01T00:00:00Z", "2027-01-04T00:00:00Z", ["next week's card code sorts after this week's"]],
      ["2027-03-01T00:00:00Z", null, ["an annual pass expires on the same day next year"]],
      ["2027-03-01T18:00:00Z", null, ["a recent visit is counted"]],
      ["2027-03-14T09:30:00Z", null, ["a current pass is valid"]],
      ["2027-03-27T01:00:00Z", "2027-03-28T01:00:00Z", ["tomorrow's class starts at the same London hour"]],
      ["2027-10-30T01:00:00Z", "2027-10-31T01:00:00Z", ["tomorrow's class starts at the same London hour"]],
      ["2028-01-01T00:00:00Z", "2028-01-03T00:00:00Z", ["next week's card code sorts after this week's"]],
    ]);
    const dismissed = bombs.filter((b) => b.status === "dismissed");
    expect(dismissed).toHaveLength(1);
    expect(dismissed[0]?.tests).toEqual([CACHE]);
    const cache = w.ledger.bombsOfShift(id).find((b) => b.status === "dismissed");
    expect(cache?.dismiss_reason).toMatch(/^instant moves with the start time: 2027-01-19T2\d:\d\d:\d\dZ, then /);
    // The second bisect ran at least 10 minutes later, so the instant moved by at least that much.
    expect(Date.parse(cache?.bisect_2 as string) - Date.parse(cache?.bisect_1 as string)).toBeGreaterThanOrEqual(
      600_000,
    );

    const lines = logLines(w.nightLog(id));
    expect(
      lines.some((l) => /^traveller {4}gym false alarm dismissed: instant moves with the start time \(/.test(l)),
    ).toBe(true);
    expect(lines).toContain(
      `traveller    gym breaks at 2027-03-14 09:30:00 UTC, same second twice. Confirmed ${w.ledger.bombsOfShift(id).find((b) => b.break_utc === "2027-03-14T09:30:00Z")?.id}`,
    );
    expect(lines.at(-1)).toMatch(/; 7 bombs confirmed, 1 dismissed$/);
    expect(w.ledger.shiftStats(id)).toMatchObject({ decided: 400, repeated: 0, interrupted: 0 });
  }, 120_000);

  it("splits three tests that break on one day into three bombs", async () => {
    const w = world({ probe: gymProbe });
    // Only 2027-03-14 is swept: pass, visits and renew all fail there (the cache test is excluded).
    w.config.targets[0] = { ...(w.config.targets[0] as World["config"]["targets"][number]) };
    const only = world({
      excluded: [CACHE],
      probe: gymProbe,
    });
    only.queue.enqueueSweep({ shiftId: "s-only", targetId: "gym", day: "2027-03-14" }, "high");
    only.ledger.insertShift({
      id: "s-only",
      started_at: new Date(START).toISOString(),
      ended_at: null,
      planned_hours: 1,
      status: "running",
      restarts: 0,
      config_json: JSON.stringify({ firstDay: "2027-03-14", days: 1, targets: ["gym"], workers: 1 }),
    });
    const outcome = await only.shift({ shiftId: "s-only" });
    expect(outcome.status).toBe("finished");
    expect(bombsOf(only, "s-only").map((b) => [b.break, b.status, b.tests.length])).toEqual([
      ["2027-03-01T00:00:00Z", "confirmed", 1],
      ["2027-03-01T18:00:00Z", "confirmed", 1],
      ["2027-03-14T09:30:00Z", "confirmed", 1],
    ]);
    const lines = logLines(only.nightLog("s-only"));
    expect(lines).toContain("traveller    gym 2027-03-14 fails (3 tests), hands it to the rechecker");
    expect(lines.filter((l) => l.includes("more failing test"))).toHaveLength(2);
    expect(w.probes).toHaveLength(0);
  });

  it("finds the same bombs in three full runs", async () => {
    const answers: string[][] = [];
    for (let run = 0; run < 3; run++) {
      const w = world({ probe: gymProbe, excluded: [CACHE] });
      const outcome = await w.shift({ days: 120, targets: ["gym"], workers: 1 + run });
      answers.push(
        w.ledger
          .bombsOfShift(outcome.shiftId as string)
          .map((b) => `${b.break_utc} ${b.end_utc} ${b.status} ${w.ledger.testsOfBomb(b.id).join(",")}`),
      );
    }
    expect(answers[0]).toHaveLength(5); // card, renew, visits, pass, classes in 120 days
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  }, 60_000);
});

describe("coverage", () => {
  it("a day whose failing tests are all covered creates no crew job", async () => {
    const w = world({ probe: (req) => (req.atUtc >= "2027-01-01" ? failing(req, ["bomb"]) : result(req)) });
    w.ledger.saveBomb({
      shiftId: "old",
      targetId: "gym",
      breakUtc: "2026-12-31T00:00:00Z",
      status: "confirmed",
      tests: ["bomb"],
      at: new Date(START).toISOString(),
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    expect(w.ledger.shiftStats(outcome.shiftId as string).failing).toBe(2);
    expect(w.crewQueue.raw.list()).toHaveLength(0);
    expect(w.probes.every((p) => p.purpose === "sweep")).toBe(true);
    expect(logLines(w.nightLog(outcome.shiftId as string)).some((l) => l.includes("hands it"))).toBe(false);
  });

  it("helpers: uncovered tests, scope from known files, keys and text", () => {
    const w = world();
    w.ledger.saveBomb({
      shiftId: "s1",
      targetId: "gym",
      breakUtc: "2027-01-01T00:00:00Z",
      status: "suspected",
      tests: ["a"],
      at: "x",
    });
    expect(uncovered(w.ledger, { shiftId: "s1", targetId: "gym", atUtc: "2027-01-02T12:00:00Z" }, ["a", "b"])).toEqual([
      "b",
    ]);
    w.ledger.recordProbe(
      {
        id: "p1",
        probe_key: "k1",
        shift_id: "s1",
        target_id: "gym",
        tree_sha: "tree",
        at_utc: "2027-01-02T12:00:00Z",
        purpose: "sweep",
        scope: "",
        repetition: 0,
        status: "fail",
        tests: 2,
        failed: 2,
        duration_ms: 1,
        clock_seen: null,
        container_id: null,
        started_at: "x",
        finished_at: "x",
      },
      [
        { testId: "a", message: null, file: "test/z.js" },
        { testId: "b", message: null, file: "test/a.js" },
        { testId: "c", message: null, file: null },
      ],
    );
    expect(scopeOf(w.ledger, "gym", ["a", "b"])).toEqual(["test/a.js", "test/z.js"]);
    expect(scopeOf(w.ledger, "gym", ["a", "c"])).toBeUndefined();
    expect(recheckKey("s1", "gym", "2027-01-02")).toBe("s1|recheck|gym|2027-01-02");
    expect(recheckKey("s1", "gym", "2027-01-02", "b1")).toBe("s1|recheck|gym|2027-01-02|after-b1");
    expect(bisectKey({ shiftId: "s", targetId: "g", day: "d", tests: ["b", "a"] })).toBe(
      bisectKey({ shiftId: "s", targetId: "g", day: "d", tests: ["a", "b"] }),
    );
    expect(utcText("2027-03-14T09:30:00Z")).toBe("2027-03-14 09:30:00 UTC");
    expect(testsText(["a", "b"])).toBe("a; b");
    expect(testsText(["a", "b", "c", "d"])).toBe("4 tests");
  });
});

describe("a test that breaks twice", () => {
  it("pins the second break after the first one's end hands the later days back", async () => {
    // Fails on 1-2 January and again from 8 January; the first bomb covers 8 January until its end is known.
    const w = world({
      probe: (req) =>
        (req.atUtc >= "2027-01-01T00:00:00Z" && req.atUtc < "2027-01-03T00:00:00Z") ||
        req.atUtc >= "2027-01-08T06:00:00Z"
          ? failing(req, ["twice"])
          : result(req),
    });
    const outcome = await w.shift({ days: 21, targets: ["gym"], workers: 2 });
    const confirmed = w.ledger
      .bombsOfShift(outcome.shiftId as string)
      .filter((b) => b.status === "confirmed")
      .map((b) => [b.break_utc, b.end_utc]);
    expect(confirmed).toEqual([
      ["2027-01-01T00:00:00Z", "2027-01-03T00:00:00Z"],
      ["2027-01-08T06:00:00Z", null],
    ]);
    expect(bisectKey({ shiftId: "s", targetId: "g", day: "d", tests: ["a"], after: "b1" })).not.toBe(
      bisectKey({ shiftId: "s", targetId: "g", day: "d", tests: ["a"] }),
    );
  });
});

describe("recheck", () => {
  it("dismisses a test that passes on any re-run as flaky and bisects the steady ones", async () => {
    let flakyRuns = 0;
    const w = world({
      probe: (req) => {
        if (req.atUtc < "2027-01-01T00:00:00Z") return result(req);
        if (req.purpose === "recheck" && ++flakyRuns === 2) return failing(req, ["steady"]);
        return failing(req, ["steady", "flaky"]);
      },
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const bombs = w.ledger.bombsOfShift(id);
    const flaky = bombs.find((b) => b.dismiss_reason === FLAKY_REASON);
    expect(flaky).toMatchObject({ status: "dismissed", break_utc: "2027-01-01T12:00:00Z" });
    expect(w.ledger.testsOfBomb(flaky?.id as string)).toEqual(["flaky"]);
    expect(bombs.find((b) => b.status === "confirmed")).toMatchObject({ break_utc: "2027-01-01T00:00:00Z" });
    // The flaky test is covered for the rest of the shift: no other day hands it on.
    expect(w.probes.filter((p) => p.purpose === "recheck")).toHaveLength(3);
    expect(logLines(w.nightLog(id))).toContain("traveller    gym flaky test dismissed: passes on re-run. flaky");
  });

  it("fails the job when a re-run is void twice, and runs it again later", async () => {
    let voids = 2;
    const w = world({
      probe: (req) => {
        if (req.purpose === "recheck" && voids > 0) {
          voids--;
          return result(req, { status: "void", voidReason: "clock proof failed" });
        }
        return req.atUtc >= "2027-01-01T00:00:00Z" ? failing(req, ["bomb"]) : result(req);
      },
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    expect(w.ledger.bombsOfShift(outcome.shiftId as string)).toMatchObject([
      { break_utc: "2027-01-01T00:00:00Z", status: "confirmed" },
    ]);
    // Void, void (one slot each), then three good runs under the same keys of the second attempt.
    const rechecks = w.probes.filter((p) => p.purpose === "recheck").map((p) => p.repetition);
    expect(rechecks).toEqual([1, 101, 1, 2, 3]);
  });
});

describe("bisect and rebisect", () => {
  it("dismisses a bomb whose instant moves between the two bisects", async () => {
    const w = world({
      probe: (req, ww) => (s(req.atUtc) * 1000 - ww.clock.t > 10 * 86_400_000 ? failing(req, ["age"]) : result(req)),
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const [bomb] = w.ledger.bombsOfShift(outcome.shiftId as string);
    expect(bomb).toMatchObject({ status: "dismissed" });
    expect(bomb?.dismiss_reason).toMatch(/^instant moves with the start time: /);
    expect(
      logLines(w.nightLog(outcome.shiftId as string)).some((l) =>
        l.includes("false alarm dismissed: instant moves with the start time (2026-12-30 20:"),
      ),
    ).toBe(true);
  });

  it("dismisses when the lower bound fails on the second bisect", async () => {
    const w = world({
      probe: (req, ww) =>
        req.atUtc >= "2027-01-01T00:00:00Z" || (ww.clock.t > START + 5 * 60_000 && req.purpose === "bisect")
          ? failing(req, ["early"])
          : result(req),
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const bombs = w.ledger.bombsOfShift(outcome.shiftId as string);
    expect(bombs.find((b) => b.break_utc === "2027-01-01T00:00:00Z")?.dismiss_reason).toMatch(
      /^fails at .* on the second bisect, the instant moved$/,
    );
  });

  it("dismisses a failing first day when nothing before it passed", async () => {
    const w = world({ probe: (req) => failing(req, ["always"]) });
    w.ledger.db.exec("DELETE FROM probes WHERE purpose = 'placebo'");
    w.deps.prepare = async (t, _b, ledger) => {
      ledger.upsertTarget({
        id: t.id,
        origin: t.origin,
        commit_sha: null,
        licence: t.licence,
        image_id: null,
        suite_ms: 1,
        time_zone: "UTC",
        runner: "docker",
        mirror_repo: null,
        sonar_key: null,
        excluded_tests_json: "[]",
      });
      return { id: t.id, ok: true, treeSha: "tree", image: "img" };
    };
    const outcome = await w.shift({ days: 1, targets: ["gym"], workers: 1 });
    const [bomb] = w.ledger.bombsOfShift(outcome.shiftId as string);
    expect(bomb).toMatchObject({
      status: "dismissed",
      dismiss_reason: "no instant before 2026-12-20T12:00:00Z where these tests pass",
    });
  });

  it("with rebisectMinutes 0 still runs a separate second bisect and confirms the same instant", async () => {
    const w = world({
      limits: { rebisectMinutes: 0 },
      probe: (req) => (req.atUtc >= "2027-01-01T00:00:00Z" ? failing(req, ["bomb"]) : result(req)),
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const [bomb] = w.ledger.bombsOfShift(outcome.shiftId as string);
    expect(bomb).toMatchObject({
      status: "confirmed",
      bisect_1: "2027-01-01T00:00:00Z",
      bisect_2: "2027-01-01T00:00:00Z",
    });
    // Two bisects, each with its own probes: the first under repetition 0, the second under repetition 1.
    const at = (repetition: number) =>
      w.probes.filter((p) => p.purpose === "bisect" && p.repetition === repetition).map((p) => p.atUtc);
    expect(at(0).length).toBeGreaterThan(0);
    expect(at(1)).toContain("2027-01-01T00:00:00Z");
    expect(
      logLines(w.nightLog(outcome.shiftId as string)).some((l) =>
        /^traveller {4}gym breaks at 2027-01-01 00:00:00 UTC \(.+\)\. Second bisect after 0 min$/.test(l),
      ),
    ).toBe(true);
  });

  it("with rebisectMinutes 0 still dismisses when the second bisect finds another instant", async () => {
    const w = world({
      limits: { rebisectMinutes: 0 },
      probe: (req) => {
        const from = req.purpose === "bisect" && req.repetition === 1 ? "2027-01-01T00:00:05Z" : "2027-01-01T00:00:00Z";
        return req.atUtc >= from ? failing(req, ["moves"]) : result(req);
      },
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const [bomb] = w.ledger.bombsOfShift(outcome.shiftId as string);
    expect(bomb).toMatchObject({
      status: "dismissed",
      bisect_1: "2027-01-01T00:00:00Z",
      bisect_2: "2027-01-01T00:00:05Z",
      dismiss_reason: "instant moves with the start time: 2027-01-01T00:00:00Z, then 2027-01-01T00:00:05Z",
    });
  });

  it("fails a bisect whose probe is void twice and finishes it on the retry", async () => {
    let voids = 2;
    const w = world({
      probe: (req) => {
        if (req.purpose === "bisect" && req.atUtc.startsWith("2027-01-01T0") && voids > 0) {
          voids--;
          return result(req, { status: "timeout" });
        }
        return req.atUtc >= "2027-01-01T00:00:00Z" ? failing(req, ["bomb"]) : result(req);
      },
    });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    expect(w.ledger.bombsOfShift(outcome.shiftId as string)).toMatchObject([{ status: "confirmed" }]);
    expect(w.out.some((l) => l.includes("void twice"))).toBe(false);
  });
});

describe("a crash in the middle of a bisect", () => {
  it("replays the finished probes from the ledger and runs only the missing ones", async () => {
    const formula = (req: ProbeRequest) => (req.atUtc >= "2027-01-01T00:00:00Z" ? failing(req, ["bomb"]) : result(req));
    const clean = world({ probe: formula });
    await clean.shift({ days: 14, targets: ["gym"], workers: 1 });
    const total = clean.probes.length;

    const w = world({ probe: formula });
    const never = () => new Promise<never>(() => {});
    let dead = false;
    let bisects = 0;
    const KILL_AT = 7;
    const deps = {
      ...w.deps,
      sleep: async (ms: number) => {
        if (dead) await never();
        w.clock.t += ms;
        await new Promise((done) => setImmediate(done));
        if (dead) await never();
      },
      probe: async (req: ProbeRequest) => {
        if (dead) await never();
        if (req.purpose === "bisect" && ++bisects === KILL_AT) {
          dead = true; // the crew dies here: this probe never reaches the ledger
          w.probes.push(req);
          return never();
        }
        return w.deps.probe(req);
      },
    };
    void runShift(
      { config: w.config, baseDir: w.base, ledger: w.ledger },
      { hours: 1, untilDone: true, days: 14, targets: ["gym"], workers: 1 },
      deps,
    );
    while (!dead) await new Promise((done) => setImmediate(done));
    const before = w.probes.length;
    w.clock.t += 46_000; // its lease expires on the fake clock

    const again = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    expect(again.status).toBe("finished");
    const after = w.probes.length - before;
    expect(before).toBeGreaterThan(10);
    // Every probe of the clean run, once, plus the one that was killed and ran again under the same key.
    expect(before + after).toBe(total + 1);
    expect(after).toBe(total - before + 1);
    expect(w.ledger.shiftStats(again.shiftId as string)).toMatchObject({ repeated: 0, interrupted: 1 });
    expect(w.ledger.bombsOfShift(again.shiftId as string)).toMatchObject([
      { break_utc: "2027-01-01T00:00:00Z", status: "confirmed" },
    ]);
  });
});

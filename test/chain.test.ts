import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { FixingDeps } from "../src/crew.js";
import { DENIED_TOOLS, type Supervised } from "../src/fixer.js";
import { realSpawn } from "../src/probe.js";
import type { RunFn } from "../src/targets.js";
import { closeWorlds, failing, logLines, result, type World, world } from "./crew-harness.js";
import { makeMirror } from "./git-mirror.js";

afterEach(closeWorlds);

const GOOD = {
  bomb_class: "fixed_date",
  root_cause: "The test pass ends on a fixed day.",
  file: "test/pass.test.js",
  line: 7,
  in_test: true,
  strategy: "derive_from_clock",
  confidence: 0.9,
  needs_human: false,
};

/** Git runs for real (the mirror is a local repo); everything else (docker) is a stand-in. */
const run: RunFn = async (command, args, options) =>
  command === "git" ? realSpawn(command, args, options).done : { code: 0, stdout: "", stderr: "" };

function fakeTirion(mode: "edit" | "nochange", tasks: string[]): Supervised {
  return {
    run: async ({ task, args, worktree }) => {
      tasks.push(task);
      if (mode === "edit") {
        const file = join(worktree, "test", "pass.test.js");
        writeFileSync(file, readFileSync(file, "utf8").replace("2027-03-14", "new Date()"));
      }
      const resultFile = args[args.indexOf("--result-file") + 1] as string;
      writeFileSync(
        resultFile,
        JSON.stringify({
          session_id: "sess_fake",
          final_text: "done",
          effective_restrictions: { deny_patterns: [...DENIED_TOOLS], unmatched_deny: [] },
        }),
      );
      return { status: "succeeded", exitCode: 0, stdout: "", stderr: "", sessionId: "omega-1" };
    },
    dispose: () => {},
  };
}

function fixing(mode: "edit" | "nochange", tasks: string[], over: Partial<FixingDeps> = {}): FixingDeps {
  let n = 0;
  return {
    detective: {
      env: {},
      provider: functionModel({
        id: "anthropic:claude-sonnet-5-5",
        respond: () => ({ content: JSON.stringify(GOOD), usage: { inputTokens: 1000, outputTokens: 100 } }),
      }),
      now: () => Date.parse("2026-12-21T00:00:00Z"),
      randomId: () => `m${++n}`,
    },
    openTirion: async () => fakeTirion(mode, tasks),
    env: {},
    ...over,
  };
}

function crewWorld(f: (w: { base: string }) => FixingDeps, limits: Record<string, number> = {}): World {
  let mirror = "";
  const w = world({
    mirrorRepo: "owner/pd-gym",
    run,
    limits: { rebisectMinutes: 0, ...limits },
    // Real git work takes real time: the fake clock moves slowly, so leases (45 s) do not expire under it.
    timings: { renewMs: 20 },
    probe: (req) => (req.atUtc.startsWith("2027-01-01") ? failing(req, ["a current pass is valid"]) : result(req)),
    fixing: {
      ...f({ base: "" }),
      url: () => mirror,
    },
  });
  mirror = makeMirror(w.base);
  w.deps.sleep = async (ms) => {
    w.clock.t += Math.min(ms, 100);
    await new Promise((done) => setTimeout(done, 2));
  };
  if (w.deps.fixing) w.deps.fixing.url = () => mirror;
  return w;
}

describe("the crew chain", () => {
  it("hands a confirmed bomb to the Detective, then to the fixer, and keeps the diff", async () => {
    const tasks: string[] = [];
    const w = crewWorld(() => fixing("edit", tasks));
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    expect(outcome.status).toBe("finished");
    const id = outcome.shiftId as string;
    const bomb = w.ledger.bombsOfShift(id)[0];
    expect(bomb).toMatchObject({
      status: "fixing",
      class: "fixed_date",
      in_test: 1,
      strategy: "derive_from_clock",
      file: "test/pass.test.js",
      line: 7,
      confidence: 0.9,
      needs_human: 0,
    });
    const b = bomb?.id as string;
    expect(w.ledger.attemptsOf(b)).toMatchObject([
      { number: 1, outcome: "diff", files_changed: 1, lines_changed: 2, touches_product: 0, session_id: "sess_fake" },
    ]);
    expect(w.ledger.modelCallsOf(b)).toMatchObject([{ role: "detective", outcome: "ok" }]);
    const lines = logLines(w.nightLog(id));
    expect(lines).toEqual(
      expect.arrayContaining([
        `detective    hands ${b} to fixer: fixed date, inside a test`,
        `fixer        ${b} try 1: 2 lines changed in 1 file`,
      ]),
    );
    expect(tasks[0]).toContain("Never delete, skip or weaken a test");
    expect(tasks[0]).toContain("a current pass is valid");
    const gates = w.crewQueue.raw.list({}).filter((i) => (i.payload as { step?: string }).step === "gate");
    expect(gates).toHaveLength(1);
    const kinds = w.trace.filter((e) => e.kind === "run.started").map((e) => e.data.agentId);
    expect(kinds).toEqual(expect.arrayContaining(["crew-sweep-probe", "crew-bisect", "crew-diagnose", "crew-fix"]));
    for (const e of w.trace) expect(JSON.stringify(e.data)).not.toContain("Never delete");
  }, 60_000);

  it("feeds back a failed try and parks the bomb after limits.triesPerBomb", async () => {
    const tasks: string[] = [];
    const w = crewWorld(() => fixing("nochange", tasks), { triesPerBomb: 2 });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(w.ledger.getBomb(b)).toMatchObject({ status: "parked", dismiss_reason: "no fix after 2 tries" });
    expect(w.ledger.attemptsOf(b).map((a) => [a.number, a.reason])).toEqual([
      [1, "no change"],
      [2, "no change"],
    ]);
    expect(tasks[1]).toContain("Try 1 failed: no change.");
    const lines = logLines(w.nightLog(id));
    expect(lines).toEqual(
      expect.arrayContaining([
        `fixer        ${b} try 1 failed: no change`,
        `fixer        ${b} try 2 failed: no change`,
        `fixer        parked ${b} after 2 tries`,
      ]),
    );
  }, 60_000);

  it("parks a bomb without a model call when the budget is used up", async () => {
    const tasks: string[] = [];
    const w = crewWorld(() => fixing("edit", tasks), { modelBudgetUsd: 0 });
    const outcome = await w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(w.ledger.getBomb(b)).toMatchObject({ status: "parked", dismiss_reason: "model budget used up" });
    expect(w.ledger.modelCallsOf(b)).toEqual([]);
    expect(tasks).toEqual([]);
    expect(logLines(w.nightLog(id))).toContain(`detective    parked ${b}: model budget used up`);
  }, 60_000);
});

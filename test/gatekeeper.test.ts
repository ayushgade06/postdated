import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FixingDeps } from "../src/crew.js";
import { DENIED_TOOLS, type Supervised } from "../src/fixer.js";
import { shortReason } from "../src/gatekeeper.js";
import { realSpawn } from "../src/probe.js";
import type { SonarClient } from "../src/sonar.js";
import type { RunFn } from "../src/targets.js";
import { closeWorlds, failing, logLines, result, type World, world } from "./crew-harness.js";
import { fakeGh } from "./fake-gh.js";
import { makeMirror } from "./git-mirror.js";

afterEach(closeWorlds);

beforeAll(() => {
  // Commits by the forge and the report sync take their author from git's config or these.
  for (const who of ["AUTHOR", "COMMITTER"]) {
    process.env[`GIT_${who}_NAME`] ??= "pd";
    process.env[`GIT_${who}_EMAIL`] ??= "pd@example.com";
  }
});

const REPO = "owner/pd-gym";
const FINDING = {
  bomb_class: "fixed_date",
  root_cause: "The test pass ends on a fixed day.",
  file: "test/pass.test.js",
  line: 7,
  in_test: true,
  strategy: "derive_from_clock",
  confidence: 0.9,
  needs_human: false,
};

type Mode = "test" | "product" | "delete";

function tirion(mode: Mode, tasks: string[]): Supervised {
  return {
    run: async ({ task, args, worktree }) => {
      tasks.push(task);
      const file = join(worktree, mode === "product" ? "src/pass.js" : "test/pass.test.js");
      const text = readFileSync(file, "utf8");
      if (mode === "test")
        writeFileSync(file, text.replace('"2027-03-14T09:30:00Z"', "new Date(Date.now() + 86_400_000)"));
      if (mode === "product") writeFileSync(file, text.replace("now <", "now.getTime() <"));
      if (mode === "delete") writeFileSync(file, text.slice(0, text.indexOf("test(")));
      writeFileSync(
        args[args.indexOf("--result-file") + 1] as string,
        JSON.stringify({ effective_restrictions: { deny_patterns: [...DENIED_TOOLS], unmatched_deny: [] } }),
      );
      return { status: "succeeded", exitCode: 0, stdout: "", stderr: "", sessionId: "omega-1" };
    },
    dispose: () => {},
  };
}

const sonar: SonarClient = {
  get: async (path) => {
    if (path === "/api/project_pull_requests/list") return { pullRequests: [{ key: "1", commit: { sha: "abc123" } }] };
    if (path === "/api/qualitygates/project_status") return { projectStatus: { status: "OK", conditions: [] } };
    return { issues: [] };
  },
};

function gateWorld(mode: Mode, o: { tries?: number; dockerBuild?: number } = {}) {
  const tasks: string[] = [];
  const gh = fakeGh(REPO);
  let mirror = "";
  // Real git processes take real time, and more of it under load. The fake clock must not run on while one is
  // in flight: other workers' idle sleeps would carry the night past its hours before the merge.
  let busy = 0;
  const run: RunFn = async (command, args, options) => {
    if (command === "git") {
      busy++;
      try {
        return await realSpawn(command, args, options).done;
      } finally {
        busy--;
      }
    }
    if (command === "gh") return gh.run(args, options?.input);
    return { code: args[0] === "build" ? (o.dockerBuild ?? 0) : 0, stdout: "", stderr: "build failed" };
  };
  let n = 0;
  const fixing: FixingDeps = {
    detective: {
      env: {},
      provider: functionModel({
        id: "anthropic:claude-sonnet-5-5",
        respond: () => ({ content: JSON.stringify(FINDING), usage: { inputTokens: 1000, outputTokens: 100 } }),
      }),
      now: () => Date.parse("2026-12-21T00:00:00Z"),
      randomId: () => `m${++n}`,
    },
    openTirion: async () => tirion(mode, tasks),
    env: {},
    url: () => mirror,
    gating: { sonar },
  };
  const w: World = world({
    mirrorRepo: REPO,
    run,
    limits: { rebisectMinutes: 0, triesPerBomb: o.tries ?? 3 },
    timings: { renewMs: 20 },
    // The unfixed tree fails on 1 January 2027; a fixed (gate) tree passes everywhere.
    probe: (req) =>
      req.treeSha === "tree" && req.atUtc.startsWith("2027-01-01")
        ? failing(req, ["a current pass is valid"])
        : result(req),
    fixing,
  });
  const gym = w.config.targets.find((t) => t.id === "gym");
  if (gym) gym.sonarKey = "owner_pd-gym";
  mirror = makeMirror(w.base);
  execFileSync("git", ["-C", mirror, "config", "receive.denyCurrentBranch", "updateInstead"]);
  w.deps.sleep = async (ms) => {
    if (busy === 0) w.clock.t += Math.min(ms, 60_000);
    await new Promise((done) => setTimeout(done, 2));
  };
  const bombsOnMain = () =>
    JSON.parse(execFileSync("git", ["-C", mirror, "show", "main:.postdated/bombs.json"], { encoding: "utf8" })) as {
      issues: { primaryLocation: { message: string; filePath: string } }[];
    };
  return {
    w,
    gh,
    tasks,
    bombsOnMain,
    mirrorLog: () => execFileSync("git", ["-C", mirror, "log", "--format=%s", "main"], { encoding: "utf8" }),
  };
}

describe("the gatekeeper in the crew chain", () => {
  it("takes a test-only fix through the time gate, the mirror, SonarQube and the merge", async () => {
    const g = gateWorld("test");
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const bomb = g.w.ledger.bombsOfShift(id)[0];
    const b = bomb?.id as string;
    expect(bomb?.status).toBe("merged");
    const attempt = g.w.ledger.attemptsOf(b)[0];
    expect(g.w.ledger.gatesOf(attempt?.id as string).map((r) => [r.check_id, r.result])).toEqual([
      ["G1", "pass"],
      ["G2", "pass"],
      ["G3", "pass"],
      ["G4", "pass"],
      ["G5", "pass"],
      ["G6", "not_run"],
      ["G7", "pass"],
    ]);
    const url = `https://github.com/${REPO}/pull/1`;
    expect(g.w.ledger.pullOfBomb(b)).toMatchObject({
      repo: REPO,
      number: 1,
      url,
      state: "MERGED",
      merged_at: "2026-12-21T11:00:00Z",
    });
    expect(g.gh.pulls[0]).toMatchObject({ head: `postdated/${b}`, state: "MERGED" });
    expect(g.gh.pulls[0]?.body).toContain("| G5 | diff rules | pass |");
    expect(g.gh.pulls[0]?.body).toContain("| G7 | SonarQube quality gate | pass |");
    expect(g.gh.pulls[0]?.body).toContain("Found and fixed by Postdated. Fix written by Tirion.");
    expect(g.gh.calls.every((c) => c[2] === "-R" && c[3] === REPO)).toBe(true);
    expect(logLines(g.w.nightLog(id))).toEqual(
      expect.arrayContaining([`gatekeeper   passed ${b}: time gate and SonarQube gate. Merged ${url}`]),
    );
    // Reported after the diagnosis, closed after the merge.
    expect(
      g
        .mirrorLog()
        .split("\n")
        .filter((l) => l === "Update Postdated time-bomb report"),
    ).toHaveLength(2);
    expect(g.bombsOnMain().issues).toEqual([]);
    expect(g.w.probes.some((p) => p.purpose === "gate")).toBe(true);
  }, 120_000);

  it("leaves a product-code change open for a person: needs_human, a comment, no merge", async () => {
    const g = gateWorld("product");
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(g.w.ledger.getBomb(b)?.status).toBe("needs_human");
    expect(g.gh.calls.some((c) => c[1] === "merge")).toBe(false);
    expect(g.gh.pulls[0]?.state).toBe("OPEN");
    expect(g.gh.pulls[0]?.comments[0]).toContain("a person must review this product-code change");
    expect(g.w.ledger.attemptsOf(b)[0]?.touches_product).toBe(1);
    expect(logLines(g.w.nightLog(id))).toEqual(
      expect.arrayContaining([
        `gatekeeper   ${b} changes product code: left for a person https://github.com/${REPO}/pull/1`,
      ]),
    );
    expect(g.bombsOnMain().issues.map((i) => i.primaryLocation.filePath)).toEqual(["test/pass.test.js"]);
  }, 120_000);

  it("sends a rejected try back to the fixer with the reasons, then parks the bomb", async () => {
    const g = gateWorld("delete", { tries: 2 });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(g.w.ledger.getBomb(b)).toMatchObject({ status: "parked", dismiss_reason: "no fix after 2 tries" });
    expect(g.tasks[1]).toContain("G5: test removed in test/pass.test.js");
    expect(g.gh.calls).toEqual([]);
    expect(logLines(g.w.nightLog(id))).toEqual(
      expect.arrayContaining([
        `gatekeeper   rejected ${b}: test removed in test/pass.test.js. Back to fixer`,
        `gatekeeper   parked ${b} after 2 tries`,
      ]),
    );
  }, 120_000);

  it("stops merging for the night after two gates in a row could not run", async () => {
    const g = gateWorld("test", { dockerBuild: 1 });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(g.w.ledger.getBomb(b)?.status).toBe("fixing");
    expect(g.gh.calls).toEqual([]);
    expect(
      logLines(g.w.nightLog(id)).some((l) => l.startsWith("gatekeeper   STOP: two gates in a row could not run")),
    ).toBe(true);
  }, 120_000);

  it("says in a few words why a try was turned down", () => {
    expect(shortReason(["G4: fails again 100 years ahead, at x: t"])).toBe("fails again 100 years ahead");
    expect(shortReason(["G5: date 2127-01-01 added in a.js, later than the break x: pushing"])).toBe(
      "date 2127-01-01 added in a.js",
    );
    expect(shortReason(["odd"])).toBe("odd");
  });
});

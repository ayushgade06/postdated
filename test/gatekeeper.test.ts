import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ChainServices } from "../src/chain.js";
import type { FixingDeps } from "../src/crew.js";
import { DENIED_TOOLS, type Supervised } from "../src/fixer.js";
import {
  GATE_RETRY_MS,
  gateRetryMs,
  mergingStopped,
  noteGateMachinery,
  ownGateFailures,
  shortReason,
} from "../src/gatekeeper.js";
import { indexLocks, STALE_LOCK_MS } from "../src/gitlock.js";
import { type BombRow, bombId, openLedger } from "../src/ledger.js";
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

/** Leaves the worktree's index locked, as a Tirion run did on 21 December 2026. */
function leaveLock(worktree: string, ageMs: number): string {
  const lock = indexLocks(worktree)[0] as string;
  writeFileSync(lock, "");
  const at = new Date(Date.now() - ageMs);
  utimesSync(lock, at, at);
  return lock;
}

function tirion(mode: Mode, tasks: string[], after: (worktree: string) => void = () => {}): Supervised {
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
      after(worktree);
      return { status: "succeeded", exitCode: 0, stdout: "", stderr: "", sessionId: "omega-1" };
    },
    dispose: () => {},
  };
}

/** A SonarQube that has analysed every pull request at the commit its branch holds now, all green. */
function greenSonar(gh: ReturnType<typeof fakeGh>, gates: string[]): SonarClient {
  return {
    get: async (path, params) => {
      if (path === "/api/project_pull_requests/list") {
        return {
          pullRequests: gh.pulls.map((p) => ({ key: String(p.number), commit: { sha: gh.headOf(p) } })),
        };
      }
      if (path === "/api/qualitygates/project_status") {
        gates.push(params.pullRequest as string);
        return { projectStatus: { status: "OK", conditions: [] } };
      }
      return { issues: [] };
    },
  };
}

function gateWorld(
  mode: Mode,
  o: {
    tries?: number;
    dockerBuild?: number;
    dockerStderr?: string;
    afterTirion?: (worktree: string) => void;
    finding?: Partial<typeof FINDING>;
  } = {},
) {
  const tasks: string[] = [];
  let mirror = "";
  const inMirror = (...args: string[]) =>
    execFileSync("git", ["-C", mirror, "-c", "user.name=pd", "-c", "user.email=pd@example.com", ...args], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  // GitHub as the mirror says: a branch's head is its commit there, a merge is a merge commit on its `main`.
  const gh = fakeGh(REPO, {
    headSha: (head) => {
      try {
        return inMirror("rev-parse", "--verify", `refs/heads/${head}`);
      } catch {
        return "none";
      }
    },
    onMerge: (p) => {
      inMirror("merge", "--no-ff", "--quiet", "-m", `Merge pull request #${p.number}`, p.head);
      return inMirror("rev-parse", "HEAD");
    },
  });
  const gates: string[] = [];
  const sonar = greenSonar(gh, gates);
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
    return {
      code: args[0] === "build" ? (o.dockerBuild ?? 0) : 0,
      stdout: "",
      stderr: o.dockerStderr ?? "ERROR: failed to solve: lstat /src/app/api/x: no such file or directory",
    };
  };
  let n = 0;
  const fixing: FixingDeps = {
    detective: {
      env: {},
      provider: functionModel({
        id: "anthropic:claude-sonnet-5-5",
        respond: () => ({
          content: JSON.stringify({ ...FINDING, ...o.finding }),
          usage: { inputTokens: 1000, outputTokens: 100 },
        }),
      }),
      now: () => Date.parse("2026-12-21T00:00:00Z"),
      randomId: () => `m${++n}`,
    },
    openTirion: async () => tirion(mode, tasks, o.afterTirion),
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
    gates,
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

  it("ignores a pull request merged before the mirror's main was reset: opens a new one and merges that", async () => {
    const g = gateWorld("test");
    const b = bombId("gym", "2027-01-01T00:00:00Z");
    // An earlier dev check merged pull request 1 of the same branch; main was then reset to its snapshot.
    g.gh.pulls.push({
      number: 1,
      head: `postdated/${b}`,
      state: "MERGED",
      title: "old",
      body: "old",
      mergedAt: "2026-12-21T04:55:18Z",
      comments: [],
      headRefOid: "723bd6e8723bd6e8723bd6e8723bd6e8723bd6e8",
      mergeCommit: "c9419cbc9419cbc9419cbc9419cbc9419cbc9419",
    });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    expect(g.w.ledger.bombsOfShift(id)[0]?.id).toBe(b);
    expect(g.w.ledger.getBomb(b)?.status).toBe("merged");
    expect(g.w.ledger.pullOfBomb(b)).toMatchObject({ number: 2, state: "MERGED" });
    expect(g.gh.calls.filter((c) => c[1] === "merge").map((c) => c[4])).toEqual(["2"]);
    // Only the new pull request's gate was read; the old one's green gate never counted.
    expect(new Set(g.gates)).toEqual(new Set(["2"]));
    expect(g.mirrorLog()).toContain("Merge pull request #2");
    expect(logLines(g.w.nightLog(id))).toEqual(
      expect.arrayContaining([
        `gatekeeper   passed ${b}: time gate and SonarQube gate. Merged https://github.com/${REPO}/pull/2`,
      ]),
    );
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

  it("leaves a test-only fix of a bug the Detective put in product code for a person: needs_human, no merge", async () => {
    const g = gateWorld("test", { finding: { in_test: false, file: "src/pass.js" } });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(g.w.ledger.getBomb(b)).toMatchObject({ status: "needs_human", in_test: 0 });
    expect(g.w.ledger.attemptsOf(b)[0]?.touches_product).toBe(0);
    expect(g.gh.calls.some((c) => c[1] === "merge")).toBe(false);
    expect(g.gh.pulls[0]?.state).toBe("OPEN");
    expect(g.gh.pulls[0]?.comments).toHaveLength(1);
    expect(g.gh.pulls[0]?.comments[0]).toContain(
      "The Detective found the wrong date logic in product code, but this fix changes only tests",
    );
    expect(logLines(g.w.nightLog(id))).toEqual(
      expect.arrayContaining([
        `gatekeeper   ${b}: the Detective found the bug in product code, but the fix changes only tests; left for a person https://github.com/${REPO}/pull/1`,
      ]),
    );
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

  it("holds a gate broken by the bomb's own fix against that bomb only: backs off, then needs_human after 3", async () => {
    const g = gateWorld("test", { dockerBuild: 1 });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    const bomb = g.w.ledger.getBomb(b);
    expect(bomb?.status).toBe("needs_human");
    expect(bomb?.dismiss_reason).toMatch(/^the gate could not run 3 times because of its fix: gate image build failed/);
    expect(g.gh.calls).toEqual([]);
    const lines = logLines(g.w.nightLog(id));
    expect(lines.some((l) => l.includes("STOP"))).toBe(false);
    const retries = lines.filter((l) => l.startsWith(`gatekeeper   ${b} try 1: the gate could not run (its fix`));
    expect(retries.map((l) => /tried again in (\d+) minutes$/.exec(l)?.[1])).toEqual(["2", "5"]);
    expect(retries[0]).toContain("its fix, 1 of 3: gate image build failed");
    expect(lines).toEqual(
      expect.arrayContaining([expect.stringMatching(new RegExp(`^gatekeeper   ${b}: the gate could not run 3 times`))]),
    );
  }, 120_000);

  it("removes a stale git lock a Tirion run left behind, says so, and runs the gate", async () => {
    let lock = "";
    const g = gateWorld("test", {
      afterTirion: (tree) => {
        lock = leaveLock(tree, STALE_LOCK_MS + 60_000);
      },
    });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    expect(g.w.ledger.getBomb(b)?.status).toBe("merged");
    expect(existsSync(lock)).toBe(false);
    expect(logLines(g.w.nightLog(id))).toContain(`fixer        removed a git lock left behind on ${b}: ${lock}`);
    const events = g.w.ledger.db.prepare("SELECT data_json FROM events WHERE kind = 'git.unlock'").all() as {
      data_json: string;
    }[];
    expect(events.map((e) => JSON.parse(e.data_json))).toEqual([{ targetId: "gym", bombId: b, path: lock }]);
  }, 120_000);

  it("holds a lock that stays against its bomb: needs_human after 3, never a night-wide stop", async () => {
    // Dated ahead, so it stays fresh for the whole test, as the lock of a live git would.
    const g = gateWorld("test", { afterTirion: (tree) => void leaveLock(tree, -3_600_000) });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    const bomb = g.w.ledger.getBomb(b);
    expect(bomb?.status).toBe("needs_human");
    expect(bomb?.dismiss_reason).toMatch(
      /^the gate could not run 3 times because of its locked worktree: git reset failed: .*index\.lock': File exists/,
    );
    const kinds = (
      g.w.ledger.db.prepare("SELECT kind FROM events WHERE kind LIKE 'gate.%' OR kind = 'merge.stopped'").all() as {
        kind: string;
      }[]
    ).map((e) => e.kind);
    expect(kinds.filter((k) => k === "gate.fix_broken")).toHaveLength(3);
    expect(kinds).not.toContain("gate.broken");
    expect(kinds).not.toContain("merge.stopped");
  }, 120_000);

  it("retries a gate broken outside the bomb with a back-off, and one bomb alone never stops the night", async () => {
    const g = gateWorld("test", {
      dockerBuild: 1,
      dockerStderr: "ERROR: Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
    });
    const outcome = await g.w.shift({ days: 14, targets: ["gym"], workers: 1 });
    const id = outcome.shiftId as string;
    const b = g.w.ledger.bombsOfShift(id)[0]?.id as string;
    // The job's last attempt failed too: the bomb is left for a person, not stuck in `fixing`.
    const bomb = g.w.ledger.getBomb(b);
    expect(bomb?.status).toBe("needs_human");
    const gaveUp = `gave up on the gate of ${b} after 6 tries: gate image build failed: ERROR: Cannot connect to the Docker daemon at unix:///var/run/docker.sock`;
    expect(bomb?.dismiss_reason).toBe(gaveUp);
    const lines = logLines(g.w.nightLog(id));
    expect(lines.filter((l) => l.includes("gave up"))).toEqual([`gatekeeper   ${gaveUp}; left for a person`]);
    expect(lines.some((l) => l.includes("STOP"))).toBe(false);
    const waits = lines
      .filter((l) => l.startsWith(`gatekeeper   ${b} try 1: the gate could not run (outside the bomb`))
      .map((l) => /tried again in (\d+) minutes$/.exec(l)?.[1]);
    expect(waits).toEqual(["2", "5", "10", "10", "10"]);
  }, 120_000);

  it("stops the night only when gates of two different bombs in a row could not run for a reason outside them", () => {
    const ledger = openLedger(":memory:");
    const said: string[] = [];
    const s = {
      ledger,
      shiftId: "s1",
      say: (_who: string, what: string) => said.push(what),
    } as unknown as ChainServices;
    const bomb = (id: string) => ({ id, target_id: "gym" }) as BombRow;
    const outside = { reason: "Cannot connect to the Docker daemon", blame: "outside" as const };
    const own = { reason: "gate image build failed: lstat", blame: "bomb" as const };
    // One bomb, outside twice: no stop. Its own broken fix, between or after: never counts.
    noteGateMachinery(s, bomb("b1"), outside);
    noteGateMachinery(s, bomb("b1"), outside);
    noteGateMachinery(s, bomb("b2"), own);
    noteGateMachinery(s, bomb("b2"), own);
    noteGateMachinery(s, bomb("b3"), own);
    expect(mergingStopped(s)).toBe(false);
    // A gate that ran breaks the row.
    noteGateMachinery(s, bomb("b2"));
    noteGateMachinery(s, bomb("b3"), outside);
    expect(mergingStopped(s)).toBe(false);
    // b3 then b1, both outside: stop.
    noteGateMachinery(s, bomb("b1"), outside);
    expect(mergingStopped(s)).toBe(false); // `say` is a stub here: the stop is its event, so check what was said
    expect(said).toEqual([
      "STOP: gates of two bombs in a row could not run (Cannot connect to the Docker daemon); no more merges this night",
    ]);
    ledger.close();
  });

  it("backs a broken gate off 2, 5, then 10 minutes, and counts only the bomb's own failures toward needs_human", () => {
    const ledger = openLedger(":memory:");
    const s = { ledger, shiftId: "s1", say: () => {} } as unknown as ChainServices;
    const b1 = { id: "b1", target_id: "gym" } as BombRow;
    const waits: number[] = [];
    for (const blame of ["bomb", "outside", "bomb", "outside"] as const) {
      noteGateMachinery(s, b1, { reason: "x", blame });
      waits.push(gateRetryMs(s, "b1") / 60_000);
    }
    expect(waits).toEqual([2, 5, 10, 10]);
    expect(ownGateFailures(s, "b1")).toBe(2);
    expect(gateRetryMs(s, "other")).toBe(GATE_RETRY_MS[0]);
    ledger.close();
  });

  it("says in a few words why a try was turned down", () => {
    expect(shortReason(["G4: fails again 100 years ahead, at x: t"])).toBe("fails again 100 years ahead");
    expect(shortReason(["G5: date 2127-01-01 added in a.js, later than the break x: pushing"])).toBe(
      "date 2127-01-01 added in a.js",
    );
    expect(shortReason(["odd"])).toBe("odd");
  });
});

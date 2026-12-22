import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type CommandDeps, main, realCommandDeps } from "../src/cli.js";
import type { FixingDeps } from "../src/crew.js";
import { DENIED_TOOLS } from "../src/fixer.js";
import { openLedger } from "../src/ledger.js";
import { realSpawn } from "../src/probe.js";
import type { SonarClient } from "../src/sonar.js";
import type { RunFn } from "../src/targets.js";
import { failing, result } from "./crew-harness.js";
import { fakeGh } from "./fake-gh.js";
import { makeMirror } from "./git-mirror.js";

const REPO = "owner/pd-gym";
const BREAK = "2027-03-14T09:30:00Z";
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

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeAll(() => {
  for (const who of ["AUTHOR", "COMMITTER"]) {
    process.env[`GIT_${who}_NAME`] ??= "pd";
    process.env[`GIT_${who}_EMAIL`] ??= "pd@example.com";
  }
});

function setup(o: { gates?: string[]; status?: string; gating?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pd-cliship-"));
  dirs.push(dir);
  mkdirSync(join(dir, "sample"));
  writeFileSync(join(dir, "sample", "a.js"), "x\n");
  const mirror = makeMirror(dir);
  execFileSync("git", ["-C", mirror, "config", "receive.denyCurrentBranch", "updateInstead"]);
  const config = join(dir, "postdated.config.json");
  writeFileSync(
    config,
    JSON.stringify({
      targets: [
        {
          id: "gym",
          origin: "local:sample",
          licence: "MIT",
          baseImage: "node:22",
          install: "true",
          test: "node --test --test-reporter-destination=$PD_JUNIT",
          mirrorRepo: REPO,
          sonarKey: "owner_pd-gym",
        },
      ],
      workDir: "work",
    }),
  );
  const ledger = openLedger(join(dir, "runs", "postdated.db"));
  ledger.upsertTarget({
    id: "gym",
    origin: "local:sample",
    commit_sha: null,
    licence: "MIT",
    image_id: "postdated/gym:tree",
    suite_ms: 1,
    time_zone: "UTC",
    runner: "docker",
    mirror_repo: REPO,
    sonar_key: "owner_pd-gym",
    excluded_tests_json: "[]",
  });
  const { bomb } = ledger.saveBomb({
    shiftId: "s1",
    targetId: "gym",
    breakUtc: BREAK,
    status: (o.status ?? "confirmed") as never,
    tests: ["a current pass is valid"],
    at: "2026-12-21T00:00:00.000Z",
  });
  ledger.close();
  const inMirror = (...args: string[]) =>
    execFileSync("git", ["-C", mirror, "-c", "user.name=pd", "-c", "user.email=pd@example.com", ...args], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const gh = fakeGh(REPO, {
    headSha: (head) => inMirror("rev-parse", "--verify", `refs/heads/${head}`),
    onMerge: (p) => {
      inMirror("merge", "--no-ff", "--quiet", "-m", `Merge pull request #${p.number}`, p.head);
      return inMirror("rev-parse", "HEAD");
    },
  });
  const run: RunFn = async (command, args, options) => {
    if (command === "git") return realSpawn(command, args, options).done;
    if (command === "gh") return gh.run(args, options?.input);
    return { code: 0, stdout: "", stderr: "" };
  };
  const gates = [...(o.gates ?? ["OK"])];
  const sonar: SonarClient = {
    get: async (path) => {
      if (path === "/api/project_pull_requests/list")
        return { pullRequests: gh.pulls.map((p) => ({ key: String(p.number), commit: { sha: gh.headOf(p) } })) };
      if (path === "/api/qualitygates/project_status") {
        const status = gates.length > 1 ? gates.shift() : gates[0];
        return {
          projectStatus: {
            status,
            conditions:
              status === "ERROR" ? [{ status: "ERROR", metricKey: "new_reliability_rating", actualValue: "3" }] : [],
          },
        };
      }
      return { issues: [] };
    },
  };
  const briefs: string[] = [];
  const fixing: FixingDeps = {
    detective: {
      env: {},
      provider: functionModel({
        id: "anthropic:claude-sonnet-5-5",
        respond: () => ({ content: JSON.stringify(GOOD), usage: { inputTokens: 500, outputTokens: 50 } }),
      }),
      now: () => 0,
      randomId: () => "m1",
    },
    openTirion: async () => ({
      run: async ({ task, args, worktree }) => {
        briefs.push(task);
        const file = join(worktree, "test", "pass.test.js");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace('"2027-03-14T09:30:00Z"', "new Date(Date.now() + 1000)"),
        );
        writeFileSync(
          args[args.indexOf("--result-file") + 1] as string,
          JSON.stringify({ effective_restrictions: { deny_patterns: [...DENIED_TOOLS] } }),
        );
        return { status: "succeeded", exitCode: 0, stdout: "", stderr: "", sessionId: "o1" };
      },
      dispose: () => {},
    }),
    env: {},
    url: () => mirror,
    ...(o.gating === false ? {} : { gating: { sonar } }),
  };
  const deps: CommandDeps = {
    ...realCommandDeps,
    run,
    probe: async (req) =>
      !req.treeSha.startsWith("gate-") && req.atUtc >= BREAK ? failing(req, ["a current pass is valid"]) : result(req),
    fixing: () => fixing,
    traceSink: () => ({ record: () => {} }),
  };
  const ship = async (...extra: string[]) => {
    let out = "";
    let err = "";
    const io = {
      out: (t: string) => {
        out += t;
      },
      err: (t: string) => {
        err += t;
      },
    };
    const code = await main(["ship", "--config", config, ...extra], io, undefined, dir, deps);
    return { code, out, err };
  };
  return { dir, bombId: bomb.id, ship, gh, briefs };
}

describe("postdated ship", () => {
  it("feeds a failed SonarQube gate back to the fixer, then merges the next try", async () => {
    const s = setup({ gates: ["ERROR", "OK"] });
    const r = await s.ship("--bomb", s.bombId);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`gatekeeper   rejected ${s.bombId}: SonarQube gate failed. Back to fixer`);
    expect(r.out).toContain(`merged: https://github.com/${REPO}/pull/1`);
    expect(s.briefs[1]).toContain("G7: quality gate condition new_reliability_rating failed: 3");
    expect(s.gh.pulls).toHaveLength(1);
    expect(s.gh.pulls[0]?.state).toBe("MERGED");
    const ledger = openLedger(join(s.dir, "runs", "postdated.db"));
    try {
      expect(ledger.getBomb(s.bombId)?.status).toBe("merged");
      expect(ledger.attemptsOf(s.bombId).map((a) => a.number)).toEqual([1, 2]);
    } finally {
      ledger.close();
    }
  }, 120_000);

  it("refuses an unknown or finished bomb, a missing --bomb, and a build without a gate", async () => {
    const s = setup({ status: "merged" });
    expect((await s.ship("--bomb", s.bombId)).err).toContain("nothing to ship");
    expect((await s.ship()).err).toContain("ship needs --bomb");
    expect((await s.ship("--bomb", "bnothing")).code).toBe(1);
    const n = setup({ gating: false });
    expect((await n.ship("--bomb", n.bombId)).err).toContain("No gate in this build");
  }, 60_000);
});

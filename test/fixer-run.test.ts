import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TraceEvent } from "@future-agi/omega-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Finding } from "../src/agents.js";
import { parseConfig, type Target } from "../src/config.js";
import { DENY_NOT_APPLIED, type FixContext, fixTry, openSupervisor, type Supervised } from "../src/fixer.js";
import { type BombRow, type Ledger, openLedger } from "../src/ledger.js";
import { realSpawn } from "../src/probe.js";
import type { RunFn } from "../src/targets.js";
import { makeMirror } from "./git-mirror.js";

const STANDIN = fileURLToPath(new URL("./fixtures/tirion-standin.mjs", import.meta.url));
const run: RunFn = (command, args, options) => realSpawn(command, args, options).done;
const SECRETS = {
  GITHUB_TOKEN: "ghp_secret_github_123",
  GH_TOKEN: "gho_secret_gh_456",
  SONAR_TOKEN: "sonar_secret_789",
  ANTHROPIC_API_KEY: "sk-ant-secret-abc",
  FI_API_KEY: "fi-api-secret-def",
  FI_SECRET_KEY: "fi-secret-secret-ghi",
};

const FINDING: Finding = {
  bomb_class: "fixed_date",
  root_cause: "The test uses a pass that ends on 2027-03-14.",
  file: "test/pass.test.js",
  line: 7,
  in_test: true,
  strategy: "derive_from_clock",
  confidence: 0.9,
  needs_human: false,
};

let base: string;
let mirror: string;
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
const ledgers: Ledger[] = [];
const supervisors: Supervised[] = [];

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "pd-fixer-"));
  mirror = makeMirror(base);
  for (const [k, v] of Object.entries(SECRETS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(base, { recursive: true, force: true });
});

afterEach(() => {
  for (const s of supervisors.splice(0)) s.dispose();
  for (const l of ledgers.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(mode: string, limits: Record<string, number> = {}, sonarKey?: string) {
  const dir = mkdtempSync(join(tmpdir(), "pd-fix-"));
  dirs.push(dir);
  const config = parseConfig({
    targets: [
      {
        id: "gym",
        origin: "local:sample",
        licence: "MIT",
        baseImage: "node:22",
        install: "true",
        test: "node --test --test-reporter-destination=$PD_JUNIT",
        mirrorRepo: "owner/pd-gym",
        ...(sonarKey ? { sonarKey } : {}),
      },
    ],
    limits,
  });
  const ledger = openLedger(join(dir, "runs", "postdated.db"));
  ledgers.push(ledger);
  const { bomb } = ledger.saveBomb({
    shiftId: "s1",
    targetId: "gym",
    breakUtc: "2027-03-14T09:30:00Z",
    status: "confirmed",
    tests: ["a current pass is valid"],
    at: "2026-12-21T00:00:00.000Z",
  });
  const trace: TraceEvent[] = [];
  const tirion = await openSupervisor({
    storeFile: join(dir, "runs", "tirion-sessions.json"),
    trace: { record: (e) => void trace.push(e) },
    tirion: { command: process.execPath, prefixArgs: [STANDIN, mode] },
  });
  supervisors.push(tirion);
  let n = 0;
  const ctx: FixContext = {
    config,
    ledger,
    dataDir: join(dir, "runs"),
    workDir: join(dir, "work"),
    shiftId: "s1",
    run,
    tirion,
    env: process.env,
    now: () => Date.parse("2026-12-21T01:00:00Z") + n * 1000,
    randomId: () => `r${++n}`,
    url: () => mirror,
  };
  const target = config.targets[0] as Target;
  const fix = (number = 1, feedback?: string) =>
    fixTry(
      ctx,
      bomb as BombRow,
      target,
      FINDING,
      [{ testId: "a current pass is valid", message: "false !== true" }],
      number,
      feedback,
    );
  const tree = join(dir, "work", "gym", bomb.id);
  const tirionDir = join(dir, "runs", "s1", "tirion");
  return { ctx, ledger, bomb, fix, tree, tirionDir, trace };
}

describe("fixTry through the real supervisor", () => {
  it("saves the diff of an edit, its counts and Tirion's words, and leaves the test in place", async () => {
    const s = await setup("edit");
    const outcome = await s.fix();
    expect(outcome.kind).toBe("diff");
    const rows = s.ledger.attemptsOf(s.bomb.id);
    expect(rows).toMatchObject([
      {
        number: 1,
        outcome: "diff",
        exit_code: 0,
        session_id: "sess_standin",
        files_changed: 1,
        lines_changed: 2,
        touches_product: 0,
        final_text: "Done. The test now derives its date from the clock.",
      },
    ]);
    const diff = readFileSync(join(s.tirionDir, `${s.bomb.id}-1.diff`), "utf8");
    expect(diff).toContain('+  assert.equal(isValid({ until: "new Date()T09:30:00Z" }');
    expect(diff).toContain('test("a current pass is valid"');
    expect(rows[0]?.diff_path).toBe(join(s.tirionDir, `${s.bomb.id}-1.diff`));
    expect(existsSync(join(s.tirionDir, `${s.bomb.id}-1.json`))).toBe(true);
    expect(readFileSync(join(s.tirionDir, `${s.bomb.id}-1.log`), "utf8")).toMatch(/^exit 0 \(succeeded\)/);
    const brief = readFileSync(join(s.tirionDir, "last-brief.txt"), "utf8");
    expect(brief).toContain("Never delete, skip or weaken a test");
    for (const v of Object.values(SECRETS)) expect(brief).not.toContain(v);
    expect(s.trace.some((e) => e.kind === "subagent.finished")).toBe(true);
  }, 60_000);

  it("counts an untracked product file and sets touches_product", async () => {
    const s = await setup("product");
    const outcome = await s.fix();
    expect(outcome.kind).toBe("diff");
    expect(s.ledger.attemptsOf(s.bomb.id)[0]).toMatchObject({ files_changed: 2, touches_product: 1 });
    expect(readFileSync(join(s.tirionDir, `${s.bomb.id}-1.diff`), "utf8")).toContain("src/clock.js");
  }, 60_000);

  it("calls a run without a change a failed try, and resets the worktree before the next", async () => {
    const s = await setup("nochange");
    expect(await s.fix()).toMatchObject({ kind: "failed", reason: "no change" });
    expect(s.ledger.attemptsOf(s.bomb.id)[0]).toMatchObject({ outcome: "failed", reason: "no change", exit_code: 0 });
  }, 60_000);

  it("calls Tirion's exit 143 a timed-out try", async () => {
    const s = await setup("exit143");
    expect(await s.fix()).toMatchObject({ kind: "failed", reason: "timed out" });
  }, 60_000);

  it("calls the supervisor's own timeout a timed-out try", async () => {
    const s = await setup("sleep");
    s.ctx.timeoutMs = 1_500;
    expect(await s.fix()).toMatchObject({ kind: "failed", reason: "timed out" });
  }, 60_000);

  it("runs the same try once more after exit 75 (connection lost)", async () => {
    const s = await setup("exit75");
    const outcome = await s.fix();
    expect(outcome.kind).toBe("diff");
    expect(s.ledger.attemptsOf(s.bomb.id)).toHaveLength(1);
    const runs = s.ledger.db.prepare("SELECT data_json FROM events WHERE kind = 'tirion.run'").all() as {
      data_json: string;
    }[];
    expect(runs.map((r) => JSON.parse(r.data_json).again)).toEqual([false, true]);
  }, 60_000);

  it("puts the job back after a plan limit, until the reported reset, and records no try", async () => {
    const s = await setup("limit");
    expect(await s.fix()).toEqual({
      kind: "defer",
      untilMs: Date.parse("2030-01-01T00:01:00Z"),
      reason: "Tirion plan limit reached",
    });
    expect(s.ledger.attemptsOf(s.bomb.id)).toEqual([]);
  }, 60_000);

  it("waits an hour after a plan limit with no reset time", async () => {
    const s = await setup("limit-no-reset");
    const outcome = await s.fix();
    expect(outcome.kind).toBe("defer");
    if (outcome.kind === "defer") expect(outcome.untilMs - s.ctx.now()).toBeGreaterThanOrEqual(3_590_000);
  }, 60_000);

  it("keeps the output of an unknown failure", async () => {
    const s = await setup("fail");
    expect(await s.fix()).toMatchObject({ kind: "failed", reason: "exit 3" });
    expect(readFileSync(join(s.tirionDir, `${s.bomb.id}-1.log`), "utf8")).toContain("something broke");
  }, 60_000);

  it("fails closed when a deny pattern matched no tool: changes thrown away, attempt is an error", async () => {
    const s = await setup("unmatched");
    const outcome = await s.fix();
    expect(outcome).toMatchObject({ kind: "error" });
    expect(s.ledger.attemptsOf(s.bomb.id)[0]?.reason).toContain(DENY_NOT_APPLIED);
    expect(readFileSync(join(s.tree, "test", "pass.test.js"), "utf8")).toContain("2027-03-14");
  }, 60_000);

  it("stops starting runs once limits.tirionRuns is used up in the shift", async () => {
    const s = await setup("nochange", { tirionRuns: 1 });
    await s.fix(1);
    expect(await s.fix(2)).toMatchObject({ kind: "stopped" });
  }, 60_000);

  it("gives Tirion SonarQube's MCP server and its token by name, and runs again without it when it does not start", async () => {
    const s = await setup("mcp-down", {}, "owner_pd-gym");
    const outcome = await s.fix();
    expect(outcome.kind).toBe("diff");
    const runs = s.ledger.db
      .prepare("SELECT kind, data_json FROM events WHERE kind IN ('tirion.run', 'tirion.mcp_retry') ORDER BY id")
      .all() as { kind: string; data_json: string }[];
    expect(runs.map((r) => [r.kind, JSON.parse(r.data_json).sonarMcp])).toEqual([
      ["tirion.run", true],
      ["tirion.mcp_retry", undefined],
      ["tirion.run", false],
    ]);
    expect(readFileSync(join(s.tirionDir, "last-brief.txt"), "utf8")).not.toContain("SonarQube (read only)");
  }, 60_000);

  it("does not retry a failure that is not the MCP server", async () => {
    const s = await setup("fail", {}, "owner_pd-gym");
    expect(await s.fix()).toMatchObject({ kind: "failed", reason: "exit 3" });
    const n = s.ledger.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'tirion.run'").get() as { n: number };
    expect(n.n).toBe(1);
  }, 60_000);

  it("passes no token or key to Tirion's environment", async () => {
    const s = await setup("env");
    await s.fix();
    const log = readFileSync(join(s.tirionDir, `${s.bomb.id}-1.log`), "utf8");
    const stdout = log.slice(log.indexOf("--- stdout\n") + 11, log.indexOf("\n--- stderr"));
    const env = JSON.parse(stdout) as Record<string, string>;
    for (const name of Object.keys(SECRETS)) expect(env[name]).toBeUndefined();
    for (const value of Object.values(SECRETS)) expect(stdout).not.toContain(value);
    expect(env.NO_COLOR).toBe("1");
    if (process.platform === "win32") expect(env.USERPROFILE).toBe(process.env.USERPROFILE);
  }, 60_000);
});

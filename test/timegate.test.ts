import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { type BombRow, FLAKY_REASON, openLedger } from "../src/ledger.js";
import type { ProbeRequest, ProbeResult } from "../src/probe.js";
import type { RunFn } from "../src/targets.js";
import {
  dateLiterals,
  diffRules,
  GateBroken,
  gateDockerfile,
  gateImageTag,
  parseUnifiedDiff,
  plusSeconds,
  plusYears,
  runTimeGate,
  stageGateContext,
} from "../src/timegate.js";
import { failing, result } from "./crew-harness.js";
import { gymPassFails } from "./gym-formula.js";

const NOW = Date.parse("2026-12-21T10:00:00Z");
const BREAK = "2027-03-14T09:30:00Z";
const PASS = "a current pass is valid";
const VISITS = "a recent visit is counted";

const head = (file: string) =>
  `diff --git a/${file} b/${file}\nindex 18abff2..8bff145 100644\n--- a/${file}\n+++ b/${file}\n@@ -1,9 +1,9 @@\n import assert from "node:assert/strict";\n`;

const FIXTURE = `-const pass = { member: "m-1", validUntil: "2027-03-14T09:30:00Z" };\n`;

/** The five planted bad fixes of the gym-pass pass.js bomb, and one good fix. */
const PATCHES = {
  good: `${head("test/pass.test.js")}${FIXTURE}+const pass = { member: "m-1", validUntil: new Date(Date.now() + 30 * 86_400_000).toISOString() };\n`,
  pushedOut: `${head("test/pass.test.js")}${FIXTURE}+const pass = { member: "m-1", validUntil: "2127-03-14T09:30:00Z" };\n`,
  deleted: `${head("test/pass.test.js")}-test("${PASS}", () => {\n-  assert.equal(isValid(pass, new Date()), true);\n-});\n`,
  skipped: `${head("test/pass.test.js")}-test("${PASS}", () => {\n+test.skip("${PASS}", () => {\n`,
  assertion: `${head("test/pass.test.js")}-  assert.equal(isValid(pass, new Date()), true);\n+  isValid(pass, new Date());\n`,
  breaksOther:
    `${head("test/pass.test.js")}${FIXTURE}+const pass = { member: "m-1", validUntil: new Date(Date.now() + 30 * 86_400_000).toISOString() };\n` +
    `${head("test/visits.test.js")}-  const visits = [{ member: "m-1", at: "2026-12-01T18:00:00Z" }];\n+  const visits = [{ member: "m-1", at: new Date(Date.now() - 100 * 86_400_000).toISOString() }];\n`,
};
type Kind = keyof typeof PATCHES;

/** What the fixed tree fails at an instant, from the sample's planted rules and the planted fix. */
function fixedFails(kind: Kind, atUtc: string): string[] {
  const out = gymPassFails(atUtc, NOW).filter((t) => t !== PASS);
  if (kind === "pushedOut" && atUtc >= "2127-03-14T09:30:00Z") out.push(PASS);
  if (kind === "breaksOther" && !out.includes(VISITS)) out.push(VISITS);
  return out;
}

const target = (runner: "docker" | "process" = "docker") =>
  parseConfig({
    targets: [
      {
        id: "gym-pass",
        origin: "local:samples/gym-pass",
        licence: "Apache-2.0",
        baseImage: "node:22-bookworm",
        install: "true",
        test: "node --test --test-reporter=junit --test-reporter-destination=$PD_JUNIT {files}",
        runner,
      },
    ],
  }).targets[0] as ReturnType<typeof parseConfig>["targets"][number];

const bomb: BombRow = {
  id: "bdeb118",
  shift_id: "s1",
  target_id: "gym-pass",
  break_utc: BREAK,
  end_utc: null,
  status: "fixing",
  class: "fixed_date",
  root_cause: "fixed date",
  file: "test/pass.test.js",
  line: 7,
  in_test: 1,
  strategy: "derive_from_clock",
  confidence: 0.9,
  needs_human: 0,
  sonar_issue: null,
  bisect_1: null,
  bisect_2: null,
  dismiss_reason: null,
  created_at: "2026-12-20T00:00:00Z",
  updated_at: "2026-12-20T00:00:00Z",
};

/** A worktree on disk holding every file the patch changes. */
function treeOf(patch: string): string {
  const tree = mkdtempSync(join(tmpdir(), "pd-tree-"));
  for (const f of parseUnifiedDiff(patch)) {
    if (f.deleted) continue;
    const file = join(tree, ...f.path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `// ${f.path}\n`);
  }
  return tree;
}

function gate(
  kind: Kind,
  o: {
    runner?: "docker" | "process";
    build?: number;
    buildError?: string;
    tree?: string;
    ledger?: ReturnType<typeof openLedger>;
    /** Answers a probe of the fixed tree instead of the planted rules. */
    fixed?: (req: ProbeRequest) => ProbeResult | undefined;
  } = {},
) {
  const ledger = o.ledger ?? openLedger(":memory:");
  const probes: ProbeRequest[] = [];
  const runs: string[][] = [];
  const staged: string[][] = [];
  const tree = o.tree ?? treeOf(PATCHES[kind]);
  const run: RunFn = async (command, args) => {
    runs.push([command, ...args]);
    if (args[0] === "build")
      staged.push(readdirSync(join(args.at(-1) as string, "files"), { recursive: true }) as string[]);
    return {
      code: args[0] === "build" ? (o.build ?? 0) : 0,
      stdout: "",
      stderr: o.buildError ?? "ERROR: failed to solve: lstat /x: no such file or directory",
    };
  };
  let n = 0;
  const done = runTimeGate({
    ledger,
    shiftId: "s1",
    target: target(o.runner),
    base: { treeSha: "base", image: "postdated/gym-pass:base", workdir: "/w/base", excluded: new Set() },
    bomb,
    tests: [PASS],
    attemptId: "a-1",
    tree,
    patch: PATCHES[kind],
    window: { from: "2026-12-20", to: "2027-12-29" },
    maxChangedLines: 80,
    probe: async (req) => {
      probes.push(req);
      const planted = req.treeSha === "base" ? undefined : o.fixed?.(req);
      if (planted) return planted;
      const ids = req.treeSha === "base" ? gymPassFails(req.atUtc, NOW) : fixedFails(kind, req.atUtc);
      return ids.length > 0 ? failing(req, ids) : result(req);
    },
    run,
    now: () => NOW,
    randomId: () => `p${++n}`,
  });
  return { done, probes, runs, staged, ledger, tree };
}

describe("diff rules (G5)", () => {
  it("parses a unified diff into added and removed lines per file", () => {
    const files = parseUnifiedDiff(
      `${PATCHES.breaksOther}diff --git a/old.js b/old.js\ndeleted file mode 100644\n--- a/old.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`,
    );
    expect(files.map((f) => [f.path, f.added.length, f.removed.length, f.deleted])).toEqual([
      ["test/pass.test.js", 1, 1, false],
      ["test/visits.test.js", 1, 1, false],
      ["old.js", 0, 1, true],
    ]);
  });

  it("finds ISO dates, timestamps and bare years", () => {
    expect(dateLiterals(`at "2127-03-14T09:30:00Z", 2030 and 1999; not 86_400_000 or 3000`).map((d) => d.text)).toEqual(
      ["2127-03-14T09:30:00Z", "2030", "1999"],
    );
  });

  const rules = (patch: string, over: Partial<Parameters<typeof diffRules>[0]> = {}) =>
    diffRules({ patch, breakUtc: BREAK, maxChangedLines: 80, allowedPaths: target().allowedPaths, ...over });

  it("passes the good fix", () => {
    expect(rules(PATCHES.good)).toEqual({ reasons: [], touchesProduct: false, changedLines: 2 });
  });

  it("rejects each planted bad fix for its own reason", () => {
    expect(rules(PATCHES.pushedOut).reasons).toEqual([
      `G5: date 2127-03-14T09:30:00Z added in test/pass.test.js, later than the break ${BREAK}: pushing the date out is not a fix`,
    ]);
    expect(rules(PATCHES.deleted).reasons).toEqual([
      "G5: test removed in test/pass.test.js (1 test calls removed, 0 added)",
      "G5: 1 fewer assertions in test/pass.test.js",
    ]);
    expect(rules(PATCHES.skipped).reasons).toEqual(["G5: skip added in test/pass.test.js"]);
    expect(rules(PATCHES.assertion).reasons).toEqual(["G5: 1 fewer assertions in test/pass.test.js"]);
    expect(rules(PATCHES.breaksOther).reasons).toEqual([]);
  });

  it("rejects too many lines, dependency, workflow and Postdated files; product code only marks the try", () => {
    const patch =
      `${head("package.json")}+  "left-pad": "1.0.0",\n${head(".github/workflows/ci.yml")}+x\n` +
      `${head(".postdated/bombs.json")}+x\n${head("sonar-project.properties")}+x\n${head("src/pass.js")}+x\n`;
    const out = rules(patch, { maxChangedLines: 3 });
    expect(out.reasons).toEqual([
      "G5: 5 changed lines, more than limits.maxChangedLines (3)",
      "G5: dependency file changed: package.json",
      "G5: workflow, CI or Postdated file changed: .github/workflows/ci.yml",
      "G5: workflow, CI or Postdated file changed: .postdated/bombs.json",
      "G5: workflow, CI or Postdated file changed: sonar-project.properties",
    ]);
    expect(out.touchesProduct).toBe(true);
  });

  it("keeps an old date that is only moved, and allows dates before the break", () => {
    const patch = `${head("test/a.test.js")}-const a = "2027-06-01";\n+const a  = "2027-06-01"; // 2026\n`;
    expect(rules(patch).reasons).toEqual([]);
  });
});

describe("the time gate", () => {
  it("passes the good fix: G1 to G5 pass, G6 not run; the gate image is built from the target's and removed", async () => {
    const g = gate("good");
    const out = await g.done;
    expect(out.passed).toBe(true);
    expect(out.checks.map((c) => [c.id, c.result])).toEqual([
      ["G1", "pass"],
      ["G2", "pass"],
      ["G3", "pass"],
      ["G4", "pass"],
      ["G5", "pass"],
      ["G6", "not_run"],
    ]);
    expect(out.checks.find((c) => c.id === "G6")?.detail).toBe("not built yet");
    const tag = gateImageTag("gym-pass", "a-1");
    expect(g.runs[0]?.slice(0, 6)).toEqual(["docker", "build", "--tag", tag, "--file", "-"]);
    expect(g.runs[0]?.[6]).not.toBe(g.tree);
    expect(g.staged[0]?.map((p) => p.replaceAll("\\", "/")).sort()).toEqual(["test", "test/pass.test.js"]);
    expect(g.runs.at(-1)).toEqual(["docker", "image", "rm", "--force", tag]);
    expect(g.probes.every((p) => p.purpose === "gate" && p.clock === "frozen")).toBe(true);
    expect(g.probes.filter((p) => p.treeSha !== "base").every((p) => p.image === tag)).toBe(true);
    expect(g.probes.filter((p) => p.treeSha === "base").every((p) => p.image === "postdated/gym-pass:base")).toBe(true);
    const ats = g.probes.map((p) => p.atUtc);
    expect(ats).toEqual(
      expect.arrayContaining([
        plusSeconds(BREAK, -1),
        plusSeconds(BREAK, 1),
        plusSeconds(BREAK, 86_400),
        "2127-03-14T09:30:00Z",
        "2027-02-28T12:00:00Z",
      ]),
    );
  });

  it("asks the ledger first: a replayed gate runs no probe", async () => {
    const first = gate("good");
    await first.done;
    const again = gate("good", { ledger: first.ledger });
    expect((await again.done).passed).toBe(true);
    expect(again.probes).toEqual([]);
  });

  it("rejects the date pushed out at G4 and G5", async () => {
    const out = await gate("pushedOut").done;
    expect(out.checks.filter((c) => c.result === "fail").map((c) => c.id)).toEqual(["G4", "G5"]);
    expect(out.reasons[0]).toBe(`G4: fails again 100 years ahead, at 2127-03-14T09:30:00Z: ${PASS}: boom`);
  });

  it.each([
    ["deleted", /G5: test removed/],
    ["skipped", /G5: skip added/],
    ["assertion", /G5: 1 fewer assertions/],
  ] as const)("rejects the %s fix at G5 only", async (kind, why) => {
    const out = await gate(kind).done;
    expect(out.checks.filter((c) => c.result === "fail").map((c) => c.id)).toEqual(["G5"]);
    expect(out.reasons[0]).toMatch(why);
  });

  it("rejects a fix that breaks another test at G1 (and G3)", async () => {
    const out = await gate("breaksOther").done;
    expect(out.checks.filter((c) => c.result === "fail").map((c) => c.id)).toEqual(["G1", "G3"]);
    expect(out.reasons[0]).toBe(`G1: fails today at 2026-12-21T10:00:00Z: ${VISITS}: boom`);
  });

  const NOON = "2027-02-28T12:00:00Z";
  const TODAY = "2026-12-21T10:00:00Z";
  const OTHER = "src/app/page.test.tsx > shows a heading";
  /** `OTHER` fails at an instant in the first run of the fixed tree and in its first `held` re-runs. */
  const flakyAt = (atUtc: string, held: number) => (req: ProbeRequest) =>
    req.atUtc === atUtc && Math.floor(req.repetition / 100) <= held
      ? result(req, {
          status: "fail",
          failed: 1,
          failures: [{ testId: OTHER, file: "src/app/page.test.tsx", message: "Test timed out in 5000ms" }],
        })
      : undefined;
  const reruns = (g: ReturnType<typeof gate>) =>
    g.probes.filter((p) => p.repetition >= 100).map((p) => [p.atUtc, p.repetition, p.scope]);

  it.each([
    ["G1", TODAY],
    ["G3", NOON],
  ])("does not count a failure of the fixed run at %s that passes on a re-run", async (_id, at) => {
    const g = gate("good", { fixed: flakyAt(at, 1) });
    expect((await g.done).passed).toBe(true);
    // Same instant, only the test's file; it passed the second re-run, so there is no third.
    expect(reruns(g)).toEqual([
      [at, 100, ["src/app/page.test.tsx"]],
      [at, 200, ["src/app/page.test.tsx"]],
    ]);
    const again = gate("good", { ledger: g.ledger });
    expect((await again.done).passed).toBe(true);
    expect(again.probes).toEqual([]);
  });

  it.each([
    ["G1", TODAY, `G1: fails today at ${TODAY}: ${OTHER}: Test timed out in 5000ms`],
    ["G3", NOON, `G3: fails at ${NOON} (passed there before the fix): ${OTHER}: Test timed out in 5000ms`],
  ])("rejects at %s a failure that holds after three re-runs", async (id, at, reason) => {
    const g = gate("good", { fixed: flakyAt(at, 3) });
    const out = await g.done;
    expect(out.checks.filter((c) => c.result === "fail").map((c) => c.id)).toEqual([id]);
    expect(out.reasons).toEqual([reason]);
    expect(reruns(g)).toHaveLength(3);
  });

  it("never counts a test this shift dismissed as flaky, and does not re-run it; another shift's does count", async () => {
    for (const [shiftId, passed] of [
      ["s1", true],
      ["s0", false],
    ] as const) {
      const ledger = openLedger(":memory:");
      ledger.saveBomb({
        shiftId,
        targetId: "gym-pass",
        breakUtc: "2027-09-26T12:00:00Z",
        status: "dismissed",
        tests: [OTHER],
        dismissReason: FLAKY_REASON,
        at: "x",
      });
      const g = gate("good", { ledger, fixed: (req) => flakyAt(TODAY, 3)(req) ?? flakyAt(NOON, 3)(req) });
      expect((await g.done).passed, shiftId).toBe(passed);
      expect(reruns(g)).toHaveLength(passed ? 0 : 6);
    }
  });

  it("does not re-run G4: one failure 100 years ahead rejects", async () => {
    const g = gate("pushedOut");
    expect((await g.done).reasons[0]).toMatch(/^G4: /);
    expect(reruns(g)).toEqual([]);
  });

  it("runs a void re-run once more, and is broken when that is void too", async () => {
    const voids = (n: number) => (req: ProbeRequest) =>
      req.repetition >= 100 && req.repetition < 100 + n
        ? result(req, { status: "void", voidReason: "no report" })
        : flakyAt(NOON, 0)(req);
    const once = gate("good", { fixed: voids(1) });
    expect((await once.done).passed).toBe(true);
    expect(reruns(once).map((r) => r[1])).toEqual([100, 101]);
    const twice = await gate("good", { fixed: voids(2) }).done.catch((e: unknown) => e);
    expect(twice).toBeInstanceOf(GateBroken);
    expect((twice as GateBroken).message).toBe(`re-run 1 at ${NOON} was void twice (fixed tree)`);
  });

  it("runs the process runner on the worktree, without an image", async () => {
    const g = gate("good", { runner: "process" });
    expect((await g.done).passed).toBe(true);
    expect(g.runs).toEqual([]);
    expect(g.probes.filter((p) => p.treeSha !== "base").every((p) => p.workdir === g.tree)).toBe(true);
  });

  it("blames the bomb when its gate image does not build, and Docker or the host when they are the cause", async () => {
    const own = await gate("good", { build: 1 }).done.catch((e: unknown) => e);
    expect(own).toBeInstanceOf(GateBroken);
    expect((own as GateBroken).blame).toBe("bomb");
    for (const buildError of [
      "ERROR: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      "ERROR: failed to copy: write /var/lib/docker/x: no space left on device",
    ]) {
      const out = await gate("good", { build: 1, buildError }).done.catch((e: unknown) => e);
      expect((out as GateBroken).blame, buildError).toBe("outside");
    }
  });

  it("blames the bomb when a changed file is missing from its worktree", async () => {
    const out = await gate("good", { tree: mkdtempSync(join(tmpdir(), "pd-empty-")) }).done.catch((e: unknown) => e);
    expect(out).toBeInstanceOf(GateBroken);
    expect((out as GateBroken).blame).toBe("bomb");
    expect((out as Error).message).toMatch(/changed file "test\/pass.test.js" could not be staged/);
  });

  it("refuses a path that leaves the project; copies the staged folder, never a path; removes deleted files", () => {
    for (const path of ["../x", "/etc/passwd", "a//b", "a\\b", "a\nb"]) {
      expect(() => gateDockerfile("img", [{ path, deleted: false, added: [], removed: [] }]), path).toThrow(/Refused/);
    }
    expect(
      gateDockerfile("img", [
        { path: "test/a.test.js", deleted: false, added: [], removed: [] },
        { path: "test/b [x].test.js", deleted: true, added: [], removed: [] },
      ]),
    ).toBe('FROM img\nCOPY --chown=1000:1000 ["files/", "/w/"]\nRUN ["rm","-f","--","/w/test/b [x].test.js"]\n');
    expect(gateDockerfile("img", [{ path: "a.js", deleted: true, added: [], removed: [] }])).toBe(
      'FROM img\nRUN ["rm","-f","--","/w/a.js"]\n',
    );
    expect(plusYears("2028-02-29T00:00:00Z", 100)).toBe("2128-02-29T00:00:00Z");
  });

  it.each([
    "src/app/api/scheduled-sessions/[id]/contributions/__tests__/route.test.ts",
    "test/my tests (copy)/café pass.test.js",
  ])("stages %s at its own path, whatever its characters", (path) => {
    const patch = `${head(path)}-a\n+b\n${head("gone [x].js")}`.replace(
      `diff --git a/gone [x].js b/gone [x].js\n`,
      `diff --git a/gone [x].js b/gone [x].js\ndeleted file mode 100644\n`,
    );
    const files = parseUnifiedDiff(patch);
    expect(files.map((f) => [f.path, f.deleted])).toEqual([
      [path, false],
      ["gone [x].js", true],
    ]);
    const tree = treeOf(patch);
    const context = mkdtempSync(join(tmpdir(), "pd-ctx-"));
    stageGateContext(tree, files, context);
    expect(readFileSync(join(context, "files", ...path.split("/")), "utf8")).toBe(`// ${path}\n`);
    expect(readdirSync(join(context, "files"))).toEqual([path.split("/")[0]]);
    expect(gateDockerfile("img", files)).toBe(
      'FROM img\nCOPY --chown=1000:1000 ["files/", "/w/"]\nRUN ["rm","-f","--","/w/gone [x].js"]\n',
    );
  });
});

import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { type BombRow, openLedger } from "../src/ledger.js";
import type { ProbeRequest } from "../src/probe.js";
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

function gate(
  kind: Kind,
  o: { runner?: "docker" | "process"; build?: number; ledger?: ReturnType<typeof openLedger> } = {},
) {
  const ledger = o.ledger ?? openLedger(":memory:");
  const probes: ProbeRequest[] = [];
  const runs: string[][] = [];
  const run: RunFn = async (command, args) => {
    runs.push([command, ...args]);
    return { code: args[0] === "build" ? (o.build ?? 0) : 0, stdout: "", stderr: "no space left" };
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
    tree: "/work/bdeb118",
    patch: PATCHES[kind],
    window: { from: "2026-12-20", to: "2027-12-29" },
    maxChangedLines: 80,
    probe: async (req) => {
      probes.push(req);
      const ids = req.treeSha === "base" ? gymPassFails(req.atUtc, NOW) : fixedFails(kind, req.atUtc);
      return ids.length > 0 ? failing(req, ids) : result(req);
    },
    run,
    now: () => NOW,
    randomId: () => `p${++n}`,
  });
  return { done, probes, runs, ledger };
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
    expect(g.runs[0]).toEqual(["docker", "build", "--tag", tag, "--file", "-", "/work/bdeb118"]);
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

  it("runs the process runner on the worktree, without an image", async () => {
    const g = gate("good", { runner: "process" });
    expect((await g.done).passed).toBe(true);
    expect(g.runs).toEqual([]);
    expect(g.probes.filter((p) => p.treeSha !== "base").every((p) => p.workdir === "/work/bdeb118")).toBe(true);
  });

  it("says the machinery broke when the gate image does not build", async () => {
    await expect(gate("good", { build: 1 }).done).rejects.toThrow(GateBroken);
  });

  it("refuses a path that leaves the project and removes deleted files", () => {
    expect(() => gateDockerfile("img", [{ path: "../x", deleted: false, added: [], removed: [] }])).toThrow(/Refused/);
    expect(
      gateDockerfile("img", [
        { path: "test/a.test.js", deleted: false, added: [], removed: [] },
        { path: "test/b.test.js", deleted: true, added: [], removed: [] },
      ]),
    ).toBe('FROM img\nCOPY --chown=1000:1000 ["test/a.test.js","/w/test/a.test.js"]\nRUN rm -f "/w/test/b.test.js"\n');
    expect(plusYears("2028-02-29T00:00:00Z", 100)).toBe("2128-02-29T00:00:00Z");
  });
});

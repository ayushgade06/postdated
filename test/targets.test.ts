import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig, type Target } from "../src/config.js";
import { type Ledger, openLedger } from "../src/ledger.js";
import type { ProbeRequest, ProbeResult, SpawnOptions } from "../src/probe.js";
import {
  buildArgs,
  currentSecond,
  dockerfileFor,
  imageTag,
  median,
  type PrepareDeps,
  prepareAll,
  treeShaFor,
  treeShaOfDir,
} from "../src/targets.js";

const dirs: string[] = [];
const ledgers: Ledger[] = [];
afterEach(() => {
  for (const l of ledgers.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pd-targets-"));
  dirs.push(dir);
  return dir;
}

const LOCAL = {
  id: "gym",
  origin: "local:sample",
  licence: "Apache-2.0",
  baseImage: "node:22-bookworm",
  install: "true",
  test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
};
const GIT = {
  ...LOCAL,
  id: "remote",
  origin: "https://github.com/example/remote.git",
  commit: "0123456789abcdef",
  install: "npm ci --ignore-scripts",
};

function targets(...raw: object[]): Target[] {
  return parseConfig({ targets: raw }).targets;
}

function sampleBase(): string {
  const base = tempDir();
  mkdirSync(join(base, "sample", "test"), { recursive: true });
  writeFileSync(join(base, "sample", "package.json"), "{}");
  writeFileSync(join(base, "sample", "test", "a.test.js"), "test");
  return base;
}

function result(over: Partial<ProbeResult> = {}): ProbeResult {
  return {
    status: "pass",
    tests: 3,
    failed: 0,
    failures: [],
    clockSeen: "2026-12-20T10:00:00Z",
    durationMs: 1000,
    tail: "",
    startedAt: "2026-12-20T10:00:00.000Z",
    finishedAt: "2026-12-20T10:00:01.000Z",
    ...over,
  };
}

interface RunCall {
  args: string[];
  options: SpawnOptions | undefined;
}

function deps(
  over: { existing?: string[]; buildFails?: string[]; results?: ProbeResult[] } = {},
): PrepareDeps & { runs: RunCall[]; probes: ProbeRequest[]; lines: string[] } {
  const runs: RunCall[] = [];
  const probes: ProbeRequest[] = [];
  const lines: string[] = [];
  const ledger = openLedger(":memory:");
  ledgers.push(ledger);
  const queue = [...(over.results ?? [])];
  let n = 0;
  return {
    runs,
    probes,
    lines,
    ledger,
    run: async (_command, args, options) => {
      runs.push({ args, options });
      const tag = args[0] === "image" ? args.at(-1) : args[2];
      if (args[0] === "image") {
        return { code: over.existing?.includes(tag as string) ? 0 : 1, stdout: "sha256:1\n", stderr: "" };
      }
      const failing = over.buildFails?.some((id) => tag?.startsWith(`postdated/${id}:`));
      return failing
        ? { code: 1, stdout: "", stderr: "step 3\nERROR: apt failed" }
        : { code: 0, stdout: "", stderr: "" };
    },
    probe: async (req) => {
      probes.push(req);
      return queue.shift() ?? result();
    },
    now: () => Date.parse("2026-12-20T10:00:00.750Z"),
    randomId: () => `id${n++}`,
    out: (line) => lines.push(line),
  };
}

describe("dockerfileFor", () => {
  it("copies a local origin into /w and runs the install", () => {
    expect(dockerfileFor(targets(LOCAL)[0] as Target)).toBe(
      [
        "FROM node:22-bookworm",
        "USER root",
        "RUN apt-get update && apt-get install -y --no-install-recommends faketime && rm -rf /var/lib/apt/lists/*",
        "RUN mkdir -p /w && chown 1000:1000 /w",
        "USER 1000:1000",
        "WORKDIR /w",
        "COPY --chown=1000:1000 . /w",
        "RUN true",
        "",
      ].join("\n"),
    );
  });

  it("clones a git origin at its commit", () => {
    const text = dockerfileFor(targets(GIT)[0] as Target);
    expect(text).toContain(
      "RUN git clone https://github.com/example/remote.git /w && git -C /w checkout --detach 0123456789abcdef",
    );
    expect(text).not.toContain("COPY");
    expect(text).toContain("RUN npm ci --ignore-scripts");
  });
});

describe("tree sha and tags", () => {
  it("hashes sorted paths and contents, so any change moves it", () => {
    const base = sampleBase();
    const dir = join(base, "sample");
    const first = treeShaOfDir(dir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(treeShaOfDir(dir)).toBe(first);
    writeFileSync(join(dir, "test", "a.test.js"), "changed");
    expect(treeShaOfDir(dir)).not.toBe(first);
    expect(treeShaFor(targets(LOCAL)[0] as Target, base)).toBe(treeShaOfDir(dir));
  });

  it("uses the commit for a git origin, and the first 12 chars in the tag", () => {
    const sha = treeShaFor(targets(GIT)[0] as Target, "/nowhere");
    expect(sha).toBe("0123456789abcdef");
    expect(imageTag("remote", sha)).toBe("postdated/remote:0123456789ab");
  });

  it("builds with the dir as context, or with no context for git", () => {
    expect(buildArgs("t", "/ctx")).toEqual(["build", "--tag", "t", "--file", "-", "/ctx"]);
    expect(buildArgs("t", undefined)).toEqual(["build", "--tag", "t", "-"]);
  });

  it("helpers: current second and median", () => {
    expect(currentSecond(Date.parse("2026-12-20T10:00:00.999Z"))).toBe("2026-12-20T10:00:00Z");
    expect(median([300, 100, 200])).toBe(200);
    expect(median([100, 200])).toBe(150);
    expect(median([])).toBe(0);
  });
});

describe("prepareAll", () => {
  it("reuses an existing tag, runs 3 frozen placebos and saves the target row", async () => {
    const base = sampleBase();
    const [gym] = targets(LOCAL);
    const tag = imageTag("gym", treeShaFor(gym as Target, base));
    const d = deps({
      existing: [tag],
      results: [
        result({ durationMs: 900 }),
        result({ durationMs: 1200, status: "fail", failures: [{ testId: "flaky", file: null, message: "x" }] }),
        result({ durationMs: 1000 }),
      ],
    });
    const outcomes = await prepareAll([gym as Target], base, d);
    expect(outcomes).toEqual([{ id: "gym", ok: true, treeSha: treeShaFor(gym as Target, base), image: tag }]);
    expect(d.runs.map((r) => r.args[0])).toEqual(["image"]);
    expect(d.probes.map((p) => [p.purpose, p.clock, p.atUtc, p.repetition, p.image])).toEqual([
      ["placebo", "frozen", "2026-12-20T10:00:00Z", 0, tag],
      ["placebo", "frozen", "2026-12-20T10:00:00Z", 1, tag],
      ["placebo", "frozen", "2026-12-20T10:00:00Z", 2, tag],
    ]);
    expect(d.probes[0]?.workdir).toBe(join(base, "sample"));
    expect(d.ledger.getTarget("gym")).toMatchObject({
      image_id: tag,
      suite_ms: 1000,
      excluded_tests_json: '["flaky"]',
      runner: "docker",
    });
    expect(d.ledger.db.prepare("SELECT COUNT(*) AS n FROM probes WHERE purpose = 'placebo'").get()).toEqual({ n: 3 });
    expect(d.lines.join("\n")).toMatch(/reused[\s\S]*1 tests excluded/);
  });

  it("goes on with the next target when one build fails, naming it and the reason", async () => {
    const base = sampleBase();
    const d = deps({ buildFails: ["gym"] });
    const outcomes = await prepareAll(targets(LOCAL, GIT), base, d);
    expect(outcomes).toEqual([
      { id: "gym", ok: false, reason: "image build failed:\nstep 3\nERROR: apt failed" },
      { id: "remote", ok: true, treeSha: "0123456789abcdef", image: "postdated/remote:0123456789ab" },
    ]);
    const builds = d.runs.filter((r) => r.args[0] === "build");
    expect(builds.map((b) => b.args)).toEqual([
      ["build", "--tag", expect.stringMatching(/^postdated\/gym:[0-9a-f]{12}$/), "--file", "-", join(base, "sample")],
      ["build", "--tag", "postdated/remote:0123456789ab", "-"],
    ]);
    expect(builds[1]?.options?.input).toContain("git clone");
    expect(d.lines).toContain("gym: FAILED: image build failed:\nstep 3\nERROR: apt failed");
    expect(d.ledger.getTarget("gym")).toBeUndefined();
    expect(d.ledger.getTarget("remote")).toBeDefined();
  });

  it("fails a target whose placebo is void or timed out", async () => {
    const d = deps({ results: [result(), result({ status: "void", voidReason: "clock proof failed" })] });
    const [outcome] = await prepareAll(targets(GIT), "/nowhere", d);
    expect(outcome).toEqual({ id: "remote", ok: false, reason: "placebo 2 was void: clock proof failed" });
    const t = deps({ results: [result({ status: "timeout" })] });
    expect((await prepareAll(targets(GIT), "/nowhere", t))[0]?.reason).toBe("placebo 1 was timeout");
  });

  it("skips the image for the process runner, and reports thrown errors", async () => {
    const base = sampleBase();
    const d = deps();
    const [ok] = await prepareAll(targets({ ...LOCAL, runner: "process" }), base, d);
    expect(ok?.ok).toBe(true);
    expect(d.runs).toEqual([]);
    expect(d.probes[0]?.image).toBeUndefined();
    expect(d.ledger.getTarget("gym")?.image_id).toBeNull();

    const missing = deps();
    const [bad] = await prepareAll(targets(LOCAL), join(base, "nope"), missing);
    expect(bad?.ok).toBe(false);
    expect(bad?.reason).toMatch(/ENOENT/);
  });
});

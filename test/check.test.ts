import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exitCodeFor, formatCheck } from "../src/check.js";
import { type CommandDeps, main, parseOptions } from "../src/cli.js";
import { type Ledger, openLedger } from "../src/ledger.js";
import type { ProbeRequest, ProbeResult } from "../src/probe.js";
import { imageTag, treeShaOfDir } from "../src/targets.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AT = "2027-03-14T09:30:00Z";

function result(over: Partial<ProbeResult> = {}): ProbeResult {
  return {
    status: "pass",
    tests: 6,
    failed: 0,
    failures: [],
    clockSeen: AT,
    durationMs: 800,
    tail: "",
    startedAt: "2026-12-20T10:00:00.000Z",
    finishedAt: "2026-12-20T10:00:00.800Z",
    ...over,
  };
}

const FAIL = result({
  status: "fail",
  failed: 2,
  failures: [
    {
      testId: "a current pass is valid",
      file: null,
      message: "Expected values to be strictly equal:\n\ntrue !== false",
    },
    { testId: "known flaky", file: null, message: "boom" },
  ],
});

/** A workspace with a config, a local sample, and a ledger the stand-ins share. */
function workspace(opts: { prepared?: boolean; excluded?: string[]; stale?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), "pd-check-"));
  dirs.push(base);
  mkdirSync(join(base, "sample"));
  writeFileSync(join(base, "sample", "a.test.js"), "x");
  const target = {
    id: "gym",
    origin: "local:sample",
    licence: "Apache-2.0",
    baseImage: "node:22-bookworm",
    install: "true",
    test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
  };
  const other = { ...target, id: "other" };
  writeFileSync(join(base, "postdated.config.json"), JSON.stringify({ targets: [target, other] }));
  const dbFile = join(base, "runs", "postdated.db");
  const seed = openLedger(dbFile);
  const tag = imageTag("gym", treeShaOfDir(join(base, "sample")));
  if (opts.prepared !== false) {
    for (const id of ["gym", "other"]) {
      seed.upsertTarget({
        id,
        origin: "local:sample",
        commit_sha: null,
        licence: "Apache-2.0",
        image_id: opts.stale ? "postdated/gym:000000000000" : tag.replace("gym", id),
        suite_ms: 800,
        time_zone: "UTC",
        runner: "docker",
        mirror_repo: null,
        sonar_key: null,
        excluded_tests_json: JSON.stringify(opts.excluded ?? []),
      });
    }
  }
  seed.close();
  return { base, dbFile, tag };
}

function commands(results: ProbeResult[] | ((req: ProbeRequest) => ProbeResult)) {
  const seen: ProbeRequest[] = [];
  const opened: Ledger[] = [];
  const queue = Array.isArray(results) ? [...results] : [];
  const deps: CommandDeps = {
    probe: async (req) => {
      seen.push(req);
      if (typeof results === "function") return results(req);
      const next = queue.shift();
      if (!next) throw new Error("no more results");
      return next;
    },
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    now: () => Date.parse("2026-12-20T10:00:00Z"),
    randomId: () => Math.random().toString(16).slice(2, 10),
    openLedger: (file) => {
      const l = openLedger(file);
      opened.push(l);
      return l;
    },
    sleep: async () => {},
    probePort: async () => ({ state: "free" }),
    writeFile: () => {},
    crew: () => {
      throw new Error("no crew in check tests");
    },
  };
  return { deps, seen, opened };
}

function capture() {
  const io = { out: "", err: "" };
  return {
    io,
    sink: {
      out: (t: string) => {
        io.out += t;
      },
      err: (t: string) => {
        io.err += t;
      },
    },
  };
}

async function check(args: string[], base: string, deps: CommandDeps) {
  const { io, sink } = capture();
  const code = await main(["check", ...args], sink, undefined, base, deps);
  return { code, ...io };
}

describe("postdated check", () => {
  it("exits 0 when every target passes, probing at the instant with purpose check and recording it", async () => {
    const { base, dbFile, tag } = workspace();
    const { deps, seen } = commands([result(), result()]);
    const r = await check(["--date", AT], base, deps);
    expect(r.code).toBe(0);
    expect(seen.map((s) => [s.target.id, s.atUtc, s.purpose, s.clock])).toEqual([
      ["gym", AT, "check", "frozen"],
      ["other", AT, "check", "frozen"],
    ]);
    expect(seen[0]?.image).toBe(tag);
    expect(r.out).toContain(`gym at ${AT} (clock seen ${AT})`);
    expect(r.out).toContain("verdict: PASS, 6 tests");
    const ledger = openLedger(dbFile);
    expect(ledger.db.prepare("SELECT COUNT(*) AS n FROM probes WHERE purpose = 'check'").get()).toEqual({ n: 2 });
    ledger.close();
  });

  it("exits 3 on a failing test, prints it with the first line of its message, hides excluded tests", async () => {
    const { base } = workspace({ excluded: ["known flaky"] });
    const { deps } = commands([FAIL]);
    const r = await check(["--date", AT, "--target", "gym"], base, deps);
    expect(r.code).toBe(3);
    expect(r.out).toContain("  FAIL a current pass is valid: Expected values to be strictly equal:\n");
    expect(r.out).not.toContain("known flaky");
    expect(r.out).toContain("(1 failing test not shown: also failed in the placebo runs)");
    expect(r.out).toContain(`verdict: FAIL, 1 of 6 tests fail on ${AT}`);
  });

  it("passes when the only failures are excluded", async () => {
    const { base } = workspace({ excluded: ["a current pass is valid", "known flaky"] });
    const r = await check(["--date", AT, "--target", "gym"], base, commands([FAIL]).deps);
    expect(r.code).toBe(0);
    expect(r.out).toContain("(2 failing tests not shown");
    expect(r.out).not.toContain("FAIL a current");
  });

  it("exits 1 on void or timeout, even when another target fails", async () => {
    const { base } = workspace();
    const voided = result({ status: "void", clockSeen: null, voidReason: "clock proof failed: asked x, saw nothing" });
    const r = await check(["--date", AT], base, commands([FAIL, voided]).deps);
    expect(r.code).toBe(1);
    expect(r.out).toContain("other at 2027-03-14T09:30:00Z (clock seen none)");
    expect(r.out).toContain("verdict: VOID: clock proof failed");
    const t = await check(["--date", AT, "--target", "gym"], base, commands([result({ status: "timeout" })]).deps);
    expect(t.code).toBe(1);
    expect(t.out).toContain("verdict: TIMEOUT");
  });

  it("turns a day into noon UTC", async () => {
    const { base } = workspace();
    const { deps, seen } = commands(() => result({ clockSeen: "2027-01-01T12:00:00Z" }));
    expect((await check(["--date", "2027-01-01", "--target", "gym"], base, deps)).code).toBe(0);
    expect(seen[0]?.atUtc).toBe("2027-01-01T12:00:00Z");
  });

  it("exits 1 for an unprepared or changed target, and for a probe that throws", async () => {
    const unprepared = workspace({ prepared: false });
    const a = await check(["--date", AT, "--target", "gym"], unprepared.base, commands([]).deps);
    expect(a).toMatchObject({ code: 1 });
    expect(a.out).toContain("gym: not prepared. Run: postdated prepare --target gym");

    const stale = workspace({ stale: true });
    const b = await check(["--date", AT, "--target", "gym"], stale.base, commands([]).deps);
    expect(b.code).toBe(1);
    expect(b.out).toContain("changed since it was prepared");

    const ok = workspace();
    const c = await check(["--date", AT, "--target", "gym"], ok.base, commands([]).deps);
    expect(c.code).toBe(1);
    expect(c.out).toContain("gym: ERROR: no more results");
  });

  it("rejects bad arguments with usage, and closes the ledger", async () => {
    const { base } = workspace();
    const { deps, opened } = commands([]);
    for (const args of [[], ["--date", "soon"], ["--date"], ["--when", "x"], ["--date", AT, "--target", "nope"]]) {
      const r = await check(args, base, deps);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Usage: postdated");
    }
    expect(opened.length).toBe(1);
    expect(() => opened[0]?.db.exec("SELECT 1")).toThrow();
  });

  it("reads --config and reports a broken one", async () => {
    const { base } = workspace();
    writeFileSync(join(base, "bad.json"), JSON.stringify({ targets: [{ id: "x" }] }));
    const r = await check(["--date", AT, "--config", "bad.json"], base, commands([]).deps);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Invalid config");
    expect(r.err).not.toContain("Usage:");
  });
});

describe("postdated prepare", () => {
  it("prepares the chosen target with the stand-ins and exits 0", async () => {
    const { base, dbFile } = workspace({ prepared: false });
    const { deps, seen } = commands(() => result({ clockSeen: "2026-12-20T10:00:00Z" }));
    const { io, sink } = capture();
    expect(await main(["prepare", "--target", "gym"], sink, undefined, base, deps)).toBe(0);
    expect(seen).toHaveLength(3);
    expect(io.out).toContain("all 1 prepared");
    const ledger = openLedger(dbFile);
    expect(ledger.getTarget("gym")).toBeDefined();
    ledger.close();
  });

  it("exits 1 when a target is not prepared, and rejects --date", async () => {
    const { base } = workspace({ prepared: false });
    const { io, sink } = capture();
    const failing = commands(() => result({ status: "void", voidReason: "clock proof failed" })).deps;
    expect(await main(["prepare"], sink, undefined, base, failing)).toBe(1);
    expect(io.out).toContain("not prepared: gym, other");
    expect(await main(["prepare", "--date", AT], sink, undefined, base, failing)).toBe(1);
  });
});

describe("helpers", () => {
  it("exitCodeFor ranks error over fail over pass", () => {
    expect(exitCodeFor([])).toBe(0);
    expect(exitCodeFor(["pass", "fail"])).toBe(3);
    expect(exitCodeFor(["fail", "error", "pass"])).toBe(1);
  });

  it("formatCheck copes with no message and a void without reason", () => {
    const f = formatCheck(
      { id: "x" },
      AT,
      result({ status: "fail", failures: [{ testId: "t", file: null, message: null }] }),
      new Set(),
    );
    expect(f.text).toContain("  FAIL t: \n");
    expect(formatCheck({ id: "x" }, AT, result({ status: "void" }), new Set()).text).toContain("VOID: no reason");
  });

  it("parseOptions", () => {
    expect(parseOptions(["--target", "a", "--date", "2027-01-01"])).toEqual({ target: "a", date: "2027-01-01" });
    expect(() => parseOptions(["--target", "--date"])).toThrow(/Missing value/);
  });

  it("help lists the new commands", async () => {
    const { io, sink } = capture();
    expect(await main(["help"], sink)).toBe(0);
    expect(io.out).toMatch(/prepare \[--target <id>\]/);
    expect(io.out).toMatch(/check --date <day\|instant>/);
  });
});

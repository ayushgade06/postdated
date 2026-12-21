import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type CommandDeps, main, realCommandDeps } from "../src/cli.js";
import type { FixingDeps } from "../src/crew.js";
import { DENIED_TOOLS } from "../src/fixer.js";
import { openLedger } from "../src/ledger.js";
import { makeMirror } from "./git-mirror.js";

const GOOD = {
  bomb_class: "fixed_date",
  root_cause: "The test pass ends on 2027-03-14.",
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

function capture() {
  const seen = { text: "", err: "" };
  return {
    io: {
      out: (t: string) => {
        seen.text += t;
      },
      err: (t: string) => {
        seen.err += t;
      },
    },
    get: () => seen,
  };
}

function setup(o: { mirror?: boolean; status?: string; answer?: object } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pd-clifix-"));
  dirs.push(dir);
  const mirror = makeMirror(dir);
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
          ...(o.mirror === false ? {} : { mirrorRepo: "owner/pd-gym" }),
        },
      ],
      workDir: "work",
    }),
  );
  const ledger = openLedger(join(dir, "runs", "postdated.db"));
  const { bomb } = ledger.saveBomb({
    shiftId: "s1",
    targetId: "gym",
    breakUtc: "2027-03-14T09:30:00Z",
    status: (o.status ?? "confirmed") as never,
    tests: ["a current pass is valid"],
    at: "2026-12-21T00:00:00.000Z",
  });
  ledger.recordProbe(
    {
      id: "p1",
      probe_key: "k1",
      shift_id: "s1",
      target_id: "gym",
      tree_sha: "t",
      at_utc: "2027-03-14T09:30:00Z",
      purpose: "bisect",
      scope: "",
      repetition: 0,
      status: "fail",
      tests: 6,
      failed: 1,
      duration_ms: 1,
      clock_seen: null,
      container_id: null,
      started_at: "x",
      finished_at: "x",
    },
    [{ testId: "a current pass is valid", message: "false !== true" }],
  );
  ledger.close();
  const provider = functionModel({
    id: "anthropic:claude-sonnet-5-5",
    respond: () => ({ content: JSON.stringify(o.answer ?? GOOD), usage: { inputTokens: 500, outputTokens: 50 } }),
  });
  const briefs: string[] = [];
  const fixing: FixingDeps = {
    detective: { env: {}, provider, now: () => 0, randomId: () => "m1" },
    openTirion: async () => ({
      run: async ({ task, args, worktree }) => {
        briefs.push(task);
        const file = join(worktree, "test", "pass.test.js");
        writeFileSync(file, readFileSync(file, "utf8").replace("2027-03-14", "new Date()"));
        writeFileSync(
          args[args.indexOf("--result-file") + 1] as string,
          JSON.stringify({ session_id: "sess_x", effective_restrictions: { deny_patterns: [...DENIED_TOOLS] } }),
        );
        return { status: "succeeded", exitCode: 0, stdout: "", stderr: "", sessionId: "o1" };
      },
      dispose: () => {},
    }),
    env: {},
    url: () => mirror,
  };
  const deps: CommandDeps = {
    ...realCommandDeps,
    fixing: () => fixing,
    traceSink: () => ({ record: () => {} }),
  };
  const fix = async (...extra: string[]) => {
    const c = capture();
    const code = await main(["fix", "--config", config, ...extra], c.io, undefined, dir, deps);
    return { code, out: c.get().text, err: c.get().err };
  };
  return { dir, bombId: bomb.id, fix, briefs };
}

describe("postdated fix", () => {
  it("diagnoses, runs one try and exits 0 with a diff on disk", async () => {
    const s = setup();
    const r = await s.fix("--bomb", s.bombId);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain('"bomb_class": "fixed_date"');
    expect(r.out).toContain(`detective    hands ${s.bombId} to fixer: fixed date, inside a test`);
    expect(r.out).toContain(`fixer        ${s.bombId} try 1: 2 lines changed in 1 file`);
    const diff = /diff: (.+)/.exec(r.out)?.[1] as string;
    expect(readFileSync(diff.trim(), "utf8")).toContain("new Date()");
    expect(s.briefs[0]).toContain("false !== true");
    const ledger = openLedger(join(s.dir, "runs", "postdated.db"));
    try {
      expect(ledger.getBomb(s.bombId)?.status).toBe("fixing");
      expect(ledger.attemptsOf(s.bombId)).toHaveLength(1);
    } finally {
      ledger.close();
    }
    // A second run reuses the diagnosis and makes try 2.
    const again = await s.fix("--bomb", s.bombId);
    expect(again.out).toContain(`${s.bombId} try 2:`);
  }, 60_000);

  it("stops after the diagnosis with --diagnose-only", async () => {
    const s = setup();
    const r = await s.fix("--bomb", s.bombId, "--diagnose-only");
    expect(r.code).toBe(0);
    expect(s.briefs).toEqual([]);
  }, 60_000);

  it("exits 1 for a bomb that is not confirmed, unknown, without a mirror, or parked by the Detective", async () => {
    expect((await setup({ status: "dismissed" }).fix("--bomb", "x")).code).toBe(1);
    const dismissed = setup({ status: "dismissed" });
    const r = await dismissed.fix("--bomb", dismissed.bombId);
    expect(r.err).toContain("only a confirmed bomb is fixed");
    const noMirror = setup({ mirror: false });
    const nm = await noMirror.fix("--bomb", noMirror.bombId);
    expect(nm.code).toBe(1);
    expect(nm.err).toContain("has no mirrorRepo");
    const parked = setup({ answer: { ...GOOD, strategy: "park" } });
    expect((await parked.fix("--bomb", parked.bombId)).code).toBe(1);
    expect((await parked.fix()).err).toContain("fix needs --bomb");
  }, 60_000);
});

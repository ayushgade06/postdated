import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { traceOf } from "../src/api.js";
import { futureAgiOn, readTraceFile, summarizeTrace } from "../src/tracing.js";
import { type Fixture, fixtureConfig, fixtureLedger, SHIFT } from "./ledger-fixture.js";

const BRIEF = "You fix one such time bomb. SECRET-BRIEF-TEXT";
const RECORDS = [
  {
    kind: "run.started",
    timestamp: "2026-12-28T03:45:34.424Z",
    runId: "job-1",
    data: { agentId: "crew-diagnose", targetId: "gym", subject: "bdeb118" },
  },
  { kind: "run.started", timestamp: "2026-12-28T03:45:35.000Z", runId: "run-d", data: { agentId: "detective" } },
  {
    kind: "model.requested",
    timestamp: "2026-12-28T03:45:35.100Z",
    runId: "run-d",
    data: { model: "anthropic:claude-sonnet-5-5" },
  },
  {
    kind: "model.responded",
    timestamp: "2026-12-28T03:45:37.000Z",
    runId: "run-d",
    data: { usage: { inputTokens: 1887, outputTokens: 189 } },
  },
  { kind: "run.finished", timestamp: "2026-12-28T03:45:37.500Z", runId: "run-d", data: { status: "ok" } },
  {
    kind: "run.finished",
    timestamp: "2026-12-28T03:45:37.728Z",
    runId: "job-1",
    data: { agentId: "crew-diagnose", outcome: "diagnosed", durationMs: 3304 },
  },
  {
    kind: "subagent.started",
    timestamp: "2026-12-28T03:46:19.223Z",
    runId: "sub-1",
    data: {
      profileName: "Tirion",
      cwd: "C:\\Temp\\postdated-work\\gym\\bdeb118",
      taskPreview: BRIEF,
      args: ["--prompt", "-"],
    },
  },
  {
    kind: "agent.task.delegated",
    timestamp: "2026-12-28T03:46:19.224Z",
    runId: "sub-1",
    data: { task: { objective: BRIEF } },
  },
  {
    kind: "subagent.finished",
    timestamp: "2026-12-28T03:46:47.739Z",
    runId: "sub-1",
    data: { status: "succeeded", exitCode: 0, durationMs: 28516, evidence: { stdoutPreview: BRIEF } },
  },
  {
    kind: "run.started",
    timestamp: "2026-12-28T03:47:00.000Z",
    runId: "job-2",
    data: { agentId: "crew-fix", targetId: "gym", subject: "b000001" },
  },
  {
    kind: "run.failed",
    timestamp: "2026-12-28T03:47:00.160Z",
    runId: "job-2",
    data: { status: "error", outcome: "StoreKeyError" },
  },
  { kind: "run.started", timestamp: "2026-12-28T07:00:00.000Z", runId: "run-e", data: { agentId: "editor" } },
  "not a record",
];

const dirs: string[] = [];
const fixtures: Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.ledger.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("summarizeTrace", () => {
  it("lists crew jobs, the Detective, Tirion and the Editor in time order, with tokens and cost", () => {
    const steps = summarizeTrace(RECORDS);
    expect(steps).toEqual([
      {
        at: "2026-12-28T03:45:34.424Z",
        agent: "crew job: diagnose",
        subject: "gym bdeb118",
        outcome: "diagnosed",
        durationMs: 3304,
        tokens: null,
        costUsd: null,
      },
      {
        at: "2026-12-28T03:45:35.000Z",
        agent: "Detective",
        subject: "–",
        outcome: "ok",
        durationMs: 2500,
        tokens: 2076,
        costUsd: (1887 * 2 + 189 * 10) / 1e6,
      },
      {
        at: "2026-12-28T03:46:19.223Z",
        agent: "Tirion",
        subject: "bdeb118",
        outcome: "succeeded (exit 0)",
        durationMs: 28516,
        tokens: null,
        costUsd: null,
      },
      {
        at: "2026-12-28T03:47:00.000Z",
        agent: "crew job: fix",
        subject: "gym b000001",
        outcome: "StoreKeyError",
        durationMs: 160,
        tokens: null,
        costUsd: null,
      },
      {
        at: "2026-12-28T07:00:00.000Z",
        agent: "Editor",
        subject: "–",
        outcome: "running",
        durationMs: null,
        tokens: null,
        costUsd: null,
      },
    ]);
    expect(JSON.stringify(steps)).not.toContain("SECRET-BRIEF-TEXT");
    expect(JSON.stringify(steps)).not.toContain("Temp");
  });

  it("reads a whole file, a file cut off by a crash, and no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "pd-trace-"));
    dirs.push(dir);
    const whole = join(dir, "whole.json");
    writeFileSync(whole, JSON.stringify(RECORDS.slice(0, 2)));
    expect(readTraceFile(whole)).toHaveLength(2);
    const cut = join(dir, "cut.json");
    writeFileSync(cut, `[\n${JSON.stringify(RECORDS[0])},\n${JSON.stringify(RECORDS[5])},\n{"kind":"run.sta`);
    expect(summarizeTrace(readTraceFile(cut))).toHaveLength(1);
    const odd = join(dir, "odd.json");
    writeFileSync(odd, "{}");
    expect(readTraceFile(odd)).toEqual([]);
    expect(readTraceFile(join(dir, "missing.json"))).toEqual([]);
  });

  it("knows whether Future AGI is on from its keys", () => {
    expect(futureAgiOn({})).toBe(false);
    expect(futureAgiOn({ FI_API_KEY: "a", FI_SECRET_KEY: "b" })).toBe(true);
  });
});

describe("the trace route", () => {
  it("serves the steps and the Future AGI line of the shift", () => {
    const f = fixtureLedger();
    fixtures.push(f);
    const ctx = { ledger: f.ledger, config: fixtureConfig(), dataDir: f.dataDir };
    expect(traceOf(ctx, SHIFT)).toEqual({ shift: SHIFT, steps: [], futureAgi: null });
    writeFileSync(join(f.dataDir, SHIFT, "trace.json"), JSON.stringify(RECORDS));
    f.ledger.addEvent({ shiftId: SHIFT, level: "info", kind: "trace.sink", message: "x", data: { futureAgi: false } });
    const t = traceOf(ctx, SHIFT);
    expect(t.steps).toHaveLength(5);
    expect(t.futureAgi).toBe(false);
  });
});

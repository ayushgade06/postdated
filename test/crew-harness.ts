import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceEvent } from "@future-agi/omega-core";
import { type Config, parseConfig } from "../src/config.js";
import {
  type CrewDeps,
  type FixingDeps,
  type ProcFs,
  runShift,
  type Shared,
  type ShiftOptions,
  type Timings,
} from "../src/crew.js";
import { type Ledger, openLedger } from "../src/ledger.js";
import { attachEventLog } from "../src/nightlog.js";
import type { ProbeRequest, ProbeResult } from "../src/probe.js";
import { CREW_QUEUE_FILE, openQueue, type Queue } from "../src/queue.js";
import { PortInUseError } from "../src/server.js";
import type { PrepareOutcome } from "../src/targets.js";

export const START = Date.parse("2026-12-20T20:00:00Z");

export function result(req: ProbeRequest, over: Partial<ProbeResult> = {}): ProbeResult {
  return {
    status: "pass",
    tests: 6,
    failed: 0,
    failures: [],
    clockSeen: req.atUtc,
    durationMs: 1000,
    containerId: `pd-${req.shiftId}-3f2a9c1e`,
    tail: "",
    startedAt: "2026-12-20T20:00:00.000Z",
    finishedAt: "2026-12-20T20:00:01.000Z",
    ...over,
  };
}

export function failing(req: ProbeRequest, ids: string[]): ProbeResult {
  return result(req, {
    status: "fail",
    failed: ids.length,
    failures: ids.map((testId) => ({ testId, file: null, message: "boom" })),
  });
}

export interface WorldOptions {
  probe?: (req: ProbeRequest, w: World) => ProbeResult | Promise<ProbeResult>;
  prepareFails?: string[];
  excluded?: string[];
  freeBytes?: (path: string) => Promise<number>;
  platform?: NodeJS.Platform;
  procfs?: ProcFs;
  run?: CrewDeps["run"];
  portBusy?: boolean;
  timings?: Partial<Timings>;
  limits?: Record<string, number>;
  runner?: "docker" | "process";
  /** Gives gym a mirror, so its bombs are fixed. */
  mirrorRepo?: string;
  fixing?: FixingDeps;
}

export interface World {
  base: string;
  dataDir: string;
  config: Config;
  ledger: Ledger;
  clock: { t: number };
  probes: ProbeRequest[];
  trace: TraceEvent[];
  out: string[];
  runs: string[][];
  signal: (() => void) | undefined;
  queue: Queue;
  crewQueue: Queue;
  deps: CrewDeps;
  shift(o: Partial<ShiftOptions>, shared?: Shared): ReturnType<typeof runShift>;
  nightLog(shiftId: string): string;
  stopFile: string;
  close(): void;
}

const worlds: World[] = [];

export function closeWorlds(): void {
  for (const w of worlds.splice(0)) w.close();
}

export function world(o: WorldOptions = {}): World {
  const base = mkdtempSync(join(tmpdir(), "pd-crew-"));
  const runner = o.runner ?? "docker";
  const target = (id: string) => ({
    id,
    origin: "local:sample",
    licence: "Apache-2.0",
    baseImage: "node:22-bookworm",
    install: "true",
    runner,
    test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
    ...(o.mirrorRepo && id === "gym" ? { mirrorRepo: o.mirrorRepo } : {}),
  });
  const config = parseConfig({
    targets: [target("gym"), target("other")],
    limits: o.limits ?? {},
    workDir: join(base, "work"),
  });
  const dataDir = join(base, "runs");
  const ledger = openLedger(join(dataDir, "postdated.db"));
  attachEventLog(ledger, dataDir);
  const clock = { t: START };
  const queue = openQueue({ dataDir, tenants: ["gym", "other"], now: () => clock.t });
  const crewQueue = openQueue({ dataDir, tenants: ["gym", "other"], now: () => clock.t, file: CREW_QUEUE_FILE });
  const w = {
    base,
    dataDir,
    config,
    ledger,
    clock,
    probes: [] as ProbeRequest[],
    trace: [] as TraceEvent[],
    out: [] as string[],
    runs: [] as string[][],
    signal: undefined as (() => void) | undefined,
    queue,
    crewQueue,
    stopFile: join(dataDir, "stop.request"),
  } as World;
  const deps: CrewDeps = {
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
      await new Promise((done) => setImmediate(done));
    },
    freeBytes: o.freeBytes ?? (async () => 100 * 1024 ** 3),
    probe: async (req) => {
      w.probes.push(req);
      await new Promise((done) => setImmediate(done)); // a real probe always waits on I/O
      return o.probe ? o.probe(req, w) : result(req);
    },
    prepare: async (t, _baseDir, ledger): Promise<PrepareOutcome> => {
      if (o.prepareFails?.includes(t.id)) return { id: t.id, ok: false, reason: "image build failed:\nstep 3" };
      ledger.upsertTarget({
        id: t.id,
        origin: t.origin,
        commit_sha: null,
        licence: t.licence,
        image_id: `postdated/${t.id}:tree`,
        suite_ms: 1369,
        time_zone: t.timeZone,
        runner: t.runner,
        mirror_repo: null,
        sonar_key: null,
        excluded_tests_json: JSON.stringify(o.excluded ?? []),
      });
      // One placebo at the start of the night, as `prepare` records them: the bisector's last resort for `lo`.
      const placeboAt = new Date(START).toISOString().replace(".000Z", "Z");
      ledger.recordProbe(
        {
          id: `placebo-${t.id}`,
          probe_key: `${t.id}|tree|${placeboAt}|UTC||placebo`,
          shift_id: "prepare",
          target_id: t.id,
          tree_sha: "tree",
          at_utc: placeboAt,
          purpose: "placebo",
          scope: "",
          repetition: 0,
          status: "pass",
          tests: 6,
          failed: 0,
          duration_ms: 1000,
          clock_seen: placeboAt,
          container_id: null,
          started_at: placeboAt,
          finished_at: placeboAt,
        },
        [],
      );
      return { id: t.id, ok: true, treeSha: "tree", image: `postdated/${t.id}:tree` };
    },
    run:
      o.run ??
      (async (command, args) => {
        w.runs.push([command, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      }),
    randomId: (() => {
      let n = 0;
      return () => `id${++n}`;
    })(),
    platform: o.platform ?? "win32",
    procfs: o.procfs ?? { pids: () => [], read: () => undefined, killGroup: () => {} },
    fileExists: existsSync,
    removeFile: (p) => rmSync(p, { force: true }),
    writeFile: (p, text) => writeFileSync(p, text),
    onSignal: (handler) => {
      w.signal = handler;
      return () => {
        w.signal = undefined;
      };
    },
    startServer: async (port) => {
      if (o.portBusy) throw new PortInUseError(port);
      return { port, close: async () => {} };
    },
    openQueue: (q) => ({ ...(q.file === CREW_QUEUE_FILE ? crewQueue : queue), close: () => {} }),
    out: (line) => w.out.push(line),
    traceSink: () => ({ record: (e) => void w.trace.push(e) }),
    ...(o.fixing ? { fixing: o.fixing } : {}),
    timings: {
      heartbeatMs: 300_000,
      tickMs: 2_000,
      idleMs: 1_000,
      diskRetryMs: 60_000,
      stopGraceMs: 30_000,
      renewMs: 60_000,
      ...o.timings,
    },
  };
  w.deps = deps;
  w.shift = (opts, shared) =>
    runShift({ config, baseDir: base, ledger }, { hours: 1, untilDone: true, ...opts }, deps, shared);
  w.nightLog = (shiftId) => readFileSync(join(dataDir, shiftId, "night-shift.log"), "utf8");
  w.close = () => {
    queue.close();
    crewQueue.close();
    ledger.close();
    rmSync(base, { recursive: true, force: true });
  };
  worlds.push(w);
  return w;
}

/** Each night-log line without its local `HH:MM  ` time. */
export function logLines(text: string): string[] {
  return text
    .trim()
    .split("\n")
    .map((l) => l.slice(7));
}

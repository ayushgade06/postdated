import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { TraceSink } from "@future-agi/omega-core";
import { z } from "zod";
import type { DetectiveDeps } from "./agents.js";
import { shiftBombNumbers } from "./api.js";
import { AbortedStep, deadJobCheck, handOffDay, type Prepared, type ProbeAsk, runStep, type Seen } from "./bisector.js";
import { DEFAULT_WINDOW_DAYS, riskyDays, sweepOrder, windowDays } from "./calendar.js";
import { type ChainServices, runChainStep } from "./chain.js";
import { type Config, ConfigError, type Target, workDirOf } from "./config.js";
import type { Supervised } from "./fixer.js";
import { type Ledger, type ProbeRow, probeKey, type ShiftRow } from "./ledger.js";
import type { Who } from "./nightlog.js";
import { count, type NightLog, openNightLog, plural, zoneName } from "./nightlog.js";
import { instantFromDay, type ProbeRequest, type ProbeResult } from "./probe.js";
import {
  CREW,
  CREW_QUEUE_FILE,
  type LeasedWork,
  type Priority,
  type Queue,
  type QueueOptions,
  SWEEP,
  type SweepPayload,
  sweepPayloadSchema,
} from "./queue.js";
import { nextLocalTime, reportFiles, writeReport } from "./report.js";
import { type Health, type LockServer, PortInUseError, type ServerApi } from "./server.js";
import type { SonarClient } from "./sonar.js";
import { localPath, type PrepareOutcome, type RunFn, record } from "./targets.js";
import { futureAgiOn, jobSpan, tracedFileSink } from "./tracing.js";

/** The Detective and Tirion: present in a real crew, absent in most tests (then no bomb is handed on). */
export interface FixingDeps {
  detective: DetectiveDeps;
  openTirion: (storeFile: string, trace: TraceSink) => Promise<Supervised>;
  env: Record<string, string | undefined>;
  url?: (mirrorRepo: string) => string;
  /** The gatekeeper: present, a diff goes through the time gate, the mirror and SonarQube. */
  gating?: { sonar: SonarClient | undefined };
}

export const STOP_FILE = "stop.request";
/** Two void or timeout probes and the day stays void. */
export const MAX_VOIDS = 2;
export const VOID_RETRY_MS = 60_000;
/** A crew probe that was void is run again under the next repetition slot, this far on (same instant, same scope). */
export const VOID_SLOT = 100;
/** Void slots tried for one crew probe across every retry of its step. */
export const MAX_SLOTS = 10;

export interface Timings {
  heartbeatMs: number;
  /** How often the stop file, the end time and `--until-done` are checked. */
  tickMs: number;
  /** Wait after an empty lease. */
  idleMs: number;
  diskRetryMs: number;
  stopGraceMs: number;
  renewMs: number;
}

export const DEFAULT_TIMINGS: Timings = {
  heartbeatMs: 5 * 60_000,
  tickMs: 2_000,
  idleMs: 1_000,
  diskRetryMs: 60_000,
  stopGraceMs: 30_000,
  renewMs: 15_000,
};

/** What the night touches in the outside world, so tests can pass stand-ins. */
export interface CrewDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  freeBytes: (path: string) => Promise<number>;
  probe: (req: ProbeRequest) => Promise<ProbeResult>;
  prepare: (target: Target, baseDir: string, ledger: Ledger, out: (line: string) => void) => Promise<PrepareOutcome>;
  run: RunFn;
  randomId: () => string;
  platform: NodeJS.Platform;
  procfs: ProcFs;
  fileExists: (path: string) => boolean;
  removeFile: (path: string) => void;
  writeFile: (path: string, text: string) => void;
  onSignal: (handler: () => void) => () => void;
  startServer: (port: number, health: () => Health, api?: ServerApi) => Promise<LockServer>;
  openQueue: (o: QueueOptions) => Queue;
  out: (line: string) => void;
  timings: Timings;
  fixing?: FixingDeps;
  /** The crew's trace sink for a file; a file sink teed to Future AGI by default. */
  traceSink?: (file: string) => TraceSink;
}

/** Linux `/proc`, read only to make sure a process group is still one of our probes before it is killed. */
export interface ProcFs {
  pids: () => number[];
  read: (path: string) => string | undefined;
  killGroup: (pgid: number) => void;
}

export interface ShiftOptions {
  hours: number;
  days?: number | undefined;
  targets?: string[] | undefined;
  workers?: number | undefined;
  untilDone: boolean;
  port?: number | undefined;
  /** A fixed id (the nightly's `night-<date>`); otherwise the newest shift is resumed or `s-<UTC>` is made. */
  shiftId?: string | undefined;
  /** Kept in the shift's `config_json` (the nightly's due time). */
  extra?: Record<string, string> | undefined;
  /** The command a person typed: written as one `manual` event once the shift is known. */
  manual?: { command: string; options: Record<string, unknown> } | undefined;
  /** `HH:MM` host time: the morning report is written then, even mid-sweep. Unset, no report is written. */
  reportAt?: string | undefined;
}

export interface Shared {
  server?: LockServer;
  queue?: Queue;
  health?: { shift: string | null; lastHeartbeat: string | null };
  /** Called once the shift row exists (created, resumed or found already over). */
  onShift?: (shiftId: string) => void;
}

export interface ShiftOutcome {
  code: number;
  shiftId?: string;
  status?: "finished" | "stopped" | "busy";
}

export const shiftConfigSchema = z.object({
  firstDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  days: z.number().int().positive(),
  targets: z.array(z.string().min(1)).min(1),
  workers: z.number().int().positive(),
  dueAt: z.string().optional(),
});
export type ShiftConfig = z.infer<typeof shiftConfigSchema>;

// ---------------------------------------------------------------- pure helpers

/** First 8 hex of sha256 of the absolute data folder: the `postdated.home` label. */
export function homeLabel(dataDir: string): string {
  return createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 8);
}

export function newShiftId(nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  return `s-${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}`;
}

export function shiftEnd(shift: Pick<ShiftRow, "started_at" | "planned_hours">): number {
  return Date.parse(shift.started_at) + shift.planned_hours * 3_600_000;
}

/** Each day of the window with its band: risky days high, every seventh day normal, the rest low. */
export function sweepJobs(firstDay: string, days: number): { day: string; priority: Priority }[] {
  const all = windowDays(firstDay, days);
  if (all.length === 0) return [];
  const risky = new Set(riskyDays(all[0] as string, all[all.length - 1] as string));
  const seventh = new Set(all.filter((_, i) => i % 7 === 0));
  return sweepOrder(firstDay, days).map((day) => ({
    day,
    priority: risky.has(day) ? "high" : seventh.has(day) ? "normal" : "low",
  }));
}

export function parseExcluded(json: string | null | undefined): Set<string> {
  try {
    const value: unknown = JSON.parse(json ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

/** Kills nothing that is not ours: the group leader runs our probe script, or a member carries our probe env. */
export function isOurProbeGroup(pgid: number, proc: ProcFs): boolean {
  const leader = proc.read(`/proc/${pgid}/cmdline`);
  if (leader !== undefined) return leader.includes("PD_CLOCK");
  for (const pid of proc.pids()) {
    const stat = proc.read(`/proc/${pid}/stat`);
    const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields?.[2]) !== pgid) continue;
    const env = proc.read(`/proc/${pid}/environ`) ?? "";
    if (env.includes("FAKETIME=") && /TMPDIR=[^\0]*pd-probe-/.test(env)) return true;
  }
  return false;
}

function firstLine(text: string | undefined): string {
  return (text ?? "").trim().split("\n")[0]?.trim() ?? "";
}

function shortContainer(id: string | null): string {
  if (!id) return "no container";
  return `container ${id.split("-").at(-1)}`;
}

// ---------------------------------------------------------------- leftovers

export async function removeLeftovers(
  ledger: Ledger,
  home: string,
  useDocker: boolean,
  deps: Pick<CrewDeps, "run" | "platform" | "procfs">,
): Promise<{ containers: number; groups: number; dockerError?: string }> {
  let containers = 0;
  let dockerError: string | undefined;
  if (useDocker) {
    const ps = await deps.run("docker", ["ps", "-aq", "--filter", `label=postdated.home=${home}`]);
    const ids = ps.stdout.split(/\s+/).filter((id) => /^[0-9a-f]{6,64}$/.test(id));
    if (ps.code !== 0) dockerError = firstLine(ps.stderr) || "docker ps failed";
    else if (ids.length > 0) {
      const rm = await deps.run("docker", ["rm", "-f", ...ids]);
      if (rm.code === 0) containers = ids.length;
      else dockerError = firstLine(rm.stderr) || "docker rm failed";
    }
  }
  let groups = 0;
  for (const row of ledger.listProcs()) {
    if (deps.platform === "linux" && isOurProbeGroup(row.pgid, deps.procfs)) {
      deps.procfs.killGroup(row.pgid);
      groups++;
    }
    ledger.removeProc(row.pgid);
  }
  return { containers, groups, ...(dockerError ? { dockerError } : {}) };
}

// ---------------------------------------------------------------- shift row

interface Resolved {
  shift: ShiftRow;
  config: ShiftConfig;
  resumed: boolean;
}

function resolveShift(ledger: Ledger, config: Config, o: ShiftOptions, nowMs: number): Resolved | { done: ShiftRow } {
  const candidate = o.shiftId ? ledger.getShift(o.shiftId) : ledger.newestShift();
  if (candidate && candidate.status !== "finished" && nowMs < shiftEnd(candidate)) {
    const parsed = shiftConfigSchema.safeParse(JSON.parse(candidate.config_json));
    if (!parsed.success) throw new ConfigError(`Shift ${candidate.id} has a broken config_json`);
    const restarts = candidate.restarts + 1;
    ledger.updateShift(candidate.id, { status: "running", restarts });
    return { shift: { ...candidate, status: "running", restarts }, config: parsed.data, resumed: true };
  }
  if (o.shiftId && candidate) {
    if (candidate.status !== "finished") {
      ledger.updateShift(candidate.id, { status: "finished", ended_at: new Date(nowMs).toISOString() });
    }
    return { done: candidate };
  }
  const ids = o.targets && o.targets.length > 0 ? o.targets : config.targets.map((t) => t.id);
  const shiftConfig: ShiftConfig = {
    firstDay: new Date(nowMs).toISOString().slice(0, 10),
    days: o.days ?? DEFAULT_WINDOW_DAYS,
    targets: [...new Set(ids)],
    workers: o.workers ?? config.limits.workers,
    ...o.extra,
  };
  const shift: ShiftRow = {
    id: o.shiftId ?? newShiftId(nowMs),
    started_at: new Date(nowMs).toISOString(),
    ended_at: null,
    planned_hours: o.hours,
    status: "running",
    restarts: 0,
    config_json: JSON.stringify(shiftConfig),
  };
  ledger.insertShift(shift);
  return { shift, config: shiftConfig, resumed: false };
}

// ---------------------------------------------------------------- the night

/** Runs (or resumes) one shift to its end, a stop, or `--until-done`. Returns the exit code. */
export async function runShift(
  ctx: { config: Config; baseDir: string; ledger: Ledger },
  o: ShiftOptions,
  deps: CrewDeps,
  shared: Shared = {},
): Promise<ShiftOutcome> {
  const { config, baseDir, ledger } = ctx;
  const t = deps.timings;
  const dataDir = resolve(baseDir, config.dataDir);
  const stopFile = resolve(dataDir, STOP_FILE);
  for (const id of o.targets ?? []) {
    if (!config.targets.some((x) => x.id === id)) {
      throw new ConfigError(`No target ${id} in the config (have: ${config.targets.map((x) => x.id).join(", ")})`);
    }
  }
  if (o.hours > config.limits.hours) {
    throw new ConfigError(`--hours ${o.hours} is above limits.hours (${config.limits.hours}) in the config`);
  }

  // 1. Lock.
  const health = shared.health ?? { shift: null, lastHeartbeat: null };
  let server = shared.server;
  if (!server) {
    try {
      server = await deps.startServer(o.port ?? config.port, () => ({ ok: true, ...health }), {
        ledger,
        config,
        dataDir,
      });
    } catch (error) {
      if (error instanceof PortInUseError) {
        deps.out(error.message);
        return { code: 1, status: "busy" };
      }
      throw error;
    }
  }
  const ownServer = !shared.server;

  let queue: Queue | undefined;
  let crewQueue: Queue | undefined;
  let trace: TraceSink | undefined;
  let tirion: Promise<Supervised> | undefined;
  let signalled = false;
  let reporting: Promise<void> | undefined;
  const offSignal = deps.onSignal(() => {
    signalled = true;
  });
  try {
    // 2. Leftovers.
    const home = homeLabel(dataDir);
    const useDocker = config.targets.some((x) => x.runner === "docker");
    const left = await removeLeftovers(ledger, home, useDocker, deps);

    // 3. Shift.
    const nowMs = deps.now();
    const resolved = resolveShift(ledger, config, o, nowMs);
    if ("done" in resolved) {
      shared.onShift?.(resolved.done.id);
      deps.out(`Shift ${resolved.done.id} is already over.`);
      return { code: 0, shiftId: resolved.done.id, status: "finished" };
    }
    const { shift, config: sc, resumed } = resolved;
    const shiftId = shift.id;
    const endMs = shiftEnd(shift);
    health.shift = shiftId;
    shared.onShift?.(shiftId);
    if (o.manual) ledger.addManual(o.manual.command, o.manual.options);
    const log: NightLog = openNightLog(dataDir, shiftId, deps.now, deps.out);
    const say = (who: Who, what: string, kind: string, data?: Record<string, unknown>) => {
      const targetId = typeof data?.targetId === "string" ? data.targetId : undefined;
      ledger.addEvent({
        shiftId,
        at: new Date(deps.now()).toISOString(),
        level: "info",
        kind,
        message: what,
        data,
        ...(targetId ? { targetId } : {}),
      });
      log.line(who, what);
    };
    const warn = (message: string, data?: Record<string, unknown>) => {
      ledger.addEvent({ shiftId, at: new Date(deps.now()).toISOString(), level: "warn", kind: "warn", message, data });
      deps.out(`warning: ${message}`);
    };
    const heartbeat = (busy: number) => {
      const s = ledger.shiftStats(shiftId);
      const b = shiftBombNumbers(ledger, shiftId);
      const at = new Date(deps.now()).toISOString();
      health.lastHeartbeat = at;
      say(
        "system",
        `heartbeat: ${count(s.decided)} of ${count(s.days)} days decided, ${count(s.failing)} failing, ` +
          `${count(s.void)} void, ${plural(busy, "traveller")} busy, ${plural(b.confirmed, "bomb")} confirmed, ` +
          `${count(b.dismissed)} dismissed`,
        "heartbeat",
        { ...s, busy, bombs: b },
      );
    };
    const endText = new Date(endMs).toISOString();
    const zone = zoneName(nowMs);
    if (resumed) {
      say(
        "system",
        `shift ${shiftId} resumed (restart ${shift.restarts}), ends ${endText} (times here are ${zone})`,
        "shift.resume",
        { restarts: shift.restarts },
      );
      const s = ledger.shiftStats(shiftId);
      say(
        "system",
        `back on. ${count(s.decided + s.void)} days kept, ${count(s.repeated)} repeated, ${count(s.interrupted)} interrupted days run again`,
        "shift.back",
        { kept: s.decided + s.void, repeated: s.repeated, interrupted: s.interrupted },
      );
    } else {
      say(
        "system",
        `shift ${shiftId} started: ${sc.targets.join(", ")}, ${plural(sc.days, "day")} from ${sc.firstDay}, ` +
          `${plural(sc.workers, "worker")}, ends ${endText} (times here are ${zone})`,
        "shift.start",
        { ...sc, plannedHours: shift.planned_hours },
      );
    }
    if (left.containers > 0 || left.groups > 0) {
      say(
        "system",
        `removed ${plural(left.containers, "leftover container")} and ${plural(left.groups, "probe process group")}`,
        "leftovers",
        left,
      );
    }
    if (left.dockerError) warn(`could not look for leftover containers: ${left.dockerError}`);
    heartbeat(0);
    let nextBeat = deps.now() + t.heartbeatMs;
    const beatWhenDue = (busy: number) => {
      if (deps.now() < nextBeat) return;
      heartbeat(busy);
      nextBeat = deps.now() + t.heartbeatMs;
    };

    // 4. Targets. Preparing one takes minutes: the heartbeat goes on meanwhile.
    const prepareBeating = async (target: Target): Promise<PrepareOutcome> => {
      const beating = setInterval(() => {
        try {
          beatWhenDue(0);
        } catch (error) {
          deps.out(`warning: heartbeat: ${(error as Error).message}`);
        }
      }, t.tickMs);
      try {
        return await deps.prepare(target, baseDir, ledger, deps.out);
      } finally {
        clearInterval(beating);
      }
    };
    const prepared = new Map<string, Prepared>();
    for (const id of sc.targets) {
      const target = config.targets.find((x) => x.id === id);
      if (!target) {
        say("system", `${id} skipped for this shift: no longer in the config`, "target.skip", { targetId: id });
        continue;
      }
      const outcome = await prepareBeating({ ...target });
      const row = ledger.getTarget(id);
      if (!outcome.ok || !outcome.treeSha || !row) {
        const reason = firstLine(outcome.reason) || "not prepared";
        say("system", `${id} skipped for this shift: ${reason}`, "target.skip", { targetId: id, reason });
        continue;
      }
      const excluded = parseExcluded(row.excluded_tests_json);
      prepared.set(id, {
        target,
        treeSha: outcome.treeSha,
        image: outcome.image,
        workdir: localPath(target, baseDir),
        excluded,
      });
      say(
        "system",
        `${id} prepared: suite ${count(row.suite_ms ?? 0)} ms, ${plural(excluded.size, "excluded test")}`,
        "target.ready",
        { targetId: id, suiteMs: row.suite_ms, excluded: excluded.size },
      );
    }

    // 5. Jobs.
    queue = shared.queue ?? deps.openQueue({ dataDir, tenants: config.targets.map((x) => x.id) });
    crewQueue = deps.openQueue({ dataDir, tenants: config.targets.map((x) => x.id), file: CREW_QUEUE_FILE });
    const reclaimed = queue.reclaimOrphans(SWEEP) + crewQueue.reclaimOrphans(CREW);
    if (reclaimed > 0) {
      ledger.addEvent({
        shiftId,
        level: "info",
        kind: "reclaimed",
        message: `${reclaimed} leases of a crew that stopped`,
      });
    }
    for (const id of prepared.keys()) {
      for (const job of sweepJobs(sc.firstDay, sc.days)) {
        queue.enqueueSweep({ shiftId, targetId: id, day: job.day }, job.priority);
      }
    }

    // 6. Workers.
    const q = queue;
    const crewQ = crewQueue;
    let leasing = true;
    let diskPaused = false;
    let diskUnreadable = false;
    const running = new Set<AbortController>();
    let busy = 0;

    const settle = (what: string, act: () => void) => {
      try {
        act();
      } catch (error) {
        warn(`${what}: ${(error as Error).message}`);
      }
    };

    const diskOk = async (): Promise<boolean> => {
      let free: number;
      try {
        free = await deps.freeBytes(dataDir);
      } catch {
        if (!diskUnreadable) warn(`cannot read free space at ${dataDir}; going on`);
        diskUnreadable = true;
        return true;
      }
      const gb = (free / 1024 ** 3).toFixed(1);
      if (free < config.limits.minFreeGb * 1024 ** 3) {
        if (!diskPaused) {
          say("system", `disk: ${gb} GB free, below ${config.limits.minFreeGb} GB. Leasing paused`, "disk.pause", {
            freeBytes: free,
          });
        }
        diskPaused = true;
        return false;
      }
      if (diskPaused) say("system", `disk: ${gb} GB free again. Leasing resumed`, "disk.resume", { freeBytes: free });
      diskPaused = false;
      return true;
    };

    /** Writes the day's verdict; returns the ids of its failing tests when the day fails. */
    const recordDay = (p: SweepPayload, probe: ProbeRow | undefined, kept: boolean, prep: Prepared): string[] => {
      const failing = probe ? ledger.failuresOf(probe.id).filter((f) => !prep.excluded.has(f.testId)) : [];
      const state =
        !probe || probe.status === "void" || probe.status === "timeout"
          ? "void"
          : probe.status === "fail" && failing.length > 0
            ? "fail"
            : "pass";
      const data = {
        targetId: p.targetId,
        day: p.day,
        state,
        kept,
        probeKey: probe?.probe_key ?? null,
        failing: failing.map((f) => f.testId),
        containerId: probe?.container_id ?? null,
      };
      const where = `${p.targetId} ${state === "fail" ? "fails" : state === "void" ? "stays void" : "passes"} on ${p.day} (12:00 UTC)`;
      if (state === "fail") {
        const how = kept ? "kept from an earlier probe" : shortContainer(probe?.container_id ?? null);
        say("traveller", `${where}: ${plural(failing.length, "test")}, ${how}`, "day", data);
        return data.failing;
      }
      if (state === "void") {
        say("traveller", `${where}: ${MAX_VOIDS} probes were void or timed out`, "day", data);
      } else {
        ledger.addEvent({ shiftId, level: "info", kind: "day", targetId: p.targetId, message: where, data });
      }
      return [];
    };

    /** A failing day goes to the crew queue before the sweep's lease is completed; the line is logged after. */
    const finishDay = (
      p: SweepPayload,
      failing: string[],
      leaseId: string,
      result: Record<string, string | boolean>,
    ) => {
      const line = failing.length > 0 ? handOffDay(stepCtx, p.targetId, p.day, failing) : undefined;
      settle("complete", () => q.complete(leaseId, result));
      if (line)
        say("traveller", line, "handoff", { targetId: p.targetId, day: p.day, step: "recheck", tests: failing });
    };

    /** Runs one probe the crash-rule way: `probe.start`, run, record, `probe.finish`. Throws when it cannot run. */
    const runAndRecord = async (
      req: ProbeRequest,
      key: string,
      lease: { queue: Queue; leaseId: string; what: string },
      data: Record<string, unknown>,
    ): Promise<ProbeResult> => {
      const abort = new AbortController();
      running.add(abort);
      const groups: number[] = [];
      const id = req.target.id;
      ledger.addEvent({
        shiftId,
        level: "info",
        kind: "probe.start",
        targetId: id,
        message: `${id} at ${req.atUtc}`,
        data: { probeKey: key, ...data },
      });
      const renew = setInterval(() => {
        try {
          lease.queue.renew(lease.leaseId);
        } catch (error) {
          warn(`lease renewal failed for ${lease.what}: ${(error as Error).message}`);
        }
      }, t.renewMs);
      renew.unref?.();
      let result: ProbeResult;
      try {
        result = await deps.probe({
          ...req,
          signal: abort.signal,
          onProcessGroup: (pgid) => {
            groups.push(pgid);
            ledger.addProc({ pgid, shift_id: shiftId, probe_key: key, started_at: new Date(deps.now()).toISOString() });
          },
        });
      } finally {
        clearInterval(renew);
        running.delete(abort);
        for (const pgid of groups) ledger.removeProc(pgid);
      }
      if (result.aborted) return result;
      record(ledger, req, result, deps.randomId());
      ledger.addEvent({
        shiftId,
        level: "info",
        kind: "probe.finish",
        targetId: id,
        message: `${id} at ${req.atUtc}: ${result.status}`,
        data: { probeKey: key, ...data, status: result.status },
      });
      return result;
    };

    /** Crew probes of the same key asked for at once (two workers, one instant) share one run. */
    const inFlight = new Map<string, Promise<ProbeResult>>();

    /**
     * Crew probes are keyed too: a recorded decisive probe is reused. A void one moves on to the next slot
     * (repetition + 100, + 200, ...); recorded voids are skipped without running, and after two new voids in
     * one call the answer is void (the step then fails and, on its retry, goes on from the next free slot).
     */
    const crewProbe = async (prep: Prepared, ask: ProbeAsk, leaseId: string): Promise<Seen> => {
      const family = {
        targetId: prep.target.id,
        treeSha: prep.treeSha,
        atUtc: ask.atUtc,
        timeZone: prep.target.timeZone,
        scope: ask.scope,
      };
      let freshVoids = 0;
      for (let slot = 0; slot < MAX_SLOTS && freshVoids < MAX_VOIDS; slot++) {
        const repetition = ask.repetition + slot * VOID_SLOT;
        const key = probeKey({ ...family, repetition });
        let row = ledger.findProbe(key);
        if (!row) {
          // A bisect is many probes under one lease: renew it before each one.
          settle("renew", () => crewQ.renew(leaseId));
          freshVoids++;
          const req: ProbeRequest = {
            target: prep.target,
            treeSha: prep.treeSha,
            atUtc: ask.atUtc,
            clock: prep.target.clock,
            purpose: ask.purpose,
            repetition,
            shiftId,
            home,
            ...(ask.scope ? { scope: ask.scope } : {}),
            ...(prep.image ? { image: prep.image } : {}),
            ...(prep.workdir ? { workdir: prep.workdir } : {}),
          };
          const what = `${prep.target.id} ${ask.purpose} at ${ask.atUtc}`;
          let run = inFlight.get(key);
          let renew: ReturnType<typeof setInterval> | undefined;
          if (run) {
            // Joining another worker's run: keep this lease alive too.
            renew = setInterval(() => settle("renew", () => crewQ.renew(leaseId)), t.renewMs);
            renew.unref?.();
          } else {
            run = runAndRecord(req, key, { queue: crewQ, leaseId, what }, { purpose: ask.purpose });
            inFlight.set(key, run);
            void run.then(
              () => inFlight.delete(key),
              () => inFlight.delete(key),
            );
          }
          let result: ProbeResult;
          try {
            result = await run;
          } finally {
            if (renew) clearInterval(renew);
          }
          if (result.aborted) throw new AbortedStep("stopped; runs again on resume");
          row = ledger.findProbe(key);
        }
        if (row && (row.status === "pass" || row.status === "fail")) {
          return { status: row.status, failing: new Set(ledger.failuresOf(row.id).map((f) => f.testId)) };
        }
      }
      return { status: "void", failing: new Set() };
    };

    const stepCtx = {
      shiftId,
      ledger,
      crew: crewQ,
      sweep: q,
      prepared,
      rebisectMs: config.limits.rebisectMinutes * 60_000,
      now: deps.now,
      say,
      probe: crewProbe,
    } as import("./bisector.js").CrewContext;

    const checkDead = deadJobCheck(stepCtx);
    const giveUpDead = () => settle("giving up a job", checkDead);

    trace = (deps.traceSink ?? tracedFileSink)(join(dataDir, shiftId, "trace.json"));
    const futureAgi = deps.traceSink ? false : futureAgiOn();
    ledger.addEvent({
      shiftId,
      level: "info",
      kind: "trace.sink",
      message: futureAgi ? "agent traces also go to Future AGI" : "agent traces stay on this machine",
      data: { futureAgi },
    });
    const fixing = deps.fixing;
    if (fixing) {
      const sink = trace;
      const services: ChainServices = {
        config,
        baseDir,
        ledger,
        dataDir,
        workDir: workDirOf(config, baseDir),
        shiftId,
        detective: { ...fixing.detective, trace: sink },
        tirion: () => {
          tirion ??= fixing.openTirion(join(dataDir, "tirion-sessions.json"), sink);
          return tirion;
        },
        run: deps.run,
        env: fixing.env,
        now: deps.now,
        randomId: deps.randomId,
        say,
        ...(fixing.url ? { url: fixing.url } : {}),
        ...(fixing.gating
          ? {
              gating: {
                probe: deps.probe,
                sonar: fixing.gating.sonar,
                home,
                base: (target: Target) => {
                  const prep = prepared.get(target.id);
                  return prep
                    ? { treeSha: prep.treeSha, image: prep.image, workdir: prep.workdir, excluded: prep.excluded }
                    : undefined;
                },
              },
            }
          : {}),
      };
      stepCtx.chain = {
        run: async (p, leaseId) => {
          // A Tirion run takes minutes: keep the lease alive meanwhile.
          const renew = setInterval(() => settle("renew", () => crewQ.renew(leaseId)), t.renewMs);
          renew.unref?.();
          try {
            return await runChainStep(services, p, { crew: crewQ, leaseId });
          } finally {
            clearInterval(renew);
          }
        },
      };
    }

    const handle = async ({ item, leaseId }: LeasedWork): Promise<void> => {
      const parsed = sweepPayloadSchema.safeParse(item.payload);
      if (!parsed.success) return settle("bad job", () => q.discard(leaseId, "payload does not match the schema"));
      const p = parsed.data;
      if (p.shiftId !== shiftId) return settle("old job", () => q.discard(leaseId, `belongs to shift ${p.shiftId}`));
      const prep = prepared.get(p.targetId);
      if (!prep) return settle("job", () => q.discard(leaseId, `${p.targetId} is not prepared in this run`));
      const atUtc = instantFromDay(p.day);
      const family = { targetId: p.targetId, treeSha: prep.treeSha, atUtc, timeZone: prep.target.timeZone };

      // The crash rule: the ledger first.
      const known = ledger.family(family);
      if (known.decisive) {
        return finishDay(p, recordDay(p, known.decisive, true, prep), leaseId, { kept: true });
      }
      if (known.voids >= MAX_VOIDS) {
        recordDay(p, undefined, true, prep);
        return settle("complete", () => q.complete(leaseId, { void: true }));
      }

      const req: ProbeRequest = {
        target: prep.target,
        treeSha: prep.treeSha,
        atUtc,
        clock: prep.target.clock,
        purpose: "sweep",
        repetition: known.count,
        shiftId,
        home,
        ...(prep.image ? { image: prep.image } : {}),
        ...(prep.workdir ? { workdir: prep.workdir } : {}),
      };
      const key = probeKey({ ...family, repetition: known.count });
      let result: ProbeResult;
      try {
        result = await runAndRecord(req, key, { queue: q, leaseId, what: `${p.targetId} ${p.day}` }, { day: p.day });
      } catch (error) {
        warn(`probe of ${p.targetId} on ${p.day} could not run: ${(error as Error).message}`);
        return settle("fail", () => q.fail(leaseId, (error as Error).message, VOID_RETRY_MS));
      }
      if (result.aborted) return settle("defer", () => q.defer(leaseId, "stopped; runs again on resume"));
      const voidNow = result.status === "void" || result.status === "timeout";
      if (voidNow && known.voids + 1 < MAX_VOIDS) {
        return settle("fail", () => q.fail(leaseId, result.voidReason ?? result.status, VOID_RETRY_MS));
      }
      finishDay(p, recordDay(p, ledger.findProbe(key), false, prep), leaseId, { status: result.status });
    };

    const worker = async (n: number): Promise<void> => {
      const workerId = `${shiftId}-w${n}`;
      while (leasing && deps.now() < endMs) {
        if (!(await diskOk())) {
          await deps.sleep(t.diskRetryMs);
          continue;
        }
        if (!leasing || deps.now() >= endMs) break;
        // Crew steps first, so bombs are pinned early in the night; the sweep only when none is ready.
        const leased = crewQ.lease(workerId, CREW) ?? q.lease(workerId, SWEEP);
        if (!leased) {
          await deps.sleep(t.idleMs);
          continue;
        }
        busy++;
        const payload = leased.item.payload as { step?: string; day?: string; bombId?: string };
        const span = {
          kind: leased.item.kind === CREW ? (payload.step ?? "crew") : "sweep probe",
          targetId: leased.item.tenantId ?? "",
          subject: payload.bombId ?? payload.day ?? "",
        };
        try {
          if (leased.item.kind === CREW)
            await jobSpan(
              trace,
              span,
              () => runStep(stepCtx, leased),
              (o) => o,
              deps.now,
            );
          else await jobSpan(trace, span, () => handle(leased), undefined, deps.now);
        } catch (error) {
          warn(`job ${leased.item.idempotencyKey} broke: ${(error as Error).message}`);
        } finally {
          if (leased.item.kind === CREW) giveUpDead();
          busy--;
        }
      }
    };
    const workers = Array.from({ length: sc.workers }, (_, i) => worker(i + 1));

    // During the shift.
    let reason: "end" | "done" | "stop";
    const reportDue = o.reportAt ? nextLocalTime(o.reportAt, Date.parse(shift.started_at)) : undefined;
    let reported = deps.fileExists(reportFiles(dataDir, shiftId).json);
    const sink = trace;
    for (;;) {
      // Also a job that died before a restart, or by an expired lease.
      giveUpDead();
      if (reportDue !== undefined && !reported && deps.now() >= reportDue) {
        reported = true;
        reporting = writeReport({
          ledger,
          config,
          dataDir,
          shiftId,
          editor: fixing ? { ...fixing.detective, trace: sink } : undefined,
          now: deps.now,
        }).then(
          (r) => say("system", `morning report written: ${r.headline} (${r.writer})`, "report", { writer: r.writer }),
          (error: Error) => warn(`morning report not written: ${error.message}`),
        );
      }
      if (signalled || deps.fileExists(stopFile)) {
        reason = "stop";
        break;
      }
      if (deps.now() >= endMs) {
        reason = "end";
        break;
      }
      if (o.untilDone && busy === 0 && q.pending(shiftId) === 0 && crewQ.pending(shiftId) === 0) {
        reason = "done";
        break;
      }
      beatWhenDue(busy);
      await deps.sleep(t.tickMs);
    }
    leasing = false;

    if (reason === "stop") {
      const all = Promise.all(workers);
      let finished = false;
      void all.then(() => {
        finished = true;
      });
      const deadline = deps.now() + t.stopGraceMs;
      while (!finished && deps.now() < deadline) await deps.sleep(Math.min(t.tickMs, 1_000));
      if (!finished) for (const a of running) a.abort();
      await all;
      const s = ledger.shiftStats(shiftId);
      ledger.updateShift(shiftId, { status: "stopped", ended_at: new Date(deps.now()).toISOString() });
      say(
        "system",
        `stopped: ${count(s.decided)} of ${count(s.days)} days decided, ${count(s.failing)} failing, ${count(s.void)} void. ` +
          `Run the same command again to go on`,
        "shift.stop",
        { ...s },
      );
      if (deps.fileExists(stopFile)) deps.removeFile(stopFile);
      return { code: 0, shiftId, status: "stopped" };
    }

    await Promise.all(workers);
    const s = ledger.shiftStats(shiftId);
    const quiet = ledger.longestQuietStretch(shiftId);
    ledger.updateShift(shiftId, { status: "finished", ended_at: new Date(deps.now()).toISOString() });
    const quietText = quiet ? `, longest quiet stretch ${(quiet.ms / 3_600_000).toFixed(2)} h` : "";
    const b = shiftBombNumbers(ledger, shiftId);
    say(
      "system",
      `finished (${reason === "done" ? "every day done" : "end of shift"}): ${count(s.decided)} of ${count(s.days)} days decided, ` +
        `${count(s.failing)} failing, ${count(s.void)} void, ${count(s.kept)} kept, ${plural(s.starts, "probe")} run, ` +
        `${count(s.repeated)} repeated, ${count(s.interrupted)} interrupted${quietText}; ` +
        `${plural(b.confirmed, "bomb")} confirmed, ${count(b.dismissed)} dismissed`,
      "shift.finish",
      { ...s, quiet: quiet ?? null, bombs: b },
    );
    return { code: 0, shiftId, status: "finished" };
  } finally {
    await reporting;
    offSignal();
    if (tirion) await tirion.then((s) => s.dispose()).catch(() => undefined);
    if (queue && !shared.queue) queue.close();
    crewQueue?.close();
    if (ownServer) await server.close();
  }
}

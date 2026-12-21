#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { TraceSink } from "@future-agi/omega-core";
import type { Finding } from "./agents.js";
import { ID_PATTERN } from "./api.js";
import { type ChainServices, diagnoseBomb, findingOf, findingText, fixBomb } from "./chain.js";
import { runCheck } from "./check.js";
import { type Config, DEFAULT_CONFIG_FILE, loadConfig, type Target, workDirOf } from "./config.js";
import type { FixingDeps } from "./crew.js";
import { type CrewDeps, DEFAULT_TIMINGS, homeLabel, runShift, type ShiftOptions, STOP_FILE } from "./crew.js";
import { type DoctorExtra, formatChecks, realDeps, runDoctor } from "./doctor.js";
import { exportSite } from "./export.js";
import { findOnPath, openSupervisor, type Supervised } from "./fixer.js";
import { gateTry, mergeTry, openTry, publishTry, rejectTry, sayMerge, sonarTry, syncReport } from "./gatekeeper.js";
import type { BombRow } from "./ledger.js";
import { type Ledger, openLedger } from "./ledger.js";
import { attachEventLog, openNightLog, plural } from "./nightlog.js";
import { runNightly } from "./nightly.js";
import { instantFromDay, type ProbeRequest, type ProbeResult, realSpawn, runProbe } from "./probe.js";
import { openQueue } from "./queue.js";
import { DEFAULT_REPORT_AT, parseHourMinute, reportMarkdown, writeReport } from "./report.js";
import { type PortState, probePort, startServer } from "./server.js";
import { nextPauseMs, sonarClient } from "./sonar.js";
import { localPath, prepareAll, prepareTarget, type RunFn, treeShaFor } from "./targets.js";
import { closeTracing, jobSpan, tracedFileSink } from "./tracing.js";

const USAGE = `Usage: postdated <command> [options]

Commands:
  doctor                       check that this machine can run a night
  prepare [--target <id>]      build each target's image and run 3 placebo probes
  check --date <day|instant> [--target <id>]
                               run the tests at that instant (a YYYY-MM-DD day means
                               noon UTC, or give YYYY-MM-DDTHH:MM:SSZ). Exit 0 if all
                               pass, 3 if any target fails, 1 on void, timeout or error
  shift --hours <h> [--days <d>] [--target <id>]... [--workers <n>] [--until-done] [--port <p>]
        [--report-at <HH:MM>]  sweep every day of the window, unattended; survives a
                               hard kill (run it again to resume) and never repeats a
                               finished probe. Serves the Year Map on http://127.0.0.1:<port>/
                               and writes the morning report at --report-at (default 07:00)
  nightly --at <HH:MM> --hours <h> [same options as shift]
                               stay on and run one shift every night at HH:MM (host time)
  fix --bomb <id> [--diagnose-only]
                               ask the Detective about one confirmed bomb (if not yet
                               diagnosed), then run one Tirion fix try. Exit 0 when a
                               diff is on disk (or, with --diagnose-only, a finding)
  ship --bomb <id>             take one bomb through the whole chain: a fix try (unless one
                               waits), the time gate, push and pull request on its mirror,
                               the SonarQube gate, then merge (tests only) or a person
  report [--format md] [--shift <id>]
                               write The Postdate (the morning report) of the newest or given
                               shift to runs/<shift>/report.md and report.json, and print it
  export --out <dir> [--shift <id>]
                               write a static copy of the newest or given shift's pages and
                               data that works without the server (GitHub Pages)
  stop [--port <p>]            stop the running shift or nightly and wait until it is gone
  help                         show this text

Options:
  --config <file>              config file (default ${DEFAULT_CONFIG_FILE})
`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** What the commands touch in the outside world, so tests can pass stand-ins. */
export interface CommandDeps {
  probe: (req: ProbeRequest) => Promise<ProbeResult>;
  run: RunFn;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  randomId: () => string;
  openLedger: (file: string) => Ledger;
  probePort: (port: number) => Promise<PortState>;
  writeFile: (path: string, text: string) => void;
  /** The night's side effects; `home` is the install's container label. */
  crew: (out: (line: string) => void, home: string) => CrewDeps;
  /** The Detective and Tirion for a config; undefined leaves bombs where they are. */
  fixing?: (config: Config) => FixingDeps | undefined;
  /** The trace sink of one shift's file. */
  traceSink?: (file: string) => TraceSink;
}

/** The real Detective and Tirion: Tirion from the config's `tirionPath`, else from PATH. */
export function realFixing(config: Config, env: Record<string, string | undefined> = process.env): FixingDeps {
  const tirion = config.tirionPath ?? findOnPath("tirion", env);
  return {
    detective: { env, now: () => Date.now(), randomId: () => randomBytes(4).toString("hex") },
    openTirion: async (storeFile, trace) => {
      if (!tirion) throw new Error("tirion not found: set tirionPath in the config or put it on PATH");
      return openSupervisor({ storeFile, trace, tirion: { command: tirion } });
    },
    env,
    gating: { sonar: env.SONAR_TOKEN ? sonarClient({ token: env.SONAR_TOKEN }) : undefined },
  };
}

export const realCommandDeps: CommandDeps = {
  probe: (req) => runProbe(req),
  run: (command, args, options) => realSpawn(command, args, options).done,
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  randomId: () => randomBytes(4).toString("hex"),
  openLedger,
  probePort: (port) => probePort(port),
  writeFile: (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  },
  crew: (out, home) => realCrewDeps(realCommandDeps, out, home),
  fixing: (config) => realFixing(config),
};

export function realCrewDeps(c: CommandDeps, out: (line: string) => void, home: string): CrewDeps {
  const probe = (req: ProbeRequest) => c.probe({ ...req, home });
  return {
    now: c.now,
    sleep: c.sleep,
    freeBytes: async (path) => {
      const stats = await statfs(path);
      return stats.bavail * stats.bsize;
    },
    probe,
    prepare: (target, baseDir, ledger, log) =>
      prepareTarget(target, baseDir, { run: c.run, probe, now: c.now, randomId: c.randomId, ledger, out: log }),
    run: c.run,
    randomId: c.randomId,
    platform: process.platform,
    procfs: {
      pids: () =>
        existsSync("/proc")
          ? readdirSync("/proc")
              .filter((n) => /^\d+$/.test(n))
              .map(Number)
          : [],
      read: (path) => {
        try {
          return readFileSync(path, "latin1");
        } catch {
          return undefined;
        }
      },
      killGroup: (pgid) => {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          // already gone
        }
      },
    },
    fileExists: existsSync,
    removeFile: (path) => rmSync(path, { force: true }),
    writeFile: c.writeFile,
    onSignal: (handler) => {
      process.on("SIGINT", handler);
      process.on("SIGTERM", handler);
      return () => {
        process.off("SIGINT", handler);
        process.off("SIGTERM", handler);
      };
    },
    startServer,
    openQueue,
    out,
    timings: DEFAULT_TIMINGS,
  };
}

class UsageError extends Error {}

interface ArgSpec {
  values?: readonly string[];
  multi?: readonly string[];
  flags?: readonly string[];
}

export interface ParsedArgs {
  values: Record<string, string>;
  multi: Record<string, string[]>;
  flags: Set<string>;
}

/** `--name value` pairs, repeatable `--name value`, and bare `--flag`s; anything else is a usage error. */
export function parseArgs(args: string[], spec: ArgSpec): ParsedArgs {
  const parsed: ParsedArgs = { values: {}, multi: {}, flags: new Set() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const name = arg.slice(2);
    if (arg.startsWith("--") && spec.flags?.includes(name)) {
      parsed.flags.add(name);
      continue;
    }
    const single = spec.values?.includes(name);
    const many = spec.multi?.includes(name);
    if (!arg.startsWith("--") || (!single && !many)) throw new UsageError(`Unknown option: ${arg}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`Missing value for ${arg}`);
    i++;
    if (many) parsed.multi[name] = [...(parsed.multi[name] ?? []), value];
    else parsed.values[name] = value;
  }
  return parsed;
}

export function parseOptions(args: string[]): Record<string, string> {
  return parseArgs(args, { values: ["target", "config", "date"] }).values;
}

function numberOption(
  values: Record<string, string>,
  name: string,
  check: (n: number) => boolean,
  what: string,
): number | undefined {
  const text = values[name];
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!/^\d+(\.\d+)?$/.test(text) || !check(n)) throw new UsageError(`--${name} must be ${what}, got ${text}`);
  return n;
}

const isInt = (lo: number, hi: number) => (n: number) => Number.isInteger(n) && n >= lo && n <= hi;

function pickTargets(config: Config, id: string | undefined): Target[] {
  if (id === undefined) return config.targets;
  const target = config.targets.find((t) => t.id === id);
  if (!target)
    throw new UsageError(`No target ${id} in the config (have: ${config.targets.map((t) => t.id).join(", ")})`);
  return [target];
}

function dataDirOf(config: Config, baseDir: string): string {
  return resolve(baseDir, config.dataDir);
}

async function withLedger<T>(
  options: Record<string, string>,
  cwd: string,
  deps: CommandDeps,
  body: (config: Config, baseDir: string, ledger: Ledger) => Promise<T>,
  manual?: string,
): Promise<T> {
  const { config, baseDir } = loadConfig(resolve(cwd, options.config ?? DEFAULT_CONFIG_FILE));
  const ledger = deps.openLedger(join(dataDirOf(config, baseDir), "postdated.db"));
  attachEventLog(ledger, dataDirOf(config, baseDir));
  try {
    if (manual) ledger.addManual(manual, options);
    return await body(config, baseDir, ledger);
  } finally {
    ledger.close();
  }
}

/** Writes the `manual` event of a command that needs no ledger itself; a missing config is not an error here. */
function recordManual(command: string, options: Record<string, unknown>, configFile: string, deps: CommandDeps): void {
  try {
    const { config, baseDir } = loadConfig(configFile);
    const ledger = deps.openLedger(join(dataDirOf(config, baseDir), "postdated.db"));
    attachEventLog(ledger, dataDirOf(config, baseDir));
    try {
      ledger.addManual(command, options);
    } finally {
      ledger.close();
    }
  } catch {
    // no config here: nothing to attach the event to
  }
}

async function commandPrepare(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const options = parseOptions(args);
  if (options.date) throw new UsageError("prepare takes no --date");
  return withLedger(
    options,
    cwd,
    deps,
    async (config, baseDir, ledger) => {
      const targets = pickTargets(config, options.target);
      const home = homeLabel(dataDirOf(config, baseDir));
      const probe = (req: ProbeRequest) => deps.probe({ ...req, home });
      const outcomes = await prepareAll(targets, baseDir, {
        ...deps,
        probe,
        ledger,
        out: (line) => io.out(`${line}\n`),
      });
      const failed = outcomes.filter((o) => !o.ok).map((o) => o.id);
      io.out(failed.length ? `not prepared: ${failed.join(", ")}\n` : `all ${outcomes.length} prepared\n`);
      return failed.length ? 1 : 0;
    },
    "prepare",
  );
}

async function commandCheck(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const options = parseOptions(args);
  if (!options.date) throw new UsageError("check needs --date <YYYY-MM-DD | YYYY-MM-DDTHH:MM:SSZ>");
  let atUtc: string;
  try {
    atUtc = instantFromDay(options.date);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  return withLedger(
    options,
    cwd,
    deps,
    (config, baseDir, ledger) => {
      const home = homeLabel(dataDirOf(config, baseDir));
      const probe = (req: ProbeRequest) => deps.probe({ ...req, home });
      return runCheck(pickTargets(config, options.target), baseDir, atUtc, { ...deps, probe, ledger, out: io.out });
    },
    "check",
  );
}

const SHIFT_SPEC = {
  values: ["hours", "days", "workers", "port", "config", "report-at"],
  multi: ["target"],
  flags: ["until-done"],
} as const;

function shiftOptionsOf(parsed: ParsedArgs): Omit<ShiftOptions, "manual"> {
  const hours = numberOption(parsed.values, "hours", (n) => n > 0, "a positive number of hours");
  if (hours === undefined) throw new UsageError("--hours is required");
  return {
    hours,
    days: numberOption(parsed.values, "days", isInt(1, 10_000), "a whole number of days from 1"),
    targets: parsed.multi.target,
    workers: numberOption(parsed.values, "workers", isInt(1, 32), "a whole number from 1 to 32"),
    port: numberOption(parsed.values, "port", isInt(1, 65_535), "a port number"),
    untilDone: parsed.flags.has("until-done"),
    reportAt: reportAtOf(parsed.values),
  };
}

function reportAtOf(values: Record<string, string>): string {
  const text = values["report-at"] ?? DEFAULT_REPORT_AT;
  if (!parseHourMinute(text)) throw new UsageError(`--report-at must be HH:MM (00:00 to 23:59), got ${text}`);
  return text;
}

async function commandExport(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const parsed = parseArgs(args, { values: ["out", "shift", "config"] });
  const out = parsed.values.out;
  if (!out) throw new UsageError("export needs --out <dir>");
  const wanted = parsed.values.shift;
  if (wanted !== undefined && !ID_PATTERN.test(wanted))
    throw new UsageError(`--shift must be a shift id, got ${wanted}`);
  return withLedger(parsed.values, cwd, deps, async (config, baseDir, ledger) => {
    const files = exportSite({
      ledger,
      config,
      dataDir: dataDirOf(config, baseDir),
      shiftId: wanted,
      out: resolve(cwd, out),
      now: deps.now,
    });
    io.out(`${files.map((f) => `${f}\n`).join("")}wrote ${files.length} files to ${resolve(cwd, out)}\n`);
    return 0;
  });
}

async function commandReport(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const parsed = parseArgs(args, { values: ["format", "shift", "config"] });
  const format = parsed.values.format ?? "json";
  if (format !== "json" && format !== "md") throw new UsageError(`--format must be md or json, got ${format}`);
  const wanted = parsed.values.shift;
  if (wanted !== undefined && !ID_PATTERN.test(wanted))
    throw new UsageError(`--shift must be a shift id, got ${wanted}`);
  return withLedger(parsed.values, cwd, deps, async (config, baseDir, ledger) => {
    const shift = wanted ? ledger.getShift(wanted) : ledger.newestShift();
    if (!shift) {
      io.err(wanted ? `No shift ${wanted}\n` : "No shift yet. Run: postdated shift --hours 8\n");
      return 1;
    }
    const dataDir = dataDirOf(config, baseDir);
    const detective = deps.fixing?.(config)?.detective;
    const trace = (deps.traceSink ?? tracedFileSink)(join(dataDir, shift.id, "trace.json"));
    const report = await writeReport({
      ledger,
      config,
      dataDir,
      shiftId: shift.id,
      editor: detective ? { ...detective, trace } : undefined,
      now: deps.now,
    });
    io.out(format === "md" ? reportMarkdown(report) : `${JSON.stringify(report, null, 2)}\n`);
    return 0;
  });
}

function manualOptions(parsed: ParsedArgs): Record<string, unknown> {
  return { ...parsed.values, ...parsed.multi, ...Object.fromEntries([...parsed.flags].map((f) => [f, true])) };
}

async function commandShift(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const parsed = parseArgs(args, SHIFT_SPEC);
  const options = shiftOptionsOf(parsed);
  return withLedger(parsed.values, cwd, deps, async (config, baseDir, ledger) => {
    const crew = withFixing(
      deps,
      config,
      deps.crew((line) => io.out(`${line}\n`), homeLabel(dataDirOf(config, baseDir))),
    );
    const outcome = await runShift(
      { config, baseDir, ledger },
      { ...options, manual: { command: "shift", options: manualOptions(parsed) } },
      crew,
    );
    return outcome.code;
  });
}

async function commandNightly(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const parsed = parseArgs(args, { ...SHIFT_SPEC, values: [...SHIFT_SPEC.values, "at"] });
  const at = parsed.values.at;
  if (!at) throw new UsageError("nightly needs --at <HH:MM>");
  const options = shiftOptionsOf(parsed);
  return withLedger(
    parsed.values,
    cwd,
    deps,
    async (config, baseDir, ledger) => {
      const crew = withFixing(
        deps,
        config,
        deps.crew((line) => io.out(`${line}\n`), homeLabel(dataDirOf(config, baseDir))),
      );
      return runNightly({ config, baseDir, ledger }, { ...options, at }, crew);
    },
    "nightly",
  );
}

function withFixing(deps: CommandDeps, config: Config, crew: CrewDeps): CrewDeps {
  const fixing = deps.fixing?.(config);
  return {
    ...crew,
    ...(fixing ? { fixing } : {}),
    ...(deps.traceSink ? { traceSink: deps.traceSink } : {}),
  };
}

const FIX_STATUSES = new Set(["confirmed", "diagnosed", "fixing"]);

/** `postdated fix --bomb <id>`: the diagnosis if missing, then one fix try, by the crew's own code path. */
async function commandFix(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const parsed = parseArgs(args, { values: ["bomb", "config"], flags: ["diagnose-only"] });
  const bombId = parsed.values.bomb;
  if (!bombId) throw new UsageError("fix needs --bomb <id>");
  return withLedger(
    parsed.values,
    cwd,
    deps,
    async (config, baseDir, ledger) => {
      const bomb = ledger.getBomb(bombId);
      if (!bomb) throw new UsageError(`No bomb ${bombId} in the ledger`);
      if (!FIX_STATUSES.has(bomb.status)) {
        io.err(
          `${bombId} is ${bomb.status}${bomb.dismiss_reason ? ` (${bomb.dismiss_reason})` : ""}: only a confirmed bomb is fixed\n`,
        );
        return 1;
      }
      const fixing = deps.fixing?.(config);
      if (!fixing) {
        io.err("No Detective or Tirion in this build\n");
        return 1;
      }
      const b = bombServices({ config, baseDir, ledger, bomb, fixing, deps, io });
      try {
        return await fixOne(b.services, bomb, parsed.flags.has("diagnose-only"), b.trace, io);
      } finally {
        await b.dispose();
      }
    },
    "fix",
  );
}

/** The chain's services for one bomb, as the crew builds them, with the gate on when the fixing deps have it. */
function bombServices(o: {
  config: Config;
  baseDir: string;
  ledger: Ledger;
  bomb: BombRow;
  fixing: FixingDeps;
  deps: CommandDeps;
  io: Io;
}): { services: ChainServices; trace: TraceSink; dispose: () => Promise<void> } {
  const { config, baseDir, ledger, bomb, fixing, deps } = o;
  const dataDir = dataDirOf(config, baseDir);
  const shiftId = bomb.shift_id;
  const trace = (deps.traceSink ?? tracedFileSink)(join(dataDir, shiftId, "trace.json"));
  const log = openNightLog(dataDir, shiftId, deps.now, (line) => o.io.out(`${line}\n`));
  const home = homeLabel(dataDir);
  let tirion: Promise<Supervised> | undefined;
  const services: ChainServices = {
    config,
    baseDir,
    ledger,
    dataDir,
    workDir: workDirOf(config, baseDir),
    shiftId,
    detective: { ...fixing.detective, trace },
    tirion: () => {
      tirion ??= fixing.openTirion(join(dataDir, "tirion-sessions.json"), trace);
      return tirion;
    },
    run: deps.run,
    env: fixing.env,
    now: deps.now,
    randomId: deps.randomId,
    say: (who, what, kind, data) => {
      ledger.addEvent({
        shiftId,
        level: kind === "merge.stopped" ? "error" : "info",
        kind,
        targetId: bomb.target_id,
        bombId: bomb.id,
        message: what,
        data,
      });
      log.line(who, what);
    },
    ...(fixing.url ? { url: fixing.url } : {}),
    ...(fixing.gating
      ? {
          gating: {
            probe: (req: ProbeRequest) => deps.probe({ ...req, home }),
            sonar: fixing.gating.sonar,
            home,
            base: (target: Target) => {
              const row = ledger.getTarget(target.id);
              if (!row || (target.runner === "docker" && !row.image_id)) return undefined;
              return {
                treeSha: treeShaFor(target, baseDir),
                image: row.image_id ?? undefined,
                workdir: localPath(target, baseDir),
                excluded: new Set(JSON.parse(row.excluded_tests_json) as string[]),
              };
            },
          },
        }
      : {}),
  };
  return {
    services,
    trace,
    dispose: async () => {
      if (tirion) await tirion.then((s) => s.dispose()).catch(() => undefined);
    },
  };
}

const SHIP_STATUSES = new Set(["confirmed", "diagnosed", "fixing", "gated"]);

/**
 * `postdated ship --bomb <id>`: one bomb through the whole chain, waiting where the crew would come back later:
 * fix (unless a try is waiting), time gate, push, pull request, SonarQube gate, then merge or a person.
 */
async function commandShip(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const parsed = parseArgs(args, { values: ["bomb", "config"] });
  const bombId = parsed.values.bomb;
  if (!bombId) throw new UsageError("ship needs --bomb <id>");
  return withLedger(
    parsed.values,
    cwd,
    deps,
    async (config, baseDir, ledger) => {
      const bomb = ledger.getBomb(bombId);
      if (!bomb) throw new UsageError(`No bomb ${bombId} in the ledger`);
      if (!SHIP_STATUSES.has(bomb.status)) {
        io.err(`${bombId} is ${bomb.status}: nothing to ship\n`);
        return 1;
      }
      const fixing = deps.fixing?.(config);
      if (!fixing?.gating) {
        io.err("No gate in this build\n");
        return 1;
      }
      const b = bombServices({ config, baseDir, ledger, bomb, fixing, deps, io });
      try {
        return await shipOne(b.services, bomb.id, b.trace, io, deps);
      } finally {
        await b.dispose();
      }
    },
    "ship",
  );
}

async function shipOne(s: ChainServices, bombId: string, trace: TraceSink, io: Io, deps: CommandDeps): Promise<number> {
  const get = () => s.ledger.getBomb(bombId) as BombRow;
  const target = s.config.targets.find((t) => t.id === get().target_id);
  if (!target?.mirrorRepo) {
    io.err(`${get().target_id} has no mirrorRepo\n`);
    return 1;
  }
  if (!findingOf(get())) {
    const d = await diagnoseBomb(s, get());
    if (d.kind !== "diagnosed") {
      io.err(`${bombId} not diagnosed: ${d.reason}\n`);
      return 1;
    }
  }
  await syncReport(s, target);
  const tries = s.config.limits.triesPerBomb;
  for (;;) {
    let attempt = openTry(s, bombId);
    if (!attempt) {
      const used = s.ledger.attemptsOf(bombId).reduce((n, a) => Math.max(n, a.number), 0);
      if (used >= tries) {
        s.ledger.updateBomb(
          bombId,
          { status: "parked", dismiss_reason: `no fix after ${tries} tries` },
          new Date(s.now()).toISOString(),
        );
        io.err(`${bombId} parked after ${tries} tries\n`);
        return 1;
      }
      const outcome = await jobSpan(
        trace,
        { kind: "fix", targetId: target.id, subject: bombId },
        () => fixBomb(s, get(), used + 1),
        (o) => o.kind,
        s.now,
      );
      if (outcome.kind === "failed") {
        s.say("fixer", `${bombId} try ${used + 1} failed: ${outcome.reason}`, "fix.fail", { bombId });
        continue;
      }
      if (outcome.kind !== "diff") {
        io.err(`${bombId}: ${outcome.reason}\n`);
        return 1;
      }
      attempt = outcome.attempt;
      s.say(
        "fixer",
        `${bombId} try ${attempt.number}: ${plural(attempt.lines_changed ?? 0, "line")} changed in ${plural(attempt.files_changed ?? 0, "file")}`,
        "fix.diff",
        { bombId },
      );
    }
    const passedBefore = ["G1", "G2", "G3", "G4", "G5"].every(
      (id) => s.ledger.gatesOf(attempt.id).find((g) => g.check_id === id)?.result === "pass",
    );
    if (!passedBefore) {
      const gate = await gateTry(s, get(), attempt);
      if (gate.kind === "broken") {
        io.err(`${bombId}: the gate could not run: ${gate.reason}\n`);
        return 1;
      }
      if (gate.kind === "rejected") {
        if ((await rejectTry(s, get(), attempt, gate.reasons)) === "parked") return 1;
        continue;
      }
      s.say("gatekeeper", `${bombId} try ${attempt.number} passed the time gate`, "gate.pass", { bombId });
    } else if (get().status !== "gated") {
      s.ledger.updateBomb(bombId, { status: "gated" }, new Date(s.now()).toISOString());
    }
    const { pull } = await publishTry(s, get(), attempt);
    s.say("gatekeeper", `${bombId} try ${attempt.number} published: ${pull.url}`, "pr.publish", {
      bombId,
      url: pull.url,
    });
    const since = s.now();
    let g7: Awaited<ReturnType<typeof sonarTry>>;
    for (;;) {
      g7 = await sonarTry(s, get(), attempt, since);
      if (g7.kind !== "pending") break;
      io.out(`waiting for SonarQube: ${g7.reason}\n`);
      await deps.sleep(nextPauseMs(s.now() - since));
    }
    if (g7.kind === "not_reached") {
      s.say("gatekeeper", `${bombId}: SonarQube gate not reached in 30 minutes; moving on`, "gate.not_reached", {
        bombId,
      });
      return 1;
    }
    if (g7.kind === "fail") {
      if ((await rejectTry(s, get(), attempt, g7.reasons)) === "parked") return 1;
      continue;
    }
    const merged = await mergeTry(s, get(), attempt);
    sayMerge(s, bombId, merged);
    io.out(`${merged.kind}: ${merged.url}\n`);
    return merged.kind === "stopped" ? 1 : 0;
  }
}

async function fixOne(s: ChainServices, start: BombRow, diagnoseOnly: boolean, trace: TraceSink, io: Io) {
  let bomb = start;
  const span = (kind: string) => ({ kind, targetId: bomb.target_id, subject: bomb.id });
  if (!findingOf(bomb)) {
    const d = await jobSpan(
      trace,
      span("diagnose"),
      () => diagnoseBomb(s, bomb),
      (o) => o.kind,
      s.now,
    );
    if (d.kind !== "diagnosed") {
      s.say(
        "detective",
        `${d.kind === "parked" ? "parked" : "could not diagnose"} ${bomb.id}: ${d.reason}`,
        "bomb.park",
      );
      return 1;
    }
    bomb = s.ledger.getBomb(bomb.id) as BombRow;
    io.out(`${JSON.stringify(d.finding, null, 2)}\n`);
    const cost = d.costUsd === null ? "cost unknown" : `$${d.costUsd.toFixed(4)}`;
    s.say("detective", `${bomb.id}: ${findingText(d.finding)} (${cost})`, "bomb.diagnose", { bombId: bomb.id });
  } else {
    io.out(`${JSON.stringify(findingOf(bomb), null, 2)}\n`);
  }
  const finding = findingOf(bomb) as Finding;
  if (diagnoseOnly) return 0;
  if (finding.strategy === "park" || bomb.status === "parked") {
    io.err(`${bomb.id} is parked: no safe automatic fix\n`);
    return 1;
  }
  const target = s.config.targets.find((t) => t.id === bomb.target_id);
  if (!target?.mirrorRepo) {
    io.err(`${bomb.target_id} has no mirrorRepo: diagnosed, not fixed\n`);
    return 1;
  }
  s.say("detective", `hands ${bomb.id} to fixer: ${findingText(finding)}`, "handoff", { bombId: bomb.id });
  const number = s.ledger.attemptsOf(bomb.id).reduce((n, a) => Math.max(n, a.number), 0) + 1;
  const outcome = await jobSpan(
    trace,
    span("fix"),
    () => fixBomb(s, bomb, number),
    (o) => o.kind,
    s.now,
  );
  switch (outcome.kind) {
    case "diff": {
      const a = outcome.attempt;
      s.say(
        "fixer",
        `${bomb.id} try ${number}: ${plural(a.lines_changed ?? 0, "line")} changed in ${plural(a.files_changed ?? 0, "file")}` +
          (a.touches_product ? " (touches product code)" : ""),
        "fix.diff",
        { bombId: bomb.id, try: number },
      );
      io.out(`diff: ${a.diff_path}\n`);
      return 0;
    }
    case "failed":
    case "error":
      s.say("fixer", `${bomb.id} try ${number} failed: ${outcome.reason}`, "fix.fail", {
        bombId: bomb.id,
        try: number,
      });
      return 1;
    case "defer":
      s.say(
        "fixer",
        `${bomb.id}: ${outcome.reason}; try again after ${new Date(outcome.untilMs).toISOString()}`,
        "fix.defer",
      );
      return 1;
    default:
      s.say("fixer", `${bomb.id} not tried: ${outcome.reason}`, "fix.stop");
      return 1;
  }
}

export const STOP_WAIT_MS = 120_000;

async function commandStop(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const parsed = parseArgs(args, { values: ["port", "config"] });
  const configFile = resolve(cwd, parsed.values.config ?? DEFAULT_CONFIG_FILE);
  const { config, baseDir } = loadConfig(configFile);
  const port = numberOption(parsed.values, "port", isInt(1, 65_535), "a port number") ?? config.port;
  recordManual("stop", parsed.values, configFile, deps);
  const found = await deps.probePort(port);
  if (found.state === "free") {
    io.out("No Postdated is running.\n");
    return 0;
  }
  if (found.state === "other") {
    io.err(`Port ${port} is used by another program, not a Postdated.\n`);
    return 1;
  }
  deps.writeFile(join(dataDirOf(config, baseDir), STOP_FILE), new Date(deps.now()).toISOString());
  io.out(`Asked shift ${found.health.shift ?? "(none)"} to stop; waiting\n`);
  const deadline = deps.now() + STOP_WAIT_MS;
  while (deps.now() < deadline) {
    await deps.sleep(1_000);
    if ((await deps.probePort(port)).state !== "postdated") {
      io.out("Stopped.\n");
      return 0;
    }
  }
  io.err(`Still running after ${STOP_WAIT_MS / 1000} s.\n`);
  return 1;
}

/** The config's model, budget and Tirion path, and the ledger's spend, when they can be read. */
function doctorExtra(configFile: string, c: CommandDeps): DoctorExtra {
  try {
    const { config, baseDir } = loadConfig(configFile);
    const db = join(dataDirOf(config, baseDir), "postdated.db");
    let spentUsd: number | undefined;
    if (existsSync(db)) {
      const ledger = c.openLedger(db);
      try {
        spentUsd = ledger.modelSpendUsd();
      } finally {
        ledger.close();
      }
    }
    return { tirion: config.tirionPath, model: config.model, budgetUsd: config.limits.modelBudgetUsd, spentUsd };
  } catch {
    return {};
  }
}

async function commandDoctor(args: string[], io: Io, cwd: string, deps: typeof realDeps, c: CommandDeps) {
  const parsed = parseArgs(args, { values: ["config"] });
  const configFile = resolve(cwd, parsed.values.config ?? DEFAULT_CONFIG_FILE);
  let port: number | undefined;
  try {
    port = loadConfig(configFile).config.port;
  } catch {
    port = undefined;
  }
  recordManual("doctor", parsed.values, configFile, c);
  const checks = await runDoctor(deps, cwd, port, doctorExtra(configFile, c));
  io.out(formatChecks(checks));
  return checks.every((ch) => ch.ok) ? 0 : 1;
}

/** Runs one command and returns the exit code. */
export async function main(
  argv: string[],
  io: Io,
  deps = realDeps,
  cwd = process.cwd(),
  commands: CommandDeps = realCommandDeps,
): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "doctor") return await commandDoctor(rest, io, cwd, deps, commands);
    if (command === "prepare") return await commandPrepare(rest, io, cwd, commands);
    if (command === "check") return await commandCheck(rest, io, cwd, commands);
    if (command === "shift") return await commandShift(rest, io, cwd, commands);
    if (command === "nightly") return await commandNightly(rest, io, cwd, commands);
    if (command === "stop") return await commandStop(rest, io, cwd, commands);
    if (command === "fix") return await commandFix(rest, io, cwd, commands);
    if (command === "ship") return await commandShip(rest, io, cwd, commands);
    if (command === "report") return await commandReport(rest, io, cwd, commands);
    if (command === "export") return await commandExport(rest, io, cwd, commands);
  } catch (error) {
    io.err(`${(error as Error).message}\n`);
    if (error instanceof UsageError) io.err(USAGE);
    return 1;
  } finally {
    // Spans reach Future AGI before the process ends (a short deadline: a hard kill may lose the last few).
    if (command !== "help") await closeTracing();
  }
  if (command === undefined || command === "help" || command === "--help") {
    io.out(USAGE);
    return command === undefined ? 1 : 0;
  }
  io.err(`Unknown command: ${command}\n${USAGE}`);
  return 1;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const io: Io = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
  process.exitCode = await main(process.argv.slice(2), io);
}

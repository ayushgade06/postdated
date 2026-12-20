#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCheck } from "./check.js";
import { type Config, DEFAULT_CONFIG_FILE, loadConfig, type Target } from "./config.js";
import { formatChecks, realDeps, runDoctor } from "./doctor.js";
import { type Ledger, openLedger } from "./ledger.js";
import { instantFromDay, type ProbeRequest, type ProbeResult, realSpawn, runProbe } from "./probe.js";
import { prepareAll, type RunFn } from "./targets.js";

const USAGE = `Usage: postdated <command> [options]

Commands:
  doctor                       check that this machine can run a night
  prepare [--target <id>]      build each target's image and run 3 placebo probes
  check --date <day|instant> [--target <id>]
                               run the tests at that instant (a YYYY-MM-DD day means
                               noon UTC, or give YYYY-MM-DDTHH:MM:SSZ). Exit 0 if all
                               pass, 3 if any target fails, 1 on void, timeout or error
  help                         show this text

Options:
  --config <file>              config file (default ${DEFAULT_CONFIG_FILE})
`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** What `prepare` and `check` touch in the outside world, so tests can pass stand-ins. */
export interface CommandDeps {
  probe: (req: ProbeRequest) => Promise<ProbeResult>;
  run: RunFn;
  now: () => number;
  randomId: () => string;
  openLedger: (file: string) => Ledger;
}

export const realCommandDeps: CommandDeps = {
  probe: (req) => runProbe(req),
  run: (command, args, options) => realSpawn(command, args, options).done,
  now: () => Date.now(),
  randomId: () => randomBytes(4).toString("hex"),
  openLedger,
};

const OPTIONS = new Set(["--target", "--config", "--date"]);

export function parseOptions(args: string[]): Record<string, string> {
  const options: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i] as string;
    const value = args[i + 1];
    if (!OPTIONS.has(name)) throw new UsageError(`Unknown option: ${name}`);
    if (value === undefined || value.startsWith("--")) throw new UsageError(`Missing value for ${name}`);
    options[name.slice(2)] = value;
  }
  return options;
}

class UsageError extends Error {}

function pickTargets(config: Config, id: string | undefined): Target[] {
  if (id === undefined) return config.targets;
  const target = config.targets.find((t) => t.id === id);
  if (!target)
    throw new UsageError(`No target ${id} in the config (have: ${config.targets.map((t) => t.id).join(", ")})`);
  return [target];
}

async function withLedger<T>(
  options: Record<string, string>,
  cwd: string,
  deps: CommandDeps,
  body: (config: Config, baseDir: string, ledger: Ledger) => Promise<T>,
): Promise<T> {
  const { config, baseDir } = loadConfig(resolve(cwd, options.config ?? DEFAULT_CONFIG_FILE));
  const ledger = deps.openLedger(join(resolve(baseDir, config.dataDir), "postdated.db"));
  try {
    return await body(config, baseDir, ledger);
  } finally {
    ledger.close();
  }
}

async function commandPrepare(args: string[], io: Io, cwd: string, deps: CommandDeps): Promise<number> {
  const options = parseOptions(args);
  if (options.date) throw new UsageError("prepare takes no --date");
  return withLedger(options, cwd, deps, async (config, baseDir, ledger) => {
    const targets = pickTargets(config, options.target);
    const outcomes = await prepareAll(targets, baseDir, { ...deps, ledger, out: (line) => io.out(`${line}\n`) });
    const failed = outcomes.filter((o) => !o.ok).map((o) => o.id);
    io.out(failed.length ? `not prepared: ${failed.join(", ")}\n` : `all ${outcomes.length} prepared\n`);
    return failed.length ? 1 : 0;
  });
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
  return withLedger(options, cwd, deps, (config, baseDir, ledger) =>
    runCheck(pickTargets(config, options.target), baseDir, atUtc, { ...deps, ledger, out: io.out }),
  );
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
    if (command === "doctor") {
      const checks = await runDoctor(deps, cwd);
      io.out(formatChecks(checks));
      return checks.every((c) => c.ok) ? 0 : 1;
    }
    if (command === "prepare") return await commandPrepare(rest, io, cwd, commands);
    if (command === "check") return await commandCheck(rest, io, cwd, commands);
  } catch (error) {
    io.err(`${(error as Error).message}\n`);
    if (error instanceof UsageError) io.err(USAGE);
    return 1;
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

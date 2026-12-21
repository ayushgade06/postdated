import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseDay } from "./calendar.js";
import type { Target } from "./config.js";
import { JunitError, parseJunit } from "./junit.js";
import type { ProbePurpose, ProbeStatus } from "./ledger.js";

/** Debian's libfaketime, installed into every image and on CI by `apt-get install faketime`. */
export const DEBIAN_FAKETIME_LIB = "/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1";
export const CONTAINER_WORKDIR = "/w";
/** How far the clock seen inside may be from the instant asked for. */
export const CLOCK_TOLERANCE_MS = 30_000;
export const MESSAGE_LIMIT = 500;
export const TAIL_LINES = 40;

export class ProbeError extends Error {
  override name = "ProbeError";
}

export type Clock = "frozen" | "running";

export interface ProbeRequest {
  target: Target;
  /** Docker image tag; required by the docker runner. */
  image?: string;
  treeSha: string;
  /** `YYYY-MM-DDTHH:MM:SSZ` */
  atUtc: string;
  clock: Clock;
  scope?: string[];
  purpose: ProbePurpose;
  repetition: number;
  shiftId: string;
  /** Absolute project dir on the host; required by the process runner. */
  workdir?: string;
  /** `postdated.home` label: which install (data folder) owns the container. */
  home?: string;
  /** Aborting kills the probe; the result then has `aborted: true` and must not be recorded. */
  signal?: AbortSignal;
  /** Called with the process group id as soon as the process runner has started it. */
  onProcessGroup?: (pgid: number) => void;
}

export interface ProbeFailure {
  testId: string;
  file: string | null;
  message: string | null;
}

export interface ProbeResult {
  status: ProbeStatus;
  tests: number;
  failed: number;
  failures: ProbeFailure[];
  clockSeen: string | null;
  durationMs: number;
  containerId?: string;
  voidReason?: string;
  /** Killed through `signal`: the verdict means nothing. */
  aborted?: boolean;
  tail: string;
  startedAt: string;
  finishedAt: string;
}

export interface SpawnOptions {
  cwd?: string;
  /** When set, the child sees exactly this environment and nothing inherited. */
  env?: Record<string, string>;
  /** Start a new process group so a timeout can kill the whole tree. */
  detached?: boolean;
  /** Written to the child's stdin, which is then closed. */
  input?: string;
}

export interface SpawnOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SpawnHandle {
  done: Promise<SpawnOutcome>;
  pid?: number | undefined;
  kill(): void;
}

export type SpawnFn = (command: string, args: string[], options?: SpawnOptions) => SpawnHandle;

export interface ProbeDeps {
  spawn: SpawnFn;
  now: () => number;
  randomId: () => string;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  makeTempDir: () => string;
  removeDir: (dir: string) => void;
}

// ---------------------------------------------------------------- instants

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

/** `2027-08-05` gives `2027-08-05T12:00:00Z` (noon UTC); a full valid instant is returned as is. */
export function instantFromDay(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    parseDay(value);
    return `${value}T12:00:00Z`;
  }
  const m = INSTANT.exec(value);
  if (m) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime()) && date.toISOString().replace(".000Z", "Z") === value) return value;
  }
  throw new RangeError(`Not a YYYY-MM-DD day or YYYY-MM-DDTHH:MM:SSZ instant: ${value}`);
}

/** The FAKETIME value: frozen at that second, or `@` to start there and run on. */
export function faketimeValue(atUtc: string, clock: Clock): string {
  const stamp = instantFromDay(atUtc).replace("T", " ").replace("Z", "");
  return clock === "frozen" ? stamp : `@${stamp}`;
}

// ---------------------------------------------------------------- scope

/**
 * Scope entries come from target output: any relative path passes (Next.js route folders such as `[id]` and
 * `(group)`, spaces, unicode), each single-quoted in the script. Refused: absolute, a leading `-`, empty, `.` or
 * `..` parts, backslashes and control characters.
 */
export function validateScope(scope: readonly string[]): void {
  for (const entry of scope) {
    const parts = entry.split("/");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused here.
    const odd = /[\u0000-\u001f\u007f\\]/.test(entry) || parts.some((p) => p === "" || p === "." || p === "..");
    if (odd || entry.startsWith("-")) {
      throw new ProbeError(`Rejected scope entry ${JSON.stringify(entry)}: not a plain relative path`);
    }
  }
}

/**
 * One file as the test runner of the command reads it: `node --test` takes a glob, Jest a regular expression,
 * Vitest (and the rest) a plain path or substring. A path such as `[id]/route.test.ts` must match itself only.
 */
export function runnerFilter(command: string, file: string): string {
  // Node's glob takes no backslash escape (measured, Node 22): `[c]` matches c itself; braces and `!` cannot be
  // escaped that way, so `?` stands in for them (it matches that one character, or any other in its place).
  if (/(^|\s)--test(\s|$)/.test(command)) {
    return file.replaceAll(/[*?[\]()]/g, "[$&]").replaceAll(/[{}!]/g, "?");
  }
  if (/(^|[\s/])jest(\s|$)/.test(command)) return file.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return file;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The test command with `{files}` replaced by the quoted scope, or by the target's `testFiles`. */
export function testCommand(target: Pick<Target, "test" | "testFiles">, scope?: readonly string[]): string {
  let files = target.testFiles;
  if (scope && scope.length > 0) {
    validateScope(scope);
    files = scope.map((f) => shellQuote(runnerFilter(target.test, f))).join(" ");
  }
  return target.test.replaceAll("{files}", files).trim();
}

// ---------------------------------------------------------------- script

export interface ScriptInput {
  command: string;
  workdir: string;
}

/**
 * The POSIX sh script run inside the container (or the process group). Its
 * working folder comes from `mktemp -d` at run time: private (0700), with an
 * unpredictable name, under `$TMPDIR` when set. `PD_JUNIT` points into it.
 */
export function buildScript({ command, workdir }: ScriptInput): string {
  const log = `"$PD_DIR/out.log"`;
  return [
    `echo "PD_CLOCK $(date -u +%Y-%m-%dT%H:%M:%SZ)"`,
    `PD_DIR=$(mktemp -d) || { echo "PD_EXIT 127"; exit 0; }`,
    `export PD_JUNIT="$PD_DIR/junit.xml"`,
    `cd ${shellQuote(workdir)} || { echo "PD_EXIT 127"; exit 0; }`,
    `( ${command}\n) > ${log} 2>&1`,
    "rc=$?",
    `echo "PD_EXIT $rc"`,
    "echo PD_JUNIT_BEGIN",
    `cat "$PD_JUNIT" 2>/dev/null`,
    "echo",
    "echo PD_JUNIT_END",
    "echo PD_TAIL_BEGIN",
    `tail -n ${TAIL_LINES} ${log} 2>/dev/null`,
    "echo PD_TAIL_END",
  ].join("\n");
}

export interface ScriptOutput {
  clockSeen: string | null;
  exitCode: number | null;
  junit: string | null;
  tail: string;
}

/**
 * Reads the markers back. The clock line is only trusted as the very first
 * line, printed before any target code ran.
 */
export function parseScriptOutput(stdout: string): ScriptOutput {
  const text = stdout.replaceAll("\r\n", "\n");
  const lines = text.split("\n");
  const clock = /^PD_CLOCK (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/.exec(lines[0] ?? "");
  const exitLine = lines.findIndex((l) => /^PD_EXIT -?\d+$/.test(l));
  const exitCode = exitLine === -1 ? null : Number((lines[exitLine] as string).slice("PD_EXIT ".length));
  let junit: string | null = null;
  let tail = "";
  if (exitLine !== -1) {
    const rest = lines.slice(exitLine + 1);
    const tailBegin = rest.lastIndexOf("PD_TAIL_BEGIN");
    const tailEnd = rest.lastIndexOf("PD_TAIL_END");
    const head = tailBegin === -1 ? rest : rest.slice(0, tailBegin);
    if (tailBegin !== -1) tail = rest.slice(tailBegin + 1, tailEnd > tailBegin ? tailEnd : undefined).join("\n");
    const jBegin = head.indexOf("PD_JUNIT_BEGIN");
    const jEnd = head.lastIndexOf("PD_JUNIT_END");
    if (jBegin !== -1 && jEnd > jBegin) {
      const body = head
        .slice(jBegin + 1, jEnd)
        .join("\n")
        .trim();
      junit = body === "" ? null : body;
    }
  }
  return { clockSeen: clock ? (clock[1] as string) : null, exitCode, junit, tail };
}

// ---------------------------------------------------------------- docker

export interface DockerArgsInput {
  name: string;
  shiftId: string;
  home?: string | undefined;
  target: Pick<Target, "user" | "cpus" | "memory" | "timeZone">;
  image: string;
  atUtc: string;
  clock: Clock;
  script: string;
}

export function dockerArgs(i: DockerArgsInput): string[] {
  return [
    "run",
    "--rm",
    "--name",
    i.name,
    "--label",
    "postdated=1",
    "--label",
    `postdated.shift=${i.shiftId}`,
    ...(i.home ? ["--label", `postdated.home=${i.home}`] : []),
    "--network",
    "none",
    "--user",
    i.target.user,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--cpus",
    String(i.target.cpus),
    "--memory",
    i.target.memory,
    "--pids-limit",
    "512",
    "-e",
    `TZ=${i.target.timeZone}`,
    "-e",
    "CI=1",
    "-e",
    `LD_PRELOAD=${DEBIAN_FAKETIME_LIB}`,
    "-e",
    "FAKETIME_DONT_FAKE_MONOTONIC=1",
    "-e",
    `FAKETIME=${faketimeValue(i.atUtc, i.clock)}`,
    i.image,
    "sh",
    "-c",
    i.script,
  ];
}

/** Container names allow `[a-zA-Z0-9_.-]`; shift ids are cleaned to fit. */
export function containerName(shiftId: string, random: string): string {
  return `pd-${shiftId.replaceAll(/[^A-Za-z0-9_.-]/g, "-")}-${random}`;
}

// ---------------------------------------------------------------- process

export interface ProcessEnvInput {
  timeZone: string;
  pdDir: string;
  lib: string;
  atUtc: string;
  clock: Clock;
  nodeDir: string;
}

/**
 * Built from scratch: nothing from the host environment, so no secret reaches target code.
 * `TMPDIR` makes the script's `mktemp -d` land inside `pdDir`, which is removed afterwards.
 */
export function processEnv(i: ProcessEnvInput): Record<string, string> {
  return {
    PATH: `${i.nodeDir}:/usr/local/bin:/usr/bin:/bin`,
    HOME: i.pdDir,
    TZ: i.timeZone,
    CI: "1",
    TMPDIR: i.pdDir,
    LD_PRELOAD: i.lib,
    FAKETIME: faketimeValue(i.atUtc, i.clock),
    FAKETIME_DONT_FAKE_MONOTONIC: "1",
  };
}

// ---------------------------------------------------------------- verdict

export interface ClassifyInput {
  atUtc: string;
  timedOut: boolean;
  output: ScriptOutput;
  workdir: string;
}

export type Verdict = Pick<ProbeResult, "status" | "tests" | "failed" | "failures" | "voidReason">;

export function cut(message: string | null): string | null {
  if (message === null) return null;
  return message.length > MESSAGE_LIMIT ? message.slice(0, MESSAGE_LIMIT) : message;
}

function voided(reason: string): Verdict {
  return { status: "void", tests: 0, failed: 0, failures: [], voidReason: reason };
}

/** The rules of section 6, in order. The clock proof comes before anything the tests said. */
export function classify(i: ClassifyInput): Verdict {
  if (i.timedOut) return { status: "timeout", tests: 0, failed: 0, failures: [], voidReason: "timed out" };
  const seen = i.output.clockSeen;
  if (seen === null || Math.abs(Date.parse(seen) - Date.parse(i.atUtc)) > CLOCK_TOLERANCE_MS) {
    return voided(`clock proof failed: asked ${i.atUtc}, saw ${seen ?? "nothing"}`);
  }
  if (i.output.exitCode === null) return voided("probe script did not finish");
  if (i.output.junit === null) return voided("no JUnit report");
  let report: ReturnType<typeof parseJunit>;
  try {
    report = parseJunit(i.output.junit, i.workdir);
  } catch (error) {
    if (error instanceof JunitError) return voided(`broken JUnit report: ${error.message}`);
    throw error;
  }
  if (report.tests - report.skipped === 0) return voided("zero tests ran");
  const failures = report.cases
    .filter((c) => c.status === "fail")
    .map((c) => ({ testId: c.id, file: c.file, message: cut(c.message) }));
  if (failures.length > 0) return { status: "fail", tests: report.tests, failed: failures.length, failures };
  const rc = i.output.exitCode;
  if (rc !== 0) {
    const synthetic = { testId: `(suite) > exit ${rc}`, file: null, message: cut(i.output.tail.trim() || null) };
    return { status: "fail", tests: report.tests, failed: 1, failures: [synthetic] };
  }
  return { status: "pass", tests: report.tests, failed: 0, failures: [] };
}

// ---------------------------------------------------------------- run

interface RunPlan {
  command: string;
  args: string[];
  options: SpawnOptions;
  workdir: string;
  containerId?: string;
  onTimeout: (handle: SpawnHandle) => Promise<void>;
  cleanup: () => void;
}

function planDocker(req: ProbeRequest, deps: ProbeDeps, command: string): RunPlan {
  if (!req.image) throw new ProbeError(`Target ${req.target.id} has no image: run postdated prepare first`);
  const name = containerName(req.shiftId, deps.randomId());
  const script = buildScript({ command, workdir: CONTAINER_WORKDIR });
  const args = dockerArgs({ ...req, image: req.image, name, script });
  return {
    command: "docker",
    args,
    options: {},
    workdir: `${CONTAINER_WORKDIR}/`,
    containerId: name,
    onTimeout: async (handle) => {
      await deps.spawn("docker", ["kill", name]).done;
      handle.kill();
    },
    cleanup: () => {},
  };
}

function planProcess(req: ProbeRequest, deps: ProbeDeps, command: string): RunPlan {
  if (deps.platform !== "linux") {
    throw new ProbeError(`The process runner needs Linux with libfaketime; this host is ${deps.platform}. Use docker`);
  }
  if (!req.workdir) throw new ProbeError(`Target ${req.target.id} has no local directory for the process runner`);
  const pdDir = deps.makeTempDir();
  const lib = deps.env.POSTDATED_FAKETIME_LIB || DEBIAN_FAKETIME_LIB;
  const env = processEnv({ ...req, timeZone: req.target.timeZone, pdDir, lib, nodeDir: dirname(process.execPath) });
  return {
    command: "sh",
    args: ["-c", buildScript({ command, workdir: req.workdir })],
    options: { cwd: req.workdir, env, detached: true },
    workdir: req.workdir,
    onTimeout: async (handle) => handle.kill(),
    cleanup: () => deps.removeDir(pdDir),
  };
}

/** Runs the target's tests once at `req.atUtc` and says what happened. */
export async function runProbe(req: ProbeRequest, deps: ProbeDeps = realProbeDeps): Promise<ProbeResult> {
  instantFromDay(req.atUtc);
  const command = testCommand(req.target, req.scope);
  const plan = req.target.runner === "process" ? planProcess(req, deps, command) : planDocker(req, deps, command);
  const start = deps.now();
  const handle = deps.spawn(plan.command, plan.args, plan.options);
  if (plan.options.detached && handle.pid !== undefined) req.onProcessGroup?.(handle.pid);
  let timedOut = false;
  let aborted = false;
  let killing: Promise<void> = Promise.resolve();
  const kill = () => {
    killing = plan.onTimeout(handle).catch(() => {});
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, req.target.timeoutSeconds * 1000);
  const onAbort = () => {
    aborted = true;
    kill();
  };
  if (req.signal?.aborted) onAbort();
  else req.signal?.addEventListener("abort", onAbort, { once: true });
  let outcome: SpawnOutcome;
  try {
    outcome = await handle.done;
    await killing;
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener("abort", onAbort);
    plan.cleanup();
  }
  const end = deps.now();
  const output = parseScriptOutput(outcome.stdout);
  const verdict = classify({ atUtc: req.atUtc, timedOut, output, workdir: plan.workdir });
  if (verdict.status === "void" && output.clockSeen === null && outcome.stderr.trim()) {
    verdict.voidReason = `${verdict.voidReason}; ${cut(outcome.stderr.trim())}`;
  }
  return {
    ...verdict,
    clockSeen: output.clockSeen,
    durationMs: end - start,
    ...(plan.containerId ? { containerId: plan.containerId } : {}),
    ...(aborted ? { aborted: true } : {}),
    tail: output.tail,
    startedAt: new Date(start).toISOString(),
    finishedAt: new Date(end).toISOString(),
  };
}

// ---------------------------------------------------------------- real deps

const MAX_OUTPUT = 32 * 1024 * 1024;

export const realSpawn: SpawnFn = (command, args, options = {}) => {
  const child = nodeSpawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    detached: options.detached ?? false,
    shell: false,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  if (options.input !== undefined) {
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  }
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (d: string) => {
    if (stdout.length < MAX_OUTPUT) stdout += d;
  });
  child.stderr?.setEncoding("utf8").on("data", (d: string) => {
    if (stderr.length < MAX_OUTPUT) stderr += d;
  });
  const done = new Promise<SpawnOutcome>((resolve) => {
    child.on("error", (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  return {
    done,
    pid: child.pid,
    kill: () => {
      try {
        if (options.detached && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
    },
  };
};

export const realProbeDeps: ProbeDeps = {
  spawn: realSpawn,
  now: () => Date.now(),
  randomId: () => randomBytes(4).toString("hex"),
  platform: process.platform,
  env: process.env,
  makeTempDir: () => mkdtempSync(join(tmpdir(), "pd-probe-")),
  removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
};

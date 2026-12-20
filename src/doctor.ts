import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";

export const MIN_NODE = [22, 18] as const;
/** Below this the sweep pauses (plan 17.14), so doctor warns at the same line. */
export const MIN_FREE_BYTES = 3 * 1024 ** 3;

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RunResult {
  ok: boolean;
  stdout: string;
}

/** Everything doctor touches in the outside world, so tests can pass stand-ins. */
export interface DoctorDeps {
  nodeVersion: string;
  env: Record<string, string | undefined>;
  run: (command: string, args: string[]) => Promise<RunResult>;
  freeBytes: (path: string) => Promise<number>;
}

export function checkNode(version: string): Check {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return { name: "node", ok, detail: ok ? version : `${version}, need ${MIN_NODE.join(".")} or later` };
}

export async function checkDocker(deps: DoctorDeps): Promise<Check & { rootDir?: string }> {
  const result = await deps.run("docker", ["info", "--format", "{{.ServerVersion}}|{{.DockerRootDir}}"]);
  const [version, rootDir] = result.stdout.trim().split("|");
  if (!result.ok || !version) {
    return { name: "docker", ok: false, detail: "not reachable: start Docker. The process runner still works" };
  }
  return { name: "docker", ok: true, detail: `server ${version}`, ...(rootDir ? { rootDir } : {}) };
}

export async function checkTirion(deps: DoctorDeps): Promise<Check> {
  const result = await deps.run("tirion", ["--version"]);
  const version = result.stdout.trim().split("\n")[0];
  return result.ok
    ? { name: "tirion", ok: true, detail: version || "found" }
    : { name: "tirion", ok: false, detail: "not on PATH: fixes cannot be written, the sweep still runs" };
}

/** Only says whether the token is set. Its value is never read into the output. */
export function checkSonarToken(env: DoctorDeps["env"]): Check {
  const ok = Boolean(env.SONAR_TOKEN?.trim());
  return { name: "SONAR_TOKEN", ok, detail: ok ? "set" : "missing: the SonarQube gate cannot run" };
}

export async function checkDisk(deps: DoctorDeps, path: string): Promise<Check> {
  try {
    const free = await deps.freeBytes(path);
    const gb = (free / 1024 ** 3).toFixed(1);
    const ok = free >= MIN_FREE_BYTES;
    return { name: "disk", ok, detail: `${gb} GB free at ${path}${ok ? "" : ", need 3 GB"}` };
  } catch {
    return { name: "disk", ok: false, detail: `cannot read free space at ${path}` };
  }
}

export async function runDoctor(deps: DoctorDeps, fallbackPath: string): Promise<Check[]> {
  const docker = await checkDocker(deps);
  // On Docker Desktop the root dir lives inside a VM and is not a host path;
  // then the current directory's drive is the best measure we have.
  const diskPath = docker.rootDir && (await canStat(deps, docker.rootDir)) ? docker.rootDir : fallbackPath;
  const { rootDir: _rootDir, ...dockerCheck } = docker;
  return [
    checkNode(deps.nodeVersion),
    dockerCheck,
    await checkTirion(deps),
    checkSonarToken(deps.env),
    await checkDisk(deps, diskPath),
  ];
}

async function canStat(deps: DoctorDeps, path: string): Promise<boolean> {
  try {
    await deps.freeBytes(path);
    return true;
  } catch {
    return false;
  }
}

export function formatChecks(checks: Check[]): string {
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map((c) => `${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(width)}  ${c.detail}`);
  const ready = checks.every((c) => c.ok);
  return `${lines.join("\n")}\n${ready ? "ready" : "not ready"}\n`;
}

export const realDeps: DoctorDeps = {
  nodeVersion: process.version,
  env: process.env,
  run: (command, args) =>
    new Promise((resolve) => {
      execFile(command, args, { timeout: 15_000 }, (error, stdout) => {
        resolve({ ok: !error, stdout: String(stdout) });
      });
    }),
  freeBytes: async (path) => {
    const stats = await statfs(path);
    return stats.bavail * stats.bsize;
  },
};

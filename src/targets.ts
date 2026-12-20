import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isLocalOrigin, localDir, type Target } from "./config.js";
import { type Ledger, probeKey } from "./ledger.js";
import type { ProbeRequest, ProbeResult, SpawnOptions, SpawnOutcome } from "./probe.js";

export const PLACEBO_RUNS = 3;
const IMAGE_UID = "1000:1000";

/** Runs a host program with an argument array, never through a shell. */
export type RunFn = (command: string, args: string[], options?: SpawnOptions) => Promise<SpawnOutcome>;

/** The image recipe: base image, libfaketime, the project in /w owned by 1000:1000, then the install. */
export function dockerfileFor(target: Pick<Target, "baseImage" | "origin" | "commit" | "install">): string {
  const source = isLocalOrigin(target.origin)
    ? `COPY --chown=${IMAGE_UID} . /w`
    : `RUN git clone ${target.origin} /w && git -C /w checkout --detach ${target.commit}`;
  return [
    `FROM ${target.baseImage}`,
    "USER root",
    "RUN apt-get update && apt-get install -y --no-install-recommends faketime && rm -rf /var/lib/apt/lists/*",
    `RUN mkdir -p /w && chown ${IMAGE_UID} /w`,
    `USER ${IMAGE_UID}`,
    "WORKDIR /w",
    source,
    `RUN ${target.install}`,
    "",
  ].join("\n");
}

function listFiles(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, root, out);
    else if (entry.isFile()) out.push(relative(root, full).split(sep).join("/"));
  }
}

/** sha256 over the sorted relative paths and contents of a directory. */
export function treeShaOfDir(dir: string): string {
  const files: string[] = [];
  listFiles(dir, dir, files);
  files.sort((a, b) => (a < b ? -1 : Number(a > b)));
  const hash = createHash("sha256");
  for (const file of files) {
    const content = createHash("sha256")
      .update(readFileSync(join(dir, file)))
      .digest("hex");
    hash.update(`${file}\0${content}\n`);
  }
  return hash.digest("hex");
}

/** The project directory of a `local:` origin, on the host. */
export function localPath(target: Pick<Target, "origin">, baseDir: string): string | undefined {
  return isLocalOrigin(target.origin) ? resolve(baseDir, localDir(target.origin)) : undefined;
}

/** A git origin is pinned by its commit; a local one by the hash of its files. */
export function treeShaFor(target: Pick<Target, "origin" | "commit">, baseDir: string): string {
  const dir = localPath(target, baseDir);
  if (dir) return treeShaOfDir(dir);
  return target.commit as string;
}

/**
 * `docker build` with the Dockerfile on stdin: a local dir is the build
 * context; a git origin needs none (it clones inside the build).
 */
export function buildArgs(image: string, contextDir: string | undefined): string[] {
  return contextDir ? ["build", "--tag", image, "--file", "-", contextDir] : ["build", "--tag", image, "-"];
}

export function imageTag(id: string, treeSha: string): string {
  return `postdated/${id}:${treeSha.slice(0, 12)}`;
}

/** The current second, as a probe instant. */
export function currentSecond(nowMs: number): string {
  return new Date(Math.floor(nowMs / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 0;
  return sorted.length % 2
    ? (sorted[mid] as number)
    : Math.round(((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2);
}

function lastLines(text: string, n = 5): string {
  return text.trim().split("\n").slice(-n).join("\n");
}

export interface PrepareDeps {
  run: RunFn;
  probe: (req: ProbeRequest) => Promise<ProbeResult>;
  now: () => number;
  randomId: () => string;
  ledger: Ledger;
  out: (line: string) => void;
}

export interface PrepareOutcome {
  id: string;
  ok: boolean;
  reason?: string;
  treeSha?: string;
  image?: string;
}

/** Builds (or reuses) the image, runs the placebo probes and saves the target row. */
export async function prepareTarget(target: Target, baseDir: string, deps: PrepareDeps): Promise<PrepareOutcome> {
  const fail = (reason: string): PrepareOutcome => {
    deps.out(`${target.id}: FAILED: ${reason}`);
    return { id: target.id, ok: false, reason };
  };
  try {
    const workdir = localPath(target, baseDir);
    const treeSha = treeShaFor(target, baseDir);
    let image: string | undefined;
    if (target.runner === "docker") {
      image = imageTag(target.id, treeSha);
      const existing = await deps.run("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
      if (existing.code === 0) {
        deps.out(`${target.id}: image ${image} reused`);
      } else {
        deps.out(`${target.id}: building ${image}`);
        const built = await deps.run("docker", buildArgs(image, workdir), { input: dockerfileFor(target) });
        if (built.code !== 0) return fail(`image build failed:\n${lastLines(built.stderr || built.stdout)}`);
      }
    }

    const atUtc = currentSecond(deps.now());
    const shiftId = `prepare-${deps.randomId()}`;
    const durations: number[] = [];
    const excluded = new Set<string>();
    for (let repetition = 0; repetition < PLACEBO_RUNS; repetition++) {
      const req: ProbeRequest = {
        target,
        treeSha,
        atUtc,
        clock: "frozen",
        purpose: "placebo",
        repetition,
        shiftId,
        ...(image ? { image } : {}),
        ...(workdir ? { workdir } : {}),
      };
      const result = await deps.probe(req);
      record(deps.ledger, req, result, deps.randomId());
      if (result.status === "void" || result.status === "timeout") {
        const why = result.voidReason ? `: ${result.voidReason}` : "";
        return fail(`placebo ${repetition + 1} was ${result.status}${why}`);
      }
      durations.push(result.durationMs);
      for (const f of result.failures) excluded.add(f.testId);
    }

    const suiteMs = median(durations);
    deps.ledger.upsertTarget({
      id: target.id,
      origin: target.origin,
      commit_sha: target.commit ?? treeSha,
      licence: target.licence,
      image_id: image ?? null,
      suite_ms: suiteMs,
      time_zone: target.timeZone,
      runner: target.runner,
      mirror_repo: target.mirrorRepo ?? null,
      sonar_key: target.sonarKey ?? null,
      excluded_tests_json: JSON.stringify([...excluded].sort((a, b) => a.localeCompare(b))),
    });
    const note = excluded.size
      ? `, ${excluded.size} tests excluded (fail with the clock tool on: not a time problem)`
      : "";
    deps.out(`${target.id}: prepared, ${PLACEBO_RUNS} placebo runs, suite ${suiteMs} ms${note}`);
    return { id: target.id, ok: true, treeSha, ...(image ? { image } : {}) };
  } catch (error) {
    return fail((error as Error).message);
  }
}

/** Saves a probe and its failures in the ledger. */
export function record(ledger: Ledger, req: ProbeRequest, result: ProbeResult, id: string): { inserted: boolean } {
  const key = probeKey({ ...req, targetId: req.target.id, timeZone: req.target.timeZone });
  return ledger.recordProbe(
    {
      id: `p-${id}`,
      probe_key: key,
      shift_id: req.shiftId,
      target_id: req.target.id,
      tree_sha: req.treeSha,
      at_utc: req.atUtc,
      purpose: req.purpose,
      scope: [...(req.scope ?? [])].sort((a, b) => a.localeCompare(b)).join(","),
      repetition: req.repetition,
      status: result.status,
      tests: result.tests,
      failed: result.failed,
      duration_ms: result.durationMs,
      clock_seen: result.clockSeen,
      container_id: result.containerId ?? null,
      started_at: result.startedAt,
      finished_at: result.finishedAt,
    },
    result.failures.map((f) => ({ testId: f.testId, message: f.message, file: f.file })),
  );
}

/** Prepares every target; one failing target does not stop the others. */
export async function prepareAll(targets: Target[], baseDir: string, deps: PrepareDeps): Promise<PrepareOutcome[]> {
  const outcomes: PrepareOutcome[] = [];
  for (const target of targets) outcomes.push(await prepareTarget(target, baseDir, deps));
  return outcomes;
}

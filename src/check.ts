import type { Target } from "./config.js";
import type { Ledger } from "./ledger.js";
import type { ProbeRequest, ProbeResult } from "./probe.js";
import { imageTag, localPath, record, treeShaFor } from "./targets.js";

export const EXIT_PASS = 0;
export const EXIT_ERROR = 1;
export const EXIT_FAIL = 3;

export interface CheckDeps {
  probe: (req: ProbeRequest) => Promise<ProbeResult>;
  randomId: () => string;
  ledger: Ledger;
  out: (text: string) => void;
}

export type CheckOutcome = "pass" | "fail" | "error";

function firstLine(message: string | null): string {
  return (message ?? "").trim().split("\n")[0]?.trim() ?? "";
}

function parseExcluded(json: string | null | undefined): Set<string> {
  try {
    const value: unknown = JSON.parse(json ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

/** Formats one probe as the header, one line per new failure and a verdict. */
export function formatCheck(
  target: Pick<Target, "id">,
  atUtc: string,
  result: ProbeResult,
  excluded: Set<string>,
): { text: string; outcome: CheckOutcome } {
  const lines = [`${target.id} at ${atUtc} (clock seen ${result.clockSeen ?? "none"})`];
  if (result.status === "void" || result.status === "timeout") {
    lines.push(`  verdict: ${result.status.toUpperCase()}: ${result.voidReason ?? "no reason"}`);
    return { text: `${lines.join("\n")}\n`, outcome: "error" };
  }
  const shown = result.failures.filter((f) => !excluded.has(f.testId));
  const skipped = result.failures.length - shown.length;
  for (const f of shown) lines.push(`  FAIL ${f.testId}: ${firstLine(f.message)}`);
  if (skipped > 0) {
    lines.push(`  (${skipped} failing test${skipped === 1 ? "" : "s"} not shown: also failed in the placebo runs)`);
  }
  if (shown.length > 0) {
    lines.push(`  verdict: FAIL, ${shown.length} of ${result.tests} tests fail on ${atUtc}`);
    return { text: `${lines.join("\n")}\n`, outcome: "fail" };
  }
  lines.push(`  verdict: PASS, ${result.tests} tests`);
  return { text: `${lines.join("\n")}\n`, outcome: "pass" };
}

/** Probes one target at `atUtc` with purpose `check` and records the probe. */
export async function checkTarget(
  target: Target,
  baseDir: string,
  atUtc: string,
  deps: CheckDeps,
): Promise<CheckOutcome> {
  try {
    const row = deps.ledger.getTarget(target.id);
    if (!row) {
      deps.out(`${target.id}: not prepared. Run: postdated prepare --target ${target.id}\n`);
      return "error";
    }
    const treeSha = treeShaFor(target, baseDir);
    const workdir = localPath(target, baseDir);
    let image: string | undefined;
    if (target.runner === "docker") {
      image = imageTag(target.id, treeSha);
      if (row.image_id !== image) {
        deps.out(`${target.id}: changed since it was prepared. Run: postdated prepare --target ${target.id}\n`);
        return "error";
      }
    }
    const req: ProbeRequest = {
      target,
      treeSha,
      atUtc,
      clock: target.clock,
      purpose: "check",
      repetition: 0,
      shiftId: "check",
      ...(image ? { image } : {}),
      ...(workdir ? { workdir } : {}),
    };
    const result = await deps.probe(req);
    record(deps.ledger, req, result, deps.randomId());
    const { text, outcome } = formatCheck(target, atUtc, result, parseExcluded(row.excluded_tests_json));
    deps.out(text);
    return outcome;
  } catch (error) {
    deps.out(`${target.id}: ERROR: ${(error as Error).message}\n`);
    return "error";
  }
}

/** 0 when every target passes, 3 when any fails on that date, 1 on void, timeout or error. */
export function exitCodeFor(outcomes: CheckOutcome[]): number {
  if (outcomes.includes("error")) return EXIT_ERROR;
  if (outcomes.includes("fail")) return EXIT_FAIL;
  return EXIT_PASS;
}

export async function runCheck(targets: Target[], baseDir: string, atUtc: string, deps: CheckDeps): Promise<number> {
  const outcomes: CheckOutcome[] = [];
  for (const target of targets) outcomes.push(await checkTarget(target, baseDir, atUtc, deps));
  return exitCodeFor(outcomes);
}

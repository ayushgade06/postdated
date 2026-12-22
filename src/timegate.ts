import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RECHECK_RUNS, scopeOf } from "./bisector.js";
import { riskyDays } from "./calendar.js";
import type { Target } from "./config.js";
import { isAllowedPath } from "./fixer.js";
import type { BombRow, GateResult, Ledger } from "./ledger.js";
import { probeKey } from "./ledger.js";
import { instantFromDay, type ProbeRequest, type ProbeResult } from "./probe.js";
import { currentSecond, type RunFn, record } from "./targets.js";

export type CheckId = "G1" | "G2" | "G3" | "G4" | "G5" | "G6" | "G7";

export interface GateCheck {
  id: CheckId;
  result: GateResult;
  /** Empty when the check passed; otherwise one plain reason per line. */
  detail: string;
}

// ---------------------------------------------------------------- the diff (G5)

export interface DiffFile {
  path: string;
  deleted: boolean;
  added: string[];
  removed: string[];
}

function stripPrefix(name: string): string | null {
  if (name === "/dev/null") return null;
  return name.replace(/^[ab]\//, "");
}

/** The files of a `git diff` text with their added and removed lines (no context lines). */
export function parseUnifiedDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let inHunk = false;
  for (const raw of patch.replaceAll("\r\n", "\n").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
      current = { path: m ? (m[2] as string) : raw.slice(11), deleted: false, added: [], removed: [] };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (!inHunk) {
      if (raw.startsWith("deleted file mode")) current.deleted = true;
      else if (raw.startsWith("+++ ")) {
        const to = stripPrefix(raw.slice(4).trim());
        if (to) current.path = to;
      } else if (raw.startsWith("@@")) inHunk = true;
      continue;
    }
    if (raw.startsWith("@@")) continue;
    if (raw.startsWith("+")) current.added.push(raw.slice(1));
    else if (raw.startsWith("-")) current.removed.push(raw.slice(1));
  }
  return files;
}

/** `test(`, `it(`, `describe(`, also with a modifier (`test.skip(`): a skipped test is still there, just skipped. */
const TEST_CALL = /(?<![\w.$])(?:test|it|describe)(?:\.\w+)?\s*\(/g;
const SKIP = /\.skip\b|\bskip\s*:|\.todo\b|(?<![\w.$])xit\s*\(|(?<![\w.$])xdescribe\s*\(|\bt\.skip\s*\(/g;
const ASSERTION = /\bassert\b|\bexpect\s*\(/g;
const DEPENDENCY_FILES = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]);
const FORBIDDEN = [
  /^\.github\//,
  /^\.postdated\//,
  /^\.circleci\//,
  /(^|\/)sonar-project\.properties$/,
  /^\.gitlab-ci\.yml$/,
  /^\.travis\.yml$/,
  /^azure-pipelines\.yml$/,
  /^Jenkinsfile$/,
];

function countIn(lines: readonly string[], re: RegExp): number {
  let n = 0;
  for (const line of lines) n += [...line.matchAll(re)].length;
  return n;
}

const ISO = /\b(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/g;
const YEAR = /(?<![\d.-])(19[7-9]\d|2[01]\d\d)(?![\d-])/g;

/** Every date literal in a line, as epoch ms: ISO dates and timestamps, then bare years (1 January). */
export function dateLiterals(line: string): { text: string; ms: number }[] {
  const out: { text: string; ms: number }[] = [];
  const rest = line.replaceAll(ISO, (text, y, mo, d, h, mi, s) => {
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0));
    if (!Number.isNaN(ms)) out.push({ text, ms });
    return " ";
  });
  for (const m of rest.matchAll(YEAR)) out.push({ text: m[0], ms: Date.UTC(Number(m[0]), 0, 1) });
  return out;
}

export interface DiffRulesInput {
  patch: string;
  breakUtc: string;
  maxChangedLines: number;
  allowedPaths: readonly string[];
}

export interface DiffRulesOutcome {
  reasons: string[];
  touchesProduct: boolean;
  changedLines: number;
}

/** G5, from the diff text only. Files outside `allowedPaths` pass here but mark the try `touches_product`. */
export function diffRules(i: DiffRulesInput): DiffRulesOutcome {
  const files = parseUnifiedDiff(i.patch);
  const reasons: string[] = [];
  const changedLines = files.reduce((n, f) => n + f.added.length + f.removed.length, 0);
  if (changedLines > i.maxChangedLines) {
    reasons.push(`G5: ${changedLines} changed lines, more than limits.maxChangedLines (${i.maxChangedLines})`);
  }
  const breakMs = Date.parse(i.breakUtc);
  for (const f of files) {
    const name = f.path.split("/").pop() as string;
    if (DEPENDENCY_FILES.has(name)) reasons.push(`G5: dependency file changed: ${f.path}`);
    if (FORBIDDEN.some((re) => re.test(f.path))) reasons.push(`G5: workflow, CI or Postdated file changed: ${f.path}`);
    if (isAllowedPath(f.path, i.allowedPaths)) {
      const before = countIn(f.removed, TEST_CALL);
      const after = countIn(f.added, TEST_CALL);
      if (after < before) reasons.push(`G5: test removed in ${f.path} (${before} test calls removed, ${after} added)`);
      if (countIn(f.added, SKIP) > countIn(f.removed, SKIP)) reasons.push(`G5: skip added in ${f.path}`);
      const lost = countIn(f.removed, ASSERTION) - countIn(f.added, ASSERTION);
      if (lost > 0) reasons.push(`G5: ${lost} fewer assertions in ${f.path}`);
    }
    const old = new Set(f.removed.flatMap((l) => dateLiterals(l).map((d) => d.text)));
    for (const line of f.added) {
      for (const d of dateLiterals(line)) {
        if (d.ms > breakMs && !old.has(d.text)) {
          reasons.push(
            `G5: date ${d.text} added in ${f.path}, later than the break ${i.breakUtc}: pushing the date out is not a fix`,
          );
        }
      }
    }
  }
  const touchesProduct = files.some((f) => !isAllowedPath(f.path, i.allowedPaths));
  return { reasons: [...new Set(reasons)], touchesProduct, changedLines };
}

// ---------------------------------------------------------------- the gate image

export function gateImageTag(targetId: string, attemptId: string): string {
  return `postdated/${targetId}-gate:${attemptId.toLowerCase().replaceAll(/[^a-z0-9_.-]/g, "-")}`;
}

/** The folder of the gate's build context that holds the changed files, at their paths. */
export const GATE_FILES = "files";

/**
 * Any relative path a project can hold: brackets, parentheses, spaces, `*`, `?`, unicode. Refused: absolute,
 * empty, `.` or `..` parts, backslashes and control characters.
 */
export function checkGatePath(path: string): void {
  const parts = path.split("/");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused here.
  const bad = /[\u0000-\u001f\u007f\\]/.test(path) || parts.some((p) => p === "" || p === "." || p === "..");
  if (bad) throw new Error(`Refused path in the diff: ${JSON.stringify(path)}`);
}

/**
 * `FROM` the target's image; the staged changed files (see `stageGateContext`) copied over `/w` (1000:1000),
 * deleted ones removed. No file path is ever a COPY source: BuildKit reads `[`, `*` and `?` there as a pattern,
 * even in the JSON form. `RUN` in exec form runs no shell, so no path is expanded either.
 */
export function gateDockerfile(baseImage: string, files: readonly DiffFile[]): string {
  for (const f of files) checkGatePath(f.path);
  const lines = [`FROM ${baseImage}`];
  if (files.some((f) => !f.deleted)) lines.push(`COPY --chown=1000:1000 ["${GATE_FILES}/", "/w/"]`);
  const gone = files.filter((f) => f.deleted).map((f) => `/w/${f.path}`);
  if (gone.length > 0) lines.push(`RUN ${JSON.stringify(["rm", "-f", "--", ...gone])}`);
  return `${lines.join("\n")}\n`;
}

/** Copies each changed (not deleted) file of the fixed tree to `<dir>/files/<path>`: the gate's build context. */
export function stageGateContext(tree: string, files: readonly DiffFile[], dir: string): void {
  mkdirSync(join(dir, GATE_FILES), { recursive: true });
  for (const f of files) {
    checkGatePath(f.path);
    if (f.deleted) continue;
    const to = join(dir, GATE_FILES, ...f.path.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    try {
      cpSync(join(tree, ...f.path.split("/")), to, { verbatimSymlinks: true });
    } catch (error) {
      throw new Error(`changed file ${JSON.stringify(f.path)} could not be staged: ${(error as Error).message}`);
    }
  }
}

/** Words in a failed `docker build` that point at Docker or the host, not at the files of the fix. */
const OUTSIDE_BUILD =
  /cannot connect to the docker daemon|is the docker daemon running|error during connect|docker daemon is not running|no space left on device|connection refused|i\/o timeout|tls handshake timeout|ENOENT|not recognized as an internal or external command/i;

// ---------------------------------------------------------------- the probes (G1 to G4)

/**
 * Who a gate that could not run is held against: `bomb` when the bomb's own fix made it fail (its files, its
 * gate image); `outside` when the cause lies outside the bomb (Docker down, disk full, GitHub unreachable).
 */
export type GateBlame = "bomb" | "outside";

/** The machinery failed (image build, void probes), not a check: the try is not consumed. */
export class GateBroken extends Error {
  override name = "GateBroken";
  constructor(
    message: string,
    readonly blame: GateBlame = "outside",
  ) {
    super(message);
  }
}

export interface GateInput {
  ledger: Ledger;
  shiftId: string;
  target: Target;
  /** The unfixed target: its tree and image (docker) or directory (process runner); tests that fail on a normal day. */
  base: { treeSha: string; image?: string | undefined; workdir?: string | undefined; excluded: ReadonlySet<string> };
  bomb: BombRow;
  /** The bomb's tests, and their files when every one of them has one. */
  tests: readonly string[];
  scope?: readonly string[] | undefined;
  attemptId: string;
  /** The worktree with the fix in it. */
  tree: string;
  patch: string;
  /** Risky days are taken from this window (both ends included). */
  window: { from: string; to: string };
  maxChangedLines: number;
  probe: (req: ProbeRequest) => Promise<ProbeResult>;
  run: RunFn;
  now: () => number;
  randomId: () => string;
  home?: string | undefined;
  /** Where the gate's build context is staged; the system's temp folder by default. */
  tmpDir?: string | undefined;
}

export interface GateOutcome {
  checks: GateCheck[];
  /** G1 to G5 all pass. */
  passed: boolean;
  reasons: string[];
  touchesProduct: boolean;
}

function firstLine(text: string | null): string {
  return (text ?? "").trim().split("\n")[0]?.slice(0, 200) ?? "";
}

function failText(f: { testId: string; message: string | null }): string {
  const m = firstLine(f.message);
  return m ? `${f.testId}: ${m}` : f.testId;
}

export function plusSeconds(atUtc: string, seconds: number): string {
  return new Date(Date.parse(atUtc) + seconds * 1000).toISOString().replace(".000Z", "Z");
}

export function plusYears(atUtc: string, years: number): string {
  const d = new Date(atUtc);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().replace(".000Z", "Z");
}

/**
 * Re-runs of the fixed tree take their own repetition slots (100, 200, 300; one more after a void), so they
 * never count as the first run of an instant.
 */
export const RERUN_SLOT = 100;

/** A tree id for the fixed code: the unfixed tree and the patch. */
export function gateTreeSha(baseTree: string, patch: string): string {
  return `gate-${createHash("sha256").update(`${baseTree}\n${patch}`).digest("hex").slice(0, 16)}`;
}

type Failure = { testId: string; message: string | null };

/**
 * G1 to G6 for one diff. G5 is decided from the diff; G1 to G4 run probes (purpose `gate`, frozen clock) on a
 * gate image, each looked up in the ledger first, so a gate replayed after a crash runs only what is missing.
 */
export async function runTimeGate(g: GateInput): Promise<GateOutcome> {
  const rules = diffRules({
    patch: g.patch,
    breakUtc: g.bomb.break_utc,
    maxChangedLines: g.maxChangedLines,
    allowedPaths: g.target.allowedPaths,
  });
  const docker = g.target.runner === "docker";
  const fixedTree = gateTreeSha(g.base.treeSha, g.patch);
  let image: string | undefined;
  if (docker) {
    if (!g.base.image) throw new GateBroken(`${g.target.id} has no image: run postdated prepare first`);
    const files = parseUnifiedDiff(g.patch);
    const context = mkdtempSync(join(g.tmpDir ?? tmpdir(), "pd-gate-"));
    try {
      let dockerfile: string;
      try {
        dockerfile = gateDockerfile(g.base.image, files);
        stageGateContext(g.tree, files, context);
      } catch (error) {
        throw new GateBroken((error as Error).message, "bomb");
      }
      image = gateImageTag(g.target.id, g.attemptId);
      const built = await g.run("docker", ["build", "--tag", image, "--file", "-", context], { input: dockerfile });
      if (built.code !== 0) {
        const text = built.stderr || built.stdout;
        const tail = text.trim().split("\n").slice(-3).join(" / ");
        throw new GateBroken(`gate image build failed: ${tail}`, OUTSIDE_BUILD.test(text) ? "outside" : "bomb");
      }
    } finally {
      rmSync(context, { recursive: true, force: true });
    }
  }
  try {
    const familyOf = (fixed: boolean, atUtc: string, scope?: readonly string[]) => ({
      targetId: g.target.id,
      treeSha: fixed ? fixedTree : g.base.treeSha,
      atUtc,
      timeZone: g.target.timeZone,
      scope,
    });
    /** Runs one probe and records it. */
    const runOnce = async (fixed: boolean, atUtc: string, scope: readonly string[] | undefined, repetition: number) => {
      const family = familyOf(fixed, atUtc, scope);
      const req: ProbeRequest = {
        target: g.target,
        treeSha: family.treeSha,
        atUtc,
        clock: "frozen",
        purpose: "gate",
        repetition,
        shiftId: g.shiftId,
        ...(scope && scope.length > 0 ? { scope: [...scope] } : {}),
        ...(docker ? { image: (fixed ? image : g.base.image) as string } : {}),
        ...(docker ? {} : { workdir: fixed ? g.tree : (g.base.workdir as string) }),
        ...(g.home ? { home: g.home } : {}),
      };
      const result = await g.probe(req);
      if (result.aborted) throw new GateBroken("stopped");
      record(g.ledger, req, result, g.randomId());
      const which = repetition >= RERUN_SLOT ? "fixed, re-run" : fixed ? "fixed" : "unfixed";
      g.ledger.addEvent({
        shiftId: g.shiftId,
        level: "info",
        kind: "gate.probe",
        targetId: g.target.id,
        bombId: g.bomb.id,
        message: `gate probe of ${g.bomb.id} at ${atUtc} (${which}): ${result.status}`,
        data: { probeKey: probeKey({ ...family, repetition }), status: result.status },
      });
    };
    const probe = async (fixed: boolean, atUtc: string, scope?: readonly string[]): Promise<Failure[]> => {
      const family = familyOf(fixed, atUtc, scope);
      for (let round = 0; round < 2; round++) {
        const known = g.ledger.family(family);
        if (known.decisive) {
          return g.ledger.failuresOf(known.decisive.id).filter((f) => !g.base.excluded.has(f.testId));
        }
        if (known.voids >= 2) break;
        await runOnce(fixed, atUtc, scope, known.count);
      }
      throw new GateBroken(`probes at ${atUtc} were void twice (${fixed ? "fixed" : "unfixed"} tree)`);
    };
    /** The tests that fail in one re-run of the fixed tree. */
    const rerun = async (n: number, atUtc: string, scope: readonly string[] | undefined): Promise<Set<string>> => {
      const family = familyOf(true, atUtc, scope);
      for (let slot = 0; slot < 2; slot++) {
        const repetition = n * RERUN_SLOT + slot;
        const key = probeKey({ ...family, repetition });
        if (!g.ledger.findProbe(key)) await runOnce(true, atUtc, scope, repetition);
        const row = g.ledger.findProbe(key);
        if (row?.status === "pass" || row?.status === "fail")
          return new Set(g.ledger.failuresOf(row.id).map((f) => f.testId));
      }
      throw new GateBroken(`re-run ${n} at ${atUtc} was void twice (fixed tree)`);
    };
    /**
     * Of tests that fail only with the fix, those that still fail in every re-run at the same instant: a flaky
     * test or a timeout on a busy machine is no regression. Re-runs hold only the files of the tests, as the
     * rechecker's do.
     */
    const steady = async (fails: readonly Failure[], atUtc: string): Promise<Failure[]> => {
      let left = [...fails];
      const ids = left.map((f) => f.testId);
      const scope = scopeOf(g.ledger, g.target.id, ids);
      for (let n = 1; n <= RECHECK_RUNS && left.length > 0; n++) {
        const again = await rerun(n, atUtc, scope);
        left = left.filter((f) => again.has(f.testId));
      }
      return left;
    };
    // Asked anew each time: the sweep goes on while the gate runs.
    const notFlaky = (fails: Failure[]) => {
      const flaky = g.ledger.flakyTests(g.shiftId, g.target.id);
      return fails.filter((f) => !flaky.has(f.testId));
    };
    const bombTests = new Set(g.tests);
    const ofBomb = (fails: Failure[]) => fails.filter((f) => bombTests.has(f.testId));
    const checks: GateCheck[] = [];
    const reasons: string[] = [];
    const decide = (id: CheckId, why: string[]) => {
      checks.push({ id, result: why.length === 0 ? "pass" : "fail", detail: why.join("\n") });
      reasons.push(...why);
    };

    const today = currentSecond(g.now());
    decide(
      "G1",
      (await steady(notFlaky(await probe(true, today)), today)).map(
        (f) => `G1: fails today at ${today}: ${failText(f)}`,
      ),
    );

    const g2: string[] = [];
    for (const at of [
      plusSeconds(g.bomb.break_utc, -1),
      plusSeconds(g.bomb.break_utc, 1),
      plusSeconds(g.bomb.break_utc, 86_400),
    ]) {
      for (const f of ofBomb(await probe(true, at, g.scope))) g2.push(`G2: fails at ${at}: ${failText(f)}`);
    }
    decide("G2", g2);

    const g3: string[] = [];
    for (const day of riskyDays(g.window.from, g.window.to)) {
      const at = instantFromDay(day);
      const before = new Set((await probe(false, at)).map((f) => f.testId));
      const after = notFlaky(await probe(true, at));
      const onlyFixed = await steady(
        after.filter((f) => !before.has(f.testId)),
        at,
      );
      for (const f of onlyFixed) g3.push(`G3: fails at ${at} (passed there before the fix): ${failText(f)}`);
      for (const f of after) {
        if (before.has(f.testId) && bombTests.has(f.testId) && at > g.bomb.break_utc)
          g3.push(`G3: still fails at ${at}: ${failText(f)}`);
      }
    }
    decide("G3", g3);

    const later = plusYears(g.bomb.break_utc, 100);
    decide(
      "G4",
      ofBomb(await probe(true, later, g.scope)).map(
        (f) => `G4: fails again 100 years ahead, at ${later}: ${failText(f)}`,
      ),
    );

    decide("G5", rules.reasons);
    checks.push({ id: "G6", result: "not_run", detail: "not built yet" });
    return { checks, passed: reasons.length === 0, reasons, touchesProduct: rules.touchesProduct };
  } finally {
    if (image) await g.run("docker", ["image", "rm", "--force", image]).catch(() => undefined);
  }
}

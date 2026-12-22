import { existsSync } from "node:fs";
import {
  buildDetectiveInput,
  collectSources,
  type DetectiveDeps,
  type DiagnoseOutcome,
  type Finding,
  findingSchema,
  listCodeFiles,
  reader,
  runDetective,
} from "./agents.js";
import type { ChainPayload } from "./bisector.js";
import type { Config, Target } from "./config.js";
import {
  type FixContext,
  type FixOutcome,
  fixTry,
  mirrorUrl,
  prepareWorktree,
  resetWorktree,
  type Supervised,
} from "./fixer.js";
import { type GatingServices, runGateStep, syncReport } from "./gatekeeper.js";
import type { OnLockRemoved } from "./gitlock.js";
import type { BombRow, Ledger } from "./ledger.js";
import type { Who } from "./nightlog.js";
import { plural } from "./nightlog.js";
import type { CrewPayload, Queue } from "./queue.js";
import { localPath, type RunFn } from "./targets.js";

/** What the Detective and the fixer need, for the crew and for `postdated fix` alike. */
export interface ChainServices {
  config: Config;
  baseDir: string;
  ledger: Ledger;
  dataDir: string;
  workDir: string;
  shiftId: string;
  detective: DetectiveDeps;
  /** Opened on first use: one supervisor per crew. */
  tirion: () => Promise<Supervised>;
  run: RunFn;
  env: Record<string, string | undefined>;
  now: () => number;
  randomId: () => string;
  say: (who: Who, what: string, kind: string, data?: Record<string, unknown>) => void;
  url?: (mirrorRepo: string) => string;
  /** The time gate, the mirror and SonarQube; without it a diff waits at the gate. */
  gating?: GatingServices;
}

export const STEP_RETRY_MS = 60_000;

function targetOf(s: ChainServices, bomb: BombRow): Target {
  const target = s.config.targets.find((t) => t.id === bomb.target_id);
  if (!target) throw new Error(`No target ${bomb.target_id} in the config`);
  return target;
}

function at(s: ChainServices): string {
  return new Date(s.now()).toISOString();
}

/** Logs each stale git lock removed for a bomb (or for a target's report), as one line and a `git.unlock` event. */
export function lockNote(
  s: Pick<ChainServices, "say">,
  who: "fixer" | "gatekeeper",
  about: { targetId: string; bombId?: string },
): OnLockRemoved {
  return (path) =>
    s.say(who, `removed a git lock left behind on ${about.bombId ?? about.targetId}: ${path}`, "git.unlock", {
      ...about,
      path,
    });
}

/** The source the Detective reads: the mirror at origin/main when there is one, else a local origin. */
async function sourceDir(s: ChainServices, target: Target, bomb: BombRow): Promise<string | undefined> {
  if (target.mirrorRepo) {
    const onLock = lockNote(s, "fixer", { targetId: target.id, bombId: bomb.id });
    try {
      const tree = await prepareWorktree(
        s.run,
        {
          workDir: s.workDir,
          targetId: target.id,
          bombId: bomb.id,
          url: (s.url ?? mirrorUrl)(target.mirrorRepo),
        },
        onLock,
      );
      await resetWorktree(s.run, tree, onLock);
      return tree;
    } catch (error) {
      s.say(
        "detective",
        `${bomb.id}: mirror not reachable (${(error as Error).message}); reading the local copy`,
        "warn",
      );
    }
  }
  const local = localPath(target, s.baseDir);
  return local && existsSync(local) ? local : undefined;
}

/** The failing tests of a bomb with their messages at the break (tests never seen failing there get none). */
export function failuresOf(
  ledger: Ledger,
  bomb: BombRow,
): { testId: string; message: string | null; file?: string | null }[] {
  const tests = ledger.testsOfBomb(bomb.id);
  const seen = new Map(ledger.failuresAt(bomb.target_id, bomb.break_utc, tests).map((f) => [f.testId, f]));
  return tests.map((t) => seen.get(t) ?? { testId: t, message: null });
}

export function findingOf(bomb: BombRow): Finding | undefined {
  const parsed = findingSchema.safeParse({
    bomb_class: bomb.class,
    root_cause: bomb.root_cause,
    file: bomb.file,
    line: bomb.line,
    in_test: bomb.in_test === null ? null : bomb.in_test === 1,
    strategy: bomb.strategy,
    confidence: bomb.confidence,
    needs_human: bomb.needs_human === null ? null : bomb.needs_human === 1,
  });
  return parsed.success ? parsed.data : undefined;
}

function park(s: ChainServices, bomb: BombRow, reason: string): void {
  s.ledger.updateBomb(bomb.id, { status: "parked", dismiss_reason: reason }, at(s));
}

/** Asks the Detective about a bomb and saves the finding (or parks the bomb). */
export async function diagnoseBomb(s: ChainServices, bomb: BombRow): Promise<DiagnoseOutcome> {
  const target = targetOf(s, bomb);
  const failures = failuresOf(s.ledger, bomb);
  const dir = await sourceDir(s, target, bomb);
  const sources = dir ? collectSources(failures, listCodeFiles(dir), reader(dir)) : { testFiles: [], imports: [] };
  const input = buildDetectiveInput({ targetId: target.id, breakUtc: bomb.break_utc, failures, ...sources });
  const outcome = await runDetective(
    { ledger: s.ledger, model: s.config.model, budgetUsd: s.config.limits.modelBudgetUsd, shiftId: s.shiftId },
    bomb,
    input,
    s.detective,
  );
  if (outcome.kind === "diagnosed") {
    const f = outcome.finding;
    s.ledger.updateBomb(
      bomb.id,
      {
        class: f.bomb_class,
        root_cause: f.root_cause,
        file: f.file,
        line: f.line,
        in_test: f.in_test ? 1 : 0,
        strategy: f.strategy,
        confidence: f.confidence,
        needs_human: f.needs_human ? 1 : 0,
        status: f.strategy === "park" ? "parked" : "diagnosed",
        ...(f.strategy === "park" ? { dismiss_reason: "the Detective found no safe automatic fix" } : {}),
      },
      at(s),
    );
  } else if (outcome.kind === "parked") {
    park(s, bomb, outcome.reason);
  }
  return outcome;
}

export function findingText(f: Finding): string {
  return `${f.bomb_class.replaceAll("_", " ")}, ${f.in_test ? "inside a test" : "in product code"}`;
}

/** Feedback for the next try: why the previous one failed. Tirion's own words are not passed on. */
export function feedbackOf(ledger: Ledger, bombId: string, number: number): string | undefined {
  const previous = ledger.attemptsOf(bombId).find((a) => a.number === number - 1);
  if (!previous) return undefined;
  const why = previous.reason ?? previous.outcome;
  return `Try ${previous.number} failed: ${why}. Make a different, real change this time.`;
}

/** One fix try of a diagnosed bomb, with the ledger updated. */
export async function fixBomb(s: ChainServices, bomb: BombRow, number: number): Promise<FixOutcome> {
  const target = targetOf(s, bomb);
  const finding = findingOf(bomb);
  if (!finding) throw new Error(`${bomb.id} has no diagnosis`);
  s.ledger.updateBomb(bomb.id, { status: "fixing" }, at(s));
  const ctx: FixContext = {
    config: s.config,
    ledger: s.ledger,
    dataDir: s.dataDir,
    workDir: s.workDir,
    shiftId: s.shiftId,
    run: s.run,
    tirion: await s.tirion(),
    env: s.env,
    now: s.now,
    randomId: s.randomId,
    onLock: lockNote(s, "fixer", { targetId: target.id, bombId: bomb.id }),
    ...(s.url ? { url: s.url } : {}),
  };
  const outcome = await fixTry(
    ctx,
    bomb,
    target,
    finding,
    failuresOf(s.ledger, bomb),
    number,
    feedbackOf(s.ledger, bomb.id, number),
  );
  if (outcome.kind === "error") park(s, bomb, outcome.reason);
  return outcome;
}

// ---------------------------------------------------------------- crew steps

export { diagnoseKey } from "./bisector.js";

export function fixKey(shiftId: string, bombId: string, number: number): string {
  return `${shiftId}|fix|${bombId}|${number}`;
}

export function gateKey(shiftId: string, bombId: string, number: number): string {
  return `${shiftId}|gate|${bombId}|${number}`;
}

type Step<K extends CrewPayload["step"]> = Extract<CrewPayload, { step: K }>;

export interface StepLease {
  crew: Queue;
  leaseId: string;
}

async function diagnoseStep(s: ChainServices, p: Step<"diagnose">, l: StepLease): Promise<string> {
  const bomb = s.ledger.getBomb(p.bombId);
  if (bomb?.status !== "confirmed") {
    l.crew.complete(l.leaseId, { skipped: true });
    return "skipped";
  }
  const outcome = await diagnoseBomb(s, bomb);
  if (outcome.kind === "error") throw new Error(`Detective call failed: ${outcome.reason}`);
  if (outcome.kind === "parked") {
    l.crew.complete(l.leaseId, { parked: outcome.reason });
    s.say("detective", `parked ${bomb.id}: ${outcome.reason}`, "bomb.park", {
      bombId: bomb.id,
      reason: outcome.reason,
    });
    return "parked";
  }
  const f = outcome.finding;
  const target = targetOf(s, bomb);
  if (f.strategy === "park") {
    l.crew.complete(l.leaseId, { parked: "strategy park" });
    s.say("detective", `parked ${bomb.id}: ${findingText(f)}, no safe automatic fix`, "bomb.park", { bombId: bomb.id });
    return "parked";
  }
  if (!target.mirrorRepo) {
    l.crew.complete(l.leaseId, { diagnosed: true, fixed: false });
    s.say(
      "detective",
      `${bomb.id}: ${findingText(f)}; ${target.id} has no mirror, so it is not fixed`,
      "bomb.diagnose",
      {
        bombId: bomb.id,
      },
    );
    return "diagnosed";
  }
  if (s.gating) await syncReport(s, target);
  const next: Step<"fix"> = { step: "fix", shiftId: p.shiftId, targetId: p.targetId, bombId: bomb.id, try: 1 };
  l.crew.enqueueCrew(fixKey(p.shiftId, bomb.id, 1), next, "high");
  l.crew.complete(l.leaseId, { diagnosed: true });
  s.say("detective", `hands ${bomb.id} to fixer: ${findingText(f)}`, "handoff", { bombId: bomb.id, step: "fix" });
  return "diagnosed";
}

async function fixStep(s: ChainServices, p: Step<"fix">, l: StepLease): Promise<string> {
  const bomb = s.ledger.getBomb(p.bombId);
  const done = s.ledger.attemptsOf(p.bombId).some((a) => a.number === p.try);
  if (!bomb || done || (bomb.status !== "diagnosed" && bomb.status !== "fixing")) {
    l.crew.complete(l.leaseId, { skipped: true });
    return "skipped";
  }
  const outcome = await fixBomb(s, bomb, p.try);
  const tries = s.config.limits.triesPerBomb;
  switch (outcome.kind) {
    case "diff": {
      const a = outcome.attempt;
      const gate: Step<"gate"> = {
        step: "gate",
        shiftId: p.shiftId,
        targetId: p.targetId,
        bombId: bomb.id,
        try: p.try,
      };
      l.crew.enqueueCrew(gateKey(p.shiftId, bomb.id, p.try), gate, "high");
      l.crew.complete(l.leaseId, { diff: a.diff_path ?? "" });
      s.say(
        "fixer",
        `${bomb.id} try ${p.try}: ${plural(a.lines_changed ?? 0, "line")} changed in ${plural(a.files_changed ?? 0, "file")}` +
          (a.touches_product ? " (touches product code)" : ""),
        "fix.diff",
        {
          bombId: bomb.id,
          try: p.try,
          lines: a.lines_changed,
          files: a.files_changed,
          touchesProduct: a.touches_product,
        },
      );
      return "diff";
    }
    case "failed": {
      s.say("fixer", `${bomb.id} try ${p.try} failed: ${outcome.reason}`, "fix.fail", { bombId: bomb.id, try: p.try });
      if (p.try < tries) {
        const next: Step<"fix"> = { ...p, try: p.try + 1 };
        l.crew.enqueueCrew(fixKey(p.shiftId, bomb.id, p.try + 1), next, "high");
        l.crew.complete(l.leaseId, { failed: outcome.reason });
      } else {
        s.ledger.updateBomb(bomb.id, { status: "parked", dismiss_reason: `no fix after ${tries} tries` }, at(s));
        l.crew.complete(l.leaseId, { parked: true });
        s.say("fixer", `parked ${bomb.id} after ${plural(tries, "try", "tries")}`, "bomb.park", { bombId: bomb.id });
      }
      return "failed";
    }
    case "error":
      l.crew.complete(l.leaseId, { error: outcome.reason });
      s.say("fixer", `parked ${bomb.id}: ${outcome.reason}`, "bomb.park", { bombId: bomb.id, reason: outcome.reason });
      return "error";
    case "defer":
      l.crew.defer(l.leaseId, outcome.reason, Math.max(0, outcome.untilMs - s.now()));
      s.say(
        "fixer",
        `${bomb.id} try ${p.try} waits: ${outcome.reason}, back at ${new Date(outcome.untilMs).toISOString()}`,
        "fix.defer",
        { bombId: bomb.id, untilMs: outcome.untilMs },
      );
      return "deferred";
    default:
      l.crew.complete(l.leaseId, { stopped: outcome.reason });
      s.say("fixer", `${bomb.id} not tried: ${outcome.reason}`, "fix.stop", {
        bombId: bomb.id,
        reason: outcome.reason,
      });
      return "stopped";
  }
}

/** Runs a chain crew step (diagnose, fix, gate, publish, sonar, merge); returns the outcome word for its span. */
export async function runChainStep(s: ChainServices, p: ChainPayload, l: StepLease): Promise<string> {
  if (p.step === "diagnose") return diagnoseStep(s, p, l);
  if (p.step === "fix") return fixStep(s, p, l);
  if (!s.gating) {
    l.crew.complete(l.leaseId, { waiting: "no gate in this run" });
    return "gate pending";
  }
  return runGateStep(s, p, l);
}

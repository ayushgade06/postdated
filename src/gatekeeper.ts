import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addDays, DEFAULT_WINDOW_DAYS } from "./calendar.js";
import { type ChainServices, failuresOf, findingOf, findingText, fixKey, type StepLease } from "./chain.js";
import type { Target } from "./config.js";
import { mirrorUrl, prepareWorktree, resetWorktree } from "./fixer.js";
import {
  commentOnce,
  editPullBody,
  mergePull,
  openPull,
  type Pull,
  pullBody,
  pullTitle,
  pushTry,
  viewPull,
} from "./forge.js";
import type { AttemptRow, BombRow, GateRow } from "./ledger.js";
import { plural } from "./nightlog.js";
import type { ProbeRequest, ProbeResult } from "./probe.js";
import type { CrewPayload } from "./queue.js";
import {
  GATE_WAIT_MS,
  linkBombIssues,
  nextPauseMs,
  pullRequestGate,
  type SonarClient,
  syncBombsFile,
} from "./sonar.js";
import { GateBroken, type GateCheck, type GateInput, runTimeGate } from "./timegate.js";

/** What the gate needs beyond the fixer: probes, the prepared targets, SonarQube. */
export interface GatingServices {
  probe: (req: ProbeRequest) => Promise<ProbeResult>;
  /** The unfixed target as prepared (tree, image or directory, excluded tests); undefined when it is not. */
  base: (target: Target) => GateInput["base"] | undefined;
  /** Undefined without `SONAR_TOKEN`: then no pull request can pass G7. */
  sonar: SonarClient | undefined;
  home?: string | undefined;
}

type Step<K extends CrewPayload["step"]> = Extract<CrewPayload, { step: K }>;

export function publishKey(shiftId: string, bombId: string, number: number): string {
  return `${shiftId}|publish|${bombId}|${number}`;
}
export function sonarStepKey(shiftId: string, bombId: string, number: number): string {
  return `${shiftId}|sonar|${bombId}|${number}`;
}
export function mergeKey(shiftId: string, bombId: string, number: number): string {
  return `${shiftId}|merge|${bombId}|${number}`;
}

function at(s: ChainServices): string {
  return new Date(s.now()).toISOString();
}

function targetOf(s: ChainServices, bomb: BombRow): Target {
  const target = s.config.targets.find((t) => t.id === bomb.target_id);
  if (!target) throw new Error(`No target ${bomb.target_id} in the config`);
  return target;
}

function gating(s: ChainServices): GatingServices {
  if (!s.gating) throw new Error("no gate in this run");
  return s.gating;
}

/** The sweep window of the bomb's shift (`firstDay`, `days`), else today and the default length. */
export function shiftWindow(s: ChainServices, shiftId: string): { from: string; to: string } {
  let from = at(s).slice(0, 10);
  let days = DEFAULT_WINDOW_DAYS;
  try {
    const c = JSON.parse(s.ledger.getShift(shiftId)?.config_json ?? "{}") as { firstDay?: unknown; days?: unknown };
    if (typeof c.firstDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(c.firstDay)) from = c.firstDay;
    if (typeof c.days === "number" && Number.isInteger(c.days) && c.days > 0) days = c.days;
  } catch {
    // keep the defaults
  }
  return { from, to: addDays(from, days - 1) };
}

/** The bomb's worktree, fetched and holding exactly the try's patch on top of the mirror's `main`. */
async function worktreeWithTry(s: ChainServices, target: Target, bomb: BombRow, attempt: AttemptRow): Promise<string> {
  const tree = await prepareWorktree(s.run, {
    workDir: s.workDir,
    targetId: target.id,
    bombId: bomb.id,
    url: (s.url ?? mirrorUrl)(target.mirrorRepo as string),
  });
  await resetWorktree(s.run, tree);
  const applied = await s.run("git", ["-C", tree, "apply", "--whitespace=nowarn", attempt.diff_path as string]);
  if (applied.code !== 0)
    throw new GateBroken(`the try's patch no longer applies: ${applied.stderr.trim().split("\n")[0]}`);
  return tree;
}

/** The newest try of a bomb with a diff that no check has turned down yet. */
export function openTry(s: ChainServices, bombId: string, number?: number): AttemptRow | undefined {
  const tries = s.ledger.attemptsOf(bombId).filter((a) => a.outcome === "diff" && a.diff_path && a.reason === null);
  return number === undefined ? tries.at(-1) : tries.find((a) => a.number === number);
}

/** Two gates in a row whose machinery failed (not the fix) stop merging for the rest of the shift. */
export function mergingStopped(s: ChainServices): boolean {
  const row = s.ledger.db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE shift_id = ? AND kind = 'merge.stopped'")
    .get(s.shiftId) as { n: number };
  return row.n > 0;
}

function noteGateMachinery(s: ChainServices, bomb: BombRow, broken: string | undefined): void {
  s.ledger.addEvent({
    shiftId: s.shiftId,
    level: broken ? "error" : "info",
    kind: broken ? "gate.broken" : "gate.ran",
    targetId: bomb.target_id,
    bombId: bomb.id,
    message: broken ? `gate of ${bomb.id} could not run: ${broken}` : `gate of ${bomb.id} ran`,
  });
  if (!broken || mergingStopped(s)) return;
  const last = s.ledger.db
    .prepare(
      "SELECT kind FROM events WHERE shift_id = ? AND kind IN ('gate.ran', 'gate.broken') ORDER BY id DESC LIMIT 2",
    )
    .all(s.shiftId) as { kind: string }[];
  if (last.length === 2 && last.every((r) => r.kind === "gate.broken")) {
    s.say(
      "gatekeeper",
      `STOP: two gates in a row could not run (${broken}); no more merges this night`,
      "merge.stopped",
      { bombId: bomb.id },
    );
  }
}

export type GateTryOutcome =
  { kind: "passed" } | { kind: "rejected"; reasons: string[] } | { kind: "broken"; reason: string };

/** G1 to G6 for one try; the checks go to the ledger, the bomb becomes `gated` when G1 to G5 pass. */
export async function gateTry(s: ChainServices, bomb: BombRow, attempt: AttemptRow): Promise<GateTryOutcome> {
  const g = gating(s);
  const target = targetOf(s, bomb);
  try {
    const base = g.base(target);
    if (!base) throw new GateBroken(`${target.id} is not prepared`);
    const tree = await worktreeWithTry(s, target, bomb, attempt);
    const tests = s.ledger.testsOfBomb(bomb.id);
    const files = s.ledger.filesOf(target.id, tests);
    const scope = tests.length > 0 && files.size === tests.length ? [...new Set(files.values())] : undefined;
    const out = await runTimeGate({
      ledger: s.ledger,
      shiftId: s.shiftId,
      target,
      base,
      bomb,
      tests,
      scope,
      attemptId: attempt.id,
      tree,
      patch: readFileSync(attempt.diff_path as string, "utf8"),
      window: shiftWindow(s, bomb.shift_id),
      maxChangedLines: s.config.limits.maxChangedLines,
      probe: g.probe,
      run: s.run,
      now: s.now,
      randomId: s.randomId,
      home: g.home,
    });
    noteGateMachinery(s, bomb, undefined);
    for (const c of out.checks) {
      s.ledger.recordGate({
        attempt_id: attempt.id,
        check_id: c.id,
        result: c.result,
        detail: c.detail || null,
        finished_at: at(s),
      });
    }
    s.ledger.updateAttempt(attempt.id, { touches_product: out.touchesProduct ? 1 : 0 });
    if (!out.passed) return { kind: "rejected", reasons: out.reasons };
    s.ledger.updateBomb(bomb.id, { status: "gated" }, at(s));
    return { kind: "passed" };
  } catch (error) {
    const reason = (error as Error).message;
    noteGateMachinery(s, bomb, reason);
    return { kind: "broken", reason };
  }
}

const SHORT: Record<string, string> = {
  G1: "breaks a test today",
  G2: "still fails just after the break",
  G3: "fails on a risky day where it passed before",
  G4: "fails again 100 years ahead",
  G7: "SonarQube gate failed",
};

/** A few words for the night log: why the first check failed. */
export function shortReason(reasons: readonly string[]): string {
  const first = reasons[0] ?? "";
  const id = first.slice(0, 2);
  if (id === "G5") return first.slice(4).split(" (")[0]?.split(", later than")[0] ?? first;
  return SHORT[id] ?? first;
}

/**
 * A try turned down by a check: its reasons become the feedback of the next try. After the last try the bomb
 * is parked and its pull request, if any, stays open with a comment.
 */
export async function rejectTry(
  s: ChainServices,
  bomb: BombRow,
  attempt: AttemptRow,
  reasons: readonly string[],
): Promise<"retry" | "parked"> {
  s.ledger.updateAttempt(attempt.id, { reason: reasons.join("\n").slice(0, 4_000) });
  const tries = s.config.limits.triesPerBomb;
  s.say("gatekeeper", `rejected ${bomb.id}: ${shortReason(reasons)}. Back to fixer`, "gate.reject", {
    bombId: bomb.id,
    try: attempt.number,
    reasons,
  });
  if (attempt.number < tries) {
    s.ledger.updateBomb(bomb.id, { status: "fixing" }, at(s));
    return "retry";
  }
  s.ledger.updateBomb(bomb.id, { status: "parked", dismiss_reason: `no fix after ${tries} tries` }, at(s));
  s.say("gatekeeper", `parked ${bomb.id} after ${plural(tries, "try", "tries")}`, "bomb.park", { bombId: bomb.id });
  const pull = s.ledger.pullOfBomb(bomb.id);
  const target = targetOf(s, bomb);
  if (pull && pull.state === "OPEN" && target.mirrorRepo) {
    await commentOnce(
      s.run,
      target.mirrorRepo,
      pull.number,
      `postdated-parked-${bomb.id}`,
      `Postdated stopped after ${plural(tries, "try", "tries")}: no try passed every gate. This pull request stays open for a person.\n\nLast reasons:\n\n${reasons.map((r) => `- ${r}`).join("\n")}`,
    );
  }
  return "parked";
}

function checksOf(s: ChainServices, attemptId: string): GateCheck[] {
  return s.ledger.gatesOf(attemptId).map((r: GateRow) => ({
    id: r.check_id as GateCheck["id"],
    result: r.result,
    detail: r.detail ?? "",
  }));
}

/** Pushes the try and opens (or updates) the bomb's pull request on the mirror. */
export async function publishTry(
  s: ChainServices,
  bomb: BombRow,
  attempt: AttemptRow,
): Promise<{ pull: Pull; sha: string }> {
  const target = targetOf(s, bomb);
  const repo = target.mirrorRepo;
  if (!repo) throw new Error(`${target.id} has no mirrorRepo`);
  const tree = await prepareWorktree(s.run, {
    workDir: s.workDir,
    targetId: target.id,
    bombId: bomb.id,
    url: (s.url ?? mirrorUrl)(repo),
  });
  const finding = findingOf(bomb);
  const { sha } = await pushTry({
    run: s.run,
    tree,
    bombId: bomb.id,
    number: attempt.number,
    summary: finding ? findingText(finding) : "tests fail from a fixed instant",
    diffPath: attempt.diff_path as string,
  });
  const body = bodyOf(s, bomb, attempt);
  const pull = await openPull(s.run, { repo, bombId: bomb.id, title: pullTitle(bomb.id, bomb.break_utc), body });
  let mergedAt: string | null = null;
  if (pull.state === "MERGED") mergedAt = (await viewPull(s.run, repo, pull.number)).mergedAt ?? null;
  s.ledger.savePull({
    attempt_id: attempt.id,
    repo,
    number: pull.number,
    url: pull.url,
    state: pull.state,
    merged_at: mergedAt,
  });
  return { pull, sha };
}

/** The pull request's text: what broke, the finding, the gate table as the ledger has it now, the tries. */
function bodyOf(s: ChainServices, bomb: BombRow, attempt: AttemptRow): string {
  const finding = findingOf(bomb);
  return pullBody({
    bombId: bomb.id,
    breakUtc: bomb.break_utc,
    failures: failuresOf(s.ledger, bomb),
    finding: finding ? `${findingText(finding)} (${finding.file}:${finding.line}). ${finding.root_cause}` : undefined,
    checks: checksOf(s, attempt.id),
    tries: attempt.number,
  });
}

export type SonarTryOutcome =
  | { kind: "pending"; reason: string }
  | { kind: "pass" }
  | { kind: "fail"; reasons: string[] }
  | { kind: "not_reached"; reason: string }
  | { kind: "none"; reason: string };

function recordG7(s: ChainServices, attempt: AttemptRow, result: GateCheck["result"], detail: string): void {
  s.ledger.recordGate({ attempt_id: attempt.id, check_id: "G7", result, detail: detail || null, finished_at: at(s) });
}

/** One look at G7. After `GATE_WAIT_MS` without an analysis the gate is not reached: the bomb goes back to `fixing`. */
export async function sonarTry(
  s: ChainServices,
  bomb: BombRow,
  attempt: AttemptRow,
  since: number,
): Promise<SonarTryOutcome> {
  const target = targetOf(s, bomb);
  const sonar = gating(s).sonar;
  const pull = s.ledger.pullOfBomb(bomb.id);
  if (!pull || !target.mirrorRepo) return { kind: "none", reason: "no pull request" };
  if (!sonar || !target.sonarKey) {
    const reason = !sonar ? "no SONAR_TOKEN" : `${target.id} has no sonarKey`;
    recordG7(s, attempt, "not_run", reason);
    return { kind: "none", reason };
  }
  const view = await viewPull(s.run, target.mirrorRepo, pull.number);
  let gate: Awaited<ReturnType<typeof pullRequestGate>>;
  try {
    gate = await pullRequestGate(sonar, target.sonarKey, pull.number, view.headRefOid ?? "");
  } catch (error) {
    gate = { kind: "pending", reason: (error as Error).message };
  }
  if (gate.kind === "pending") {
    if (s.now() - since < GATE_WAIT_MS) return gate;
    recordG7(s, attempt, "not_run", `gate not reached: ${gate.reason}`);
    s.ledger.updateBomb(bomb.id, { status: "fixing" }, at(s));
    return { kind: "not_reached", reason: gate.reason };
  }
  if (gate.kind === "pass") {
    recordG7(s, attempt, "pass", "");
    await linkBombIssues(sonar, s.ledger, target, at(s)).catch(() => 0);
    return gate;
  }
  recordG7(s, attempt, "fail", gate.reasons.join("\n"));
  return gate;
}

export type MergeOutcome =
  | { kind: "merged"; url: string }
  | { kind: "needs_human"; url: string; reason: string }
  | { kind: "stopped"; url: string };

/** G1 to G5 and G7 passed and no product code: merge. Product code, or no G7: `needs_human`, no merge. */
export async function mergeTry(s: ChainServices, bomb: BombRow, attempt: AttemptRow): Promise<MergeOutcome> {
  const target = targetOf(s, bomb);
  const repo = target.mirrorRepo as string;
  const pull = s.ledger.pullOfBomb(bomb.id);
  if (!pull) throw new Error(`${bomb.id} has no pull request`);
  const checks = checksOf(s, attempt.id);
  const passed = (id: GateCheck["id"]) => checks.find((c) => c.id === id)?.result === "pass";
  const timeGate = (["G1", "G2", "G3", "G4", "G5"] as const).every(passed);
  const product = (s.ledger.attemptsOf(bomb.id).find((a) => a.id === attempt.id)?.touches_product ?? 1) !== 0;
  let reason: string | undefined;
  if (!timeGate) reason = "the time gate did not pass";
  else if (product) reason = "it changes product code";
  else if (!passed("G7")) reason = "there is no passing SonarQube gate";
  // The table in the pull request was written before G7: bring it up to date first.
  await editPullBody(s.run, repo, pull.number, bodyOf(s, bomb, attempt));
  if (reason) {
    s.ledger.updateBomb(bomb.id, { status: "needs_human" }, at(s));
    await commentOnce(
      s.run,
      repo,
      pull.number,
      `postdated-needs-human-${bomb.id}`,
      product
        ? "This fix changes product code, not only tests. Postdated never merges that by itself: a person must review this product-code change before it is merged."
        : `Postdated did not merge this: ${reason}. A person must review it.`,
    );
    return { kind: "needs_human", url: pull.url, reason };
  }
  if (mergingStopped(s)) return { kind: "stopped", url: pull.url };
  const { mergedAt } = await mergePull(s.run, repo, pull.number);
  s.ledger.savePull({ ...pull, attempt_id: attempt.id, state: "MERGED", merged_at: mergedAt });
  s.ledger.updateBomb(bomb.id, { status: "merged" }, at(s));
  await syncReport(s, target);
  return { kind: "merged", url: pull.url };
}

/** Rewrites the mirror's `bombs.json` and links the issue keys SonarQube shows; a failure is logged, never fatal. */
export async function syncReport(s: ChainServices, target: Target): Promise<void> {
  if (!target.mirrorRepo) return;
  try {
    const out = await syncBombsFile({
      run: s.run,
      ledger: s.ledger,
      target,
      workDir: s.workDir,
      url: (s.url ?? mirrorUrl)(target.mirrorRepo),
    });
    s.ledger.addEvent({
      shiftId: s.shiftId,
      level: "info",
      kind: "sonar.sync",
      targetId: target.id,
      message: `bombs.json of ${target.mirrorRepo}: ${out.kind}`,
      data: { ...out },
    });
    if (s.gating?.sonar) await linkBombIssues(s.gating.sonar, s.ledger, target, at(s));
  } catch (error) {
    s.say("system", `time-bomb report of ${target.id} not synced: ${(error as Error).message}`, "sonar.sync_fail", {
      targetId: target.id,
    });
  }
}

// ---------------------------------------------------------------- crew steps

function nextFix(p: { shiftId: string; targetId: string; bombId: string; try: number }, l: StepLease) {
  const next: Step<"fix"> = { step: "fix", shiftId: p.shiftId, targetId: p.targetId, bombId: p.bombId, try: p.try + 1 };
  l.crew.enqueueCrew(fixKey(p.shiftId, p.bombId, p.try + 1), next, "high");
}

function load(s: ChainServices, p: { bombId: string; try: number }, statuses: readonly string[]) {
  const bomb = s.ledger.getBomb(p.bombId);
  const attempt = openTry(s, p.bombId, p.try);
  return bomb && attempt && statuses.includes(bomb.status) ? { bomb, attempt } : undefined;
}

async function gateStep(s: ChainServices, p: Step<"gate">, l: StepLease): Promise<string> {
  const found = load(s, p, ["fixing", "gated"]);
  if (!found) {
    l.crew.complete(l.leaseId, { skipped: true });
    return "skipped";
  }
  const { bomb, attempt } = found;
  const out = await gateTry(s, bomb, attempt);
  if (out.kind === "broken") {
    s.say(
      "gatekeeper",
      `${bomb.id} try ${p.try}: the gate could not run (${out.reason}); tried again later`,
      "gate.broken",
      {
        bombId: bomb.id,
      },
    );
    l.crew.fail(l.leaseId, out.reason, 60_000);
    return "broken";
  }
  if (out.kind === "rejected") {
    if ((await rejectTry(s, bomb, attempt, out.reasons)) === "retry") nextFix(p, l);
    l.crew.complete(l.leaseId, { rejected: true });
    return "rejected";
  }
  const next: Step<"publish"> = { ...p, step: "publish" };
  l.crew.enqueueCrew(publishKey(p.shiftId, bomb.id, p.try), next, "high");
  l.crew.complete(l.leaseId, { passed: true });
  s.say("gatekeeper", `${bomb.id} try ${p.try} passed the time gate`, "gate.pass", { bombId: bomb.id, try: p.try });
  return "passed";
}

async function publishStep(s: ChainServices, p: Step<"publish">, l: StepLease): Promise<string> {
  const found = load(s, p, ["gated"]);
  if (!found) {
    l.crew.complete(l.leaseId, { skipped: true });
    return "skipped";
  }
  const { pull } = await publishTry(s, found.bomb, found.attempt);
  const next: Step<"sonar"> = { ...p, step: "sonar", since: s.now() };
  l.crew.enqueueCrew(sonarStepKey(p.shiftId, p.bombId, p.try), next, "high");
  l.crew.complete(l.leaseId, { pull: pull.url });
  s.say("gatekeeper", `${p.bombId} try ${p.try} published: ${pull.url}`, "pr.publish", {
    bombId: p.bombId,
    url: pull.url,
  });
  return "published";
}

async function sonarStep(s: ChainServices, p: Step<"sonar">, l: StepLease): Promise<string> {
  const found = load(s, p, ["gated"]);
  if (!found) {
    l.crew.complete(l.leaseId, { skipped: true });
    return "skipped";
  }
  const { bomb, attempt } = found;
  const out = await sonarTry(s, bomb, attempt, p.since);
  switch (out.kind) {
    case "pending":
      l.crew.defer(l.leaseId, out.reason, nextPauseMs(s.now() - p.since));
      return "waiting";
    case "not_reached":
      l.crew.complete(l.leaseId, { notReached: true });
      s.say("gatekeeper", `${bomb.id}: SonarQube gate not reached in 30 minutes; moving on`, "gate.not_reached", {
        bombId: bomb.id,
      });
      return "not reached";
    case "fail":
      if ((await rejectTry(s, bomb, attempt, out.reasons)) === "retry") nextFix(p, l);
      l.crew.complete(l.leaseId, { rejected: true });
      return "rejected";
    default: {
      const next: Step<"merge"> = {
        step: "merge",
        shiftId: p.shiftId,
        targetId: p.targetId,
        bombId: p.bombId,
        try: p.try,
      };
      l.crew.enqueueCrew(mergeKey(p.shiftId, p.bombId, p.try), next, "high");
      l.crew.complete(l.leaseId, { g7: out.kind });
      return out.kind === "pass" ? "passed" : "no gate";
    }
  }
}

export function sayMerge(s: ChainServices, bombId: string, out: MergeOutcome): void {
  if (out.kind === "merged") {
    s.say("gatekeeper", `passed ${bombId}: time gate and SonarQube gate. Merged ${out.url}`, "pr.merge", {
      bombId,
      url: out.url,
    });
  } else if (out.kind === "needs_human" && out.reason === "it changes product code") {
    s.say("gatekeeper", `${bombId} changes product code: left for a person ${out.url}`, "bomb.needs_human", {
      bombId,
      url: out.url,
    });
  } else if (out.kind === "needs_human") {
    s.say("gatekeeper", `${bombId}: ${out.reason}; left for a person ${out.url}`, "bomb.needs_human", {
      bombId,
      url: out.url,
    });
  } else {
    s.say("gatekeeper", `${bombId} passed but merging is stopped this night: ${out.url}`, "pr.hold", {
      bombId,
      url: out.url,
    });
  }
}

async function mergeStep(s: ChainServices, p: Step<"merge">, l: StepLease): Promise<string> {
  const found = load(s, p, ["gated"]);
  if (!found) {
    l.crew.complete(l.leaseId, { skipped: true });
    return "skipped";
  }
  const out = await mergeTry(s, found.bomb, found.attempt);
  sayMerge(s, p.bombId, out);
  l.crew.complete(l.leaseId, { outcome: out.kind });
  return out.kind;
}

/** The gatekeeper's crew steps. */
export function runGateStep(
  s: ChainServices,
  p: Step<"gate"> | Step<"publish"> | Step<"sonar"> | Step<"merge">,
  l: StepLease,
): Promise<string> {
  if (p.step === "gate") return gateStep(s, p, l);
  if (p.step === "publish") return publishStep(s, p, l);
  if (p.step === "sonar") return sonarStep(s, p, l);
  return mergeStep(s, p, l);
}

/** Where a bomb's worktree lives. */
export function worktreePath(workDir: string, targetId: string, bombId: string): string {
  return join(workDir, targetId, bombId);
}

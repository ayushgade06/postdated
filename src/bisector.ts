import { createHash } from "node:crypto";
import { type BisectOutcome, bisect, bisectEnd, type Verdict } from "./bisect.js";
import type { Target } from "./config.js";
import { type BombStatus, FLAKY_REASON, type Ledger, type ProbePurpose } from "./ledger.js";
import { count, plural, type Who } from "./nightlog.js";
import { instantFromDay } from "./probe.js";
import { CREW, type CrewPayload, crewPayloadSchema, type LeasedWork, type Queue } from "./queue.js";

/** Re-runs of a failing day before its tests count as steady. */
export const RECHECK_RUNS = 3;
/** How long the end search waits for the sweep to decide a later day. */
export const END_RETRY_MS = 5 * 60_000;
export const STEP_RETRY_MS = 60_000;

export interface Prepared {
  target: Target;
  treeSha: string;
  image?: string | undefined;
  workdir?: string | undefined;
  excluded: Set<string>;
}

/** What one ledger-first probe said: its status and the ids of every test that failed. */
export interface Seen {
  status: "pass" | "fail" | "void";
  failing: ReadonlySet<string>;
}

export interface ProbeAsk {
  atUtc: string;
  scope: string[] | undefined;
  purpose: ProbePurpose;
  repetition: number;
}

/** A probe of a step was void twice: the step fails and runs again later. */
export class VoidStep extends Error {
  override name = "VoidStep";
}

/** A probe of a step was stopped: the step is deferred and runs again on resume. */
export class AbortedStep extends Error {
  override name = "AbortedStep";
}

export interface CrewContext {
  shiftId: string;
  ledger: Ledger;
  crew: Queue;
  sweep: Queue;
  prepared: Map<string, Prepared>;
  rebisectMs: number;
  now: () => number;
  say: (who: Who, what: string, kind: string, data?: Record<string, unknown>) => void;
  /** The ledger-first probe of crew.ts: reuses a recorded probe of the same key, or runs and records it. */
  probe: (prep: Prepared, ask: ProbeAsk, leaseId: string) => Promise<Seen>;
  /** Set when the Detective and the fixer can run: a confirmed bomb is handed on to them. */
  chain?: {
    run: (p: ChainPayload, leaseId: string) => Promise<string>;
  };
}

export const CHAIN_STEPS = ["diagnose", "fix", "gate", "publish", "sonar", "merge"] as const;
export type ChainPayload = Extract<CrewPayload, { step: (typeof CHAIN_STEPS)[number] }>;

function isChainStep(p: CrewPayload): p is ChainPayload {
  return (CHAIN_STEPS as readonly string[]).includes(p.step);
}

export function diagnoseKey(shiftId: string, bombId: string): string {
  return `${shiftId}|diagnose|${bombId}`;
}

// ---------------------------------------------------------------- keys and text

export function recheckKey(shiftId: string, targetId: string, day: string, after?: string): string {
  return `${shiftId}|recheck|${targetId}|${day}${after ? `|after-${after}` : ""}`;
}

function testsHash(tests: readonly string[]): string {
  const sorted = [...tests].sort((a, b) => a.localeCompare(b));
  return createHash("sha256").update(sorted.join("\n")).digest("hex").slice(0, 8);
}

export function bisectKey(p: {
  shiftId: string;
  targetId: string;
  day: string;
  lo?: string | undefined;
  tests: string[];
  after?: string | undefined;
}) {
  const round = p.after ? `|after-${p.after}` : "";
  return `${p.shiftId}|bisect|${p.targetId}|${p.day}|${p.lo ?? ""}|${testsHash(p.tests)}${round}`;
}

export function rebisectKey(shiftId: string, bombId: string): string {
  return `${shiftId}|rebisect|${bombId}`;
}

export function endKey(shiftId: string, bombId: string): string {
  return `${shiftId}|end|${bombId}`;
}

/** `2027-03-14T09:30:00Z` as `2027-03-14 09:30:00 UTC`. */
export function utcText(instant: string): string {
  return `${instant.slice(0, 10)} ${instant.slice(11, 19)} UTC`;
}

/** The second instant, without its date when it is the same day as the first. */
function laterText(first: string, second: string): string {
  return first.slice(0, 10) === second.slice(0, 10) ? `${second.slice(11, 19)} UTC` : utcText(second);
}

export function testsText(tests: readonly string[]): string {
  return tests.length <= 3 ? tests.join("; ") : plural(tests.length, "test");
}

function minutesText(ms: number): string {
  const m = ms / 60_000;
  return `${Number.isInteger(m) ? m : m.toFixed(1)} min`;
}

// ---------------------------------------------------------------- helpers

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** The tests not yet covered by a bomb (or a flaky dismissal) at that instant. */
export function uncovered(
  ledger: Ledger,
  q: { shiftId: string; targetId: string; atUtc: string },
  tests: readonly string[],
): string[] {
  return tests.filter((testId) => !ledger.isCovered({ ...q, testId }));
}

/** The files of the tests, or no scope (the whole suite) when one of them has no known file. */
export function scopeOf(ledger: Ledger, targetId: string, tests: readonly string[]): string[] | undefined {
  const files = ledger.filesOf(targetId, tests);
  if (tests.some((t) => !files.has(t))) return undefined;
  return [...new Set(files.values())].sort((a, b) => a.localeCompare(b));
}

/**
 * Sweep to recheck: the uncovered failing tests of a day go into one `recheck` job. Returns the
 * handoff line to log once the sweep's own lease is complete, or undefined when nothing was handed on.
 */
export function handOffDay(
  ctx: Pick<CrewContext, "shiftId" | "ledger" | "crew">,
  targetId: string,
  day: string,
  failing: readonly string[],
): string | undefined {
  const tests = uncovered(ctx.ledger, { shiftId: ctx.shiftId, targetId, atUtc: instantFromDay(day) }, failing);
  if (tests.length === 0) return undefined;
  const payload: CrewPayload = { step: "recheck", shiftId: ctx.shiftId, targetId, day, tests };
  const { deduped } = ctx.crew.enqueueCrew(recheckKey(ctx.shiftId, targetId, day), payload, "high");
  return deduped ? undefined : `${targetId} ${day} fails (${plural(tests.length, "test")}), hands it to the rechecker`;
}

// ---------------------------------------------------------------- steps

type Step<K extends CrewPayload["step"]> = Extract<CrewPayload, { step: K }>;

async function recheck(ctx: CrewContext, p: Step<"recheck">, prep: Prepared, leaseId: string): Promise<void> {
  const atUtc = instantFromDay(p.day);
  const tests = uncovered(ctx.ledger, { shiftId: ctx.shiftId, targetId: p.targetId, atUtc }, p.tests);
  if (tests.length === 0) {
    ctx.crew.complete(leaseId, { covered: true });
    return;
  }
  const scope = scopeOf(ctx.ledger, p.targetId, tests);
  const steady = new Set(tests);
  for (let repetition = 1; repetition <= RECHECK_RUNS && steady.size > 0; repetition++) {
    const seen = await ctx.probe(prep, { atUtc, scope, purpose: "recheck", repetition }, leaseId);
    if (seen.status === "void") throw new VoidStep(`recheck of ${p.targetId} ${p.day} was void`);
    for (const t of tests) if (!seen.failing.has(t)) steady.delete(t);
  }
  const flaky = tests.filter((t) => !steady.has(t));
  const next = tests.filter((t) => steady.has(t));
  const at = iso(ctx.now());
  if (flaky.length > 0) {
    ctx.ledger.saveBomb({
      shiftId: ctx.shiftId,
      targetId: p.targetId,
      breakUtc: atUtc,
      status: "dismissed",
      tests: flaky,
      dismissReason: FLAKY_REASON,
      at,
    });
  }
  let handed = false;
  if (next.length > 0) {
    const payload: Step<"bisect"> = { ...p, step: "bisect", tests: next, hi: atUtc };
    handed = !ctx.crew.enqueueCrew(bisectKey(payload), payload, "high").deduped;
  }
  ctx.crew.complete(leaseId, { steady: next.length, flaky: flaky.length });
  if (flaky.length > 0) {
    ctx.say("traveller", `${p.targetId} flaky test dismissed: ${FLAKY_REASON}. ${testsText(flaky)}`, "bomb.flaky", {
      targetId: p.targetId,
      day: p.day,
      tests: flaky,
    });
  }
  if (handed) {
    ctx.say(
      "traveller",
      `${p.targetId} ${p.day} still fails after ${RECHECK_RUNS} re-runs (${plural(next.length, "test")}), ` +
        "hands it to the bisector",
      "handoff",
      { targetId: p.targetId, day: p.day, step: "bisect", tests: next },
    );
  }
}

/** The predicate of a bisect: any of the tests fails in a probe scoped to their files. */
function predicate(
  ctx: CrewContext,
  prep: Prepared,
  tests: readonly string[],
  scope: string[] | undefined,
  repetition: number,
  leaseId: string,
  seen: Map<string, ReadonlySet<string>>,
): (at: string) => Promise<Verdict> {
  return async (atUtc) => {
    const s = await ctx.probe(prep, { atUtc, scope, purpose: "bisect", repetition }, leaseId);
    if (s.status === "void") return "void";
    seen.set(atUtc, s.failing);
    return tests.some((t) => s.failing.has(t)) ? "fail" : "pass";
  };
}

function dismissAt(ctx: CrewContext, targetId: string, atUtc: string, tests: readonly string[], reason: string) {
  return ctx.ledger.saveBomb({
    shiftId: ctx.shiftId,
    targetId,
    breakUtc: atUtc,
    status: "dismissed",
    tests,
    dismissReason: reason,
    at: iso(ctx.now()),
  }).bomb;
}

async function bisectStep(ctx: CrewContext, p: Step<"bisect">, prep: Prepared, leaseId: string): Promise<void> {
  const tests = uncovered(ctx.ledger, { shiftId: ctx.shiftId, targetId: p.targetId, atUtc: p.hi }, p.tests);
  if (tests.length === 0) {
    ctx.crew.complete(leaseId, { covered: true });
    return;
  }
  const scope = scopeOf(ctx.ledger, p.targetId, tests);
  const known = ctx.ledger.knownVerdicts({ targetId: p.targetId, treeSha: prep.treeSha, testIds: tests, files: scope });
  const lastPass = known.filter((v) => v.atUtc < p.hi && !v.fails).at(-1)?.atUtc;
  const placebo = ctx.ledger.lastPlacebo(p.targetId);
  const bounds = [...new Set([p.lo ?? lastPass ?? placebo, placebo])].filter(
    (x): x is string => x !== undefined && x < p.hi,
  );
  if (bounds.length === 0) {
    dismissAt(ctx, p.targetId, p.hi, tests, `no instant before ${p.hi} where these tests pass`);
    ctx.crew.complete(leaseId, { dismissed: true });
    ctx.say("traveller", `${p.targetId} ${p.day} dismissed: no passing instant to bisect from`, "bomb.dismiss", {
      targetId: p.targetId,
      tests,
    });
    return;
  }
  const seen = new Map<string, ReadonlySet<string>>();
  const failsAt = predicate(ctx, prep, tests, scope, 0, leaseId, seen);
  let r: BisectOutcome = { kind: "lo_fails", probes: 0 };
  let lo = bounds[0] as string;
  let probes = 0;
  for (const bound of bounds) {
    lo = bound;
    r = await bisect({ lo, hi: p.hi, failsAt });
    probes += r.probes;
    if (r.kind !== "lo_fails") break;
  }
  if (r.kind === "void") throw new VoidStep(`bisect probe of ${p.targetId} at ${r.at} was void twice`);
  if (r.kind === "hi_passes" || r.kind === "lo_fails") {
    const reason = r.kind === "hi_passes" ? FLAKY_REASON : `fails already at ${lo}, where the target passed before`;
    dismissAt(ctx, p.targetId, p.hi, tests, reason);
    ctx.crew.complete(leaseId, { dismissed: r.kind });
    const what = r.kind === "hi_passes" ? "flaky test dismissed" : "false alarm dismissed";
    ctx.say("traveller", `${p.targetId} ${what}: ${reason}. ${testsText(tests)}`, "bomb.dismiss", {
      targetId: p.targetId,
      tests,
      reason,
    });
    return;
  }
  const failing = seen.get(r.breakUtc) ?? new Set<string>();
  const rest = tests.filter((t) => !failing.has(t));
  // Another worker may have pinned some of these tests while this bisect ran: those are not saved twice.
  const inBomb = uncovered(
    ctx.ledger,
    { shiftId: ctx.shiftId, targetId: p.targetId, atUtc: p.hi },
    tests.filter((t) => failing.has(t)),
  );
  if (inBomb.length === 0) {
    if (rest.length > 0) {
      const next: Step<"bisect"> = { ...p, tests: rest, lo: r.breakUtc };
      ctx.crew.enqueueCrew(bisectKey(next), next, "high");
    }
    ctx.crew.complete(leaseId, { covered: true });
    return;
  }
  const { bomb } = ctx.ledger.saveBomb({
    shiftId: ctx.shiftId,
    targetId: p.targetId,
    breakUtc: r.breakUtc,
    status: "suspected",
    tests: inBomb,
    bisect1: r.breakUtc,
    at: iso(ctx.now()),
  });
  if (bomb.status === "suspected") {
    const again: Step<"rebisect"> = {
      step: "rebisect",
      shiftId: ctx.shiftId,
      targetId: p.targetId,
      bombId: bomb.id,
      lo,
      hi: p.hi,
    };
    ctx.crew.enqueueCrew(rebisectKey(ctx.shiftId, bomb.id), again, "high", ctx.now() + ctx.rebisectMs);
  }
  if (rest.length > 0) {
    const next: Step<"bisect"> = { ...p, tests: rest, lo: r.breakUtc };
    ctx.crew.enqueueCrew(bisectKey(next), next, "high");
  }
  ctx.crew.complete(leaseId, { bombId: bomb.id, breakUtc: r.breakUtc });
  ctx.say(
    "traveller",
    `${p.targetId} breaks at ${utcText(r.breakUtc)} (${bomb.id}, ${plural(inBomb.length, "test")}, ` +
      `${plural(probes, "probe")}). Second bisect after ${minutesText(ctx.rebisectMs)}`,
    "bomb.suspect",
    { bombId: bomb.id, targetId: p.targetId, breakUtc: r.breakUtc, tests: inBomb, probes, lo, hi: p.hi },
  );
  if (rest.length > 0) {
    ctx.say(
      "traveller",
      `${p.targetId} ${p.day} has ${plural(rest.length, "more failing test")}, ` +
        `hands ${rest.length === 1 ? "it" : "them"} to the bisector`,
      "handoff",
      { targetId: p.targetId, day: p.day, step: "bisect", tests: rest, lo: r.breakUtc },
    );
  }
}

async function rebisect(ctx: CrewContext, p: Step<"rebisect">, prep: Prepared, leaseId: string): Promise<void> {
  const bomb = ctx.ledger.getBomb(p.bombId);
  if (bomb?.status !== "suspected") {
    ctx.crew.complete(leaseId, { skipped: true });
    return;
  }
  const tests = ctx.ledger.testsOfBomb(bomb.id);
  const scope = scopeOf(ctx.ledger, p.targetId, tests);
  const r = await bisect({
    lo: p.lo,
    hi: p.hi,
    failsAt: predicate(ctx, prep, tests, scope, 1, leaseId, new Map()),
  });
  if (r.kind === "void") throw new VoidStep(`second bisect probe of ${p.targetId} at ${r.at} was void twice`);
  const at = iso(ctx.now());
  const first = bomb.bisect_1 ?? bomb.break_utc;
  if (r.kind === "found" && r.breakUtc === first) {
    ctx.ledger.updateBomb(bomb.id, { bisect_2: r.breakUtc, status: "confirmed" }, at);
    const end: Step<"end"> = { step: "end", shiftId: ctx.shiftId, targetId: p.targetId, bombId: bomb.id };
    ctx.crew.enqueueCrew(endKey(ctx.shiftId, bomb.id), end, "normal");
    if (ctx.chain) {
      const diagnose: ChainPayload = { step: "diagnose", shiftId: ctx.shiftId, targetId: p.targetId, bombId: bomb.id };
      ctx.crew.enqueueCrew(diagnoseKey(ctx.shiftId, bomb.id), diagnose, "high");
    }
    ctx.crew.complete(leaseId, { confirmed: bomb.id });
    ctx.say(
      "traveller",
      `${p.targetId} breaks at ${utcText(r.breakUtc)}, same second twice. Confirmed ${bomb.id}`,
      "bomb.confirm",
      { bombId: bomb.id, targetId: p.targetId, breakUtc: r.breakUtc, probes: r.probes },
    );
    return;
  }
  let reason: string;
  let line: string;
  if (r.kind === "found") {
    reason = `instant moves with the start time: ${first}, then ${r.breakUtc}`;
    ctx.ledger.updateBomb(bomb.id, { bisect_2: r.breakUtc }, at);
    line = `instant moves with the start time (${utcText(first)}, then ${laterText(first, r.breakUtc)})`;
  } else if (r.kind === "hi_passes") {
    reason = `no longer fails at ${p.hi}, the instant moved`;
    line = reason;
  } else {
    reason = `fails at ${p.lo} on the second bisect, the instant moved`;
    line = reason;
  }
  ctx.ledger.updateBomb(bomb.id, { status: "dismissed", dismiss_reason: reason }, at);
  ctx.crew.complete(leaseId, { dismissed: bomb.id });
  ctx.say("traveller", `${p.targetId} false alarm dismissed: ${line}. ${testsText(tests)}`, "bomb.dismiss", {
    bombId: bomb.id,
    targetId: p.targetId,
    reason,
  });
}

async function end(ctx: CrewContext, p: Step<"end">, prep: Prepared, leaseId: string): Promise<void> {
  const bomb = ctx.ledger.getBomb(p.bombId);
  if (bomb?.status !== "confirmed" || bomb.end_utc) {
    ctx.crew.complete(leaseId, { skipped: true });
    return;
  }
  const tests = ctx.ledger.testsOfBomb(bomb.id);
  const scope = scopeOf(ctx.ledger, p.targetId, tests);
  const known = ctx.ledger.knownVerdicts({ targetId: p.targetId, treeSha: prep.treeSha, testIds: tests, files: scope });
  const firstPass = known.find((v) => v.atUtc > bomb.break_utc && !v.fails)?.atUtc;
  if (!firstPass) {
    if (ctx.sweep.pending(ctx.shiftId, p.targetId) > 0) {
      ctx.crew.defer(leaseId, "no later passing day decided yet", END_RETRY_MS);
    } else {
      ctx.crew.complete(leaseId, { end: "none" });
    }
    return;
  }
  const lastFail =
    known.filter((v) => v.atUtc >= bomb.break_utc && v.atUtc < firstPass && v.fails).at(-1)?.atUtc ?? bomb.break_utc;
  const r = await bisectEnd({
    lastFail,
    firstPass,
    failsAt: predicate(ctx, prep, tests, scope, 0, leaseId, new Map()),
  });
  if (r.kind === "void") throw new VoidStep(`end probe of ${p.targetId} at ${r.at} was void twice`);
  if (r.kind !== "found") {
    ctx.crew.complete(leaseId, { end: "none", why: r.kind });
    return;
  }
  ctx.ledger.updateBomb(bomb.id, { end_utc: r.endUtc }, iso(ctx.now()));
  // Days after the end were covered while the end was unknown: hand them back.
  const later = new Map<string, string[]>();
  for (const t of tests) {
    const verdicts = ctx.ledger.knownVerdicts({
      targetId: p.targetId,
      treeSha: prep.treeSha,
      testIds: [t],
      files: scope,
    });
    for (const v of verdicts) {
      if (!v.fails || v.atUtc < r.endUtc || !v.atUtc.endsWith("T12:00:00Z")) continue;
      later.set(v.atUtc, [...(later.get(v.atUtc) ?? []), t]);
    }
  }
  let handed = 0;
  for (const [atUtc, failing] of later) {
    const open = uncovered(ctx.ledger, { shiftId: ctx.shiftId, targetId: p.targetId, atUtc }, failing);
    if (open.length === 0) continue;
    const day = atUtc.slice(0, 10);
    const payload: Step<"recheck"> = {
      step: "recheck",
      shiftId: ctx.shiftId,
      targetId: p.targetId,
      day,
      tests: open,
      after: bomb.id,
    };
    if (!ctx.crew.enqueueCrew(recheckKey(ctx.shiftId, p.targetId, day, bomb.id), payload, "high").deduped) handed++;
  }
  ctx.crew.complete(leaseId, { end: r.endUtc });
  const back = handed > 0 ? `; ${plural(handed, "later failing day")} back to the rechecker` : "";
  ctx.say(
    "traveller",
    `${p.targetId} ${bomb.id} passes again from ${utcText(r.endUtc)} (${plural(r.probes, "probe")})${back}`,
    "bomb.end",
    { bombId: bomb.id, targetId: p.targetId, endUtc: r.endUtc, probes: r.probes, handed },
  );
}

/** Runs one leased crew step. Every finished step queues the next before its own lease is completed. */
export async function runStep(ctx: CrewContext, { item, leaseId }: LeasedWork): Promise<string> {
  const parsed = crewPayloadSchema.safeParse(item.payload);
  if (!parsed.success) {
    ctx.crew.discard(leaseId, "payload does not match the schema");
    return "discarded";
  }
  const p = parsed.data;
  if (p.shiftId !== ctx.shiftId) {
    ctx.crew.discard(leaseId, `belongs to shift ${p.shiftId}`);
    return "discarded";
  }
  if (isChainStep(p)) {
    if (!ctx.chain) {
      ctx.crew.discard(leaseId, "no Detective or fixer in this run");
      return "discarded";
    }
    try {
      return await ctx.chain.run(p, leaseId);
    } catch (error) {
      ctx.crew.fail(leaseId, (error as Error).message, STEP_RETRY_MS);
      throw error;
    }
  }
  const prep = ctx.prepared.get(p.targetId);
  if (!prep) {
    ctx.crew.discard(leaseId, `${p.targetId} is not prepared in this run`);
    return "discarded";
  }
  try {
    if (p.step === "recheck") await recheck(ctx, p, prep, leaseId);
    else if (p.step === "bisect") await bisectStep(ctx, p, prep, leaseId);
    else if (p.step === "rebisect") await rebisect(ctx, p, prep, leaseId);
    else await end(ctx, p, prep, leaseId);
    return "done";
  } catch (error) {
    if (error instanceof AbortedStep) {
      ctx.crew.defer(leaseId, "stopped; runs again on resume");
      return "stopped";
    }
    ctx.crew.fail(leaseId, (error as Error).message, STEP_RETRY_MS);
    if (!(error instanceof VoidStep)) throw error;
    return "void";
  }
}

// ---------------------------------------------------------------- jobs out of attempts

const VOICE: Record<CrewPayload["step"], Who> = {
  recheck: "traveller",
  bisect: "traveller",
  rebisect: "traveller",
  end: "traveller",
  diagnose: "detective",
  fix: "fixer",
  gate: "gatekeeper",
  publish: "gatekeeper",
  sonar: "gatekeeper",
  merge: "gatekeeper",
};

/** A bomb in one of these still waits for the crew; in any other its story is already over. */
const OPEN: ReadonlySet<BombStatus> = new Set(["suspected", "confirmed", "diagnosed", "fixing", "gated"]);

const GAVE_UP = "job.gave_up";

/**
 * Returns a check to call again and again: each crew job of the shift that ran out of attempts (in its step, by
 * an expired lease, or before a restart) is given up once, with one log line, and its bomb is left to a person.
 * A recheck or bisect has no bomb yet: there the line is all.
 */
export function deadJobCheck(ctx: Pick<CrewContext, "shiftId" | "ledger" | "crew" | "now" | "say">): () => void {
  const told = new Set(
    (
      ctx.ledger.db
        .prepare("SELECT json_extract(data_json, '$.job') AS job FROM events WHERE shift_id = ? AND kind = ?")
        .all(ctx.shiftId, GAVE_UP) as { job: string }[]
    ).map((r) => r.job),
  );
  return () => {
    for (const item of ctx.crew.raw.list({ state: "dead", kind: CREW })) {
      if (told.has(item.id)) continue;
      const parsed = crewPayloadSchema.safeParse(item.payload);
      if (parsed.success && parsed.data.shiftId === ctx.shiftId) {
        const p = parsed.data;
        const reason = (item.lastError ?? "unknown reason").trim().split("\n")[0] as string;
        const bombId = "bombId" in p ? p.bombId : undefined;
        const what = `gave up on the ${p.step} of ${"bombId" in p ? p.bombId : `${p.targetId} ${p.day}`} after ${plural(item.attempts, "try", "tries")}: ${reason}`;
        const bomb = bombId ? ctx.ledger.getBomb(bombId) : undefined;
        if (bomb && OPEN.has(bomb.status)) {
          const change = { status: "needs_human", dismiss_reason: what.slice(0, 1_000) } as const;
          ctx.ledger.updateBomb(bomb.id, change, iso(ctx.now()));
        }
        ctx.say(VOICE[p.step], `${what}; left for a person`, GAVE_UP, {
          job: item.id,
          step: p.step,
          targetId: p.targetId,
          ...(bombId ? { bombId } : {}),
          reason,
        });
      }
      told.add(item.id);
    }
  };
}

export { count };

/**
 * Pure binary search over whole-second UTC instants. The predicate runs a probe; this file
 * never touches the clock, the ledger or the queue.
 */

export type Verdict = "fail" | "pass" | "void";
export type FailsAt = (instant: string) => Promise<Verdict>;

export type BisectOutcome =
  | { kind: "found"; breakUtc: string; probes: number }
  | { kind: "hi_passes"; probes: number }
  | { kind: "lo_fails"; probes: number }
  | { kind: "void"; at: string; probes: number };

export type BisectEndOutcome =
  | { kind: "found"; endUtc: string; probes: number }
  | { kind: "first_pass_fails"; probes: number }
  | { kind: "last_fail_passes"; probes: number }
  | { kind: "void"; at: string; probes: number };

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** `YYYY-MM-DDTHH:MM:SSZ` to whole seconds since the epoch. */
export function toSeconds(instant: string): number {
  const ms = Date.parse(instant);
  if (!INSTANT.test(instant) || Number.isNaN(ms) || fromSeconds(ms / 1000) !== instant) {
    throw new RangeError(`Not a YYYY-MM-DDTHH:MM:SSZ instant: ${instant}`);
  }
  return ms / 1000;
}

export function fromSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

/**
 * Finds the first failing second in `(lo, hi]`: checks that `hi` fails and `lo` passes, then
 * halves the gap until it is one second. A void answer is asked once more before giving up.
 */
export async function bisect(o: { lo: string; hi: string; failsAt: FailsAt }): Promise<BisectOutcome> {
  let lo = toSeconds(o.lo);
  let hi = toSeconds(o.hi);
  if (lo >= hi) throw new RangeError(`lo ${o.lo} must be before hi ${o.hi}`);
  let probes = 0;
  const ask = async (s: number): Promise<Verdict> => {
    probes++;
    const first = await o.failsAt(fromSeconds(s));
    if (first !== "void") return first;
    probes++;
    return o.failsAt(fromSeconds(s));
  };
  const top = await ask(hi);
  if (top === "void") return { kind: "void", at: o.hi, probes };
  if (top === "pass") return { kind: "hi_passes", probes };
  const bottom = await ask(lo);
  if (bottom === "void") return { kind: "void", at: o.lo, probes };
  if (bottom === "fail") return { kind: "lo_fails", probes };
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const v = await ask(mid);
    if (v === "void") return { kind: "void", at: fromSeconds(mid), probes };
    if (v === "fail") hi = mid;
    else lo = mid;
  }
  return { kind: "found", breakUtc: fromSeconds(hi), probes };
}

/** The end of a failing interval: the first passing second in `(lastFail, firstPass]`. */
export async function bisectEnd(o: {
  lastFail: string;
  firstPass: string;
  failsAt: FailsAt;
}): Promise<BisectEndOutcome> {
  const flipped: FailsAt = async (at) => {
    const v = await o.failsAt(at);
    if (v === "void") return v;
    return v === "pass" ? "fail" : "pass";
  };
  const r = await bisect({ lo: o.lastFail, hi: o.firstPass, failsAt: flipped });
  if (r.kind === "found") return { kind: "found", endUtc: r.breakUtc, probes: r.probes };
  if (r.kind === "hi_passes") return { kind: "first_pass_fails", probes: r.probes };
  if (r.kind === "lo_fails") return { kind: "last_fail_passes", probes: r.probes };
  return r;
}

import { describe, expect, it } from "vitest";
import { bisect, bisectEnd, type FailsAt, fromSeconds, toSeconds, type Verdict } from "../src/bisect.js";

/** A stand-in predicate that fails inside `[from, until)` and counts its calls. */
function interval(from: string, until?: string) {
  const calls: string[] = [];
  const failsAt: FailsAt = async (at) => {
    calls.push(at);
    const s = toSeconds(at);
    return s >= toSeconds(from) && (until === undefined || s < toSeconds(until)) ? "fail" : "pass";
  };
  return { calls, failsAt };
}

describe("instants", () => {
  it("converts whole-second instants both ways and rejects anything else", () => {
    expect(fromSeconds(toSeconds("2027-03-14T09:30:00Z"))).toBe("2027-03-14T09:30:00Z");
    expect(() => toSeconds("2027-03-14")).toThrow(RangeError);
    expect(() => toSeconds("2027-02-30T00:00:00Z")).toThrow(RangeError);
    expect(() => toSeconds("2027-03-14T09:30:00.5Z")).toThrow(RangeError);
  });
});

describe("bisect", () => {
  it("finds an ordinary break to the second: about 17 halvings for a day", async () => {
    const p = interval("2027-03-14T09:30:00Z");
    const r = await bisect({ lo: "2027-03-13T12:00:00Z", hi: "2027-03-14T12:00:00Z", failsAt: p.failsAt });
    expect(r).toMatchObject({ kind: "found", breakUtc: "2027-03-14T09:30:00Z" });
    expect(p.calls.slice(0, 2)).toEqual(["2027-03-14T12:00:00Z", "2027-03-13T12:00:00Z"]);
    // Both ends, then 16 or 17 halvings of 86,400 s (log2 is 16.4).
    expect(r.probes).toBe(p.calls.length);
    expect(r.probes).toBeGreaterThanOrEqual(18);
    expect(r.probes).toBeLessThanOrEqual(19);
  });

  it("finds the start of an interval that has ended again before hi is reached only through its start", async () => {
    const p = interval("2027-01-01T00:00:00Z", "2027-01-04T00:00:00Z");
    const r = await bisect({ lo: "2026-12-31T12:00:00Z", hi: "2027-01-02T12:00:00Z", failsAt: p.failsAt });
    expect(r).toMatchObject({ kind: "found", breakUtc: "2027-01-01T00:00:00Z" });
  });

  it("says hi_passes when the failing instant passes now (checked first)", async () => {
    const p = interval("2099-01-01T00:00:00Z");
    expect(await bisect({ lo: "2027-01-01T00:00:00Z", hi: "2027-01-02T00:00:00Z", failsAt: p.failsAt })).toEqual({
      kind: "hi_passes",
      probes: 1,
    });
  });

  it("says lo_fails when the lower bound already fails", async () => {
    const p = interval("2000-01-01T00:00:00Z");
    expect(await bisect({ lo: "2027-01-01T00:00:00Z", hi: "2027-01-02T00:00:00Z", failsAt: p.failsAt })).toEqual({
      kind: "lo_fails",
      probes: 2,
    });
  });

  it("asks a void instant once more: a flaky void then fail goes on", async () => {
    const answers: Verdict[] = ["void", "fail", "pass"];
    let n = 0;
    const r = await bisect({
      lo: "2027-01-01T00:00:00Z",
      hi: "2027-01-01T00:00:01Z",
      failsAt: async () => answers[n++] as Verdict,
    });
    expect(r).toEqual({ kind: "found", breakUtc: "2027-01-01T00:00:01Z", probes: 3 });
  });

  it("gives up with void when an instant in the middle is void twice", async () => {
    const p = interval("2027-01-01T06:00:00Z");
    const mid = "2027-01-01T12:00:00Z";
    const failsAt: FailsAt = async (at) => (at === mid ? "void" : p.failsAt(at));
    const r = await bisect({ lo: "2027-01-01T00:00:00Z", hi: "2027-01-02T00:00:00Z", failsAt });
    expect(r).toEqual({ kind: "void", at: mid, probes: 4 });
  });

  it("gives up with void at either end", async () => {
    const lo = "2027-01-01T00:00:00Z";
    const hi = "2027-01-02T00:00:00Z";
    expect(await bisect({ lo, hi, failsAt: async () => "void" })).toEqual({ kind: "void", at: hi, probes: 2 });
    const loVoid: FailsAt = async (at) => (at === lo ? "void" : "fail");
    expect(await bisect({ lo, hi, failsAt: loVoid })).toEqual({ kind: "void", at: lo, probes: 3 });
  });

  it("answers a gap of one second with no halving", async () => {
    const p = interval("2027-01-01T00:00:01Z");
    expect(await bisect({ lo: "2027-01-01T00:00:00Z", hi: "2027-01-01T00:00:01Z", failsAt: p.failsAt })).toEqual({
      kind: "found",
      breakUtc: "2027-01-01T00:00:01Z",
      probes: 2,
    });
  });

  it("needs only a handful more probes for two years", async () => {
    const p = interval("2028-02-29T00:00:00Z");
    const r = await bisect({ lo: "2026-12-20T12:00:00Z", hi: "2028-12-20T12:00:00Z", failsAt: p.failsAt });
    expect(r).toMatchObject({ kind: "found", breakUtc: "2028-02-29T00:00:00Z" });
    expect(r.probes).toBe(2 + Math.ceil(Math.log2(731 * 86_400)));
    expect(r.probes).toBe(28);
  });

  it("refuses lo at or after hi", async () => {
    const p = interval("2027-01-01T00:00:00Z");
    await expect(
      bisect({ lo: "2027-01-01T00:00:00Z", hi: "2027-01-01T00:00:00Z", failsAt: p.failsAt }),
    ).rejects.toThrow(RangeError);
  });
});

describe("bisectEnd", () => {
  it("finds the first passing second after an interval", async () => {
    const p = interval("2027-01-01T00:00:00Z", "2027-01-04T00:00:00Z");
    const r = await bisectEnd({
      lastFail: "2027-01-03T12:00:00Z",
      firstPass: "2027-01-04T12:00:00Z",
      failsAt: p.failsAt,
    });
    expect(r).toEqual({ kind: "found", endUtc: "2027-01-04T00:00:00Z", probes: 19 });
  });

  it("names what went wrong at either end, and passes a void through", async () => {
    const lastFail = "2027-01-03T12:00:00Z";
    const firstPass = "2027-01-04T12:00:00Z";
    expect(await bisectEnd({ lastFail, firstPass, failsAt: async () => "fail" })).toEqual({
      kind: "first_pass_fails",
      probes: 1,
    });
    expect(await bisectEnd({ lastFail, firstPass, failsAt: async () => "pass" })).toEqual({
      kind: "last_fail_passes",
      probes: 2,
    });
    expect(await bisectEnd({ lastFail, firstPass, failsAt: async () => "void" })).toEqual({
      kind: "void",
      at: firstPass,
      probes: 2,
    });
  });
});

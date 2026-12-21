import { describe, expect, it } from "vitest";
import type { Json } from "./ledger-fixture.js";

// The page is plain JavaScript with no types; a variable specifier keeps TypeScript from resolving it.
const appUrl = new URL("../web/app.js", import.meta.url).href;
const web: Json = await import(appUrl);

describe("date maths", () => {
  it("builds Monday-first month grids", () => {
    const march = web.monthGrid(2027, 3);
    expect(march[0]).toEqual([
      "2027-03-01",
      "2027-03-02",
      "2027-03-03",
      "2027-03-04",
      "2027-03-05",
      "2027-03-06",
      "2027-03-07",
    ]);
    expect(march.every((w: unknown[]) => w.length === 7)).toBe(true);
    const feb2028 = web.monthGrid(2028, 2);
    expect(feb2028[0].slice(0, 2)).toEqual([null, "2028-02-01"]);
    expect(feb2028.flat().filter(Boolean)).toHaveLength(29);
    expect(web.weekdayIndex("2027-08-01")).toBe(6);
  });

  it("adds days and months, keeping the day inside short months", () => {
    expect(web.addDays("2027-12-31", 1)).toBe("2028-01-01");
    expect(web.addMonths("2027-01-31", 1)).toBe("2027-02-28");
    expect(web.addMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(web.addMonths("2027-01-15", -1)).toBe("2026-12-15");
    expect(web.longDate("2027-08-05")).toBe("5 August 2027");
  });

  it("plans the calendar: the first full year, a strip of the start year, a second year", () => {
    expect(web.calendarPlan("2026-12-28", "2028-01-06")).toEqual({
      strip: ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"],
      years: [2027, 2028],
    });
    expect(web.calendarPlan("2027-01-01", "2027-12-31")).toEqual({ strip: [], years: [2027] });
    expect(web.calendarPlan("2026-03-01", "2026-03-30")).toEqual({ strip: [], years: [2026] });
  });
});

describe("keyboard moves", () => {
  const move = (day: string, key: string) => web.moveDay(day, key, "2026-12-28", "2028-01-06");
  it("moves by day, week and month, and stays inside the window", () => {
    expect(move("2027-03-14", "ArrowRight")).toBe("2027-03-15");
    expect(move("2027-03-14", "ArrowLeft")).toBe("2027-03-13");
    expect(move("2027-03-14", "ArrowDown")).toBe("2027-03-21");
    expect(move("2027-03-14", "ArrowUp")).toBe("2027-03-07");
    expect(move("2027-03-31", "PageDown")).toBe("2027-04-30");
    expect(move("2027-03-14", "PageUp")).toBe("2027-02-14");
    expect(move("2027-03-17", "Home")).toBe("2027-03-15");
    expect(move("2027-03-17", "End")).toBe("2027-03-21");
    expect(move("2026-12-28", "ArrowUp")).toBe("2026-12-28");
    expect(move("2028-01-06", "PageDown")).toBe("2028-01-06");
    expect(move("2027-03-14", "a")).toBeUndefined();
  });
});

describe("day states", () => {
  it("maps every state to a shape, a count and a stamp", () => {
    expect(web.dayView(undefined)).toMatchObject({ state: "not_tested", mark: "none" });
    expect(web.dayView({ state: "bogus" }).state).toBe("not_tested");
    expect(web.dayView({ state: "running" }).mark).toBe("dash");
    expect(web.dayView({ state: "passed" }).mark).toBe("tick");
    expect(web.dayView({ state: "void" }).mark).toBe("question");
    expect(web.dayView({ state: "failed", failedTests: 12, bombIds: ["b1"] })).toEqual({
      state: "failed",
      mark: "cross",
      count: "12",
      stamp: false,
      opens: true,
    });
    expect(web.dayView({ state: "fixed", failedTests: 1, bombIds: ["b1"] })).toMatchObject({
      mark: "cross",
      stamp: true,
    });
    expect(web.dayView({ state: "failed", failedTests: 0, bombIds: [] })).toMatchObject({ count: "", opens: false });
  });

  it("labels days in full words", () => {
    expect(web.dayLabel("2027-08-05", { state: "failed", failedTests: 12, bombIds: [] })).toBe(
      "5 August 2027, failed, 12 tests",
    );
    expect(web.dayLabel("2027-08-05", { state: "fixed", failedTests: 1, bombIds: ["b1"] })).toBe(
      "5 August 2027, failed, fixed, 1 test, opens the bomb page",
    );
    expect(web.dayLabel("2027-08-06", { state: "passed" })).toBe("6 August 2027, passed");
    expect(web.dayLabel("2027-08-07", undefined)).toBe("7 August 2027, not tested");
    expect(web.dayLabel("2027-08-08", { state: "void", flaky: true })).toBe("8 August 2027, flaky, dismissed");
    expect(web.dayLabel("2027-08-09", { state: "running" })).toBe("9 August 2027, being tested now");
  });
});

describe("lines and numbers", () => {
  const shift = {
    id: "s1",
    startedAt: "2026-12-21T22:00:00.000Z",
    restarts: 1,
    repeated: 0,
    sweep: { decided: 412, planned: 2190 },
  };
  it("writes the header line", () => {
    expect(web.headerLine(shift)).toBe("Shift 2026-12-21 · 412 of 2,190 probes · 0 repeated · 1 restart");
    expect(web.headerLine({ ...shift, restarts: 2 })).toContain("2 restarts");
    expect(web.headerLine(undefined)).toBe("No shift yet");
  });

  it("counts tonight's numbers", () => {
    const bombs = [
      { status: "merged" },
      { status: "needs_human" },
      { status: "parked" },
      { status: "dismissed" },
      { status: "suspected" },
    ];
    expect(web.tonightNumbers(shift, bombs)).toEqual({ decided: 412, confirmed: 3, fixed: 1, needsYou: 2 });
  });

  it("shows the restart strip for one minute with the event's numbers", () => {
    const at = "2026-12-22T03:12:00.000Z";
    const events = [{ kind: "shift.back", at, data: { kept: 187, repeated: 0, interrupted: 3 } }];
    const text = web.restartText(events, Date.parse(at) + 30_000);
    expect(text).toBe(`Power came back at ${web.clock(at)}. 187 days kept, 0 repeated, 3 interrupted days run again.`);
    expect(web.restartText(events, Date.parse(at) + 61_000)).toBeUndefined();
    expect(web.restartText([], 0)).toBeUndefined();
  });

  it("says nothing breaks only when every day was decided and none failed", () => {
    const passed = [{ state: "passed" }, { state: "void" }];
    expect(web.mapMessage(shift, passed)).toEqual({ kind: "proud", text: "2 days tested. Nothing breaks." });
    expect(web.mapMessage(shift, [...passed, { state: "not_tested" }])).toBeUndefined();
    expect(web.mapMessage(shift, [{ state: "fixed" }])).toBeUndefined();
    expect(web.mapMessage(undefined, []).command).toBe("postdated shift --hours 8");
  });
});

describe("the paper", () => {
  it("writes the numbers line like the Markdown report", () => {
    const facts = {
      probes: 11,
      days: { decided: 9, total: 750 },
      bombs: { merged: 1, dismissed: 2, parked: 1 },
      tries: 1,
      restarts: 1,
      repeated: 0,
    };
    expect(web.numbersText(facts)).toBe(
      "11 probes · 9 of 750 days decided · 2 bombs · 1 try · 1 restart · 0 repeated probes",
    );
  });

  it("marks each month of the weather", () => {
    expect(web.weatherCell({ month: "2027-03", inWindow: true, firstBreak: "2027-03-01" })).toEqual({
      short: "Mar",
      kind: "storm",
      text: "storm 1",
    });
    expect(web.weatherCell({ month: "2027-04", inWindow: true, firstBreak: null }).kind).toBe("clear");
    expect(web.weatherCell({ month: "2027-05", inWindow: false, firstBreak: null }).kind).toBe("off");
  });

  it("dates the delivery in the reader's time", () => {
    const iso = new Date(2026, 11, 22, 7, 0).toISOString();
    expect(web.deliveredText(iso)).toBe("Tuesday 22 December 2026, 07:00");
  });
});

describe("the proof page", () => {
  it("writes durations and the Future AGI line", () => {
    expect(web.durationText(3304)).toBe("3.3 s");
    expect(web.durationText(184_000)).toBe("3 min 4 s");
    expect(web.durationText(null)).toBe("–");
    expect(web.futureAgiText(true)).toContain("also sent to Future AGI");
    expect(web.futureAgiText(false)).toContain("not sent");
    expect(web.futureAgiText(null)).toContain("did not record");
  });
});

describe("the bomb page", () => {
  it("colours diff lines by kind, headers left as context", () => {
    const kinds = web.diffLines("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same").map((l: Json) => l.kind);
    expect(kinds).toEqual(["ctx", "ctx", "ctx", "del", "add", "ctx"]);
    expect(web.diffLines(null)).toEqual([{ kind: "ctx", line: "" }]);
    expect(web.instantLabel("2027-03-14T09:29:59Z")).toBe("09:29:59 UTC, 14 March 2027");
  });
});

describe("routes and recordings", () => {
  it("routes relative paths", () => {
    expect(web.routeOf("")).toEqual({ page: "map" });
    expect(web.routeOf("report/")).toEqual({ page: "report" });
    expect(web.routeOf("/proof?shift=s1")).toEqual({ page: "proof" });
    expect(web.routeOf("bombs/b1a2b3c/")).toEqual({ page: "bomb", id: "b1a2b3c" });
    expect(web.routeOf("bombs/BAD")).toEqual({ page: "missing" });
  });

  it("dates the recorded night", () => {
    expect(web.nightDates("2026-12-21T22:00:00Z", "2026-12-22T06:00:00Z")).toBe("21–22 December 2026");
    expect(web.nightDates("2026-12-31T22:00:00Z", "2027-01-01T06:00:00Z")).toBe("31 December 2026 – 1 January 2027");
    expect(web.nightDates("2026-12-21T01:00:00Z", null)).toBe("21 December 2026");
  });

  it("maps API paths to recorded files", () => {
    expect(web.dataPath("api/shifts")).toBe("data/shifts.json");
    expect(web.dataPath("api/shifts/s1/days?target=gym")).toBe("data/shifts/s1/days-gym.json");
    expect(web.dataPath("/api/bombs/b1")).toBe("data/bombs/b1.json");
    expect(web.dataPath("api/shifts/s1/report")).toBe("data/shifts/s1/report.json");
  });

  it("replays days in the order decided, then stamps in the order merged", () => {
    const days = [
      { date: "2027-01-01", state: "passed", bombIds: [] },
      { date: "2027-03-14", state: "fixed", bombIds: ["b2"] },
      { date: "2027-03-15", state: "fixed", bombIds: ["b2"] },
      { date: "2027-05-01", state: "fixed", bombIds: ["b1"] },
    ];
    const events = [
      { kind: "day", data: { day: "2027-03-14" } },
      { kind: "heartbeat" },
      { kind: "day", data: { day: "2027-01-01" } },
      { kind: "day", data: { day: "2027-03-14" } },
      { kind: "day", data: { day: "2027-05-01" } },
      { kind: "day", data: { day: "2029-01-01" } },
    ];
    const bombs = [
      { id: "b1", mergedAt: "2026-12-22T05:00:00Z" },
      { id: "b2", mergedAt: "2026-12-22T04:00:00Z" },
      { id: "b3", mergedAt: null },
    ];
    const steps = web.replaySteps(events, days, bombs);
    expect(steps.map((s: Json) => [s.day, s.entry.state, Boolean(s.stamp)])).toEqual([
      ["2027-03-14", "failed", false],
      ["2027-01-01", "passed", false],
      ["2027-05-01", "failed", false],
      ["2027-03-14", "fixed", true],
      ["2027-03-15", "fixed", true],
      ["2027-05-01", "fixed", true],
    ]);
  });
});

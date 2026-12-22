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
    // One grid: the partial December first, then the year, each year's heading over its first month.
    const plan = web.calendarPlan("2026-12-21", "2027-12-30");
    const months = web.calendarMonths(plan, 2027);
    expect(months).toHaveLength(13);
    expect(months[0]).toEqual({ year: 2026, month: 12, heading: true });
    expect(months[1]).toEqual({ year: 2027, month: 1, heading: true });
    expect(months[2]?.heading).toBe(false);
    const later = web.calendarMonths(web.calendarPlan("2026-12-28", "2028-01-06"), 2028);
    expect(later.map((m: { month: number }) => m.month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(later[0].heading).toBe(true);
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
    expect(web.dayLabel("2027-03-14", { state: "failed", failedTests: 4, fixedTests: 1, bombIds: [] })).toBe(
      "14 March 2027, failed, 4 tests, 1 already fixed",
    );
    const alarm = { state: "false_alarm", failedTests: 1, bombIds: ["b36a37f"] };
    expect(web.dayView(alarm)).toMatchObject({
      state: "false_alarm",
      mark: "tilde",
      count: "",
      stamp: false,
      opens: true,
    });
    expect(web.dayView({ state: "false_alarm" }).opens).toBe(false);
    expect(web.dayLabel("2027-01-20", alarm)).toBe(
      "20 January 2027, fails only on a dismissed false alarm, opens the bomb page",
    );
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
    expect(web.tonightNumbers({ ...shift, needsYou: 2 }, bombs)).toEqual({
      decided: 412,
      confirmed: 3,
      fixed: 1,
      falseAlarm: 0,
      needsYou: 2,
    });
    expect(web.tonightNumbers(shift, bombs).needsYou).toBe(0);
    expect(web.tonightNumbers({ ...shift, bombsConfirmed: 7 }, bombs).confirmed).toBe(7);
    const days = [{ state: "false_alarm" }, { state: "failed" }, { state: "false_alarm" }];
    expect(web.tonightNumbers(shift, bombs, days).falseAlarm).toBe(2);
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
  it("writes the numbers table, one fact per row, in plain labels", () => {
    const facts = {
      probes: 11,
      days: { decided: 9, total: 750 },
      bombs: { merged: 1, dismissed: 2, parked: 1 },
      tries: 1,
      restarts: 1,
      repeated: 0,
    };
    expect(web.numbersRows(facts)).toEqual([
      ["Days checked", "9 of 750"],
      ["Test runs", "11"],
      ["Stopped half-way and run again", "–"],
      ["Run twice", "0"],
      ["Fixes tried", "1"],
      ["Restarts", "1"],
    ]);
    const resumed = {
      ...facts,
      probes: 32,
      probeSplit: { sweepAndPinning: 32, timeGate: 0, interrupted: 2 },
      days: { decided: 375, total: 375, kept: 343, runTonight: 32, falseAlarm: 1 },
    };
    expect(web.numbersRows(resumed).slice(0, 3)).toEqual([
      [
        "Days checked",
        "375 of 375 (343 of them answered by a test run already on record, for example from pinning down a bug or checking a fix)",
      ],
      ["Test runs", "32"],
      ["Stopped half-way and run again", "2"],
    ]);
  });

  it("sums the strip from the facts, a saved report without the newer facts counting them as 0", () => {
    const old = { bombs: { merged: 1, needs_human: 1, suspected: 3, dismissed: 2 }, merged: [{}], needsYou: [{}] };
    expect(web.summaryNumbers(old)).toEqual({ found: 2, fixed: 1, mergedNotFixed: 0, waiting: 1, working: 0 });
    expect(web.summaryItems(old)).toEqual([
      { kind: "found", label: "date bugs found", value: 2 },
      { kind: "fixed", label: "fixed", value: 1 },
      { kind: "waiting", label: "waiting for you", value: 1 },
    ]);
    expect(web.summaryNumbers({})).toEqual({ found: 0, fixed: 0, mergedNotFixed: 0, waiting: 0, working: 0 });
  });

  it("explains every mark of the Year Map in the legend, the ? and a stamped red square too", () => {
    const legend = web.LEGEND.join("\n");
    for (const mark of ["not tested", "Dashed", "Blue tick", "Red cross", "FIXED", "~", "?:"]) {
      expect(legend).toContain(mark);
    }
    expect(legend).toContain("Red cross with a blue FIXED stamp: the day failed, and a fix for it was merged");
  });

  it("marks each month of the weather", () => {
    expect(web.weatherCell({ month: "2027-03", inWindow: true, firstBreak: "2027-03-01" })).toEqual({
      short: "Mar",
      kind: "storm",
      mark: "☂",
      text: "from 1",
      label: "storm from the 1",
    });
    expect(web.weatherCell({ month: "2027-04", inWindow: true, firstBreak: null }).kind).toBe("clear");
    expect(web.weatherCell({ month: "2027-05", inWindow: false, firstBreak: null }).kind).toBe("off");
    expect(web.weatherCell({ month: "2027-06", inWindow: true, firstBreak: null, falseAlarm: true })).toMatchObject({
      kind: "false-alarm",
      mark: "~",
    });
  });

  it("shows pull requests as short link text", () => {
    expect(web.pullText("https://github.com/o/r/pull/2")).toBe("pull request #2");
    expect(web.pullText("x")).toBe("pull request");
    expect(web.linkParts("merged in https://github.com/o/r/pull/1. Done")).toEqual([
      "merged in ",
      { url: "https://github.com/o/r/pull/1", text: "pull request #1" },
      ". Done",
    ]);
    expect(web.linkParts("no link")).toEqual(["no link"]);
    expect(web.linkParts("")).toEqual([]);
  });

  it("lists the plug test, repeated probes included", () => {
    expect(web.plugRows(undefined)).toEqual([]);
    const rows = web.plugRows({
      restarts: 3,
      afterStop: 1,
      interrupted: 4,
      repeated: 0,
      kept: 343,
      quiet: { hours: 7.5, startAt: "2026-12-21T22:00:00.000Z", endAt: "2026-12-22T05:30:00.000Z" },
      heartbeatGaps: 0,
    });
    expect(rows).toEqual([
      ["Restarts", "3 (2 after a crash, 1 after a stop)"],
      ["Probes interrupted and run again", "4"],
      ["Probes repeated (must read 0)", "0"],
      ["Days kept across restarts", "343"],
      ["Longest quiet stretch", "7.50 h, 2026-12-21 22:00 to 2026-12-22 05:30 UTC"],
      ["Heartbeat gaps over 10 min", "0"],
    ]);
    expect(
      web.plugRows({ restarts: 0, interrupted: 0, repeated: 0, kept: 0, quiet: null, heartbeatGaps: 0 })[4],
    ).toEqual(["Longest quiet stretch", "none recorded"]);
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

  it("reads the status as a sentence, and never calls a merge with the bug still there fixed", () => {
    expect(web.statusSentence({ status: "merged" })).toBe("Fixed: the fix was merged.");
    expect(web.statusSentence({ status: "merged", bugStillInProduct: true })).toContain("Merged, but not fixed");
    expect(web.statusSentence({ status: "needs_human" })).toBe(
      "Waiting for a person: the crew will not finish this by itself.",
    );
    for (const status of ["suspected", "confirmed", "diagnosed", "fixing", "gated", "parked", "dismissed"]) {
      expect(web.statusSentence({ status })).toMatch(/^[A-Z].*\.$/);
    }
    expect(web.statusSentence({ status: "new_state" })).toBe("Status: new state.");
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

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { BUDGET_USED_UP, NO_MODEL_KEY } from "../src/agents.js";
import { CONDITION_WORDS, falseMerge, GATE_WORDS, gateName, gateStamps, withConditionWords } from "../src/api.js";
import { main, realCommandDeps } from "../src/cli.js";
import { type AttemptRow, FLAKY_REASON, openLedger } from "../src/ledger.js";
import {
  alarmWords,
  breakText,
  buildReport,
  calendarYear,
  capWords,
  chooseText,
  coverageLine,
  currentNote,
  currentReport,
  EDITOR_INSTRUCTIONS,
  factNumbers,
  falseAlarmCount,
  gateSummary,
  instantText,
  keptText,
  lateNote,
  linkPulls,
  MASTHEAD_DATE,
  nextAction,
  nextLocalTime,
  nextStepFor,
  numbersIn,
  numbersRows,
  ordinal,
  parseHourMinute,
  pullText,
  type Report,
  type ReportFacts,
  reportFacts,
  reportMarkdown,
  runEditor,
  savedReport,
  shortGateReason,
  summaryNumbers,
  targetText,
  templateText,
  turnedDownText,
  twoSentences,
  unknownNumber,
  WEATHER_INTRO,
  weatherLine,
  weatherMark,
  wordCount,
  worstMerged,
  writeReport,
  writerNoteFor,
} from "../src/report.js";
import { closeWorlds, START, world } from "./crew-harness.js";
import { type Fixture, fixtureLedger, forgeOldMerge, MERGED, PASS_TEST, PR_URL, SHIFT } from "./ledger-fixture.js";

const MODEL = "anthropic:claude-sonnet-5-5";
const usage = { inputTokens: 2_000, outputTokens: 120 };
const fixtures: Fixture[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    try {
      f.ledger.close();
    } catch {
      // already closed
    }
    rmSync(f.dir, { recursive: true, force: true });
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(): Fixture {
  const f = fixtureLedger();
  fixtures.push(f);
  return f;
}

let n = 0;
function editorDeps(turns: Parameters<typeof scriptedModel>[0]["turns"]) {
  const provider = scriptedModel({ id: MODEL, turns });
  return {
    provider,
    deps: { env: {}, provider, now: () => Date.parse("2026-12-28T07:00:00Z"), randomId: () => `e${++n}` },
  };
}

/** The renew bomb left in `fixing`: its one try reached a gate that could not run, `times` times. */
function breakGate(f: Fixture, times: number) {
  f.ledger.updateBomb(f.ids.renew, { status: "fixing" }, "2026-12-28T04:00:00.000Z");
  for (let i = 0; i < times; i++) {
    f.ledger.addEvent({
      shiftId: SHIFT,
      at: `2026-12-28T05:0${i}:00.000Z`,
      level: "error",
      kind: "gate.broken",
      targetId: "gym",
      bombId: f.ids.renew,
      message: `gate of ${f.ids.renew} could not run: git reset failed: Unable to create 'C:/Users/A B/.git/index.lock': File exists.`,
    });
  }
}

/** A shift of 3 days on one target, every day passing. */
function quietLedger() {
  const dir = mkdtempSync(join(tmpdir(), "pd-quiet-"));
  dirs.push(dir);
  const ledger = openLedger(join(dir, "postdated.db"));
  ledger.insertShift({
    id: "s-quiet",
    started_at: "2026-12-28T01:00:00.000Z",
    ended_at: "2026-12-28T02:00:00.000Z",
    planned_hours: 1,
    status: "finished",
    restarts: 0,
    config_json: JSON.stringify({ firstDay: "2026-12-30", days: 3, targets: ["gym"], workers: 1 }),
  });
  for (const day of ["2026-12-30", "2026-12-31", "2027-01-01"]) {
    ledger.addEvent({
      shiftId: "s-quiet",
      level: "info",
      kind: "day",
      targetId: "gym",
      message: "gym passes",
      data: { day, state: "pass", failing: [] },
    });
  }
  return { dir, ledger };
}

describe("reportFacts", () => {
  it("reads every number from the ledger", () => {
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    const stats = f.ledger.shiftStats(SHIFT);
    expect(facts.targets).toEqual(["gym", "beacon"]);
    expect(facts.window).toEqual({ firstDay: "2026-12-28", lastDay: "2028-01-06", days: 375 });
    expect(facts.days).toEqual({
      total: 750,
      decided: stats.decided,
      void: stats.void,
      failing: 4,
      falseAlarm: 0,
      neverDecided: 750 - stats.decided - stats.void,
      kept: 0,
      runTonight: 9,
    });
    expect(facts.days.decided).toBe(9);
    expect(facts.days.void).toBe(1);
    expect(facts.probes).toBe(11);
    expect(facts.probeSplit).toEqual({ sweepAndPinning: 11, timeGate: 0, interrupted: 1 });
    expect(facts.restarts).toBe(1);
    expect(facts.restartTimes).toEqual(["2026-12-28T03:12:00.000Z"]);
    expect(facts.repeated).toBe(0);
    expect(facts.bombs).toEqual({ merged: 1, needs_human: 1, parked: 1, dismissed: 2 });
    expect(facts.tries).toBe(3);
    expect(facts.merged).toEqual([
      {
        bombId: f.ids.merged,
        target: "gym",
        planted: true,
        breakUtc: MERGED,
        tests: [PASS_TEST],
        cause: "The test pass ends at a fixed instant.",
        pullRequest: PR_URL,
        pullNumber: 1,
      },
    ]);
    expect(facts.mergedNotFixed).toEqual([]);
    expect(facts.needsYou.map((x) => [x.bombId, x.status])).toEqual([
      [f.ids.renew, "needs_human"],
      [f.ids.parked, "parked"],
    ]);
    expect(facts.needsYou[0]).toMatchObject({
      title: "Fix it by hand",
      why: "the crew gave up before it had a fix to offer; its last try is on the details page.",
      tests: 1,
      cause: "Renewal adds a year to 29 February.",
    });
    expect(facts.needsYou[1]).toMatchObject({
      title: "Set ANTHROPIC_API_KEY and run the fix again",
      why: "no model key was set, so the crew could not look for the cause.",
      command: `postdated fix --bomb ${f.ids.parked}`,
    });
    // The title never repeats the step word for word, and never names the bomb.
    for (const n of facts.needsYou) {
      expect(n.nextStep.startsWith(n.title)).toBe(false);
      expect(n.title).not.toContain(n.bombId);
    }
    expect(facts.needsYou[1]?.nextStep).toBe(`Set ANTHROPIC_API_KEY and run postdated fix --bomb ${f.ids.parked}.`);
    expect(facts.open.map((o) => o.bombId)).toEqual([f.ids.renew, f.ids.parked]);
    expect(facts.modelSpendUsd).toBe(0.004);
  });

  it("groups what went wrong: tries turned down, false alarms, the night itself, in plain words without bomb ids", () => {
    const f = fixture();
    const w = reportFacts(f.ledger, SHIFT, MODEL).wrong;
    expect(w.turnedDown).toEqual([
      "gym (planted sample), breaks on 14 March 2027: our time check turned down the first fix. The tests still failed on 14 March 2027.",
    ]);
    expect(w.turnedDown.join(" ")).not.toMatch(/\bG\d\b|quality gate condition/);
    expect(w.falseAlarms).toEqual({
      count: 2,
      items: [
        {
          text: "A failure on gym (planted sample) at 20 January 2027, 18:51:48 UTC was dismissed: the failing moment moved each time we searched for it, so the date was not the cause.",
          tests: ["a file written just now is fresh"],
          moments: ["18:51:48 UTC", "19:02:13 UTC"],
        },
        {
          text: "1 test on gym (planted sample) failed once and passed when run again, so we dismissed it.",
          tests: ["flaky t"],
        },
      ],
    });
    expect(w.night).toEqual([
      "740 of 750 days were never checked (each project's days counted apart).",
      "1 day got no answer, because the tests could not run or timed out twice: gym on 5 May 2027.",
      "Try 1 to fix the bug in gym (planted sample) that breaks on 1 March 2027 never reached the checks.",
      "No model key was set, so the bug in gym (planted sample) that breaks on 1 June 2027 was put aside.",
      "The crew restarted at 03:12:00 UTC on 28 December 2026.",
      "The check that a second fixer reviews the fix was not run on any try: not built yet.",
    ]);
    const all = [...w.turnedDown, ...w.night, ...w.falseAlarms.items.map((a) => a.text)];
    expect(all.some((line) => Object.values(f.ids).some((id) => line.includes(id)))).toBe(false);
  });

  it("gives the weather of the first full year: clear, or the first break day of the month", () => {
    const f = fixture();
    const w = reportFacts(f.ledger, SHIFT, MODEL).weather;
    expect(w.year).toBe(2027);
    expect(w.months.map((m) => m.firstBreak)).toEqual([
      null,
      null,
      "2027-03-01",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(w.months.every((m) => m.inWindow)).toBe(true);
  });

  it("a night with no finds: nothing breaks, and every section says it is empty", () => {
    const { ledger } = quietLedger();
    try {
      const facts = reportFacts(ledger, "s-quiet", MODEL);
      expect(facts.wrong).toEqual({ turnedDown: [], falseAlarms: { count: 0, items: [] }, night: [] });
      expect(summaryNumbers(facts)).toEqual({ found: 0, fixed: 0, mergedNotFixed: 0, waiting: 0, working: 0 });
      const report = buildReport(facts, { kind: "skipped", reason: NO_MODEL_KEY }, "2026-12-28T07:00:00.000Z");
      expect(report.headline).toBe("3 days tested. Nothing breaks.");
      expect(report.lead).toBe("gym ran on every day from 30 December 2026 to 1 January 2027. No test failed.");
      const md = reportMarkdown(report);
      expect(md).toContain("**0** date bugs found · **0** fixed · **0** waiting for you\n");
      expect(md).not.toContain("merged but not fixed");
      expect(md).toContain("## What went wrong\n\nNothing went wrong.");
      expect(md).not.toContain("###");
      expect(md).toContain("## Fixed overnight\n\nNothing was fixed tonight.");
      expect(md).not.toContain("planted test");
      expect(md).toContain("Nothing needs you.");
      // Delivered after the shift ended: no line about late numbers.
      expect(md).not.toContain("The words were written");
      expect(report.weatherLine).toBe("Clear all through 2027.");
      expect(report.facts.weather.months.filter((m) => m.inWindow)).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });

  it("a shift run again over kept days reports the earlier bombs that hold them", () => {
    const f = fixture();
    f.ledger.insertShift({
      id: "s-again",
      started_at: "2026-12-29T01:00:00.000Z",
      ended_at: "2026-12-29T02:00:00.000Z",
      planned_hours: 1,
      status: "finished",
      restarts: 0,
      config_json: JSON.stringify({ firstDay: "2027-03-14", days: 2, targets: ["gym"], workers: 1 }),
    });
    for (const day of ["2027-03-14", "2027-03-15"]) {
      f.ledger.addEvent({
        shiftId: "s-again",
        level: "info",
        kind: "day",
        targetId: "gym",
        message: "gym fails",
        data: { day, state: "fail", kept: true, failing: [PASS_TEST] },
      });
    }
    const facts = reportFacts(f.ledger, "s-again", MODEL);
    expect(facts.merged.map((m) => m.bombId)).toEqual([f.ids.merged]);
    expect(facts.bombs).toEqual({ merged: 1 });
    expect(templateText(facts).headline).toBe(
      "gym (planted sample) would have failed on 14 March 2027. Fixed overnight.",
    );
  });

  it("puts an unfinished bomb under Needs you once the shift has ended, with why, and with the crew before", () => {
    const f = fixture();
    breakGate(f, 6);
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    expect(facts.needsYou.find((x) => x.bombId === f.ids.renew)).toMatchObject({
      status: "fixing",
      nextStep: `Still unfinished when the shift ended: the time gate could not run, 6 times (git reset failed: Unable to create 'index.lock': File exists). Run postdated ship --bomb ${f.ids.renew} to take it on.`,
    });
    expect(facts.inProgress).toEqual([]);
    const skipped = { kind: "skipped", reason: "x" } as const;
    expect(reportMarkdown(buildReport(facts, skipped, "t"))).not.toContain("Still being worked on");

    f.ledger.updateShift(SHIFT, { status: "running" });
    const live = reportFacts(f.ledger, SHIFT, MODEL);
    expect(live.needsYou.map((x) => x.bombId)).toEqual([f.ids.parked]);
    expect(live.inProgress.map((x) => x.bombId)).toEqual([f.ids.renew]);
    expect(reportMarkdown(buildReport(live, skipped, "t"))).toContain(
      "Still being worked on by the crew, nothing to do yet:\n\n- gym (planted sample) · breaks on 1 March 2027, 00:00 UTC",
    );
    // Still being worked on counts in the sum of the strip.
    const s = summaryNumbers(live);
    expect(s).toMatchObject({ found: 3, fixed: 1, waiting: 1, working: 1 });
    expect(reportMarkdown(buildReport(live, skipped, "t"))).toContain("1 still being worked on by the crew.");
    expect(templateText({ ...live, merged: [] }).lead).toContain("The crew is still working.");
    // A report saved before this fact existed still renders.
    const { inProgress: _, ...old } = live;
    expect(reportMarkdown(buildReport(old as ReportFacts, skipped, "t"))).toContain("## Needs you");
  });

  it("says of a try without a verdict whether its gate broke, never finished or was never reached", () => {
    const f = fixture();
    const renew = "Try 1 to fix the bug in gym (planted sample) that breaks on 1 March 2027";
    const line = () => reportFacts(f.ledger, SHIFT, MODEL).wrong.night.find((c) => c.startsWith(renew));
    expect(line()).toBe(`${renew} never reached the checks.`);
    f.ledger.addEvent({
      shiftId: SHIFT,
      at: "2026-12-28T04:30:00.000Z",
      level: "info",
      kind: "gate.probe",
      bombId: f.ids.renew,
      message: "gate probe",
    });
    expect(line()).toBe(`${renew} reached the checks, but they never finished.`);
    breakGate(f, 1);
    expect(line()).toBe(
      `${renew} reached the checks, but they could not run, 1 time (git reset failed: Unable to create 'index.lock': File exists).`,
    );
    // The events of a later try are not held against this one.
    f.ledger.insertAttempt({
      ...(f.ledger.attemptsOf(f.ids.renew)[0] as AttemptRow),
      id: "later",
      number: 2,
      started_at: "2026-12-28T04:45:00.000Z",
    });
    expect(line()).toBe(`${renew} reached the checks, but they never finished.`);
  });

  it("groups flaky dismissals per target and ends every line of What went wrong with one full stop", () => {
    const f = fixture();
    const at = "2026-12-28T02:00:00.000Z";
    f.ledger.saveBomb({
      shiftId: SHIFT,
      targetId: "gym",
      breakUtc: "2027-02-11T12:00:00Z",
      status: "dismissed",
      tests: ["flaky t", "flaky u"],
      at,
      dismissReason: FLAKY_REASON,
    });
    f.ledger.updateAttempt(`${f.ids.renew}-1`, { outcome: "failed", reason: "timed out in 5000ms.." });
    const w = reportFacts(f.ledger, SHIFT, MODEL).wrong;
    expect(w.falseAlarms.items.filter((x) => x.text.includes("passed when run again"))).toEqual([
      {
        text: "2 tests on gym (planted sample) failed once and passed when run again, so we dismissed them.",
        tests: ["flaky t", "flaky u"],
      },
    ]);
    expect(w.falseAlarms.count).toBe(3);
    expect(w.night).toContain(
      "No fix came from try 1 to fix the bug in gym (planted sample) that breaks on 1 March 2027: timed out in 5000ms.",
    );
    const lines = [...w.turnedDown, ...w.night, ...w.falseAlarms.items.map((a) => a.text)];
    expect(lines.every((x) => /[^.]\.$/.test(x))).toBe(true);
    const md = reportMarkdown(buildReport(reportFacts(f.ledger, SHIFT, MODEL), { kind: "skipped", reason: "x" }, "t"));
    expect(md).toContain("### False alarms\n\n3 false alarms were dismissed.\n\n- ");
    expect(md).toContain("  - Which tests: flaky t; flaky u");
  });

  it("counts the time gate's probes apart, and the page writes the same numbers table", async () => {
    const f = fixture();
    f.ledger.db.exec("UPDATE probes SET purpose = 'gate' WHERE purpose = 'bisect'");
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    expect(facts.probeSplit).toEqual({ sweepAndPinning: 9, timeGate: 2, interrupted: 1 });
    expect(numbersRows(facts)).toEqual([
      ["Days checked", "9 of 750"],
      ["Test runs", "11 (2 to check fixes)"],
      ["Stopped half-way and run again", "1"],
      ["Run twice", "0"],
      ["Fixes tried", "3"],
      ["Restarts", "1"],
    ]);
    const web = await import(new URL("../web/app.js", import.meta.url).href);
    expect(web.numbersRows(facts)).toEqual(numbersRows(facts));
    const { probeSplit: _, ...old } = facts;
    expect(numbersRows(old as ReportFacts).slice(1, 3)).toEqual([
      ["Test runs", "11"],
      ["Stopped half-way and run again", "–"],
    ]);
    expect(web.numbersRows(old)).toEqual(numbersRows(old as ReportFacts));
  });

  it("labels planted bombs everywhere and names a real project's first", async () => {
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    expect([...facts.merged, ...facts.needsYou, ...facts.open].every((b) => b.planted)).toBe(true);
    expect(facts.plantedBombs).toBe(3);
    const md = reportMarkdown(buildReport(facts, { kind: "skipped", reason: "x" }, "t"));
    expect(md).toContain("| gym _(planted test)_ | 14 March 2027, 09:30 UTC | 1 | [pull request #1](");
    expect(md).toContain("_A planted test is a bug we put in ourselves");
    expect(md).toContain("   gym (planted sample) · breaks on 1 March 2027, 00:00 UTC · 1 test");
    const web = await import(new URL("../web/app.js", import.meta.url).href);
    for (const planted of [true, false]) {
      expect(web.targetText({ target: "gym", planted })).toBe(targetText({ target: "gym", planted }));
    }

    // A real project's bomb with fewer tests and a later instant still comes first.
    const planted = { ...(facts.merged[0] as ReportFacts["merged"][number]), tests: ["a", "b"] };
    const real = { ...planted, target: "beacon", planted: false, tests: ["a"], breakUtc: "2027-08-05T00:00:00Z" };
    expect(worstMerged({ ...facts, merged: [planted, real] })).toBe(real);
    const open = { ...(facts.open[0] as ReportFacts["open"][number]) };
    const realOpen = { ...open, target: "beacon", planted: false, breakUtc: "2027-08-05T00:00:00Z" };
    expect(templateText({ ...facts, merged: [], open: [open, realOpen] }).lead).toContain(
      "The first in a real project goes off at 00:00:00 UTC on 5 August 2027 on beacon.",
    );
    expect(templateText({ ...facts, merged: [], open: [open] }).lead).toMatch(
      /^The first goes off .* on gym \(planted sample\)\./,
    );

    f.ledger.db.exec("UPDATE targets SET origin = 'https://github.com/a/b.git'");
    const none = reportFacts(f.ledger, SHIFT, MODEL);
    expect(none.merged[0]?.planted).toBe(false);
    expect(none.plantedBombs).toBe(0);
    expect(reportMarkdown(buildReport(none, { kind: "skipped", reason: "x" }, "t"))).not.toContain("planted test");
    expect(web.summaryNumbers(none)).toEqual(summaryNumbers(none));
    expect(EDITOR_INSTRUCTIONS).toContain("Never present a planted bomb as a real project's");
  });

  it("does not report a merge the try did not make: Needs you and a correction instead; a true merge stays", () => {
    const f = fixture();
    const id = f.ids.merged;
    expect(falseMerge(f.ledger, id)).toBeUndefined();
    forgeOldMerge(f, false);
    const bug = "the bug in gym (planted sample) that breaks on 14 March 2027";
    const quiet = reportFacts(f.ledger, SHIFT, MODEL).wrong.night;
    expect(quiet).toContain(
      `The merge logged for ${bug} is wrong: pull request #1 was merged at 00:30:00 UTC on 28 December 2026, before try 2 started, so the fix is not on main.`,
    );
    forgeOldMerge(f);
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    expect(facts.merged).toEqual([]);
    expect(facts.bombs).toEqual({ needs_human: 2, parked: 1, dismissed: 2 });
    expect(facts.needsYou.find((x) => x.bombId === id)?.nextStep).toBe(
      "The crew logged a merge, but pull request #1 was merged before this try started, so the fix is not on main; apply the fix on its bomb page by hand.",
    );
    expect(facts.needsYou.find((x) => x.bombId === id)?.title).toBe("Apply the fix by hand");
    expect(facts.wrong.night).toContain(
      `The crew's log line at 06:00:00 UTC on 28 December 2026 that ${bug} was merged is wrong: pull request #1 was merged at 00:30:00 UTC on 28 December 2026, before try 2 started, so the fix is not on main.`,
    );
    const report = buildReport(facts, { kind: "skipped", reason: "x" }, "t");
    expect(report.headline).toBe("3 time bombs found. None fixed yet.");
    const md = reportMarkdown(report);
    expect(md).toContain("Nothing was fixed tonight.");
    expect(md).not.toContain("postdated ship --bomb");
    // The ledger keeps what the crew wrote.
    expect(f.ledger.getBomb(id)?.status).toBe("merged");
  });

  it("says a test-only fix of a product-code bug changes only tests, in the facts and in report.md", () => {
    const f = fixture();
    const id = f.ids.renew;
    const url = "https://github.com/o/pd-gym/pull/3";
    f.ledger.savePull({ attempt_id: `${id}-1`, repo: "o/pd-gym", number: 3, url, state: "OPEN", merged_at: null });
    const step = () => reportFacts(f.ledger, SHIFT, MODEL).needsYou.find((x) => x.bombId === id)?.nextStep;
    // No finding on the bomb yet: today's words.
    expect(step()).toBe("Review pull request #3 and merge or close it: the fix changes product code.");
    f.ledger.updateBomb(id, { in_test: 0 }, "2026-12-28T07:00:00.000Z");
    const testOnly =
      "Review pull request #3 and fix the product code by hand: the fix changes only tests, but the bug is in product code.";
    expect(step()).toBe(testOnly);
    const md = reportMarkdown(buildReport(reportFacts(f.ledger, SHIFT, MODEL), { kind: "skipped", reason: "x" }, "t"));
    expect(md).toContain("fix the product code by hand: the fix changes only tests, but the bug is in product code.");
    expect(md).not.toContain("merge or close it: the fix changes product code.");
    f.ledger.updateBomb(id, { in_test: 1 }, "2026-12-28T07:00:00.000Z");
    expect(step()).toBe("Review pull request #3 and merge or close it: the fix changes product code.");
  });

  it("never lists a merge whose fix changed only tests as fixed: What went wrong says the bug is still there", async () => {
    const f = fixture();
    const id = f.ids.merged;
    const before = reportFacts(f.ledger, SHIFT, MODEL);
    // The Detective put the bug in product code; the merged try 2 changed only tests.
    f.ledger.updateBomb(id, { in_test: 0, file: "src/pass.js" }, "2026-12-28T07:00:00.000Z");
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    expect(facts.merged).toEqual([]);
    expect(facts.mergedNotFixed).toEqual([{ ...before.merged[0], file: "src/pass.js" }]);
    expect(facts.bombs).toEqual(before.bombs);
    expect(facts.plantedBombs).toBe(3);
    const s = summaryNumbers(facts);
    expect(s).toEqual({ found: 3, fixed: 0, mergedNotFixed: 1, waiting: 2, working: 0 });
    expect(s.found).toBe(s.fixed + s.mergedNotFixed + s.waiting + s.working);
    const t = templateText(facts);
    expect(t.headline).toBe("Merged, but not fixed: the bug is still in gym (planted sample).");
    expect(t.headline).not.toContain("Fixed overnight");
    expect(t.lead).toContain("changed only the test; the bug is still in src/pass.js. A person must fix it.");
    expect(EDITOR_INSTRUCTIONS).toContain("never call it fixed");
    const md = reportMarkdown(buildReport(facts, { kind: "skipped", reason: "x" }, "t"));
    expect(md).toContain("**3** date bugs found · **0** fixed · **1** merged but not fixed · **2** waiting for you");
    expect(md).toContain("## Fixed overnight\n\nNothing was fixed tonight.");
    expect(md).toContain(
      `### Merged, but the bug is still there\n\n- The fix for the bug in gym (planted sample) that breaks on 14 March 2027 was merged in [pull request #1](${PR_URL}), but it only changed the test. The bug is still in \`src/pass.js\`: a person must fix it (bomb \`${id}\`).`,
    );
    const web = await import(new URL("../web/app.js", import.meta.url).href);
    expect(web.summaryNumbers(facts)).toEqual(s);
    expect(web.summaryItems(facts).map((i: { label: string }) => i.label)).toEqual([
      "date bugs found",
      "fixed",
      "merged but not fixed",
      "waiting for you",
    ]);
    expect(web.summaryItems(before).map((i: { label: string }) => i.label)).not.toContain("merged but not fixed");
    // A test-only fix of a bug in a test is a true fix; so is one whose finding is not known.
    f.ledger.updateBomb(id, { in_test: 1 }, "2026-12-28T07:00:00.000Z");
    expect(reportFacts(f.ledger, SHIFT, MODEL).merged.map((m) => m.bombId)).toEqual([id]);
  });

  it("adds up the summary strip in every state of the night", () => {
    const f = fixture();
    const adds = () => {
      const s = summaryNumbers(reportFacts(f.ledger, SHIFT, MODEL));
      expect(s.found).toBe(s.fixed + s.mergedNotFixed + s.waiting + s.working);
      return s;
    };
    expect(adds()).toEqual({ found: 3, fixed: 1, mergedNotFixed: 0, waiting: 2, working: 0 });
    breakGate(f, 1);
    expect(adds()).toMatchObject({ waiting: 2 });
    f.ledger.updateShift(SHIFT, { status: "running" });
    expect(adds()).toMatchObject({ waiting: 1, working: 1 });
    forgeOldMerge(f);
    expect(adds()).toMatchObject({ fixed: 0, waiting: 2 });
  });

  it("refuses an unknown shift", () => {
    const f = fixture();
    expect(() => reportFacts(f.ledger, "nope", MODEL)).toThrow("No shift nope");
  });
});

describe("the number check", () => {
  it("finds digits with and without separators and the words zero to twenty", () => {
    expect(numbersIn("At 09:30:00 UTC on 14 March 2027, 2,190 probes; twelve tests and Twenty-one")).toEqual([
      9, 30, 0, 14, 2027, 2190, 12, 20, 1,
    ]);
    expect(numbersIn("1,23 and 1,2345 and $0.05")).toEqual([1, 23, 1, 2345, 0, 5]);
    expect(numbersIn("someone tenfold")).toEqual([]);
    expect(unknownNumber("seven tests", new Set([7]))).toBeUndefined();
    expect(unknownNumber("17 tests", new Set([7]))).toBe(17);
    expect(factNumbers({ a: [1, 234], b: "2027-03-14T09:30:00Z" })).toEqual(new Set([1, 234, 2027, 3, 14, 9, 30, 0]));
  });

  it("throws away the Editor's text when a number is made up, too long, or the model gave nothing", () => {
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    const good = {
      kind: "written" as const,
      headline: "A pass that would have expired in March will not.",
      lead: "At 09:30:00 UTC on 14 March 2027, one test of gym would have failed: the test pass ended at a fixed instant. The fix was merged.",
    };
    expect(chooseText(facts, good)).toMatchObject({ writer: "editor", headline: good.headline });
    const madeUp = chooseText(facts, { ...good, lead: `${good.lead} It saved 17 hours.` });
    expect(madeUp).toMatchObject({
      writer: "template",
      note: "Written from the template because the Editor wrote 17, which is not in the facts.",
    });
    expect(madeUp.headline).toBe(templateText(facts).headline);
    const kept = buildReport(facts, { ...good, lead: `${good.lead} It saved 17 hours.` }, "t");
    expect(kept.rejected?.lead).toContain("17 hours");
    expect(buildReport(facts, good, "t").rejected).toBeUndefined();
    expect(chooseText(facts, { ...good, headline: "word ".repeat(13) }).note).toContain("headline was over 12 words");
    expect(chooseText(facts, { ...good, lead: "word ".repeat(61) }).note).toContain("lead was over 60 words");
    expect(chooseText(facts, { kind: "skipped", reason: NO_MODEL_KEY }).note).toBe(
      "Written from the template because no model key.",
    );
    expect(chooseText(facts, good, MODEL).note).toBe(
      `Written by the Editor (model ${MODEL}); every number checked against the ledger.`,
    );
  });

  it("keeps the template within its limits and every number in it from the facts", () => {
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    const t = templateText(facts);
    expect(t.headline).toBe("gym (planted sample) would have failed on 14 March 2027. Fixed overnight.");
    expect(t.lead).not.toContain("https://");
    const noNumber = { ...facts, merged: facts.merged.map((m) => ({ ...m, pullNumber: null })) };
    expect(templateText(noNumber).lead).toContain("merged in pull request #1.");
    const noPull = { ...facts, merged: facts.merged.map((m) => ({ ...m, pullNumber: null, pullRequest: null })) };
    expect(templateText(noPull).lead).toContain("The fix was merged.");
    expect(t.lead).toBe(
      `At 09:30:00 UTC on 14 March 2027, 1 test of gym (planted sample) would have started to fail. The fix was merged in pull request #1. The test pass ends at a fixed instant.`,
    );
    expect(wordCount(t.headline)).toBeLessThanOrEqual(12);
    expect(unknownNumber(`${t.headline} ${t.lead}`, factNumbers(facts))).toBeUndefined();
    const open: ReportFacts = { ...facts, merged: [] };
    expect(templateText(open).headline).toBe("2 time bombs found. None fixed yet.");
    expect(templateText({ ...open, open: [] }).headline).toBe("4 days fail. No bomb pinned yet.");
    const quiet = { ...open, open: [], days: { ...open.days, failing: 0 } };
    expect(templateText(quiet).headline).toBe("9 of 750 days tested. Nothing breaks so far.");
    expect(templateText({ ...quiet, days: { ...quiet.days, failing: 1 } }).headline).toBe(
      "1 day fails. No bomb pinned yet.",
    );
    expect(capWords("a b c, d", 3)).toBe("a b c.");
  });
});

describe("the Editor", () => {
  it("writes the headline and lead, records the call, and the report says so", async () => {
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    const answer = {
      headline: "A gym pass will not expire on 14 March 2027.",
      lead: "At 09:30:00 UTC on 14 March 2027 one test of gym would have failed. The fix was merged.",
    };
    const e = editorDeps([{ content: JSON.stringify(answer), usage }]);
    const outcome = await runEditor({ ledger: f.ledger, model: MODEL, budgetUsd: 1, shiftId: SHIFT }, facts, e.deps);
    expect(outcome).toEqual({ kind: "written", ...answer });
    const calls = f.ledger.db
      .prepare("SELECT role, bomb_id, input_tokens, cost_usd, outcome FROM model_calls WHERE role = 'editor'")
      .all();
    expect(calls).toEqual([
      { role: "editor", bomb_id: null, input_tokens: 2000, cost_usd: (2000 * 2 + 120 * 10) / 1e6, outcome: "ok" },
    ]);
    const report = buildReport(facts, outcome, "2026-12-28T07:00:00.000Z", MODEL);
    expect(report.writer).toBe("editor");
    expect(reportMarkdown(report)).toContain(`Written by the Editor (model ${MODEL})`);
    expect(reportMarkdown(report)).not.toContain("Template");
  });

  it("makes no call without a key or past the budget, and the template is used", async () => {
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    const e = editorDeps([{ content: "{}", usage }]);
    const noKey = await runEditor({ ledger: f.ledger, model: MODEL, budgetUsd: 1, shiftId: SHIFT }, facts, {
      ...e.deps,
      provider: undefined,
    } as never);
    expect(noKey).toEqual({ kind: "skipped", reason: NO_MODEL_KEY });
    const broke = await runEditor({ ledger: f.ledger, model: MODEL, budgetUsd: 0.004, shiftId: SHIFT }, facts, e.deps);
    expect(broke).toEqual({ kind: "skipped", reason: BUDGET_USED_UP });
    expect(e.provider.calls).toBe(0);
  });

  it("falls back on a bad answer and records it", async () => {
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    const ctx = { ledger: f.ledger, model: MODEL, budgetUsd: 1, shiftId: SHIFT };
    const bad = editorDeps([
      { content: "nope", usage },
      { content: "still nope", usage },
    ]);
    expect(await runEditor(ctx, facts, bad.deps)).toEqual({
      kind: "skipped",
      reason: "the Editor gave bad JSON twice",
    });
    const extra = editorDeps([{ content: JSON.stringify({ headline: "h", lead: "l", extra: 1 }), usage }]);
    expect((await runEditor(ctx, facts, extra.deps)).kind).toBe("skipped");
    const outcomes = (
      f.ledger.db.prepare("SELECT outcome FROM model_calls WHERE role = 'editor' ORDER BY at, id").all() as {
        outcome: string;
      }[]
    ).map((r) => r.outcome);
    expect(outcomes).toContain("bad_json");
  });
});

describe("the report files", () => {
  it("writes report.json and report.md; the API reuses the written headline with fresh facts", async () => {
    const f = fixture();
    const config = { model: MODEL, limits: { modelBudgetUsd: 1 } } as never;
    const report = await writeReport({
      ledger: f.ledger,
      config,
      dataDir: f.dataDir,
      shiftId: SHIFT,
      editor: undefined,
      now: () => Date.parse("2026-12-28T07:00:00Z"),
    });
    expect(report.masthead).toBe(MASTHEAD_DATE);
    expect(report.writerNote).toBe("Written from the template because no model access.");
    const md = readFileSync(join(f.dataDir, SHIFT, "report.md"), "utf8");
    const order = [
      "# The Postdate",
      "Friday 1 January 2027",
      "## gym (planted sample) would have failed",
      "date bugs found",
      "## Needs you",
      "## Fixed overnight",
      "## What went wrong",
      "### Fixes we turned down",
      "### False alarms",
      "### The night itself",
      "## The weather",
      WEATHER_INTRO,
      "## The numbers",
      "Written from the template",
    ];
    const at = order.map((h) => md.indexOf(h));
    expect(at.every((p) => p >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(md).toContain("Clear until 28 February, then red.");
    expect(md).toContain("| ☀ | ☀ | ☂ 1 | ☀ |");
    expect(md).toContain("☂ storm (first failing day)");
    expect(md).toContain(
      "| What | Number |\n| --- | --- |\n| Days checked | 9 of 750 |\n| Test runs | 11 |\n| Stopped half-way and run again | 1 |\n| Run twice | 0 |\n| Fixes tried | 3 |\n| Restarts | 1 |",
    );
    expect(md).toContain(`[pull request #1](${PR_URL})`);
    expect(md).not.toMatch(/\| https:/);
    expect(md).toContain("## Needs you\n\n1. **Fix it by hand**\n\n");
    expect(md).toContain("2. **Set ANTHROPIC_API_KEY and run the fix again**");
    expect(md).not.toContain("### Merged, but the bug is still there");
    // Delivered at 07:00, the shift ended at 09:00.
    expect(md).toContain("The words were written at 07:00 UTC, before the shift ended.");
    expect(md).not.toContain("Template (");
    expect(savedReport(f.dataDir, SHIFT)?.headline).toBe(report.headline);
    const api = currentReport(f.ledger, f.dataDir, SHIFT, MODEL, Date.parse("2026-12-28T08:00:00Z"));
    expect(api.deliveredAt).toBe("2026-12-28T07:00:00.000Z");
    expect(api.writerNote).toBe("Written from the template because no model access.");
    expect(() => currentReport(f.ledger, f.dataDir, "s-other", MODEL, 0)).toThrow("No shift s-other");
  });

  it("loads a report saved before the newer facts existed and renders it", () => {
    const f = fixture();
    const written = buildReport(
      reportFacts(f.ledger, SHIFT, MODEL),
      { kind: "written", headline: "An old headline.", lead: "An old lead." },
      "t",
    );
    const {
      inProgress: _i,
      probeSplit: _s,
      plantedBombs: _p,
      mergedNotFixed: _m,
      wrong: _w,
      ...oldFacts
    } = written.facts;
    const strip = <T extends { planted: boolean }>(rows: T[]) => rows.map(({ planted: _, ...rest }) => rest);
    const needsYou = oldFacts.needsYou.map(({ planted: _, title: _t, tests: _n, cause: _c, ...rest }) => rest);
    const corrections = ["An old correction."];
    const facts = { ...oldFacts, merged: strip(oldFacts.merged), needsYou, corrections };
    writeFileSync(join(f.dataDir, SHIFT, "report.json"), JSON.stringify({ ...written, facts }));
    const saved = savedReport(f.dataDir, SHIFT);
    expect(saved?.headline).toBe("An old headline.");
    const md = reportMarkdown(saved as Report);
    expect(md).toContain("| Test runs | 11 |\n| Stopped half-way and run again | – |");
    expect(md).toContain("## What went wrong\n\n- An old correction.");
    expect(md).toContain(`1. **Read the last try on its bomb page and finish the fix by hand.**`);
    expect(md).toContain("**3** date bugs found · **1** fixed · **2** waiting for you");
    const none = reportMarkdown({
      ...(saved as Report),
      facts: { ...(saved as Report).facts, corrections: [] } as never,
    });
    expect(none).toContain("## What went wrong\n\nNothing went wrong.");
    const current = currentReport(f.ledger, f.dataDir, SHIFT, MODEL, 0);
    expect(current.headline).toBe("An old headline.");
    expect(current.facts.plantedBombs).toBe(3);
  });

  it("ignores a broken report file", () => {
    const f = fixture();
    writeFileSync(join(f.dataDir, SHIFT, "report.json"), "{");
    expect(savedReport(f.dataDir, SHIFT)).toBeUndefined();
    writeFileSync(join(f.dataDir, SHIFT, "report.json"), JSON.stringify({ headline: 1 }));
    expect(savedReport(f.dataDir, SHIFT)).toBeUndefined();
    expect(currentReport(f.ledger, f.dataDir, SHIFT, MODEL, 0).writer).toBe("template");
  });

  it("postdated report writes and prints the newest shift's report", async () => {
    const f = fixture();
    f.ledger.close();
    const target = (id: string) => ({
      id,
      origin: "local:sample",
      licence: "Apache-2.0",
      baseImage: "node:22-bookworm",
      install: "true",
      test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
    });
    writeFileSync(
      join(f.dir, "postdated.config.json"),
      JSON.stringify({ dataDir: "runs", targets: [target("gym"), target("beacon")] }),
    );
    const { fixing: _fixing, ...commands } = realCommandDeps;
    let out = "";
    let err = "";
    const io = { out: (t: string) => (out += t), err: (t: string) => (err += t) };
    expect(
      await main(["report", "--format", "md"], io, undefined, f.dir, {
        ...commands,
        traceSink: () => ({ record: async () => {} }) as never,
      }),
    ).toBe(0);
    expect(out).toContain("# The Postdate");
    expect(existsSync(join(f.dataDir, SHIFT, "report.json"))).toBe(true);
    out = "";
    expect(
      await main(["report", "--shift", SHIFT], io, undefined, f.dir, {
        ...commands,
        traceSink: () => ({ record: async () => {} }) as never,
      }),
    ).toBe(0);
    expect(JSON.parse(out).shiftId).toBe(SHIFT);
    expect(await main(["report", "--shift", "nope"], io, undefined, f.dir, commands)).toBe(1);
    expect(err).toContain("No shift nope");
    expect(await main(["report", "--format", "pdf"], io, undefined, f.dir, commands)).toBe(1);
    expect(await main(["report", "--shift", "BAD"], io, undefined, f.dir, commands)).toBe(1);
  });
});

describe("the report at its hour", () => {
  afterEach(() => closeWorlds());

  it("writes the report at --report-at while the shift runs, once, with the template when there is no model", async () => {
    const w = world();
    const due = new Date(START + 5 * 60_000);
    const at = `${String(due.getHours()).padStart(2, "0")}:${String(due.getMinutes()).padStart(2, "0")}`;
    const outcome = await w.shift({
      days: 3,
      targets: ["gym"],
      workers: 1,
      untilDone: false,
      hours: 0.2,
      reportAt: at,
    });
    const id = outcome.shiftId as string;
    const report = JSON.parse(readFileSync(join(w.dataDir, id, "report.json"), "utf8"));
    expect(report).toMatchObject({ shiftId: id, writer: "template", headline: "3 days tested. Nothing breaks." });
    expect(Date.parse(report.deliveredAt)).toBeGreaterThanOrEqual(due.getTime());
    expect(w.nightLog(id).match(/morning report written/g)).toHaveLength(1);
  });

  it("writes no report without --report-at", async () => {
    const w = world();
    const outcome = await w.shift({ days: 2, targets: ["gym"], workers: 1 });
    expect(existsSync(join(w.dataDir, outcome.shiftId as string, "report.json"))).toBe(false);
  });
});

describe("small helpers", () => {
  it("names the next step of each kind of bomb", () => {
    expect(
      nextStepFor({ id: "b1", status: "needs_human", dismiss_reason: null }, "https://github.com/o/r/pull/2", MODEL),
    ).toBe("Review pull request #2 and merge or close it: the fix changes product code.");
    expect(nextStepFor({ id: "b1", status: "needs_human", dismiss_reason: null }, "u", MODEL)).toBe(
      "Review the pull request and merge or close it: the fix changes product code.",
    );
    expect(nextStepFor({ id: "b1", status: "needs_human", dismiss_reason: null }, null, MODEL)).toBe(
      "Read the last try on its bomb page and finish the fix by hand.",
    );
    const bug = { id: "b1", status: "needs_human", dismiss_reason: null, in_test: 0 };
    expect(nextStepFor(bug, "https://github.com/o/r/pull/2", MODEL, undefined, { touches_product: 0 })).toBe(
      "Review pull request #2 and fix the product code by hand: the fix changes only tests, but the bug is in product code.",
    );
    expect(nextStepFor(bug, "https://github.com/o/r/pull/2", MODEL, undefined, { touches_product: 1 })).toBe(
      "Review pull request #2 and merge or close it: the fix changes product code.",
    );
    expect(
      nextStepFor({ ...bug, in_test: 1 }, "https://github.com/o/r/pull/2", MODEL, undefined, { touches_product: 0 }),
    ).toBe("Review pull request #2 and merge or close it: the fix changes product code.");
    expect(
      nextStepFor({ ...bug, in_test: null }, "https://github.com/o/r/pull/2", MODEL, undefined, { touches_product: 0 }),
    ).toBe("Review pull request #2 and merge or close it: the fix changes product code.");
    expect(nextStepFor(bug, null, MODEL, undefined, { touches_product: 0 })).toBe(
      "Read the last try on its bomb page and finish the fix by hand.",
    );
    expect(nextStepFor({ id: "b1", status: "diagnosed", dismiss_reason: null }, null, MODEL)).toBe(
      "Still unfinished when the shift ended. Run postdated ship --bomb b1 to take it on.",
    );
    expect(nextStepFor({ id: "b1", status: "parked", dismiss_reason: BUDGET_USED_UP }, null, MODEL)).toContain(
      "limits.modelBudgetUsd",
    );
    expect(nextStepFor({ id: "b1", status: "parked", dismiss_reason: "no fix after 3 tries" }, null, MODEL)).toContain(
      "fix it by hand",
    );
  });

  it("shortens a gate's reason and leaves no local path in it", () => {
    expect(
      shortGateReason(
        "gate of b1 could not run: git reset failed: fatal: Unable to create 'C:/Users/A B/work/.git/index.lock': File exists.",
      ),
    ).toBe("git reset failed: fatal: Unable to create 'index.lock': File exists");
    expect(shortGateReason("open C:\\Users\\A B\\x.txt: denied")).toBe("open x.txt: denied");
    expect(shortGateReason("cannot stat /home/me/repo/a.js\nmore")).toBe("cannot stat a.js");
    expect(shortGateReason("step 1 / step 2: https://example.com/a/b and src/a.js")).toBe(
      "step 1 / step 2: https://example.com/a/b and src/a.js",
    );
    expect(shortGateReason("x".repeat(200))).toBe(`${"x".repeat(120)}…`);
  });

  it("sums a failed gate up in a few words, without assertion text", () => {
    expect(gateSummary("G1", "G1: fails today at 2026-12-21T11:41:05Z: a.test.ts > t: Unable to find x.")).toBe(
      "G1 (fails today: 1 test)",
    );
    const at = (day: string, test: string) =>
      `G3: fails at ${day}T12:00:00Z (passed there before the fix): ${test}: Test timed out in 5000ms.`;
    expect(gateSummary("G3", at("2027-11-07", "t"))).toBe("G3 (new failure on 2027-11-07: 1 test)");
    const days = ["2027-01-01", "2027-01-31", "2027-02-28", "2027-03-01", "2027-03-31"];
    expect(
      gateSummary(
        "G3",
        [...days.map((d) => at(d, "t")), "G3: still fails at 2028-02-29T12:00:00Z: u: expected 1."].join("\n"),
      ),
    ).toBe(
      "G3 (new failure on 2027-01-01, 2027-01-31, 2027-02-28 and 2 more days: 1 test; still fails on 2028-02-29: 1 test)",
    );
    expect(gateSummary("G2", "G2: fails at 2027-01-01T00:00:01Z: t: no")).toBe(
      "G2 (still fails at 2027-01-01T00:00:01Z: 1 test)",
    );
    // Test ids can hold a colon: the ledger's ids tell two of them apart.
    const g4 = ["auth: admits", "auth: refuses"]
      .map((t) => `G4: fails again 100 years ahead, at 2127-08-05T00:00:00Z: ${t}: expected Response {`)
      .join("\n");
    expect(gateSummary("G4", g4, ["auth", "auth: admits", "auth: refuses"])).toBe(
      "G4 (still fails 100 years ahead: 2 tests)",
    );
    expect(
      gateSummary(
        "G7",
        "G7: quality gate condition new_reliability_rating failed: 4 (GT 1)\nG7: new issue x:y at a.js:10: Time bomb.",
      ),
    ).toBe("G7 (quality gate condition new_reliability_rating failed and 1 more reason)");
  });

  it("picks the calendar year and words the weather", () => {
    expect(calendarYear("2027-01-01", "2027-12-31")).toBe(2027);
    expect(calendarYear("2026-12-21", "2027-12-30")).toBe(2027);
    expect(calendarYear("2026-03-01", "2026-04-01")).toBe(2026);
    const base = { weather: { year: 2027, months: [] } } as unknown as ReportFacts;
    expect(weatherLine(base)).toContain("No forecast");
    expect(
      weatherLine({
        ...base,
        weather: { year: 2027, months: [{ month: "2027-01", inWindow: true, firstBreak: "2027-01-01" }] },
      }),
    ).toBe("Red from 1 January.");
    expect(instantText("2027-08-05T00:00:00Z")).toBe("00:00:00 UTC on 5 August 2027");
  });

  it("writes each gate id once, links pull requests and words old notes anew", () => {
    expect(gateSummary("G3", "G3 G3: odd")).toBe("G3 (odd)");
    expect(gateSummary("G3", "G3: G3: odd")).toBe("G3 (odd)");
    expect(gateSummary("G3", "odd")).toBe("G3 (odd)");
    expect(gateSummary("G3", null)).toBe("G3");
    expect(gateSummary("G1", "G10 is not G1")).toBe("G1 (G10 is not G1)");
    expect(pullText("https://github.com/o/r/pull/12")).toBe("pull request #12");
    expect(linkPulls("Merged in https://github.com/o/r/pull/1.")).toBe(
      "Merged in [pull request #1](https://github.com/o/r/pull/1).",
    );
    expect(currentNote("Template (no model access).", "template", MODEL)).toBe(
      "Written from the template because no model access.",
    );
    expect(currentNote("Written from the template because x.", "template", MODEL)).toBe(
      "Written from the template because x.",
    );
    expect(currentNote("Written by the Editor (a model); checked.", "editor", MODEL)).toBe(
      writerNoteFor("editor", MODEL),
    );
    expect(currentNote(writerNoteFor("editor", "m"), "editor", MODEL)).toBe(writerNoteFor("editor", "m"));
  });

  it("marks the weather and splits days run tonight from days kept", () => {
    expect(weatherMark({ month: "2027-01", inWindow: false, firstBreak: null })).toBe("–");
    expect(weatherMark({ month: "2027-01", inWindow: true, firstBreak: "2027-01-05" })).toBe("☂ 5");
    expect(weatherMark({ month: "2027-01", inWindow: true, firstBreak: null, falseAlarm: true })).toBe("~");
    expect(weatherMark({ month: "2027-01", inWindow: true, firstBreak: null })).toBe("☀");
    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    const resumed = {
      ...facts,
      probes: 32,
      probeSplit: { sweepAndPinning: 20, timeGate: 12, interrupted: 2 },
      days: { ...facts.days, decided: 375, total: 375, kept: 343, runTonight: 32, falseAlarm: 2 },
    };
    expect(numbersRows(resumed).slice(0, 3)).toEqual([
      [
        "Days checked",
        "375 of 375 (343 of them answered by a test run already on record, for example from pinning down a bug or checking a fix)",
      ],
      ["Test runs", "32 (12 to check fixes)"],
      ["Stopped half-way and run again", "2"],
    ]);
  });

  it("words each gate and SonarQube condition from one place, an unknown key as it is", () => {
    expect(GATE_WORDS).toEqual({
      G1: "the whole suite passes today",
      G2: "passes one second before and after the break",
      G3: "no new failure on risky days",
      G4: "still passes 100 years ahead",
      G5: "the fix obeys the rules for diffs",
      G6: "a second fixer reviews the fix",
      G7: "SonarQube's quality gate",
    });
    expect(gateName("G9")).toBe("G9");
    expect(gateName("toString")).toBe("toString");
    expect(CONDITION_WORDS.new_coverage).toBe("test coverage of the new code");
    expect(withConditionWords("condition new_reliability_rating failed; new_coverage too; new_duplicated_lines")).toBe(
      "condition reliability of the new code failed; test coverage of the new code too; new_duplicated_lines",
    );
    expect(withConditionWords("constructor_name")).toBe("constructor_name");
    const g7 = (detail: string) => [{ check_id: "G7", detail }];
    expect(
      turnedDownText(
        "project-room",
        "2027-01-01T00:00:00Z",
        1,
        g7("G7: quality gate condition new_reliability_rating failed: 4 (GT 1)\nG7: new issue x:y at a.js:10: bomb."),
      ),
    ).toBe(
      "project-room, breaks on 1 January 2027: SonarQube turned down the first fix (reliability of the new code, and 1 more reason).",
    );
    // An unknown condition key is shown as it is.
    expect(
      turnedDownText("p", "2027-01-01T00:00:00Z", 2, g7("quality gate condition sqale_rating failed: 2 (GT 1)")),
    ).toBe("p, breaks on 1 January 2027: SonarQube turned down the second fix (sqale_rating).");
    expect(turnedDownText("p", "2027-01-01T00:00:00Z", 3, g7("G7: new issue x:y at src/a.js:10: bomb."))).toBe(
      "p, breaks on 1 January 2027: SonarQube turned down the third fix (a new issue in src/a.js).",
    );
    expect(
      turnedDownText("gym-pass (planted sample)", "2027-03-01T00:00:00Z", 1, [
        { check_id: "G3", detail: "G3: still fails at 2028-02-29T12:00:00Z: renew: expected 1." },
      ]),
    ).toBe(
      "gym-pass (planted sample), breaks on 1 March 2027: our time check turned down the first fix. 1 test still failed on 29 February 2028.",
    );
    const g4 = [1, 2, 3, 4, 5]
      .map((i) => `G4: fails again 100 years ahead, at 2127-01-01T00:00:00Z: t${i}: no`)
      .join("\n");
    expect(turnedDownText("p", "2027-01-01T00:00:00Z", 1, [{ check_id: "G4", detail: g4 }])).toBe(
      "p, breaks on 1 January 2027: our time check turned down the first fix. 5 tests still failed 100 years ahead.",
    );
    expect(
      turnedDownText("p", "2027-01-01T00:00:00Z", 1, [
        { check_id: "G1", detail: "G1: fails today at 2026-12-21T11:41:05Z: a: no" },
        { check_id: "G2", detail: "G2: fails at 2027-01-01T00:00:01Z: t: no" },
        { check_id: "G3", detail: "G3: fails at 2027-11-07T12:00:00Z (passed there before the fix): u: no" },
        { check_id: "G5", detail: "G5: skip added in test/a.js" },
        { check_id: "G6", detail: null },
      ]),
    ).toBe(
      "p, breaks on 1 January 2027: our time check, our rules for diffs and the check that a second fixer reviews the fix turned down the first fix (skip added in test/a.js). 1 test failed today. 1 test still failed at 00:00:01 UTC on 1 January 2027. 1 test that passed before the fix failed on 7 November 2027.",
    );
    expect(turnedDownText("p", "2027-01-01T00:00:00Z", 1, [])).toBe(
      "p, breaks on 1 January 2027: a check turned down the first fix.",
    );
    expect([1, 2, 3, 10, 11].map(ordinal)).toEqual(["first", "second", "third", "tenth", "11th"]);
    const stamps = gateStamps([
      { attempt_id: "a", check_id: "G7", result: "fail", detail: "new_coverage is 40", finished_at: "t" },
    ] as never);
    expect(stamps[6]).toEqual({
      id: "G7",
      name: "SonarQube's quality gate",
      result: "FAILED",
      detail: "test coverage of the new code is 40",
    });
    expect(stamps[0]).toEqual({
      id: "G1",
      name: "the whole suite passes today",
      result: "NOT RUN",
      detail: "not reached",
    });
  });

  it("says when the words were written before the shift ended, with the real time", async () => {
    const utc = (iso: string) => `${iso.slice(11, 16)} UTC`;
    expect(lateNote("2026-12-28T20:52:00.000Z", "2026-12-28T22:00:00.000Z", utc)).toBe(
      "The words were written at 20:52 UTC, before the shift ended. The numbers are the final ones.",
    );
    expect(lateNote("2026-12-28T23:00:00.000Z", "2026-12-28T22:00:00.000Z", utc)).toBeUndefined();
    expect(lateNote("2026-12-28T20:52:00.000Z", null, utc)).toBeUndefined();
    expect(lateNote("t", "2026-12-28T22:00:00.000Z", utc)).toBeUndefined();
    const f = fixture();
    // The fixture's shift ended at 09:00 UTC.
    const early = buildReport(
      reportFacts(f.ledger, SHIFT, MODEL),
      { kind: "skipped", reason: "x" },
      "2026-12-28T07:00:00.000Z",
    );
    expect(reportMarkdown(early)).toContain(
      "_\n\nThe words were written at 07:00 UTC, before the shift ended. The numbers are the final ones.\n",
    );
    const web = await import(new URL("../web/app.js", import.meta.url).href);
    expect(web.lateNote("2026-12-28T20:52:00.000Z", "2026-12-28T22:00:00.000Z", utc)).toBe(
      lateNote("2026-12-28T20:52:00.000Z", "2026-12-28T22:00:00.000Z", utc),
    );
    expect(web.lateNote("2026-12-28T20:52:00.000Z", "2026-12-28T22:00:00.000Z")).toContain(
      `written at ${web.clock("2026-12-28T20:52:00.000Z")},`,
    );
  });

  it("writes break instants, causes and counts the same way on the page and in report.md", async () => {
    const web = await import(new URL("../web/app.js", import.meta.url).href);
    for (const iso of ["2027-03-01T00:00:00Z", "2027-03-14T09:30:15Z"])
      expect(web.breakLabel(iso)).toBe(breakText(iso));
    expect(breakText("2027-03-01T00:00:00Z")).toBe("1 March 2027, 00:00 UTC");
    expect(breakText("2027-03-14T09:30:15Z")).toBe("14 March 2027, 09:30:15 UTC");
    for (const text of ["One. Two. Three.", "One only.", "One. Two."]) {
      expect(web.twoSentences(text)).toBe(twoSentences(text));
    }
    expect(twoSentences("One. Two. Three.")).toBe("One. Two.");
    expect(web.falseAlarmCount(1)).toBe(falseAlarmCount(1));
    expect(web.falseAlarmCount(2)).toBe("2 false alarms were dismissed.");
    expect(web.WEATHER_INTRO).toBe(WEATHER_INTRO);
    expect(nextAction({ id: "b1", status: "fixing", dismiss_reason: null }, null, MODEL)).toMatchObject({
      title: "Finish the fix the crew started",
      why: "the shift ended before the crew finished it.",
      command: "postdated ship --bomb b1",
    });
    expect(nextAction({ id: "b1", status: "fixing", dismiss_reason: null }, null, MODEL, "2 times (x)").why).toBe(
      "the shift ended before the crew finished it, because our time check could not run, 2 times (x).",
    );
    expect(nextAction({ id: "b1", status: "parked", dismiss_reason: "no fix after 3 tries." }, null, MODEL).why).toBe(
      "the crew stopped: no fix after 3 tries.",
    );
    expect(nextAction({ id: "b1", status: "parked", dismiss_reason: null }, null, MODEL).why).toBe("the crew stopped.");
    expect(nextAction({ id: "b1", status: "parked", dismiss_reason: BUDGET_USED_UP }, null, MODEL).why).toContain(
      "limits.modelBudgetUsd",
    );
    expect(nextAction({ id: "b1", status: "parked", dismiss_reason: BUDGET_USED_UP }, null, MODEL).title).toBe(
      "Raise the model budget and run the fix again",
    );
    expect(nextAction({ id: "b1", status: "parked", dismiss_reason: "x" }, null, MODEL).title).toBe("Fix it by hand");
    expect(
      nextAction({ id: "b1", status: "needs_human", dismiss_reason: null }, "https://github.com/o/r/pull/2", MODEL)
        .title,
    ).toBe("Review pull request #2");
    expect(
      nextAction({ id: "b1", status: "needs_human", dismiss_reason: null }, "https://github.com/o/r/pull/2", MODEL).why,
    ).toBe("the fix changes product code, and the crew never merges that on its own.");
    expect(
      nextAction({ id: "b1", status: "needs_human", dismiss_reason: null, in_test: 0 }, "u", MODEL, undefined, {
        touches_product: 0,
      }).title,
    ).toBe("Fix it by hand");
  });

  it("words a false alarm and kept days so they are always true, and says how far the crew got", async () => {
    expect(alarmWords("instant moves with the start time: 2027-01-20T18:51:48Z, then 2027-01-20T19:02:13Z")).toEqual({
      why: "the failing moment moved each time we searched for it, so the date was not the cause",
      moments: ["18:51:48 UTC on 20 January 2027", "19:02:13 UTC on 20 January 2027"],
    });
    expect(alarmWords("no longer fails at 2027-01-01T00:00:00Z, the instant moved").why).toContain("moved each time");
    expect(alarmWords("looked wrong.")).toEqual({ why: "looked wrong", moments: [] });
    expect(alarmWords(null).why).toBe("no reason recorded");
    expect(keptText(0)).toBe("");
    expect(keptText(63)).not.toMatch(/earlier night|tonight/);
    const web = await import(new URL("../web/app.js", import.meta.url).href);
    expect(web.keptText(63)).toBe(keptText(63));

    const f = fixture();
    const facts = reportFacts(f.ledger, SHIFT, MODEL);
    expect(coverageLine(facts)).toBe(
      "The crew ran the tests of 2 projects on 10 of 750 days up to 6 January 2028 (each project's days counted apart).",
    );
    const all = { ...facts, days: { ...facts.days, decided: 740, void: 10 } };
    expect(coverageLine(all)).toBe("The crew ran the tests of 2 projects on every day up to 6 January 2028.");
    const one = { ...facts, targets: ["gym"], status: "running" };
    expect(coverageLine(one)).toBe(
      "The crew ran the tests of 1 project on 10 of 750 days up to 6 January 2028 so far.",
    );
    expect(coverageLine({ ...facts, targets: [] })).toBeUndefined();
    for (const x of [facts, all, one]) expect(web.coverageLine(x)).toBe(coverageLine(x));
    const md = reportMarkdown(buildReport(facts, { kind: "skipped", reason: "x" }, "t"));
    expect(md).toContain(`${coverageLine(facts)}\n\n**3** date bugs found`);
    expect(md).toContain("  - Moments found: 18:51:48 UTC, then 19:02:13 UTC");
    expect(md).not.toMatch(/earlier night|instant moves|\bG6\b/);
  });

  it("parses HH:MM and finds the next one in host time", () => {
    expect(parseHourMinute("07:00")).toEqual({ hour: 7, minute: 0 });
    expect(parseHourMinute("24:00")).toBeUndefined();
    const at = new Date(2026, 11, 28, 1, 0).getTime();
    expect(nextLocalTime("07:00", at)).toBe(new Date(2026, 11, 28, 7, 0).getTime());
    expect(nextLocalTime("00:30", at)).toBe(new Date(2026, 11, 29, 0, 30).getTime());
    expect(() => nextLocalTime("7", at)).toThrow("Not HH:MM");
  });
});

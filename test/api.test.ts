import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkCommand,
  checkDate,
  checkEventId,
  classifyFailingDay,
  dayEventTarget,
  daysQueryPlan,
  eventsAfter,
  falseMerge,
  forecastOf,
  groupSweepSteps,
  HttpError,
  isPlantedSample,
  needsReader,
  pageEvent,
  plugTest,
  shiftBombNumbers,
  shiftWindow,
  shownBomb,
  worstState,
} from "../src/api.js";
import { type BombRow, FLAKY_REASON } from "../src/ledger.js";
import { reportFacts, reportMarkdown, summaryNumbers } from "../src/report.js";
import { HOST, isPagePath, type LockServer, type ServerApi, startServer, staticFile } from "../src/server.js";
import {
  DIFF,
  type Fixture,
  fixtureConfig,
  fixtureLedger,
  forgeOldMerge,
  type Json,
  PR_URL,
  SHIFT,
} from "./ledger-fixture.js";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((done) => s.listen(0, HOST, done));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((done) => s.close(() => done()));
  return port;
}

const config = fixtureConfig();
const open: { f: Fixture; server: LockServer }[] = [];
afterEach(async () => {
  for (const { f, server } of open.splice(0)) {
    await server.close();
    try {
      f.ledger.close();
    } catch {
      // closed by the test
    }
    rmSync(f.dir, { recursive: true, force: true });
  }
});

async function serve(options: { status?: "running" | "finished"; log?: (line: string) => void } = {}) {
  const f = fixtureLedger(options.status ? { status: options.status } : {});
  const webDir = join(f.dir, "web");
  mkdirSync(join(webDir, "fonts"), { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>POSTDATED</title>");
  writeFileSync(join(webDir, "app.js"), "export {};");
  writeFileSync(join(webDir, "fonts", "x.woff2"), "w");
  writeFileSync(join(webDir, "notes.exe"), "no");
  const api: ServerApi = {
    ledger: f.ledger,
    config,
    dataDir: f.dataDir,
    webDir,
    pollMs: 20,
    ...(options.log ? { log: options.log } : {}),
  };
  const port = await freePort();
  const server = await startServer(
    port,
    () => ({ ok: true, shift: SHIFT, lastHeartbeat: "2026-12-28T05:00:00.000Z" }),
    api,
  );
  open.push({ f, server });
  const base = `http://${HOST}:${port}`;
  const get = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, init);
    const type = res.headers.get("content-type") ?? "";
    const body: Json = type.includes("json") ? await res.json() : await res.text();
    return { status: res.status, type, body };
  };
  return { f, base, get, port };
}

/** Reads server-sent events until `count` events arrived, then hangs up. */
async function readEvents(url: string, count: number, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(url, { headers, signal: abort.signal });
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  const events: { id: number; event: string; data: { message: string; kind: string } }[] = [];
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    let cut = text.indexOf("\n\n");
    while (cut >= 0) {
      const block = text.slice(0, cut);
      text = text.slice(cut + 2);
      const fields: Record<string, string> = Object.fromEntries(
        block.split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]),
      );
      if (fields.id)
        events.push({ id: Number(fields.id), event: fields.event ?? "", data: JSON.parse(fields.data ?? "{}") });
      cut = text.indexOf("\n\n");
    }
  }
  abort.abort();
  return events.slice(0, count);
}

describe("the read-only API", () => {
  it("answers /healthz, /api/shifts and /api/shifts/:id with targets, limits, restarts and the window", async () => {
    const { get } = await serve();
    expect((await get("/healthz")).body).toEqual({ ok: true, shift: SHIFT, lastHeartbeat: "2026-12-28T05:00:00.000Z" });
    const list = await get("/api/shifts");
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ id: SHIFT, status: "finished", restarts: 1, repeated: 0 });
    const detail = (await get(`/api/shifts/${SHIFT}`)).body;
    expect(detail.window).toEqual({
      firstDay: "2026-12-28",
      lastDay: "2028-01-06",
      days: 375,
      targets: ["gym", "beacon"],
      workers: 2,
    });
    expect(detail.targets.map((t: { id: string }) => t.id)).toEqual(["gym", "beacon"]);
    expect(detail.limits).toMatchObject({
      hours: { limit: config.limits.hours, planned: 10, used: 8 },
      workers: { limit: config.limits.workers, used: 2 },
      modelBudgetUsd: { limit: config.limits.modelBudgetUsd, used: 0.004 },
    });
    expect(detail.restartTimes).toEqual(["2026-12-28T03:12:00.000Z"]);
    expect(detail.bombs).toEqual({ merged: 1, needs_human: 1, parked: 1, dismissed: 2 });
    expect(detail.probes).toBe(11);
  });

  it("says the same number of confirmed bombs in the API, the heartbeat, the page and the report", async () => {
    const { get, f } = await serve();
    const detail = (await get(`/api/shifts/${SHIFT}`)).body;
    const bombs = (await get(`/api/shifts/${SHIFT}/bombs`)).body;
    // merged, needs_human and parked were all confirmed first; the two dismissed ones are not.
    expect(detail.bombsConfirmed).toBe(3);
    expect(shiftBombNumbers(f.ledger, SHIFT)).toEqual({ confirmed: 3, dismissed: 2 });
    const web: Json = await import(new URL("../web/app.js", import.meta.url).href);
    expect(web.tonightNumbers(detail, bombs).confirmed).toBe(3);
    expect(summaryNumbers(reportFacts(f.ledger, SHIFT, "model")).found).toBe(3);
    const report = (await get(`/api/shifts/${SHIFT}/report`)).body;
    expect(web.summaryNumbers(report.facts).found).toBe(3);
  });

  it("lists a merge whose fix changed only tests as merged, never as fixed, in the bombs, the bomb and the report", async () => {
    const { get, f } = await serve();
    const id = f.ids.merged;
    expect((await get(`/api/bombs/${id}`)).body.bugStillInProduct).toBe(false);
    f.ledger.updateBomb(id, { in_test: 0, file: "src/pass.js" }, "2026-12-28T07:00:00.000Z");
    const bombs = (await get(`/api/shifts/${SHIFT}/bombs`)).body;
    expect(bombs.find((b: Json) => b.id === id)).toMatchObject({ status: "merged", bugStillInProduct: true });
    const bomb = (await get(`/api/bombs/${id}`)).body;
    expect(bomb).toMatchObject({ status: "merged", bugStillInProduct: true, file: "src/pass.js" });
    const web: Json = await import(new URL("../web/app.js", import.meta.url).href);
    expect(web.statusSentence(bomb)).toBe(
      "Merged, but not fixed: the fix changed only tests, and the bug is still in the product code.",
    );
    const report = (await get(`/api/shifts/${SHIFT}/report`)).body;
    expect(report.facts.merged).toEqual([]);
    expect(report.facts.mergedNotFixed.map((m: Json) => m.bombId)).toEqual([id]);
    expect(reportMarkdown(report)).toContain("## Fixed overnight\n\nNothing was fixed tonight.");
    // A false merge is not a merge at all: the rule leaves it out.
    forgeOldMerge(f);
    expect((await get(`/api/bombs/${id}`)).body.bugStillInProduct).toBe(false);
  });

  it("shows a false merge as left for a person in every answer, and keeps a true merge merged", async () => {
    const { get, f } = await serve();
    const web: Json = await import(new URL("../web/app.js", import.meta.url).href);
    const id = f.ids.merged;
    const before = (await get(`/api/shifts/${SHIFT}/days`)).body;
    expect(before.find((d: Json) => d.date === "2027-03-14").state).toBe("fixed");
    expect(falseMerge(f.ledger, id)).toBeUndefined();
    expect(shownBomb(f.ledger, f.ledger.getBomb(id) as BombRow).status).toBe("merged");

    forgeOldMerge(f);
    expect(falseMerge(f.ledger, id)).toMatchObject({ pullText: "pull request #1", tryNumber: 2 });
    const detail = (await get(`/api/shifts/${SHIFT}`)).body;
    expect(detail.bombs).toEqual({ needs_human: 2, parked: 1, dismissed: 2 });
    expect(detail.bombsConfirmed).toBe(3);
    expect(detail.needsYou).toBe(3);
    const bombs = (await get(`/api/shifts/${SHIFT}/bombs`)).body;
    expect(bombs.find((b: Json) => b.id === id)).toMatchObject({ status: "needs_human", mergedAt: null });
    expect(web.tonightNumbers(detail, bombs)).toMatchObject({ fixed: 0, needsYou: 3 });
    const days = (await get(`/api/shifts/${SHIFT}/days`)).body;
    expect(days.find((d: Json) => d.date === "2027-03-14").state).toBe("failed");
    expect(days.some((d: Json) => d.state === "fixed")).toBe(false);
    const page = (await get(`/api/bombs/${id}`)).body;
    expect(page.status).toBe("needs_human");
    expect(page.dismissReason).toContain("merged before this try started");
    expect(f.ledger.getBomb(id)?.status).toBe("merged");
  });

  it("counts Needs you by one rule: an unfinished bomb is the reader's only once the shift has ended", async () => {
    for (const status of ["confirmed", "diagnosed", "fixing", "gated"] as const) {
      expect(needsReader(status, false)).toBe(true);
      expect(needsReader(status, true)).toBe(false);
    }
    for (const status of ["needs_human", "parked"] as const) expect(needsReader(status, true)).toBe(true);
    for (const status of ["merged", "dismissed", "suspected"] as const) expect(needsReader(status, false)).toBe(false);

    const { get, f } = await serve();
    f.ledger.updateBomb(f.ids.parked, { status: "fixing" }, "2026-12-28T06:00:00.000Z");
    const web: Json = await import(new URL("../web/app.js", import.meta.url).href);
    for (const [status, n] of [
      ["finished", 2],
      ["running", 1],
    ] as const) {
      f.ledger.updateShift(SHIFT, { status });
      const detail = (await get(`/api/shifts/${SHIFT}`)).body;
      expect(web.tonightNumbers(detail, []).needsYou).toBe(n);
      expect(reportFacts(f.ledger, SHIFT, "model").needsYou).toHaveLength(n);
    }
  });

  it("gives one day per day of the window, per target or the worst across targets", async () => {
    const { get } = await serve();
    const gym = (await get(`/api/shifts/${SHIFT}/days?target=gym`)).body as { date: string; state: string }[];
    expect(gym).toHaveLength(375);
    const by = (rows: typeof gym, d: string) => rows.find((r) => r.date === d);
    expect(by(gym, "2026-12-28")).toEqual({
      date: "2026-12-28",
      state: "passed",
      probes: 1,
      failedTests: 0,
      bombIds: [],
    });
    expect(by(gym, "2027-03-14")).toMatchObject({ state: "fixed", probes: 3, failedTests: 1 });
    expect(by(gym, "2027-03-01")).toMatchObject({ state: "failed", failedTests: 1 });
    expect(by(gym, "2027-02-10")).toMatchObject({ state: "void", flaky: true });
    expect(by(gym, "2027-05-05")).toMatchObject({ state: "void" });
    expect(by(gym, "2027-01-02")?.state).toBe("not_tested");
    const all = (await get(`/api/shifts/${SHIFT}/days`)).body as typeof gym;
    // gym passed, beacon passed; then gym not tested and beacon "running" in a finished shift: not tested.
    expect(by(all, "2027-01-01")?.state).toBe("passed");
    expect(by(all, "2027-01-02")?.state).toBe("not_tested");
    expect(by(all, "2027-04-01")?.state).toBe("not_tested");
    const range = (await get(`/api/shifts/${SHIFT}/days?target=gym&from=2027-03-01&to=2027-03-02`)).body;
    expect(range.map((r: { date: string }) => r.date)).toEqual(["2027-03-01", "2027-03-02"]);
  });

  it("shows a day being probed as running while the shift runs", async () => {
    const { get } = await serve({ status: "running" });
    const beacon = (await get(`/api/shifts/${SHIFT}/days?target=beacon`)).body as { date: string; state: string }[];
    expect(beacon.find((r) => r.date === "2027-01-02")?.state).toBe("running");
  });

  it("lists the bombs and shows one with bisects, tests, tries, gates, diff and links", async () => {
    const { get, f } = await serve();
    const bombs = (await get(`/api/shifts/${SHIFT}/bombs`)).body;
    expect(bombs).toHaveLength(5);
    const bomb = (await get(`/api/bombs/${f.ids.merged}`)).body;
    expect(bomb).toMatchObject({
      id: f.ids.merged,
      target: "gym",
      status: "merged",
      cause: "The test pass ends at a fixed instant.",
      pullRequest: PR_URL,
      sonarIssue: "https://sonarcloud.io/project/issues?id=o_pd-gym&open=AaKW8q9",
      before: { atUtc: "2027-03-14T09:29:59Z", state: "passed" },
      after: { atUtc: "2027-03-14T09:30:00Z", state: "failed", failedTests: 1 },
      bisects: [
        { number: 1, breakUtc: "2027-03-14T09:30:00Z" },
        { number: 2, breakUtc: "2027-03-14T09:30:00Z" },
      ],
      diff: DIFF,
    });
    expect(bomb.failingTests).toEqual([
      { id: "a current pass is valid", message: "a current pass is valid failed: false !== true" },
    ]);
    expect(bomb.tries).toHaveLength(2);
    expect(bomb.tries[0].gates.find((g: { id: string }) => g.id === "G3")).toEqual({
      id: "G3",
      name: "no new failure on risky days",
      result: "FAILED",
      detail: "still fails at 2027-03-14T12:00:00Z",
    });
    expect(bomb.tries[0].gates.find((g: { id: string }) => g.id === "G4")).toEqual({
      id: "G4",
      name: "still passes 100 years ahead",
      result: "NOT RUN",
      detail: "not reached",
    });
    expect(bomb.gates.try).toBe(2);
    expect(bomb.gates.stamps.map((g: { result: string }) => g.result)).toEqual([
      "PASSED",
      "PASSED",
      "PASSED",
      "PASSED",
      "PASSED",
      "NOT RUN",
      "PASSED",
    ]);
    expect(JSON.stringify(bomb)).not.toContain("sess_");
    const renew = (await get(`/api/bombs/${f.ids.renew}`)).body;
    expect(renew).toMatchObject({ diff: null, gates: { try: null } });
  });

  it("serves the report as JSON and as Markdown, and the trace", async () => {
    const { get } = await serve();
    const json = await get(`/api/shifts/${SHIFT}/report`);
    expect(json.status).toBe(200);
    expect(json.body).toMatchObject({ masthead: "Friday 1 January 2027", shiftId: SHIFT, writer: "template" });
    const md = await get(`/api/shifts/${SHIFT}/report?format=md`);
    expect(md.type).toContain("text/markdown");
    expect(md.body).toContain("## What went wrong");
    expect((await get(`/api/shifts/${SHIFT}/report?format=pdf`)).body.error.message).toContain(
      "format must be json or md",
    );
    expect((await get("/api/shifts/nope/report")).status).toBe(404);
    expect((await get(`/api/shifts/${SHIFT}/trace`)).body).toEqual({ shift: SHIFT, steps: [], futureAgi: null });
  });

  it("keeps the backtest route not run, and forecasts no planted sample", async () => {
    const { get, f } = await serve();
    expect((await get("/api/backtest")).body).toEqual({ status: "not_run", items: [] });
    const forecast = (await get("/api/forecast")).body;
    expect(forecast).toMatchObject({ status: "empty", items: [] });
    expect(forecast.planted.map((p: { bomb: string }) => p.bomb).sort()).toEqual(
      [f.ids.merged, f.ids.renew, f.ids.parked].sort(),
    );
  });

  it("puts the plug test in the shift detail", async () => {
    const { get } = await serve();
    const detail = (await get(`/api/shifts/${SHIFT}`)).body;
    expect(detail.plug).toEqual({
      restarts: 1,
      afterStop: 0,
      interrupted: 1,
      repeated: 0,
      kept: 9,
      quiet: null,
      heartbeatGaps: 0,
    });
  });

  it("shows a day that fails only on a dismissed false alarm as its own state, in the API and the report", async () => {
    const { get, f } = await serve();
    f.ledger.addEvent({
      shiftId: SHIFT,
      level: "info",
      kind: "day",
      targetId: "gym",
      message: "gym fail on 2027-01-25",
      data: {
        targetId: "gym",
        day: "2027-01-25",
        state: "fail",
        kept: false,
        failing: ["a file written just now is fresh"],
      },
    });
    const gym = (await get(`/api/shifts/${SHIFT}/days?target=gym`)).body as { date: string; state: string }[];
    expect(gym.find((d) => d.date === "2027-01-25")).toMatchObject({
      state: "false_alarm",
      failedTests: 1,
      bombIds: [f.ids.falseAlarm],
    });
    const all = (await get(`/api/shifts/${SHIFT}/days`)).body as typeof gym;
    expect(all.find((d) => d.date === "2027-01-25")?.state).toBe("false_alarm");
    const report = (await get(`/api/shifts/${SHIFT}/report`)).body;
    expect(report.facts.days).toMatchObject({ failing: 4, falseAlarm: 1 });
    expect(report.facts.weather.months[0]).toMatchObject({ month: "2027-01", firstBreak: null, falseAlarm: true });
  });

  it("answers 400 naming the parameter, 404 for unknown ids and routes, 405 for any writing method", async () => {
    const { get, base } = await serve();
    expect(await get("/api/shifts/Bad_Id")).toMatchObject({ status: 400, body: { error: { code: "bad_parameter" } } });
    expect((await get("/api/shifts/Bad_Id")).body.error.message).toContain("shift id");
    expect((await get(`/api/shifts/${SHIFT}/days?target=NO!`)).body.error.message).toContain("target");
    expect((await get(`/api/shifts/${SHIFT}/days?from=2027-02-30`)).body.error).toEqual({
      code: "bad_parameter",
      message: 'from must be a real calendar date YYYY-MM-DD, got "2027-02-30"',
    });
    expect((await get(`/api/shifts/${SHIFT}/days?to=tomorrow`)).body.error.message).toContain("to must be");
    expect((await get(`/api/bombs/${"x".repeat(41)}`)).status).toBe(400);
    expect((await get("/api/shifts/%E0%A4%A")).status).toBe(400);
    expect(await get("/api/shifts/nope")).toMatchObject({
      status: 404,
      body: { error: { code: "not_found", message: "No shift nope" } },
    });
    expect((await get("/api/bombs/b000000")).status).toBe(404);
    expect((await get(`/api/shifts/${SHIFT}/days?target=other`)).status).toBe(404);
    expect((await get("/api/nothing")).status).toBe(404);
    expect((await get(`/api/shifts/${SHIFT}/bombs/extra/more`)).status).toBe(404);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await get(`/api/shifts/${SHIFT}`, { method });
      expect(res.status).toBe(405);
      expect(res.body.error.code).toBe("method_not_allowed");
    }
    expect((await get("/healthz", { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/api/shifts`, { method: "HEAD" })).status).toBe(200);
  });

  it("answers 500 with an error id and logs the id with the details, never the internals", async () => {
    const lines: string[] = [];
    const { get, f } = await serve({ log: (l) => lines.push(l) });
    f.ledger.close();
    const res = await get("/api/shifts");
    expect(res.status).toBe(500);
    const id = /error ([0-9a-f]{8})/.exec(res.body.error.message)?.[1];
    expect(res.body.error.code).toBe("internal");
    expect(id).toBeDefined();
    expect(lines[0]).toContain(`server error ${id} on /api/shifts`);
    expect(res.body.error.message).not.toContain("database");
  });

  it("streams events and resumes after Last-Event-ID without missing one", async () => {
    const { base, f } = await serve({ status: "running" });
    const url = `${base}/api/shifts/${SHIFT}/events`;
    const first = await readEvents(url, 3, { "last-event-id": "0" });
    expect(first.map((e) => e.data.kind)).toEqual(["shift.start", "day", "day"]);
    expect(first[1]?.event).toBe("state");
    expect(first[0]?.event).toBe("log");
    const lastId = first[2]?.id as number;
    const all = eventsAfter(f.ledger, SHIFT, 0);
    const resumed = await readEvents(url, all.length - 3, { "last-event-id": String(lastId) });
    expect(resumed.map((e) => e.id)).toEqual(all.slice(3).map((e) => e.id));
    // A new line written while connected arrives too.
    const pending = readEvents(url, 1, { "last-event-id": String(all.at(-1)?.id) });
    f.ledger.addEvent({
      shiftId: SHIFT,
      level: "info",
      kind: "heartbeat",
      message: "heartbeat: 10 of 750 days decided",
    });
    expect((await pending)[0]?.data.message).toBe("heartbeat: 10 of 750 days decided");
    // No Last-Event-ID: the newest 20 only; the query form works too.
    expect((await readEvents(url, 1))[0]?.id).toBe(all[0]?.id);
    expect((await readEvents(`${url}?lastEventId=${lastId}`, 1))[0]?.id).toBe(all[3]?.id);
  });

  it("refuses a bad Last-Event-ID and an unknown shift's stream", async () => {
    const { get } = await serve();
    expect(
      (await get(`/api/shifts/${SHIFT}/events`, { headers: { "last-event-id": "x1" } })).body.error.message,
    ).toContain("Last-Event-ID");
    expect((await get("/api/shifts/nope/events")).status).toBe(404);
    expect((await get("/api/shifts/NOPE/events")).status).toBe(400);
  });

  it("serves the page for /, /report, /proof and /bombs/<id>, and files from web/ only", async () => {
    const { get } = await serve();
    for (const path of ["/", "/report", "/report/", "/proof", "/bombs/b123abc"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(res.type).toContain("text/html");
      expect(res.body).toContain("POSTDATED");
    }
    expect((await get("/app.js")).type).toContain("text/javascript");
    expect((await get("/fonts/x.woff2")).type).toBe("font/woff2");
    expect((await get("/notes.exe")).status).toBe(404);
    expect((await get("/missing.css")).status).toBe(404);
    expect((await get("/bombs/BAD")).status).toBe(404);
    expect((await get("/%2e%2e/secret.txt")).status).toBe(404);
  });

  it("answers only /healthz without an API (the lock alone)", async () => {
    const port = await freePort();
    const server = await startServer(port, () => ({ ok: true, shift: null, lastHeartbeat: null }));
    try {
      expect((await fetch(`http://${HOST}:${port}/api/shifts`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});

describe("api helpers", () => {
  it("uses an index for the days queries", () => {
    const f = fixtureLedger();
    try {
      const plan = daysQueryPlan(f.ledger);
      expect(plan.some((d) => d.includes("USING INDEX events_shift_id"))).toBe(true);
      expect(plan.some((d) => d.includes("USING INDEX probes_shift_status"))).toBe(true);
      expect(plan.some((d) => /^SCAN (events|probes)$/.test(d))).toBe(false);
    } finally {
      f.ledger.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("checks dates and event ids", () => {
    expect(checkDate("2028-02-29", "from")).toBe("2028-02-29");
    expect(() => checkDate("2027-02-29", "from")).toThrow(HttpError);
    expect(checkEventId("42", "Last-Event-ID")).toBe(42);
    expect(() => checkEventId("-1", "Last-Event-ID")).toThrow("Last-Event-ID must be a whole number");
  });

  it("ranks the worst state and classifies failing days", () => {
    expect(worstState(["passed", "not_tested"])).toBe("not_tested");
    expect(worstState(["passed", "fixed", "void"])).toBe("fixed");
    expect(worstState(["running", "failed"])).toBe("failed");
    expect(worstState([])).toBe("not_tested");
    const bomb = (status: string, tests: string[], extra: Record<string, unknown> = {}) =>
      ({
        id: `b-${status}`,
        shift_id: "s",
        status,
        tests: new Set(tests),
        break_utc: "2027-01-01T00:00:00Z",
        end_utc: null,
        dismiss_reason: null,
        ...extra,
      }) as never;
    expect(classifyFailingDay("2027-01-02", ["a"], [bomb("merged", ["a"])], "s")).toEqual({
      state: "fixed",
      bombIds: ["b-merged"],
      flaky: false,
    });
    expect(classifyFailingDay("2027-01-02", ["a", "b"], [bomb("merged", ["a"])], "s")).toEqual({
      state: "failed",
      bombIds: ["b-merged"],
      flaky: false,
      fixedTests: 1,
    });
    expect(
      classifyFailingDay("2027-01-02", ["a"], [bomb("merged", ["a"], { end_utc: "2027-01-02T00:00:00Z" })], "s").state,
    ).toBe("failed");
    expect(classifyFailingDay("2026-12-31", ["a"], [bomb("merged", ["a"])], "s").bombIds).toEqual([]);
    const flaky = bomb("dismissed", ["f"], { dismiss_reason: FLAKY_REASON });
    expect(classifyFailingDay("2027-01-02", ["f"], [flaky], "s")).toEqual({ state: "void", bombIds: [], flaky: true });
    expect(classifyFailingDay("2027-01-02", ["f"], [flaky], "other").state).toBe("failed");
    expect(worstState(["passed", "false_alarm", "void"])).toBe("false_alarm");
    expect(worstState(["fixed", "false_alarm"])).toBe("fixed");
    const alarm = bomb("dismissed", ["x"], { id: "b-alarm", dismiss_reason: "the instant moved" });
    expect(classifyFailingDay("2027-02-02", ["x"], [alarm], "s")).toEqual({
      state: "false_alarm",
      bombIds: ["b-alarm"],
      flaky: false,
    });
    // A false alarm and a flaky test: still a false alarm; with a live failure too: failed.
    expect(classifyFailingDay("2027-02-02", ["x", "f"], [alarm, flaky], "s").state).toBe("false_alarm");
    expect(classifyFailingDay("2027-02-02", ["x", "z"], [alarm], "s").state).toBe("failed");
    // A live bomb holding the test wins over the dismissed one.
    expect(classifyFailingDay("2027-02-02", ["x"], [alarm, bomb("merged", ["x"])], "s")).toEqual({
      state: "fixed",
      bombIds: ["b-merged"],
      flaky: false,
    });
  });

  it("counts the plug test from the events: restarts after a stop or a crash, gaps, kept days", () => {
    const f = fixtureLedger();
    try {
      const ev = (kind: string, at: string, data?: unknown) =>
        f.ledger.addEvent({ shiftId: SHIFT, at, level: "info", kind, message: kind, ...(data ? { data } : {}) });
      ev("heartbeat", "2026-12-28T04:00:00.000Z");
      ev("heartbeat", "2026-12-28T04:05:00.000Z");
      ev("heartbeat", "2026-12-28T04:30:00.000Z");
      ev("shift.stop", "2026-12-28T04:31:00.000Z");
      ev("shift.resume", "2026-12-28T05:00:00.000Z", { restarts: 2 });
      ev("shift.back", "2026-12-28T05:00:01.000Z", { kept: 12 });
      f.ledger.addEvent({ shiftId: SHIFT, level: "info", kind: "shift.back", message: "x", data: "broken" });
      ev("heartbeat", "2026-12-28T06:00:00.000Z");
      const p = plugTest(f.ledger, SHIFT);
      expect(p).toMatchObject({ restarts: 2, afterStop: 1, kept: 12, heartbeatGaps: 1, repeated: 0 });
      expect(p.quiet).toEqual({ hours: 0.08, startAt: "2026-12-28T04:00:00.000Z", endAt: "2026-12-28T04:05:00.000Z" });
    } finally {
      f.ledger.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("forecasts confirmed bombs of real projects with a command to check them", () => {
    expect(isPlantedSample("local:samples/gym-pass")).toBe(true);
    expect(isPlantedSample("local:sample")).toBe(true);
    expect(isPlantedSample("https://github.com/a/b.git")).toBe(false);
    expect(isPlantedSample(null)).toBe(false);
    expect(checkCommand(["src/a.test.ts"], [])).toBe("npx vitest run src/a.test.ts");
    expect(checkCommand([], ["src/a.test.ts > suite > t"])).toBe("npx vitest run");
    expect(checkCommand(["test/a.test.js"], ["t"])).toBe("node --test test/a.test.js");
    expect(checkCommand([], ["t"])).toBe("npm test");
    expect(checkCommand(["src/[id]/a.test.ts"], [])).toBe("npx vitest run 'src/[id]/a.test.ts'");
    const f = fixtureLedger();
    try {
      f.ledger.upsertTarget({
        id: "room",
        origin: "https://github.com/u/room.git",
        commit_sha: "1b0fd5551a00",
        licence: "MIT",
        image_id: null,
        suite_ms: 1,
        time_zone: "UTC",
        runner: "docker",
        mirror_repo: null,
        sonar_key: null,
        excluded_tests_json: "[]",
      });
      f.ledger.recordProbe(
        {
          id: "room-p",
          probe_key: "room|tree|2027-05-01T00:00:00Z|UTC||0",
          shift_id: SHIFT,
          target_id: "room",
          tree_sha: "tree",
          at_utc: "2027-05-01T00:00:00Z",
          purpose: "sweep",
          scope: "",
          repetition: 0,
          status: "fail",
          tests: 1,
          failed: 1,
          duration_ms: 10,
          clock_seen: null,
          container_id: null,
          started_at: "x",
          finished_at: "x",
        },
        [{ testId: "src/due.test.ts > due > is late", message: "m", file: "src/due.test.ts" }],
      );
      const save = (breakUtc: string, status: "confirmed" | "suspected") =>
        f.ledger.saveBomb({
          shiftId: SHIFT,
          targetId: "room",
          breakUtc,
          status,
          tests: ["src/due.test.ts > due > is late"],
          at: "x",
        }).bomb.id;
      const real = save("2027-05-01T00:00:00Z", "confirmed");
      save("2027-06-01T00:00:00Z", "suspected");
      const out = forecastOf(f.ledger);
      expect(out.status).toBe("ready");
      expect(out.items).toEqual([
        {
          bomb: real,
          target: "room",
          commit: "1b0fd5551a00",
          breakUtc: "2027-05-01T00:00:00Z",
          failingTests: 1,
          command: "git checkout 1b0fd5551a00 && npx vitest run src/due.test.ts",
        },
      ]);
      expect(out.planted.every((p) => p.target === "gym")).toBe(true);
    } finally {
      f.ledger.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("folds sweep probes into one row per target with their real time", () => {
    const f = fixtureLedger();
    try {
      const step = (agent: string, subject: string, durationMs: number | null) => ({
        at: "2026-12-28T01:00:00.000Z",
        agent,
        subject,
        outcome: "done",
        durationMs,
        tokens: null,
        costUsd: null,
      });
      // The fixture's gym days were decided by probes of 1000 ms each.
      const steps = [
        step("crew job: sweep probe", "gym 2026-12-28", 0),
        step("crew job: sweep probe", "gym 2027-01-01", 0),
        step("crew job: sweep probe", "beacon 2030-01-01", 7),
        step("Detective", "gym b1", 900),
      ];
      const out = groupSweepSteps(f.ledger, SHIFT, steps);
      expect(out.map((s) => [s.agent, s.subject, s.outcome, s.durationMs])).toEqual([
        ["crew job: sweep probes", "gym", "2 probes", 2000],
        ["crew job: sweep probes", "beacon", "1 probe", 7],
        ["Detective", "gym b1", "done", 900],
      ]);
    } finally {
      f.ledger.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("finds the target of old day events from the probe key or the line", () => {
    expect(dayEventTarget({ targetId: "gym" })).toBe("gym");
    expect(dayEventTarget({ targetId: null, dataTarget: "beacon" })).toBe("beacon");
    expect(dayEventTarget({ targetId: null, probeKey: "gym-pass|tree|x" })).toBe("gym-pass");
    expect(dayEventTarget({ targetId: null, probeKey: null, message: "gym-pass stays void on 2027-01-01" })).toBe(
      "gym-pass",
    );
    expect(dayEventTarget({ targetId: null, message: "" })).toBeUndefined();
    const e = pageEvent({
      id: 1,
      at: "t",
      kind: "day",
      level: "info",
      target_id: null,
      bomb_id: null,
      message: "gym fails",
      data_json: JSON.stringify({ day: "2027-01-01", state: "fail", failing: ["a", "b"], probeKey: "gym|t" }),
    });
    expect(e).toMatchObject({ target: "gym", data: { day: "2027-01-01", state: "fail", failedTests: 2 } });
    expect(pageEvent({ ...e, target_id: null, bomb_id: null, data_json: "{broken" }).data).toBeUndefined();
  });

  it("reads a window from a shift and survives a broken config", () => {
    const row = {
      id: "s",
      started_at: "2026-12-21T00:00:00.000Z",
      ended_at: null,
      planned_hours: 1,
      status: "running" as const,
      restarts: 0,
    };
    expect(shiftWindow({ ...row, config_json: "{" })).toEqual({
      firstDay: "2026-12-21",
      lastDay: "2026-12-21",
      days: 0,
      targets: [],
      workers: null,
    });
  });

  it("tells page paths and safe files apart", () => {
    expect(isPagePath("/bombs/b1/")).toBe(true);
    expect(isPagePath("/bombs/../x")).toBe(false);
    expect(staticFile("/nowhere", "/%E0")).toBeUndefined();
    expect(staticFile("/nowhere", "/.env")).toBeUndefined();
    expect(staticFile("/nowhere", "/")).toContain("index.html");
  });
});

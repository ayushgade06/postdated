import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config.js";
import { FLAKY_REASON, type Ledger, openLedger, type ProbeRow } from "../src/ledger.js";

/** A config with the fixture's two targets. */
export function fixtureConfig(extra: Record<string, unknown> = {}) {
  const target = (id: string) => ({
    id,
    origin: "local:sample",
    licence: "Apache-2.0",
    baseImage: "node:22-bookworm",
    install: "true",
    test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
  });
  return parseConfig({ targets: [target("gym"), target("beacon")], ...extra });
}

// biome-ignore lint/suspicious/noExplicitAny: JSON answers in tests are checked by their expectations.
export type Json = any;

export const SHIFT = "s-20261228-010000";
export const MERGED = "2027-03-14T09:30:00Z";
export const RENEW = "2027-03-01T00:00:00Z";
export const PARKED = "2027-06-01T00:00:00Z";
export const FLAKY = "2027-02-10T12:00:00Z";
export const FALSE_ALARM = "2027-01-20T18:51:48Z";
export const PASS_TEST = "a current pass is valid";
export const PR_URL = "https://github.com/o/pd-gym/pull/1";
export const DIFF =
  "--- a/test/pass.test.js\n+++ b/test/pass.test.js\n@@ -1,2 +1,2 @@\n-const until = '2027-03-14';\n+const until = later();\n";

export interface Fixture {
  dir: string;
  dataDir: string;
  ledger: Ledger;
  ids: { merged: string; renew: string; parked: string; flaky: string; falseAlarm: string };
}

/**
 * Makes the merged bomb a false merge: its pull request merged before its try 2 started (an old pull request
 * reused), and the crew's `pr.merge` line after it, as the night of 21 December logged bdeb118.
 */
export function forgeOldMerge(f: Fixture, logged = true): void {
  f.ledger.db.exec("UPDATE pulls SET merged_at = '2026-12-28T00:30:00.000Z'");
  if (!logged) return;
  f.ledger.addEvent({
    shiftId: SHIFT,
    at: "2026-12-28T06:00:00.000Z",
    level: "info",
    kind: "pr.merge",
    message: `passed ${f.ids.merged}: time gate and SonarQube gate. Merged ${PR_URL}`,
    data: { bombId: f.ids.merged, url: PR_URL },
  });
}

let probeN = 0;
function probe(
  ledger: Ledger,
  target: string,
  at: string,
  status: ProbeRow["status"],
  failing: string[],
  purpose: ProbeRow["purpose"] = "sweep",
  shift = SHIFT,
) {
  probeN++;
  ledger.recordProbe(
    {
      id: `p${probeN}`,
      probe_key: `${target}|tree|${at}|UTC||${probeN}`,
      shift_id: shift,
      target_id: target,
      tree_sha: "tree",
      at_utc: at,
      purpose,
      scope: "",
      repetition: 0,
      status,
      tests: 6,
      failed: failing.length,
      duration_ms: 1000,
      clock_seen: at,
      container_id: null,
      started_at: "2026-12-28T01:00:00.000Z",
      finished_at: "2026-12-28T01:00:01.000Z",
    },
    failing.map((testId) => ({ testId, message: `${testId} failed: false !== true` })),
  );
}

function day(
  ledger: Ledger,
  target: string,
  date: string,
  state: "pass" | "fail" | "void",
  failing: string[] = [],
  at = "2026-12-28T01:10:00.000Z",
) {
  if (state !== "void") probe(ledger, target, `${date}T12:00:00Z`, state, failing);
  ledger.addEvent({
    shiftId: SHIFT,
    at,
    level: "info",
    kind: "day",
    targetId: target,
    message: `${target} ${state} on ${date}`,
    data: { targetId: target, day: date, state, kept: false, failing },
  });
}

/**
 * A finished shift over 375 days from 2026-12-28 for gym and beacon: 9 decided days on gym (one merged bomb
 * with two failing days, a needs-human bomb, a flaky day, a void day), 1 on beacon, one restart.
 */
export function fixtureLedger(options: { status?: "running" | "finished" } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "pd-fixture-"));
  const dataDir = join(dir, "runs");
  mkdirSync(join(dataDir, SHIFT), { recursive: true });
  const ledger = openLedger(join(dataDir, "postdated.db"));
  ledger.insertShift({
    id: SHIFT,
    started_at: "2026-12-28T01:00:00.000Z",
    ended_at: options.status === "running" ? null : "2026-12-28T09:00:00.000Z",
    planned_hours: 10,
    status: options.status ?? "finished",
    restarts: 1,
    config_json: JSON.stringify({ firstDay: "2026-12-28", days: 375, targets: ["gym", "beacon"], workers: 2 }),
  });
  for (const id of ["gym", "beacon"]) {
    ledger.upsertTarget({
      id,
      origin: `local:samples/${id}`,
      commit_sha: null,
      licence: "Apache-2.0",
      image_id: null,
      suite_ms: 1369,
      time_zone: "UTC",
      runner: "docker",
      mirror_repo: `o/pd-${id}`,
      sonar_key: `o_pd-${id}`,
      excluded_tests_json: "[]",
    });
  }
  ledger.addEvent({
    shiftId: SHIFT,
    at: "2026-12-28T01:00:00.000Z",
    level: "info",
    kind: "shift.start",
    message: "shift started",
  });
  day(ledger, "gym", "2026-12-28", "pass");
  day(ledger, "gym", "2027-01-01", "pass");
  day(ledger, "gym", "2027-02-10", "fail", ["flaky t"]);
  day(ledger, "gym", "2027-03-01", "fail", ["renew keeps the day"], "2026-12-28T01:20:00.000Z");
  day(ledger, "gym", "2027-03-14", "fail", [PASS_TEST], "2026-12-28T01:30:00.000Z");
  day(ledger, "gym", "2027-03-15", "fail", [PASS_TEST]);
  day(ledger, "gym", "2027-04-01", "pass");
  day(ledger, "gym", "2027-05-05", "void");
  day(ledger, "gym", "2027-07-01", "pass");
  day(ledger, "beacon", "2027-01-01", "pass");
  ledger.addEvent({
    shiftId: SHIFT,
    at: "2026-12-28T01:40:00.000Z",
    level: "info",
    kind: "probe.start",
    targetId: "beacon",
    message: "beacon at 2027-01-02T12:00:00Z",
    data: { probeKey: "beacon|tree|2027-01-02T12:00:00Z|UTC||0", day: "2027-01-02" },
  });
  ledger.addEvent({
    shiftId: SHIFT,
    at: "2026-12-28T03:12:00.000Z",
    level: "info",
    kind: "shift.resume",
    message: "shift resumed (restart 1)",
    data: { restarts: 1 },
  });
  ledger.addEvent({
    shiftId: SHIFT,
    at: "2026-12-28T03:12:01.000Z",
    level: "info",
    kind: "shift.back",
    message: "back on. 9 days kept, 0 repeated, 1 interrupted days run again",
    data: { kept: 9, repeated: 0, interrupted: 1 },
  });
  // The break and the second before it, as the bisect left them.
  probe(ledger, "gym", "2027-03-14T09:29:59Z", "pass", [], "bisect");
  probe(ledger, "gym", MERGED, "fail", [PASS_TEST], "bisect");

  const at = "2026-12-28T02:00:00.000Z";
  const save = (breakUtc: string, tests: string[], status: "confirmed" | "dismissed", dismissReason?: string) =>
    ledger.saveBomb({
      shiftId: SHIFT,
      targetId: "gym",
      breakUtc,
      status,
      tests,
      at,
      ...(dismissReason ? { dismissReason } : {}),
    }).bomb.id;
  const merged = save(MERGED, [PASS_TEST], "confirmed");
  ledger.updateBomb(
    merged,
    {
      status: "merged",
      bisect_1: MERGED,
      bisect_2: MERGED,
      root_cause: "The test pass ends at a fixed instant.",
      sonar_issue: "AaKW8q9",
    },
    at,
  );
  const renew = save(RENEW, ["renew keeps the day"], "confirmed");
  ledger.updateBomb(renew, { status: "needs_human", root_cause: "Renewal adds a year to 29 February." }, at);
  const parked = save(PARKED, ["card expires"], "confirmed");
  ledger.updateBomb(parked, { status: "parked", dismiss_reason: "no model key" }, at);
  const flaky = save(FLAKY, ["flaky t"], "dismissed", FLAKY_REASON);
  const falseAlarm = save(
    FALSE_ALARM,
    ["a file written just now is fresh"],
    "dismissed",
    "the instant moved: 18:51:48 then 19:02:13",
  );

  const diffPath = join(dataDir, SHIFT, "merged-2.diff");
  writeFileSync(diffPath, DIFF);
  const attempt = (
    bomb: string,
    number: number,
    outcome: "diff" | "failed",
    reason: string | null,
    diff: string | null,
  ) => {
    const id = `${bomb}-${number}`;
    ledger.insertAttempt({
      id,
      bomb_id: bomb,
      number,
      session_id: `sess_${number}`,
      exit_code: 0,
      outcome,
      reason,
      final_text: null,
      diff_path: diff,
      files_changed: 1,
      lines_changed: 6,
      touches_product: 0,
      started_at: `2026-12-28T0${3 + number}:00:00.000Z`,
      finished_at: `2026-12-28T0${3 + number}:01:00.000Z`,
    });
    return id;
  };
  const try1 = attempt(merged, 1, "diff", "G3: still fails at 2027-03-14T12:00:00Z", null);
  ledger.recordGate({
    attempt_id: try1,
    check_id: "G1",
    result: "pass",
    detail: "passes at the break",
    finished_at: at,
  });
  ledger.recordGate({
    attempt_id: try1,
    check_id: "G3",
    result: "fail",
    detail: "still fails at 2027-03-14T12:00:00Z",
    finished_at: at,
  });
  const try2 = attempt(merged, 2, "diff", null, diffPath);
  for (const g of ["G1", "G2", "G3", "G4", "G5", "G7"]) {
    ledger.recordGate({ attempt_id: try2, check_id: g, result: "pass", detail: `${g} ok`, finished_at: at });
  }
  ledger.recordGate({ attempt_id: try2, check_id: "G6", result: "not_run", detail: "not built yet", finished_at: at });
  ledger.savePull({
    attempt_id: try2,
    repo: "o/pd-gym",
    number: 1,
    url: PR_URL,
    state: "MERGED",
    merged_at: "2026-12-28T06:00:00.000Z",
  });
  attempt(renew, 1, "diff", null, null);
  ledger.recordModelCall({
    id: "m1",
    shift_id: SHIFT,
    bomb_id: merged,
    role: "detective",
    model: "anthropic:claude-sonnet-5-5",
    input_tokens: 1000,
    output_tokens: 200,
    cost_usd: 0.004,
    outcome: "ok",
    at,
  });
  return { dir, dataDir, ledger, ids: { merged, renew, parked, flaky, falseAlarm } };
}

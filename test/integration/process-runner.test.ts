import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig, type Target } from "../../src/config.js";
import { DEBIAN_FAKETIME_LIB, type ProbeResult, runProbe } from "../../src/probe.js";
import { currentSecond, localPath, treeShaFor } from "../../src/targets.js";

/**
 * Runs the planted bombs of samples/gym-pass under libfaketime through the
 * process runner and proves each break instant to the second.
 */
const lib = process.env.POSTDATED_FAKETIME_LIB || DEBIAN_FAKETIME_LIB;
const skipReason =
  process.platform !== "linux"
    ? `skipped: the process runner needs Linux, this host is ${process.platform}`
    : existsSync(lib)
      ? null
      : `skipped: libfaketime not found at ${lib} (apt-get install faketime)`;

const { config, baseDir } = loadConfig(fileURLToPath(new URL("../../postdated.config.json", import.meta.url)));
const gym = { ...(config.targets.find((t) => t.id === "gym-pass") as Target), runner: "process" as const };
const workdir = localPath(gym, baseDir) as string;

async function probe(file: string | undefined, atUtc: string): Promise<ProbeResult> {
  return runProbe({
    target: gym,
    treeSha: skipReason ? "" : treeShaFor(gym, baseDir),
    atUtc,
    clock: "frozen",
    purpose: "check",
    repetition: 0,
    shiftId: "it",
    workdir,
    ...(file ? { scope: [file] } : {}),
  });
}

const minus1s = (at: string) => new Date(Date.parse(at) - 1000).toISOString().replace(".000Z", "Z");

/** [test file, instant, true when the test starts failing there, false when it passes again] */
const EDGES: [string, string, boolean][] = [
  ["test/pass.test.js", "2027-03-14T09:30:00Z", true],
  ["test/visits.test.js", "2027-03-01T18:00:00Z", true],
  ["test/card.test.js", "2027-01-01T00:00:00Z", true],
  ["test/card.test.js", "2027-01-04T00:00:00Z", false],
  ["test/card.test.js", "2028-01-01T00:00:00Z", true],
  ["test/card.test.js", "2028-01-03T00:00:00Z", false],
  ["test/renew.test.js", "2027-03-01T00:00:00Z", true],
  ["test/renew.test.js", "2028-03-01T00:00:00Z", false],
  ["test/classes.test.js", "2027-03-27T01:00:00Z", true],
  ["test/classes.test.js", "2027-03-28T01:00:00Z", false],
  ["test/classes.test.js", "2027-10-30T01:00:00Z", true],
  ["test/classes.test.js", "2027-10-31T01:00:00Z", false],
];

describe.skipIf(skipReason !== null)(`process runner on samples/gym-pass ${skipReason ?? ""}`.trim(), () => {
  it("passes every test today, with the clock proof matching", async () => {
    const at = currentSecond(Date.now());
    const result = await probe(undefined, at);
    expect(result).toMatchObject({ status: "pass", tests: 6, failed: 0, clockSeen: at });
  }, 60_000);

  it.each(EDGES)(
    "%s at %s (break starts: %s)",
    async (file, at, starts) => {
      const before = await probe(file, minus1s(at));
      const after = await probe(file, at);
      expect(before.clockSeen).toBe(minus1s(at));
      expect(after.clockSeen).toBe(at);
      expect([before.status, after.status]).toEqual(starts ? ["pass", "fail"] : ["fail", "pass"]);
    },
    60_000,
  );
});

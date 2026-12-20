import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLedger } from "../../src/ledger.js";
import { DEBIAN_FAKETIME_LIB } from "../../src/probe.js";

/**
 * The crash test: the real CLI, SIGKILLed with its probe process groups at 5 seeded
 * random moments, then let finish. Needs the process runner (Linux with libfaketime),
 * so it runs in CI and is skipped elsewhere.
 */
const lib = process.env.POSTDATED_FAKETIME_LIB || DEBIAN_FAKETIME_LIB;
const skipReason =
  process.platform !== "linux"
    ? `skipped: the crash test needs the process runner (Linux), this host is ${process.platform}`
    : existsSync(lib)
      ? null
      : `skipped: libfaketime not found at ${lib} (apt-get install faketime)`;

const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(repo, "dist", "cli.js");
const KILLS = 5;
const DAYS = 20;

/** mulberry32: small, seeded, good enough to pick kill moments. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((done) => s.close(() => done()));
  return port;
}

const dirs: string[] = [];

const TEST = "node --test --test-reporter=junit --test-reporter-destination=$PD_JUNIT {files}";

interface Install {
  dir: string;
  config: string;
  db: string;
  sample: string;
  /**
   * Rewrites the config. Slow adds one second to every probe, so a kill always lands in the middle of the
   * sweep; the probe keys do not depend on the test command, so a later run without it keeps every probe.
   */
  pace: (slow: boolean) => void;
}

async function install(name: string, slow: boolean): Promise<Install> {
  const dir = mkdtempSync(join(tmpdir(), `pd-crash-${name}-`));
  dirs.push(dir);
  cpSync(join(repo, "samples", "gym-pass"), join(dir, "sample"), { recursive: true });
  const config = join(dir, "postdated.config.json");
  const port = await freePort();
  const pace = (slowly: boolean) =>
    writeFileSync(
      config,
      JSON.stringify({
        dataDir: "data",
        port,
        targets: [
          {
            id: "gym-pass",
            origin: "local:sample",
            licence: "Apache-2.0",
            baseImage: "node:22-bookworm",
            install: "true",
            runner: "process",
            test: slowly ? `sleep 1; ${TEST}` : TEST,
            testFiles: "test/*.test.js",
            timeoutSeconds: 60,
          },
        ],
        // The second bisect runs at once: waiting the default 10 real minutes would only slow the test.
        // It is still a separate bisect under its own probes, and a moved instant is still dismissed.
        limits: { rebisectMinutes: 0 },
      }),
    );
  pace(slow);
  return { dir, config, db: join(dir, "data", "postdated.db"), sample: join(dir, "sample"), pace };
}

interface Run {
  child: ChildProcess;
  exit: Promise<number | null>;
  output: () => string;
  /** Resolves when the output contains `text`. */
  saw: (text: string) => Promise<void>;
}

function start(config: string, cwd: string): Run {
  const args = ["shift", "--hours", "1", "--days", String(DAYS), "--workers", "2", "--until-done", "--config", config];
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  child.stdout?.on("data", (d) => {
    text += d;
  });
  child.stderr?.on("data", (d) => {
    text += d;
  });
  const exit = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  const saw = (needle: string) =>
    new Promise<void>((done) => {
      const check = () => {
        if (text.includes(needle)) done();
        else setTimeout(check, 50);
      };
      check();
    });
  return { child, exit, output: () => text, saw };
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroups(db: string): number[] {
  const ledger = openLedger(db);
  try {
    const groups = ledger.listProcs().map((p) => p.pgid);
    for (const pgid of groups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    return groups;
  } finally {
    ledger.close();
  }
}

interface DayOutcome {
  state: string;
  failing: string[];
}

/** A bomb as both runs should find it. A dismissed bomb's instant moves with the start time, so it is left out. */
interface BombOutcome {
  breakUtc: string | null;
  endUtc: string | null;
  status: string;
  tests: string[];
}

function outcomes(db: string): {
  shifts: { id: string; restarts: number; status: string }[];
  days: Record<string, DayOutcome>;
  bombs: BombOutcome[];
  stats: ReturnType<ReturnType<typeof openLedger>["shiftStats"]>;
  procs: number;
} {
  const ledger = openLedger(db);
  try {
    const shifts = ledger.db.prepare("SELECT id, restarts, status FROM shifts").all() as {
      id: string;
      restarts: number;
      status: string;
    }[];
    const id = shifts[0]?.id as string;
    const rows = ledger.db
      .prepare(
        `SELECT data_json FROM events WHERE id IN (
           SELECT MAX(id) FROM events WHERE shift_id = ? AND kind = 'day' GROUP BY json_extract(data_json, '$.day'))`,
      )
      .all(id) as { data_json: string }[];
    const days: Record<string, DayOutcome> = {};
    for (const r of rows) {
      const d = JSON.parse(r.data_json) as { day: string; state: string; failing: string[] };
      days[d.day] = { state: d.state, failing: [...d.failing].sort() };
    }
    const bombs = ledger
      .bombsOfShift(id)
      .map((b) => ({
        breakUtc: b.status === "dismissed" ? null : b.break_utc,
        endUtc: b.end_utc,
        status: b.status,
        tests: [...ledger.testsOfBomb(b.id)].sort(),
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return { shifts, days, bombs, stats: ledger.shiftStats(id), procs: ledger.listProcs().length };
  } finally {
    ledger.close();
  }
}

/** Processes still running in our sample folder (a leftover probe would be one). */
function strays(sample: string): number[] {
  return readdirSync("/proc")
    .filter((n) => /^\d+$/.test(n))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "latin1").includes(sample);
      } catch {
        return false;
      }
    })
    .map(Number);
}

describe.skipIf(skipReason !== null)(`crash test ${skipReason ?? ""}`.trim(), () => {
  beforeAll(() => {
    const built = spawnSync("npm", ["run", "build"], { cwd: repo, encoding: "utf8" });
    if (built.status !== 0) throw new Error(`npm run build failed:\n${built.stdout}\n${built.stderr}`);
  }, 180_000);

  afterAll(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it(`survives ${KILLS} hard kills: every day decided, 0 repeated, same days and bombs as a run without kills`, async () => {
    const seed = Number(process.env.PD_CRASH_SEED ?? Date.now() % 2_147_483_647);
    console.log(`crash test seed: ${seed} (set PD_CRASH_SEED=${seed} to replay)`);
    const random = seeded(seed);

    // The reference has no kills to land, so it runs at full speed from the start.
    const clean = await install("clean", false);
    const reference = start(clean.config, clean.dir);
    const crash = await install("kills", true);

    let kills = 0;
    const killedGroups: number[] = [];
    for (let i = 0; i < KILLS; i++) {
      const run = start(crash.config, crash.dir);
      const at = 200 + Math.floor(random() * 2_300);
      // The moment is counted from the start of the sweep (the target is prepared).
      const swept = run.saw("gym-pass prepared:").then(() => new Promise((d) => setTimeout(d, at, false)));
      const finished = await Promise.race([run.exit.then(() => true), swept]);
      if (finished) throw new Error(`run ${i + 1} ended before its kill at ${at} ms:\n${run.output()}`);
      run.child.kill("SIGKILL");
      killedGroups.push(...killGroups(crash.db));
      await run.exit;
      kills++;
      console.log(`kill ${kills} at ${at} ms into the sweep`);
    }
    // No more kills to land: the last run goes at full speed, through the serial bisects.
    crash.pace(false);
    const t0 = Date.now();
    const last = start(crash.config, crash.dir);
    expect(await last.exit, last.output()).toBe(0);
    console.log(`last run after the kills: ${Date.now() - t0} ms`);
    expect(await reference.exit, reference.output()).toBe(0);

    const got = outcomes(crash.db);
    const want = outcomes(clean.db);
    expect(got.shifts).toHaveLength(1);
    expect(got.shifts[0]).toMatchObject({ restarts: kills, status: "finished" });
    expect(Object.keys(got.days)).toHaveLength(DAYS);
    expect(Object.values(got.days).every((d) => d.state === "pass" || d.state === "fail")).toBe(true);
    expect(got.stats.decided).toBe(DAYS);
    expect(got.stats.repeated).toBe(0);
    expect(got.stats.interrupted).toBeLessThanOrEqual(2 * kills);
    expect(got.days).toEqual(want.days);
    // Every bomb the kills interrupted is still found, and settled, as in the run without kills. (The 20 days
    // start today, so whether gym-pass has a bomb in them depends on the date: around New Year it has one.)
    expect(want.bombs.every((b) => b.status !== "suspected")).toBe(true);
    expect(got.bombs).toEqual(want.bombs);
    expect(want.stats).toMatchObject({ decided: DAYS, repeated: 0, interrupted: 0 });
    expect(last.output()).toMatch(/back on\. \d+ days kept, 0 repeated, \d+ interrupted days run again/);

    expect(got.procs).toBe(0);
    for (const pgid of killedGroups) expect(groupAlive(pgid)).toBe(false);
    expect(strays(crash.sample)).toEqual([]);
    expect(strays(clean.sample)).toEqual([]);
  }, 120_000);
});

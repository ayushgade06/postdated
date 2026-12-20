import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type CommandDeps, main, parseArgs, realCommandDeps, realCrewDeps } from "../src/cli.js";
import type { DoctorDeps } from "../src/doctor.js";
import { openLedger } from "../src/ledger.js";
import { count, formatLine, localClock, openNightLog, plural, zoneName } from "../src/nightlog.js";
import type { PortState } from "../src/server.js";
import { closeWorlds, world } from "./crew-harness.js";

afterEach(closeWorlds);

function capture() {
  const io = {
    text: "",
    out: (t: string) => {
      io.text += t;
    },
    err: (t: string) => {
      io.text += t;
    },
  };
  return io;
}

const doctorDeps: DoctorDeps = {
  nodeVersion: "v22.18.0",
  env: {},
  run: async () => ({ ok: true, stdout: "29|/x\n" }),
  freeBytes: async () => 10 * 1024 ** 3,
  portState: async () => ({ state: "free" }),
};

const TARGETS = ["gym", "other"].map((id) => ({
  id,
  origin: "local:sample",
  licence: "Apache-2.0",
  baseImage: "node:22-bookworm",
  install: "true",
  test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
}));

/** A world with its config written to disk, and command deps whose crew is the world's stand-ins. */
function cliWorld(ports: PortState[] = [{ state: "free" }]) {
  const w = world();
  writeFileSync(join(w.base, "postdated.config.json"), JSON.stringify({ targets: TARGETS }));
  const written: string[] = [];
  const commands: CommandDeps = {
    ...realCommandDeps,
    now: () => w.clock.t,
    sleep: async (ms) => {
      w.clock.t += ms;
    },
    probePort: async () => (ports.length > 1 ? (ports.shift() as PortState) : (ports[0] as PortState)),
    writeFile: (path, text) => {
      written.push(path);
      writeFileSync(path, text);
    },
    crew: () => w.deps,
  };
  const manual = () =>
    (
      w.ledger.db.prepare("SELECT data_json FROM events WHERE kind = 'manual' ORDER BY id").all() as {
        data_json: string;
      }[]
    ).map((r) => JSON.parse(r.data_json));
  return { w, commands, written, manual };
}

describe("parseArgs", () => {
  it("reads values, repeated values and flags", () => {
    const p = parseArgs(["--hours", "2", "--target", "a", "--until-done", "--target", "b"], {
      values: ["hours"],
      multi: ["target"],
      flags: ["until-done"],
    });
    expect(p.values).toEqual({ hours: "2" });
    expect(p.multi).toEqual({ target: ["a", "b"] });
    expect([...p.flags]).toEqual(["until-done"]);
  });

  it("refuses unknown options, bare words and missing values", () => {
    expect(() => parseArgs(["--nope", "1"], { values: ["hours"] })).toThrow("Unknown option: --nope");
    expect(() => parseArgs(["hours"], { values: ["hours"] })).toThrow("Unknown option: hours");
    expect(() => parseArgs(["--hours"], { values: ["hours"] })).toThrow("Missing value for --hours");
    expect(() => parseArgs(["--hours", "--days"], { values: ["hours", "days"] })).toThrow("Missing value");
  });
});

describe("postdated shift", () => {
  it("runs the shift and writes one manual event with the typed options", async () => {
    const { w, commands, manual } = cliWorld();
    const io = capture();
    const code = await main(
      ["shift", "--hours", "1", "--days", "2", "--target", "gym", "--workers", "1", "--until-done"],
      io,
      doctorDeps,
      w.base,
      commands,
    );
    expect(code).toBe(0);
    expect(w.probes).toHaveLength(2);
    expect(manual()).toEqual([
      { command: "shift", options: { hours: "1", days: "2", workers: "1", target: ["gym"], "until-done": true } },
    ]);
    expect(w.out.at(-1)).toContain("finished (every day done)");
  });

  it("checks its numbers and the hours limit", async () => {
    const { w, commands } = cliWorld();
    for (const [args, message] of [
      [[], "--hours is required"],
      [["--hours", "0"], "--hours must be a positive number of hours, got 0"],
      [["--hours", "1", "--days", "1.5"], "--days must be a whole number of days from 1, got 1.5"],
      [["--hours", "1", "--workers", "40"], "--workers must be a whole number from 1 to 32, got 40"],
      [["--hours", "1", "--port", "x"], "--port must be a port number, got x"],
      [["--hours", "9"], "--hours 9 is above limits.hours (8) in the config"],
    ] as [string[], string][]) {
      const io = capture();
      expect(await main(["shift", ...args], io, doctorDeps, w.base, commands)).toBe(1);
      expect(io.text).toContain(message);
    }
  });
});

describe("postdated nightly", () => {
  it("needs --at and exits 1 when another Postdated holds the port", async () => {
    const { w, commands, manual } = cliWorld();
    const io = capture();
    expect(await main(["nightly", "--hours", "1"], io, doctorDeps, w.base, commands)).toBe(1);
    expect(io.text).toContain("nightly needs --at <HH:MM>");
    w.deps.startServer = async (port) => {
      const { PortInUseError } = await import("../src/server.js");
      throw new PortInUseError(port);
    };
    const busy = capture();
    expect(await main(["nightly", "--at", "22:00", "--hours", "1"], busy, doctorDeps, w.base, commands)).toBe(1);
    expect(w.out[0]).toContain("Another Postdated is already running");
    expect(manual()).toEqual([{ command: "nightly", options: { at: "22:00", hours: "1" } }]);
  });
});

describe("postdated stop", () => {
  it("says so when nothing runs", async () => {
    const { w, commands, manual } = cliWorld([{ state: "free" }]);
    const io = capture();
    expect(await main(["stop"], io, doctorDeps, w.base, commands)).toBe(0);
    expect(io.text).toBe("No Postdated is running.\n");
    expect(manual()).toEqual([{ command: "stop", options: {} }]);
  });

  it("writes the stop file and waits until /healthz no longer answers", async () => {
    const health = { ok: true, shift: "s1", lastHeartbeat: null };
    const { w, commands, written } = cliWorld([
      { state: "postdated", health },
      { state: "postdated", health },
      { state: "free" },
    ]);
    const io = capture();
    expect(await main(["stop", "--port", "2999"], io, doctorDeps, w.base, commands)).toBe(0);
    expect(written).toEqual([join(w.dataDir, "stop.request")]);
    expect(existsSync(w.stopFile)).toBe(true);
    expect(io.text).toBe("Asked shift s1 to stop; waiting\nStopped.\n");
  });

  it("gives up after 120 s, and refuses a port held by another program", async () => {
    const health = { ok: true, shift: null, lastHeartbeat: null };
    const slow = cliWorld([{ state: "postdated", health }]);
    const io = capture();
    expect(await main(["stop"], io, doctorDeps, slow.w.base, slow.commands)).toBe(1);
    expect(io.text).toContain("Asked shift (none) to stop; waiting\nStill running after 120 s.");
    const other = cliWorld([{ state: "other" }]);
    const io2 = capture();
    expect(await main(["stop"], io2, doctorDeps, other.w.base, other.commands)).toBe(1);
    expect(io2.text).toBe("Port 2027 is used by another program, not a Postdated.\n");
  });
});

describe("postdated doctor", () => {
  it("checks the configured port and records a manual event", async () => {
    const { w, commands, manual } = cliWorld();
    const config = JSON.parse(readFileSync(join(w.base, "postdated.config.json"), "utf8"));
    writeFileSync(join(w.base, "postdated.config.json"), JSON.stringify({ ...config, port: 3111 }));
    const asked: number[] = [];
    const io = capture();
    await main(
      ["doctor"],
      io,
      {
        ...doctorDeps,
        portState: async (p) => {
          asked.push(p);
          return { state: "postdated", health: { ok: true, shift: "s9", lastHeartbeat: null } };
        },
      },
      w.base,
      commands,
    );
    expect(asked).toEqual([3111]);
    expect(io.text).toContain("a Postdated already answers on 3111 (shift s9)");
    expect(io.text).toMatch(/warn\s+OMEGA_STORE_KEY\s+not set/);
    expect(manual()).toEqual([{ command: "doctor", options: {} }]);
  });

  it("calls a port held by something else a failure", async () => {
    const io = capture();
    const code = await main(["doctor"], io, { ...doctorDeps, portState: async () => ({ state: "other" }) }, "/nowhere");
    expect(code).toBe(1);
    expect(io.text).toMatch(/FAIL\s+port\s+2027 is used by another program/);
  });

  it("help lists the night commands", async () => {
    const io = capture();
    expect(await main(["help"], io)).toBe(0);
    expect(io.text).toContain("shift --hours <h>");
    expect(io.text).toContain("nightly --at <HH:MM>");
    expect(io.text).toContain("stop [--port <p>]");
  });
});

describe("realCrewDeps", () => {
  it("wires the real outside world, adding the home label to every probe", async () => {
    const seen: string[] = [];
    const deps = realCrewDeps(
      {
        ...realCommandDeps,
        probe: async (req) => {
          seen.push(req.home ?? "");
          throw new Error("x");
        },
      },
      () => {},
      "ab12cd34",
    );
    await expect(deps.probe({} as never)).rejects.toThrow("x");
    expect(seen).toEqual(["ab12cd34"]);
    expect(await deps.freeBytes(tmpdir())).toBeGreaterThan(0);
    expect(deps.procfs.read("/definitely/not/here")).toBeUndefined();
    expect(() => deps.procfs.killGroup(2_000_000_000)).not.toThrow();
    expect(Array.isArray(deps.procfs.pids())).toBe(true);
    const off = deps.onSignal(() => {});
    off();
    const dir = mkdtempSync(join(tmpdir(), "pd-real-"));
    try {
      const file = join(dir, "sub", "stop.request");
      realCommandDeps.writeFile(file, "x");
      expect(deps.fileExists(file)).toBe(true);
      deps.removeFile(file);
      expect(deps.fileExists(file)).toBe(false);
      await realCommandDeps.sleep(1);
      const ledger = realCommandDeps.openLedger(join(dir, "l.db"));
      ledger.close();
      expect(realCommandDeps.crew(() => {}, "h").timings.heartbeatMs).toBe(300_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("night log", () => {
  it("formats three columns in local time and names the zone with its offset", () => {
    const ms = new Date(2026, 11, 20, 7, 5).getTime();
    expect(localClock(ms)).toBe("07:05");
    expect(formatLine(ms, "traveller", "gym-pass fails")).toBe("07:05  traveller    gym-pass fails");
    expect(formatLine(ms, "system", "heartbeat")).toBe("07:05  system       heartbeat");
    expect(zoneName(ms, "Somewhere/Here")).toMatch(/^Somewhere\/Here, UTC[+-]\d\d:\d\d$/);
    expect(count(1125)).toBe("1,125");
    expect(plural(1, "test")).toBe("1 test");
    expect(plural(2, "traveller")).toBe("2 travellers");
  });

  it("appends lines to night-shift.log and echoes them", () => {
    const dir = mkdtempSync(join(tmpdir(), "pd-nightlog-"));
    try {
      const echoed: string[] = [];
      const log = openNightLog(
        dir,
        "s1",
        () => new Date(2026, 11, 20, 22, 0).getTime(),
        (l) => echoed.push(l),
      );
      log.line("system", "a");
      openNightLog(dir, "s1", () => 0).line("system", "b");
      expect(readFileSync(join(dir, "s1", "night-shift.log"), "utf8").split("\n")[0]).toBe("22:00  system       a");
      expect(echoed).toEqual(["22:00  system       a"]);
      const l = openLedger(join(dir, "x.db"));
      l.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

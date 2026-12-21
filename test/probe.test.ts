import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { parseConfig, type Target } from "../src/config.js";
import {
  buildScript,
  type ClassifyInput,
  classify,
  containerName,
  DEBIAN_FAKETIME_LIB,
  dockerArgs,
  faketimeValue,
  instantFromDay,
  type ProbeDeps,
  ProbeError,
  type ProbeRequest,
  parseScriptOutput,
  processEnv,
  realSpawn,
  runnerFilter,
  runProbe,
  type SpawnHandle,
  type SpawnOptions,
  type SpawnOutcome,
  shellQuote,
  testCommand,
  validateScope,
} from "../src/probe.js";

const AT = "2027-03-14T09:30:00Z";
const shWorks = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";
const HERO_FILE = "src/app/api/scheduled-sessions/[id]/contributions/__tests__/route.test.ts";

function target(over: Record<string, unknown> = {}): Target {
  const config = parseConfig({
    targets: [
      {
        id: "gym-pass",
        origin: "local:samples/gym-pass",
        licence: "Apache-2.0",
        baseImage: "node:22-bookworm",
        install: "true",
        test: "node --test --test-reporter=junit --test-reporter-destination=$PD_JUNIT {files}",
        testFiles: "test/*.test.js",
        ...over,
      },
    ],
  });
  return config.targets[0] as Target;
}

const PASS_XML = `<testsuites><testsuite name="s"><testcase name="a" file="/w/test/a.test.js"/></testsuite></testsuites>`;
const FAIL_XML = `<testsuites><testsuite name="s"><testcase name="a" file="/w/test/a.test.js"><failure message="expired"/></testcase><testcase name="b"/></testsuite></testsuites>`;

function stdout(o: { clock?: string | null; exit?: number | null; junit?: string | null; tail?: string } = {}): string {
  const lines: string[] = [];
  if (o.clock !== null) lines.push(`PD_CLOCK ${o.clock ?? AT}`);
  if (o.exit !== null) lines.push(`PD_EXIT ${o.exit ?? 0}`);
  lines.push("PD_JUNIT_BEGIN");
  if (o.junit !== null) lines.push(o.junit ?? PASS_XML);
  lines.push("", "PD_JUNIT_END", "PD_TAIL_BEGIN", o.tail ?? "ok", "PD_TAIL_END", "");
  return lines.join("\n");
}

interface Call {
  command: string;
  args: string[];
  options: SpawnOptions | undefined;
}

function fakeDeps(outcome: SpawnOutcome | "hang", over: Partial<ProbeDeps> = {}) {
  const calls: Call[] = [];
  const killed: string[] = [];
  const removed: string[] = [];
  let t = 1_000;
  const deps: ProbeDeps = {
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      if (command === "docker" && args[0] === "kill") {
        return { done: Promise.resolve({ code: 0, stdout: "", stderr: "" }), kill: () => {} };
      }
      if (outcome !== "hang") return { done: Promise.resolve(outcome), kill: () => killed.push(command) };
      let resolve: (o: SpawnOutcome) => void = () => {};
      const handle: SpawnHandle = {
        done: new Promise((r) => {
          resolve = r;
        }),
        kill: () => {
          killed.push(command);
          resolve({ code: 137, stdout: `PD_CLOCK ${AT}\n`, stderr: "" });
        },
      };
      return handle;
    },
    now: () => {
      t += 500;
      return t;
    },
    randomId: () => "r4nd",
    platform: "linux",
    env: { POSTDATED_FAKETIME_LIB: "/opt/ft.so", SECRET_TOKEN: "do-not-leak" },
    makeTempDir: () => "/tmp/pd-probe-x",
    removeDir: (d) => removed.push(d),
    ...over,
  };
  return { deps, calls, killed, removed };
}

function request(over: Partial<ProbeRequest> = {}): ProbeRequest {
  return {
    target: target(),
    image: "postdated/gym-pass:abc123abc123",
    treeSha: "abc123abc123",
    atUtc: AT,
    clock: "frozen",
    purpose: "check",
    repetition: 0,
    shiftId: "check",
    ...over,
  };
}

describe("instantFromDay", () => {
  it("turns a day into noon UTC and keeps a full instant", () => {
    expect(instantFromDay("2027-08-05")).toBe("2027-08-05T12:00:00Z");
    expect(instantFromDay("2027-03-14T09:29:59Z")).toBe("2027-03-14T09:29:59Z");
  });

  it.each([
    "2027-02-30",
    "2027-13-01",
    "2027-03-14T09:30:00",
    "2027-03-14T09:30:00.000Z",
    "2027-03-14T24:00:00Z",
    "2027-02-29T00:00:00Z",
    "2027-03-14 09:30:00",
    "tomorrow",
    "",
  ])("rejects %j", (value) => {
    expect(() => instantFromDay(value)).toThrow(RangeError);
  });

  it("gives the FAKETIME value for both clocks", () => {
    expect(faketimeValue(AT, "frozen")).toBe("2027-03-14 09:30:00");
    expect(faketimeValue(AT, "running")).toBe("@2027-03-14 09:30:00");
  });
});

describe("scope", () => {
  it.each(["../x", "test/../../etc/passwd", "/etc/passwd", "-rf", "", "a//b", "./a", "a\\b", "a\nb"])(
    "rejects %j",
    (entry) => {
      expect(() => validateScope([entry])).toThrow(ProbeError);
    },
  );

  it("accepts plain relative paths", () => {
    expect(() => validateScope(["test/a.test.js", "src/@x/b+c_d-e.spec.ts"])).not.toThrow();
  });

  it("accepts any legal relative path (brackets, parentheses, spaces, globs, unicode), and still rejects the rest", () => {
    expect(() =>
      validateScope([
        HERO_FILE,
        "src/app/(marketing)/page.test.tsx",
        "test/my file (copy).test.js",
        "src/*?{a}.ts",
        "test/café.test.js",
        "a..b.test.js",
      ]),
    ).not.toThrow();
    for (const bad of ["[id]/../x", "/[id]/a.ts", "-[id]"]) {
      expect(() => validateScope([bad]), bad).toThrow(ProbeError);
    }
  });

  it("turns each file into the filter of its runner: a glob for node --test, a regex for Jest, a path for Vitest", () => {
    const node = "node --test --test-reporter=junit {files}";
    expect(runnerFilter(node, HERO_FILE)).toBe(
      "src/app/api/scheduled-sessions/[[]id[]]/contributions/__tests__/route.test.ts",
    );
    expect(runnerFilter(node, "test/a b (copy)*?.test.js")).toBe("test/a b [(]copy[)][*][?].test.js");
    expect(runnerFilter(node, "test/a{c,d}!.test.js")).toBe("test/a?c,d??.test.js");
    expect(runnerFilter("npx jest --ci --outputFile=$PD_JUNIT {files}", "src/[id]/a.test.ts")).toBe(
      "src/\\[id\\]/a\\.test\\.ts",
    );
    expect(runnerFilter("npx vitest run {files}", HERO_FILE)).toBe(HERO_FILE);
    const vitest = "npx vitest run --reporter=junit --outputFile=$PD_JUNIT {files}";
    expect(testCommand(target({ test: vitest }), [HERO_FILE, "test/a b (c).test.ts"])).toBe(
      `npx vitest run --reporter=junit --outputFile=$PD_JUNIT '${HERO_FILE}' 'test/a b (c).test.ts'`,
    );
    expect(testCommand(target(), ["test/it's [x].test.js"])).toMatch(/ 'test\/it'\\''s \[\[\]x\[\]\]\.test\.js'$/);
  });

  it("keeps a path with a space, parentheses and shell characters literal in the real script", () => {
    const file = "test/a b (copy) $(id) `id`;|.test.js";
    const command = testCommand(target({ test: "printf '%s\\n' {files} > $PD_JUNIT" }), [file]);
    if (!shWorks) return; // no working POSIX shell on this host; CI (Linux) runs the rest
    const sh = spawnSync("sh", ["-c", buildScript({ command, workdir: "." })], { encoding: "utf8" });
    expect(parseScriptOutput(sh.stdout).junit).toBe(file);
  });

  it("puts a bracketed path into the real script single-quoted, so the shell takes it literally", () => {
    const t = target({ test: "printf '%s\\n' {files} > $PD_JUNIT" });
    const command = testCommand(t, [HERO_FILE]);
    expect(command).toBe(`printf '%s\\n' '${HERO_FILE}' > $PD_JUNIT`);
    const script = buildScript({ command, workdir: "." });
    expect(script).toContain(`'${HERO_FILE}'`);
    if (!shWorks) return; // no working POSIX shell on this host; CI (Linux) runs the rest
    const sh = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    const out = parseScriptOutput(sh.stdout);
    expect(out.exitCode).toBe(0);
    expect(out.junit).toBe(HERO_FILE);
  });

  it("quotes each entry into {files}, or uses testFiles when there is no scope", () => {
    const t = target();
    expect(testCommand(t, ["test/a.test.js", "test/b.test.js"])).toBe(
      "node --test --test-reporter=junit --test-reporter-destination=$PD_JUNIT 'test/a.test.js' 'test/b.test.js'",
    );
    expect(testCommand(t)).toMatch(/destination=\$PD_JUNIT test\/\*\.test\.js$/);
    expect(testCommand(t, [])).toMatch(/test\/\*\.test\.js$/);
    expect(testCommand(target({ testFiles: "" }))).toBe(
      "node --test --test-reporter=junit --test-reporter-destination=$PD_JUNIT",
    );
  });

  it("shell-quotes single quotes", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe("buildScript", () => {
  it("prints the clock first, runs the tests into the log, then the exit code, JUnit and tail", () => {
    const script = buildScript({ command: "npm test", workdir: "/w" });
    expect(script.split("\n")).toEqual([
      'echo "PD_CLOCK $(date -u +%Y-%m-%dT%H:%M:%SZ)"',
      'PD_DIR=$(mktemp -d) || { echo "PD_EXIT 127"; exit 0; }',
      'export PD_JUNIT="$PD_DIR/junit.xml"',
      `cd '/w' || { echo "PD_EXIT 127"; exit 0; }`,
      "( npm test",
      ') > "$PD_DIR/out.log" 2>&1',
      "rc=$?",
      'echo "PD_EXIT $rc"',
      "echo PD_JUNIT_BEGIN",
      'cat "$PD_JUNIT" 2>/dev/null',
      "echo",
      "echo PD_JUNIT_END",
      "echo PD_TAIL_BEGIN",
      'tail -n 40 "$PD_DIR/out.log" 2>/dev/null',
      "echo PD_TAIL_END",
    ]);
  });

  it("uses no fixed folder: the working folder comes from mktemp at run time", () => {
    const script = buildScript({ command: "npm test", workdir: "/w" });
    expect(script).not.toMatch(/\/tmp/);
    expect(script).not.toContain("mkdir");
  });
});

describe("parseScriptOutput", () => {
  it("reads every marker, with CRLF too", () => {
    const out = parseScriptOutput(stdout({ exit: 1, tail: "line 1\nline 2" }).replaceAll("\n", "\r\n"));
    expect(out).toEqual({ clockSeen: AT, exitCode: 1, junit: PASS_XML, tail: "line 1\nline 2" });
  });

  it("trusts the clock only on the first line", () => {
    expect(parseScriptOutput(`hello\nPD_CLOCK ${AT}\nPD_EXIT 0\n`).clockSeen).toBeNull();
  });

  it("copes with missing pieces", () => {
    expect(parseScriptOutput("")).toEqual({ clockSeen: null, exitCode: null, junit: null, tail: "" });
    expect(parseScriptOutput(stdout({ junit: null })).junit).toBeNull();
    expect(parseScriptOutput(`PD_CLOCK ${AT}\nPD_EXIT 0\nPD_JUNIT_BEGIN\n<x/>`).junit).toBeNull();
    expect(parseScriptOutput(`PD_CLOCK ${AT}\nPD_EXIT 0\nPD_TAIL_BEGIN\nabc`).tail).toBe("abc");
  });
});

describe("dockerArgs", () => {
  it("builds the exact locked-down run, with no mounts and no other env", () => {
    const args = dockerArgs({
      name: "pd-s1-abcd",
      shiftId: "s1",
      target: target({ memory: "1g" }),
      image: "postdated/gym-pass:abc",
      atUtc: AT,
      clock: "frozen",
      script: "echo hi",
    });
    expect(args).toEqual([
      "run",
      "--rm",
      "--name",
      "pd-s1-abcd",
      "--label",
      "postdated=1",
      "--label",
      "postdated.shift=s1",
      "--network",
      "none",
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--cpus",
      "2",
      "--memory",
      "1g",
      "--pids-limit",
      "512",
      "-e",
      "TZ=UTC",
      "-e",
      "CI=1",
      "-e",
      `LD_PRELOAD=${DEBIAN_FAKETIME_LIB}`,
      "-e",
      "FAKETIME_DONT_FAKE_MONOTONIC=1",
      "-e",
      "FAKETIME=2027-03-14 09:30:00",
      "postdated/gym-pass:abc",
      "sh",
      "-c",
      "echo hi",
    ]);
    expect(args.some((a) => a === "-v" || a === "--mount" || a === "--volume")).toBe(false);
    expect(args.some((a) => a.startsWith("PD_JUNIT="))).toBe(false);
  });

  it("uses @ for a running clock and the target's zone", () => {
    const args = dockerArgs({
      name: "n",
      shiftId: "s",
      target: target({ timeZone: "Europe/London" }),
      image: "i",
      atUtc: AT,
      clock: "running",
      script: "",
    });
    expect(args).toContain("FAKETIME=@2027-03-14 09:30:00");
    expect(args).toContain("TZ=Europe/London");
  });

  it("cleans the shift id into a container name", () => {
    expect(containerName("night 1/2", "ab12")).toBe("pd-night-1-2-ab12");
  });
});

describe("processEnv", () => {
  it("holds only the minimal variables", () => {
    const env = processEnv({
      timeZone: "UTC",
      pdDir: "/tmp/x",
      lib: "/lib/ft.so",
      atUtc: AT,
      clock: "frozen",
      nodeDir: "/opt/node/bin",
    });
    expect(Object.keys(env).sort()).toEqual(
      ["CI", "FAKETIME", "FAKETIME_DONT_FAKE_MONOTONIC", "HOME", "LD_PRELOAD", "PATH", "TMPDIR", "TZ"].sort(),
    );
    expect(env.PATH).toBe("/opt/node/bin:/usr/local/bin:/usr/bin:/bin");
    expect(env.TMPDIR).toBe("/tmp/x");
    expect(env.PD_JUNIT).toBeUndefined();
  });
});

describe("classify", () => {
  const base = (over: Partial<ClassifyInput> = {}, out: Parameters<typeof stdout>[0] = {}): ClassifyInput => ({
    atUtc: AT,
    timedOut: false,
    output: parseScriptOutput(stdout(out)),
    workdir: "/w/",
    ...over,
  });

  it("passes", () => {
    expect(classify(base())).toEqual({ status: "pass", tests: 1, failed: 0, failures: [] });
  });

  it("fails on a failing case, with relative file ids", () => {
    expect(classify(base({}, { junit: FAIL_XML, exit: 1 }))).toEqual({
      status: "fail",
      tests: 2,
      failed: 1,
      failures: [{ testId: "test/a.test.js > a", file: "test/a.test.js", message: "expired" }],
    });
  });

  it("voids a missing clock, whatever the tests said", () => {
    expect(classify(base({}, { clock: null, junit: FAIL_XML }))).toMatchObject({
      status: "void",
      voidReason: expect.stringContaining("clock proof failed"),
    });
  });

  it("allows 30 s of drift and voids 31 s, in both directions", () => {
    expect(classify(base({}, { clock: "2027-03-14T09:30:30Z" })).status).toBe("pass");
    expect(classify(base({}, { clock: "2027-03-14T09:29:30Z" })).status).toBe("pass");
    expect(classify(base({}, { clock: "2027-03-14T09:30:31Z" }))).toMatchObject({
      status: "void",
      voidReason: "clock proof failed: asked 2027-03-14T09:30:00Z, saw 2027-03-14T09:30:31Z",
    });
    expect(classify(base({}, { clock: "2027-03-14T09:29:29Z" })).status).toBe("void");
    // The real clock instead of the faked one.
    expect(classify(base({}, { clock: "2026-12-20T10:00:00Z" })).status).toBe("void");
  });

  it("voids a missing or broken JUnit report", () => {
    expect(classify(base({}, { junit: null }))).toMatchObject({ status: "void", voidReason: "no JUnit report" });
    expect(classify(base({}, { junit: "<testsuites><testsuite>" }))).toMatchObject({
      status: "void",
      voidReason: expect.stringContaining("broken JUnit report"),
    });
  });

  it("voids zero tests, and a run where every test was skipped", () => {
    expect(classify(base({}, { junit: "<testsuites/>" }))).toMatchObject({
      status: "void",
      voidReason: "zero tests ran",
    });
    expect(
      classify(base({}, { junit: "<testsuite><testcase name='a'><skipped/></testcase></testsuite>" })).status,
    ).toBe("void");
  });

  it("fails with one synthetic failure on a non-zero exit with no failing case", () => {
    expect(classify(base({}, { exit: 2, tail: "Error: cannot find module" }))).toEqual({
      status: "fail",
      tests: 1,
      failed: 1,
      failures: [{ testId: "(suite) > exit 2", file: null, message: "Error: cannot find module" }],
    });
  });

  it("voids a script that never printed its exit code", () => {
    expect(classify(base({}, { exit: null }))).toMatchObject({
      status: "void",
      voidReason: "probe script did not finish",
    });
  });

  it("gives no message to a synthetic failure with an empty tail", () => {
    expect(classify(base({}, { exit: 1, tail: "" })).failures[0]).toEqual({
      testId: "(suite) > exit 1",
      file: null,
      message: null,
    });
  });

  it("cuts messages to 500 chars", () => {
    const xml = `<testsuite><testcase name="a"><failure message="${"x".repeat(900)}"/></testcase></testsuite>`;
    expect(classify(base({}, { junit: xml })).failures[0]?.message).toHaveLength(500);
  });

  it("reports a timeout before anything else", () => {
    expect(classify(base({ timedOut: true }))).toMatchObject({ status: "timeout" });
  });
});

describe("runProbe with the docker runner", () => {
  it("spawns docker with the built args and returns the verdict", async () => {
    const { deps, calls } = fakeDeps({ code: 1, stdout: stdout({ junit: FAIL_XML, exit: 1 }), stderr: "" });
    const result = await runProbe(request({ scope: ["test/a.test.js"] }), deps);
    expect(result).toMatchObject({
      status: "fail",
      tests: 2,
      failed: 1,
      clockSeen: AT,
      durationMs: 500,
      containerId: "pd-check-r4nd",
      tail: "ok",
      startedAt: "1970-01-01T00:00:01.500Z",
      finishedAt: "1970-01-01T00:00:02.000Z",
    });
    expect(calls).toHaveLength(1);
    const args = calls[0]?.args ?? [];
    expect(calls[0]?.command).toBe("docker");
    expect(args.slice(0, 4)).toEqual(["run", "--rm", "--name", "pd-check-r4nd"]);
    expect(args.at(-1)).toContain("'test/a.test.js'");
    expect(args).toContain("postdated/gym-pass:abc123abc123");
    expect(JSON.stringify(calls)).not.toContain("do-not-leak");
    expect(args).not.toContain("postdated.home=undefined");
  });

  it("labels the container with the install's home when given", async () => {
    const { deps, calls } = fakeDeps({ code: 0, stdout: stdout(), stderr: "" });
    await runProbe(request({ home: "ab12cd34" }), deps);
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf("postdated.home=ab12cd34") - 1]).toBe("--label");
  });

  it("kills the container by name on timeout", async () => {
    const { deps, calls, killed } = fakeDeps("hang");
    const result = await runProbe(request({ target: target({ timeoutSeconds: 1 }) as Target }), {
      ...deps,
    });
    expect(result.status).toBe("timeout");
    expect(calls.map((c) => c.args.slice(0, 2).join(" "))).toEqual(["run --rm", "kill pd-check-r4nd"]);
    expect(killed).toEqual(["docker"]);
  }, 5_000);

  it("adds docker's stderr to a void reason when nothing ran", async () => {
    const { deps } = fakeDeps({ code: 125, stdout: "", stderr: "Unable to find image" });
    const result = await runProbe(request(), deps);
    expect(result.status).toBe("void");
    expect(result.voidReason).toContain("Unable to find image");
  });

  it("refuses without an image, with a bad scope, or a bad instant", async () => {
    const { deps, calls } = fakeDeps({ code: 0, stdout: stdout(), stderr: "" });
    const { image: _image, ...noImage } = request();
    await expect(runProbe(noImage, deps)).rejects.toThrow(/postdated prepare/);
    await expect(runProbe(request({ scope: ["../etc/passwd"] }), deps)).rejects.toThrow(ProbeError);
    await expect(runProbe(request({ atUtc: "soon" }), deps)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe("runProbe with the process runner", () => {
  const proc = (over: Partial<ProbeRequest> = {}) =>
    request({ target: target({ runner: "process" }), workdir: "/src/samples/gym-pass", ...over });

  it("runs sh -c detached in the sample dir with a minimal env, then removes its temp dir", async () => {
    const { deps, calls, removed } = fakeDeps({ code: 0, stdout: stdout(), stderr: "" });
    const result = await runProbe(proc(), deps);
    expect(result.status).toBe("pass");
    expect(result.containerId).toBeUndefined();
    const call = calls[0] as Call;
    expect(call.command).toBe("sh");
    expect(call.args[0]).toBe("-c");
    expect(call.args[1]).toContain("cd '/src/samples/gym-pass'");
    expect(call.args[1]).toContain("PD_DIR=$(mktemp -d)");
    expect(call.options).toMatchObject({ cwd: "/src/samples/gym-pass", detached: true });
    expect(call.options?.env).toMatchObject({
      LD_PRELOAD: "/opt/ft.so",
      FAKETIME: "2027-03-14 09:30:00",
      TMPDIR: "/tmp/pd-probe-x",
      HOME: "/tmp/pd-probe-x",
    });
    expect(call.options?.env?.PD_JUNIT).toBeUndefined();
    expect(Object.values(call.options?.env ?? {})).not.toContain("do-not-leak");
    expect(removed).toEqual(["/tmp/pd-probe-x"]);
  });

  it("uses the Debian lib by default and kills the group on timeout", async () => {
    const { deps, calls, killed, removed } = fakeDeps("hang", { env: {} });
    const result = await runProbe(proc({ target: target({ runner: "process", timeoutSeconds: 1 }) }), deps);
    expect(result.status).toBe("timeout");
    expect(calls[0]?.options?.env?.LD_PRELOAD).toBe(DEBIAN_FAKETIME_LIB);
    expect(killed).toEqual(["sh"]);
    expect(removed).toHaveLength(1);
  }, 5_000);

  it("names the process group as soon as it starts", async () => {
    const { deps } = fakeDeps({ code: 0, stdout: stdout(), stderr: "" });
    const spawn = deps.spawn;
    const groups: number[] = [];
    const withPid: ProbeDeps = { ...deps, spawn: (c, a, o) => ({ ...spawn(c, a, o), pid: 4242 }) };
    await runProbe(proc({ onProcessGroup: (g) => groups.push(g) }), withPid);
    expect(groups).toEqual([4242]);
  });

  it("kills the group when aborted and marks the result aborted", async () => {
    const { deps, killed } = fakeDeps("hang");
    const abort = new AbortController();
    const running = runProbe(proc({ signal: abort.signal }), deps);
    abort.abort();
    const result = await running;
    expect(result.aborted).toBe(true);
    expect(killed).toEqual(["sh"]);
    const pre = new AbortController();
    pre.abort();
    expect((await runProbe(proc({ signal: pre.signal }), fakeDeps("hang").deps)).aborted).toBe(true);
  });

  it("fails clearly off Linux and without a workdir", async () => {
    const { deps } = fakeDeps({ code: 0, stdout: stdout(), stderr: "" }, { platform: "win32" });
    await expect(runProbe(proc(), deps)).rejects.toThrow(/needs Linux.*win32/);
    const linux = fakeDeps({ code: 0, stdout: stdout(), stderr: "" }).deps;
    await expect(runProbe(proc({ workdir: undefined as never }), linux)).rejects.toThrow(/no local directory/);
  });
});

describe("realSpawn", () => {
  it("collects output and the exit code without a shell", async () => {
    const h = realSpawn(process.execPath, [
      "-e",
      "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)",
    ]);
    expect(await h.done).toEqual({ code: 3, stdout: "out", stderr: "err" });
  });

  it("passes cwd and an exact env, inheriting nothing", async () => {
    process.env.PD_PARENT_ONLY = "leak";
    try {
      const h = realSpawn(
        process.execPath,
        ["-e", "process.stdout.write(process.env.ONLY + ' ' + process.env.PD_PARENT_ONLY + ' ' + process.cwd())"],
        { env: { ONLY: "1" }, cwd: tmpdir() },
      );
      expect((await h.done).stdout).toBe(`1 undefined ${realpathSync(tmpdir())}`);
    } finally {
      delete process.env.PD_PARENT_ONLY;
    }
  });

  it("reports a missing program and can kill a child", async () => {
    expect((await realSpawn("pd-no-such-program", []).done).code).toBeNull();
    const h = realSpawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    h.kill();
    expect((await h.done).code).not.toBe(0);
  });
});

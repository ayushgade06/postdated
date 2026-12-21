import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import {
  checkNode,
  checkSonarToken,
  checkTirionSignIn,
  type DoctorDeps,
  formatChecks,
  MIN_FREE_BYTES,
  type RunResult,
  runDoctor,
} from "../src/doctor.js";

/** The shape of `tirion permissions tools` (0.5.0), trimmed. */
const TOOLS_TABLE = [
  "permission names",
  "name      matches                 example        tools",
  "Bash      shell commands          cargo test *   shell, cargo_verify, cargo_refresh_facts",
  "WebFetch  HTTP fetches            https://x/*    webfetch, vortex_get_rule, github_read",
  "WebSearch  web search             rust *         websearch",
  "Browser   browser operations      status         browser_*",
  "Computer  screen and input        status         computer_*",
  "Publish   review publication      github.com/x   publish_pr_review",
  "Net       egress hosts            *.example.com  (cross-cutting: raised alongside another subject)",
].join("\n");

/** Stand-in for the outside world. Nothing here touches the real machine. */
function fakeDeps(over: Partial<DoctorDeps> & { results?: Record<string, RunResult> } = {}): DoctorDeps {
  const results: Record<string, RunResult> = {
    docker: { ok: true, stdout: "29.1.0|/var/lib/docker\n" },
    tirion: { ok: true, stdout: "tirion 0.5.0\n" },
    "tirion permissions": { ok: true, stdout: TOOLS_TABLE },
    "tirion auth": { ok: true, stdout: "anthropic   -  not configured\nclaude-plan   ✓  ok   Claude Code\n" },
    ...over.results,
  };
  return {
    nodeVersion: "v22.18.0",
    env: { SONAR_TOKEN: "secret-value-123" },
    run: async (command, args) => results[`${command} ${args[0]}`] ?? results[command] ?? { ok: false, stdout: "" },
    freeBytes: async () => MIN_FREE_BYTES * 2,
    portState: async () => ({ state: "free" }),
    ...over,
  };
}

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

describe("checkNode", () => {
  it.each([
    ["v22.18.0", true],
    ["v22.17.9", false],
    ["v24.0.0", true],
    ["v20.19.0", false],
  ])("%s -> %s", (version, ok) => {
    expect(checkNode(version).ok).toBe(ok);
  });
});

describe("checkSonarToken", () => {
  it("treats empty and blank tokens as missing", () => {
    expect(checkSonarToken({}).ok).toBe(false);
    expect(checkSonarToken({ SONAR_TOKEN: "  " }).ok).toBe(false);
    expect(checkSonarToken({ SONAR_TOKEN: "x" }).ok).toBe(true);
  });
});

describe("checkTirionSignIn", () => {
  it.each([
    ["ASCII", "claude_code            + ok              Claude Code  -        -"],
    ["check mark", "claude_code            ✓ ok              Claude Code  -        -"],
  ])("accepts the %s ok mark", async (_mark, line) => {
    const deps = fakeDeps({
      results: { "tirion auth": { ok: true, stdout: `anthropic   -  not configured\n${line}\n` } },
    });
    expect(await checkTirionSignIn(deps)).toEqual({
      name: "tirion sign-in",
      ok: true,
      detail: "signed in (claude_code)",
    });
  });

  it("fails when no provider is ok", async () => {
    const deps = fakeDeps({ results: { "tirion auth": { ok: true, stdout: "anthropic   -  not configured\n" } } });
    expect((await checkTirionSignIn(deps)).ok).toBe(false);
  });
});

describe("runDoctor", () => {
  it("is ready when everything is present, and measures the docker drive", async () => {
    const seen: string[] = [];
    const deps = fakeDeps({
      freeBytes: async (path) => {
        seen.push(path);
        return MIN_FREE_BYTES;
      },
    });
    const checks = await runDoctor(deps, "/work");
    expect(checks.map((c) => c.name)).toEqual([
      "node",
      "docker",
      "tirion",
      "tirion deny list",
      "tirion sign-in",
      "SONAR_TOKEN",
      "OMEGA_STORE_KEY",
      "model key",
      "model budget",
      "Future AGI tracing",
      "port",
      "disk",
    ]);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.find((c) => c.name === "tirion deny list")?.detail).toContain("shell denied");
    expect(checks.find((c) => c.name === "tirion sign-in")?.detail).toBe("signed in (claude-plan)");
    expect(checks.find((c) => c.name === "Future AGI tracing")?.detail).toBe("off (FI_API_KEY/FI_SECRET_KEY not set)");
    expect(seen.at(-1)).toBe("/var/lib/docker");
  });

  it("falls back to the working directory when the docker root is not a host path", async () => {
    const deps = fakeDeps({
      freeBytes: async (path) => {
        if (path === "/var/lib/docker") throw new Error("ENOENT");
        return MIN_FREE_BYTES;
      },
    });
    const disk = (await runDoctor(deps, "/work")).find((c) => c.name === "disk");
    expect(disk?.detail).toContain("/work");
  });

  it("reports each missing piece", async () => {
    const deps = fakeDeps({
      nodeVersion: "v20.0.0",
      env: {},
      results: {
        docker: { ok: false, stdout: "" },
        tirion: { ok: false, stdout: "" },
        "tirion permissions": { ok: false, stdout: "" },
        "tirion auth": { ok: false, stdout: "" },
      },
      freeBytes: async () => MIN_FREE_BYTES - 1,
    });
    const checks = await runDoctor(deps, "/work");
    expect(checks.filter((c) => !c.ok).map((c) => c.name)).toEqual([
      "node",
      "docker",
      "tirion",
      "tirion deny list",
      "tirion sign-in",
      "SONAR_TOKEN",
      "disk",
    ]);
    expect(checks.find((c) => c.name === "OMEGA_STORE_KEY")).toMatchObject({ ok: true, warn: true });
    expect(checks.find((c) => c.name === "model key")).toMatchObject({ ok: true, warn: true });
  });

  it("reports an unreadable disk", async () => {
    const deps = fakeDeps({
      freeBytes: async () => {
        throw new Error("EACCES");
      },
    });
    const disk = (await runDoctor(deps, "/work")).find((c) => c.name === "disk");
    expect(disk).toMatchObject({ ok: false, detail: "cannot read free space at /work" });
  });
});

describe("postdated doctor", () => {
  it("exits 0 when ready and never prints the token", async () => {
    const io = capture();
    expect(await main(["doctor"], io, fakeDeps(), "/work")).toBe(0);
    expect(io.text).toContain("ready");
    expect(io.text).not.toContain("secret-value-123");
  });

  it("exits 1 when not ready", async () => {
    const io = capture();
    expect(await main(["doctor"], io, fakeDeps({ env: {} }), "/work")).toBe(1);
    expect(io.text).toMatch(/FAIL\s+SONAR_TOKEN/);
    expect(io.text).toContain("not ready");
  });
});

describe("cli", () => {
  it("prints usage for help and for no command", async () => {
    const io = capture();
    expect(await main(["--help"], io)).toBe(0);
    expect(io.text).toContain("doctor");
    expect(await main([], capture())).toBe(1);
  });

  it("rejects unknown commands", async () => {
    const io = capture();
    expect(await main(["fly"], io)).toBe(1);
    expect(io.text).toContain("Unknown command: fly");
  });
});

describe("formatChecks", () => {
  it("aligns names", () => {
    const text = formatChecks([
      { name: "a", ok: true, detail: "x" },
      { name: "long", ok: false, detail: "y" },
    ]);
    expect(text).toBe("ok    a     x\nFAIL  long  y\nnot ready\n");
  });
});

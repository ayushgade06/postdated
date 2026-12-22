import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_ALLOWED_PATHS,
  installRunsScripts,
  isLocalOrigin,
  loadConfig,
  localDir,
  parseConfig,
} from "../src/config.js";

const repoConfig = fileURLToPath(new URL("../postdated.config.json", import.meta.url));

const local = {
  id: "gym-pass",
  origin: "local:samples/gym-pass",
  licence: "Apache-2.0",
  baseImage: "node:22-bookworm",
  install: "true",
  test: "node --test --test-reporter=junit --test-reporter-destination=$PD_JUNIT {files}",
};

function withTarget(over: Record<string, unknown>) {
  return { targets: [{ ...local, ...over }] };
}

function errorOf(raw: unknown): string {
  try {
    parseConfig(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig", () => {
  it("loads the repository's own config with defaults filled in", () => {
    const { config, baseDir } = loadConfig(repoConfig);
    expect(config.targets.map((t) => t.id)).toEqual(["gym-pass", "harmonic-beacon", "project-room"]);
    expect(config.dataDir).toBe("runs");
    expect(config.limits).toEqual({
      hours: 10,
      tirionRuns: 25,
      triesPerBomb: 3,
      maxChangedLines: 80,
      minFreeGb: 3,
      workers: 2,
      rebisectMinutes: 10,
      modelBudgetUsd: 1.5,
    });
    expect(config.model).toBe("anthropic:claude-sonnet-5-5");
    expect(config.port).toBe(2027);
    expect(config.targets.map((t) => [t.mirrorRepo, t.sonarKey])).toEqual([
      ["ayushgade06/pd-gym-pass-2", "ayushgade06_pd-gym-pass-2"],
      ["ayushgade06/pd-harmonic-beacon-webapp", "ayushgade06_pd-harmonic-beacon-webapp"],
      ["ayushgade06/pd-project-room-2", "ayushgade06_pd-project-room-2"],
    ]);
    const gym = config.targets[0];
    expect(gym).toMatchObject({
      timeZone: "UTC",
      clock: "frozen",
      runner: "docker",
      cpus: 2,
      memory: "1g",
      timeoutSeconds: 300,
      user: "1000:1000",
      allowScripts: false,
      allowedPaths: DEFAULT_ALLOWED_PATHS,
    });
    expect(baseDir).toBe(fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, ""));
  });

  it("reports an unreadable file and broken JSON", () => {
    expect(() => loadConfig("does-not-exist.json")).toThrow(/Cannot read config file/);
    expect(() => loadConfig("x.json", () => "{ nope")).toThrow(/not valid JSON/);
  });
});

describe("parseConfig rejects", () => {
  it("an unknown field, naming it", () => {
    expect(errorOf(withTarget({ colour: "red" }))).toMatch(/targets\.0: .*colour/);
    expect(errorOf({ ...withTarget({}), extra: 1 })).toMatch(/extra/);
    expect(errorOf({ ...withTarget({}), limits: { hours: 1, naps: 2 } })).toMatch(/limits: .*naps/);
  });

  it.each(["Gym", "gym pass", "", "a".repeat(41), "gym_pass"])("a bad id %j", (id) => {
    expect(errorOf(withTarget({ id }))).toMatch(/targets\.0\.id/);
  });

  it.each([
    "npm ci",
    "npm install",
    "npm i && npm run build",
    "true; npm ci",
    "npm ci --ignore-scripts && npm install",
  ])("an install running scripts: %s", (install) => {
    expect(errorOf(withTarget({ install }))).toMatch(/targets\.0\.install: .*--ignore-scripts/);
  });

  it("allowScripts without a reason", () => {
    expect(errorOf(withTarget({ install: "npm ci", allowScripts: true }))).toMatch(/allowScriptsReason/);
  });

  it.each([
    "http://github.com/a/b.git",
    "git@github.com:a/b.git",
    "local:/abs",
    "local:../up",
    "local:C:/x",
    "file:///x",
  ])("a bad origin %s", (origin) => {
    expect(errorOf(withTarget({ origin, commit: "abcdef1" }))).toMatch(/origin/);
  });

  it("a git origin without a commit, and a commit that is not hex", () => {
    expect(errorOf(withTarget({ origin: "https://github.com/a/b.git" }))).toMatch(/commit: required/);
    expect(errorOf(withTarget({ origin: "https://github.com/a/b.git", commit: "main" }))).toMatch(/hex/);
  });

  it("a test command that does not write to $PD_JUNIT", () => {
    expect(errorOf(withTarget({ test: "npm test" }))).toMatch(/PD_JUNIT/);
  });

  it("bad enums, zone, memory and user", () => {
    expect(errorOf(withTarget({ clock: "slow" }))).toMatch(/clock/);
    expect(errorOf(withTarget({ runner: "vm" }))).toMatch(/runner/);
    expect(errorOf(withTarget({ timeZone: "Mars/Olympus" }))).toMatch(/time zone/);
    expect(errorOf(withTarget({ memory: "lots" }))).toMatch(/memory/);
    expect(errorOf(withTarget({ user: "root" }))).toMatch(/uid:gid/);
  });

  it("no targets and duplicate ids", () => {
    expect(errorOf({ targets: [] })).toMatch(/targets/);
    expect(errorOf({ targets: [local, local] })).toMatch(/duplicate id gym-pass/);
    expect(errorOf(null)).toMatch(/\(root\)/);
  });
});

describe("parseConfig accepts", () => {
  it("npm with --ignore-scripts, and npm with allowScripts and a reason", () => {
    expect(() => parseConfig(withTarget({ install: "npm ci --ignore-scripts" }))).not.toThrow();
    expect(() =>
      parseConfig(withTarget({ install: "npm ci", allowScripts: true, allowScriptsReason: "needs prisma" })),
    ).not.toThrow();
  });
});

describe("origin helpers", () => {
  it("tells local origins apart and returns the dir", () => {
    expect(isLocalOrigin("local:samples/x")).toBe(true);
    expect(isLocalOrigin("https://x/y")).toBe(false);
    expect(localDir("local:samples/x")).toBe("samples/x");
  });

  it("installRunsScripts only flags npm installs", () => {
    expect(installRunsScripts("pip install -r requirements.txt")).toBe(false);
    expect(installRunsScripts("npm run build")).toBe(false);
    expect(installRunsScripts("npm ci")).toBe(true);
  });
});

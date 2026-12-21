import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export const DEFAULT_CONFIG_FILE = "postdated.config.json";

export const DEFAULT_ALLOWED_PATHS = ["test/**", "tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*"];

export class ConfigError extends Error {
  override name = "ConfigError";
}

const LOCAL_ORIGIN = /^local:(?!\/)(?![A-Za-z]:)([^\\]+)$/;
const GIT_ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~/-]+$/;

export function isLocalOrigin(origin: string): boolean {
  return origin.startsWith("local:");
}

/** The directory of a `local:` origin, relative to the config file. */
export function localDir(origin: string): string {
  return origin.slice("local:".length);
}

function validOrigin(origin: string): boolean {
  const local = LOCAL_ORIGIN.exec(origin);
  if (local) return !(local[1] as string).split("/").includes("..");
  return GIT_ORIGIN.test(origin);
}

function validTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * True when one of the commands in `install` runs `npm ci` or `npm install`
 * without `--ignore-scripts`, so package lifecycle scripts would run.
 */
export function installRunsScripts(install: string): boolean {
  return install
    .split(/&&|\|\||[;|\n]/)
    .some((part) => /\bnpm\s+(ci|install|i)\b/.test(part) && !/(^|\s)--ignore-scripts(\s|$)/.test(part));
}

const targetSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/, "must be 1-40 of a-z, 0-9 and -"),
    origin: z.string().refine(validOrigin, "must be an https:// git URL or local:<relative dir>"),
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/, "must be a hex commit")
      .optional(),
    licence: z.string().min(1),
    baseImage: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/, "must be a docker image reference"),
    install: z.string().min(1),
    allowScripts: z.boolean().default(false),
    allowScriptsReason: z.string().min(1).optional(),
    test: z
      .string()
      .min(1)
      .refine((t) => /\$\{?PD_JUNIT\b/.test(t), "must write JUnit XML to $PD_JUNIT"),
    testFiles: z.string().default(""),
    timeZone: z.string().refine(validTimeZone, "unknown time zone").default("UTC"),
    clock: z.enum(["frozen", "running"]).default("frozen"),
    runner: z.enum(["docker", "process"]).default("docker"),
    cpus: z.number().positive().max(64).default(2),
    memory: z
      .string()
      .regex(/^\d+[kmg]?$/, "must look like 2g or 512m")
      .default("2g"),
    timeoutSeconds: z.number().int().positive().max(86_400).default(300),
    user: z
      .string()
      .regex(/^\d+:\d+$/, "must be uid:gid")
      .default("1000:1000"),
    allowedPaths: z.array(z.string().min(1)).default(DEFAULT_ALLOWED_PATHS),
    /** `owner/name` on GitHub: required for fixing; a target without one is diagnosed but not fixed. */
    mirrorRepo: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must be owner/name")
      .optional(),
    sonarKey: z.string().min(1).optional(),
    /** SonarQube Cloud organization; the owner of `mirrorRepo` when unset. */
    sonarOrg: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+$/, "must be an organization key")
      .optional(),
  })
  .superRefine((t, ctx) => {
    if (!isLocalOrigin(t.origin) && !t.commit) {
      ctx.addIssue({ code: "custom", path: ["commit"], message: "required for a git origin" });
    }
    if (!t.allowScripts && installRunsScripts(t.install)) {
      ctx.addIssue({
        code: "custom",
        path: ["install"],
        message: "runs npm ci/install without --ignore-scripts; add it, or set allowScripts with a reason",
      });
    }
    if (t.allowScripts && !t.allowScriptsReason) {
      ctx.addIssue({ code: "custom", path: ["allowScriptsReason"], message: "required when allowScripts is true" });
    }
  });

const limitsSchema = z.strictObject({
  hours: z.number().positive().default(8),
  tirionRuns: z.number().int().nonnegative().default(25),
  triesPerBomb: z.number().int().positive().default(3),
  maxChangedLines: z.number().int().positive().default(80),
  minFreeGb: z.number().nonnegative().default(3),
  workers: z.number().int().positive().max(32).default(2),
  /** Real minutes between the first and the second bisect of a bomb. */
  rebisectMinutes: z.number().nonnegative().max(1_440).default(10),
  /** All-time spend on model calls (Detective) in USD; at or above it no model call is made. */
  modelBudgetUsd: z.number().nonnegative().default(1.5),
});

export const DEFAULT_MODEL = "anthropic:claude-sonnet-5-5";

/** Outside this repo, so Tirion never reads Postdated's own rules. */
export function defaultWorkDir(): string {
  return join(tmpdir(), "postdated-work");
}

/** The config's `workDir` (relative to the config file), else the default in the OS temp folder. */
export function workDirOf(config: { workDir?: string | undefined }, baseDir: string): string {
  return config.workDir ? resolve(baseDir, config.workDir) : defaultWorkDir();
}

export const DEFAULT_PORT = 2027;

export const configSchema = z
  .strictObject({
    targets: z.array(targetSchema).min(1),
    dataDir: z.string().min(1).default("runs"),
    /** One data folder, one port: the port is the lock that keeps a second crew out. */
    port: z.number().int().min(1).max(65_535).default(DEFAULT_PORT),
    limits: limitsSchema.prefault({}),
    /** The Detective's model, as `vendor:model`. */
    model: z
      .string()
      .regex(/^[a-z0-9-]+:[A-Za-z0-9._/-]+$/, "must be vendor:model")
      .default(DEFAULT_MODEL),
    /** Absolute path of tirion.exe; otherwise it is looked up on PATH. */
    tirionPath: z.string().min(1).optional(),
    /** Where mirrors are cloned and worktrees made; relative paths are relative to the config file. */
    workDir: z.string().min(1).optional(),
    /** Give Tirion read-only access to SonarQube's MCP server during its fix runs. */
    sonarMcp: z.boolean().default(true),
  })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    c.targets.forEach((t, i) => {
      if (seen.has(t.id)) ctx.addIssue({ code: "custom", path: ["targets", i, "id"], message: `duplicate id ${t.id}` });
      seen.add(t.id);
    });
  });

export type Config = z.output<typeof configSchema>;
export type Target = Config["targets"][number];

export interface LoadedConfig {
  config: Config;
  /** Directory of the config file: `local:` origins and `dataDir` are relative to it. */
  baseDir: string;
}

/** Validates already-parsed JSON. Every problem is named with its field path. */
export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(raw);
  if (result.success) return result.data;
  const lines = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  throw new ConfigError(`Invalid config:\n  ${lines.join("\n  ")}`);
}

export function loadConfig(
  file: string = DEFAULT_CONFIG_FILE,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): LoadedConfig {
  const path = resolve(file);
  let text: string;
  try {
    text = readFile(path);
  } catch {
    throw new ConfigError(`Cannot read config file ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`Config file ${path} is not valid JSON: ${(error as Error).message}`);
  }
  return { config: parseConfig(raw), baseDir: dirname(path) };
}

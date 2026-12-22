import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Target } from "./config.js";
import { git, type OnLockRemoved, tryGit } from "./gitlock.js";
import type { BombRow, BombStatus, Ledger } from "./ledger.js";
import type { RunFn } from "./targets.js";

export const SONAR_URL = "https://sonarcloud.io";
export const SONAR_TIMEOUT_MS = 20_000;
export const BOMBS_FILE = ".postdated/bombs.json";
export const RULE_ID = "time-bomb";
export const ENGINE_ID = "postdated";
/** How SonarQube names an external rule: `external_<engine>:<rule>`. */
export const SONAR_RULE = `external_${ENGINE_ID}:${RULE_ID}`;
export const SYNC_MESSAGE = "Update Postdated time-bomb report";
/** How long a pull request's analysis is waited for before the gate counts as not reached. */
export const GATE_WAIT_MS = 30 * 60_000;

export class SonarError extends Error {
  override name = "SonarError";
}

// ---------------------------------------------------------------- the report file

/** Confirmed or later, and not merged or dismissed: these bombs are open issues. */
const REPORTED: ReadonlySet<BombStatus> = new Set([
  "confirmed",
  "diagnosed",
  "fixing",
  "gated",
  "parked",
  "needs_human",
]);

export function bombMessage(bomb: Pick<BombRow, "id" | "break_utc">, tests: number): string {
  return `Time bomb: fails from ${bomb.break_utc} (${tests} ${tests === 1 ? "test" : "tests"}). Postdated bomb ${bomb.id}`;
}

export interface BombsReport {
  rules: {
    id: string;
    name: string;
    description: string;
    engineId: string;
    cleanCodeAttribute: string;
    impacts: { softwareQuality: string; severity: string }[];
  }[];
  issues: {
    ruleId: string;
    primaryLocation: { message: string; filePath: string; textRange: { startLine: number } };
  }[];
}

/** SonarQube's generic issue format: one rule, one issue per open bomb. Bombs with no known file are left out. */
export function bombsReport(ledger: Ledger, targetId: string): { report: BombsReport; unplaced: string[] } {
  const issues: BombsReport["issues"] = [];
  const unplaced: string[] = [];
  for (const bomb of ledger.bombsOfTarget(targetId)) {
    if (!REPORTED.has(bomb.status)) continue;
    const tests = ledger.testsOfBomb(bomb.id);
    const firstFile = [...ledger.filesOf(targetId, tests).values()].sort((a, b) => a.localeCompare(b))[0];
    const filePath = bomb.file ?? firstFile;
    if (!filePath) {
      unplaced.push(bomb.id);
      continue;
    }
    const line = bomb.file && bomb.line && bomb.line > 0 ? bomb.line : 1;
    issues.push({
      ruleId: RULE_ID,
      primaryLocation: { message: bombMessage(bomb, tests.length), filePath, textRange: { startLine: line } },
    });
  }
  const report: BombsReport = {
    rules: [
      {
        id: RULE_ID,
        name: "Time bomb",
        description: "A test that passes today fails from a fixed instant in the future. Found by Postdated.",
        engineId: ENGINE_ID,
        cleanCodeAttribute: "LOGICAL",
        impacts: [{ softwareQuality: "RELIABILITY", severity: "HIGH" }],
      },
    ],
    issues,
  };
  return { report, unplaced };
}

export interface SyncInput {
  run: RunFn;
  ledger: Ledger;
  target: Target;
  workDir: string;
  /** The mirror's clone URL. */
  url: string;
  /** Told of each stale git lock that was removed. */
  onLock?: OnLockRemoved;
}

export type SyncOutcome = { kind: "unchanged" | "pushed"; unplaced: string[] };

/**
 * Rewrites `.postdated/bombs.json` on the mirror's `main` from the ledger and pushes it. Idempotent: an
 * unchanged report makes no commit. A push that loses a race with another push is tried once more.
 */
export async function syncBombsFile(i: SyncInput): Promise<SyncOutcome> {
  const home = join(i.workDir, i.target.id);
  const repo = join(home, "repo");
  const tree = join(home, "main");
  mkdirSync(home, { recursive: true });
  const { report, unplaced } = bombsReport(i.ledger, i.target.id);
  const text = `${JSON.stringify(report, null, 2)}\n`;
  const exists = await tryGit(i.run, repo, ["rev-parse", "--git-dir"], i.onLock);
  if (exists.code === 0) await git(i.run, repo, ["fetch", "--prune", "origin"], i.onLock);
  else await git(i.run, home, ["clone", "--quiet", i.url, repo], i.onLock);
  const hasTree = await tryGit(i.run, tree, ["rev-parse", "--git-dir"], i.onLock);
  if (hasTree.code !== 0) {
    await git(i.run, repo, ["worktree", "prune"], i.onLock);
    await git(i.run, repo, ["worktree", "add", "--force", "--detach", tree, "origin/main"], i.onLock);
  }
  const inTree = (args: string[]) => git(i.run, tree, args, i.onLock);
  for (let round = 0; round < 2; round++) {
    if (round > 0) await inTree(["fetch", "--prune", "origin"]);
    await inTree(["reset", "--hard", "--quiet", "origin/main"]);
    const file = join(tree, BOMBS_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    if ((await inTree(["status", "--porcelain", "--", BOMBS_FILE])).trim() === "") {
      return { kind: "unchanged", unplaced };
    }
    await inTree(["add", "--", BOMBS_FILE]);
    await inTree(["commit", "--quiet", "-m", SYNC_MESSAGE]);
    const pushed = await tryGit(i.run, tree, ["push", "--quiet", "origin", "HEAD:refs/heads/main"], i.onLock);
    if (pushed.code === 0) return { kind: "pushed", unplaced };
  }
  throw new Error("git push of the time-bomb report was rejected twice");
}

// ---------------------------------------------------------------- the web API

export interface SonarClient {
  get(path: string, params: Record<string, string>): Promise<unknown>;
}

export type FetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

/** A read-only SonarQube Cloud client; every request has a timeout. The token never leaves the header. */
export function sonarClient(o: {
  token: string | undefined;
  fetch?: FetchFn;
  baseUrl?: string;
  timeoutMs?: number;
}): SonarClient {
  const doFetch = o.fetch ?? (globalThis.fetch as unknown as FetchFn);
  const base = o.baseUrl ?? SONAR_URL;
  return {
    get: async (path, params) => {
      if (!o.token) throw new SonarError("SONAR_TOKEN is not set");
      const url = `${base}${path}?${new URLSearchParams(params).toString()}`;
      let response: Awaited<ReturnType<FetchFn>>;
      try {
        response = await doFetch(url, {
          headers: { Authorization: `Bearer ${o.token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(o.timeoutMs ?? SONAR_TIMEOUT_MS),
        });
      } catch (error) {
        throw new SonarError(
          `${path}: ${(error as Error).name === "TimeoutError" ? "timed out" : (error as Error).message}`,
        );
      }
      if (response.status < 200 || response.status >= 300) throw new SonarError(`${path}: HTTP ${response.status}`);
      try {
        return await response.json();
      } catch {
        throw new SonarError(`${path}: not JSON`);
      }
    },
  };
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new SonarError(`unexpected ${what} answer: ${r.error.issues[0]?.message ?? "invalid"}`);
  return r.data;
}

const issueSchema = z.looseObject({
  key: z.string(),
  rule: z.string(),
  component: z.string(),
  message: z.string().default(""),
  line: z.number().optional(),
  status: z.string().optional(),
  resolution: z.string().optional(),
  issueStatus: z.string().optional(),
});
const issuesSchema = z.looseObject({ issues: z.array(issueSchema) });
export type SonarIssue = z.infer<typeof issueSchema>;

const BOMB_IN_MESSAGE = /Postdated bomb (b[0-9a-f]{6})\b/;

/** The open time-bomb issues of a project, by bomb id. */
export async function bombIssueKeys(c: SonarClient, projectKey: string): Promise<Map<string, string>> {
  const body = parse(
    issuesSchema,
    await c.get("/api/issues/search", { componentKeys: projectKey, rules: SONAR_RULE, resolved: "false", ps: "500" }),
    "issues",
  );
  const out = new Map<string, string>();
  for (const issue of body.issues) {
    const id = BOMB_IN_MESSAGE.exec(issue.message)?.[1];
    if (id && !out.has(id)) out.set(id, issue.key);
  }
  return out;
}

/** One issue's status (`OPEN`, `CLOSED`, ...), or undefined when SonarQube no longer has it. */
export async function issueStatus(c: SonarClient, key: string): Promise<SonarIssue | undefined> {
  const body = parse(issuesSchema, await c.get("/api/issues/search", { issues: key, ps: "1" }), "issues");
  return body.issues[0];
}

/** Stores the issue key of every bomb of the target SonarQube shows; returns how many are linked. */
export async function linkBombIssues(c: SonarClient, ledger: Ledger, target: Target, at: string): Promise<number> {
  if (!target.sonarKey) return 0;
  const keys = await bombIssueKeys(c, target.sonarKey);
  let linked = 0;
  for (const bomb of ledger.bombsOfTarget(target.id)) {
    const key = keys.get(bomb.id);
    if (!key) continue;
    linked++;
    if (bomb.sonar_issue !== key) ledger.updateBomb(bomb.id, { sonar_issue: key }, at);
  }
  return linked;
}

const pullsSchema = z.looseObject({
  pullRequests: z.array(
    z.looseObject({
      key: z.string(),
      analysisDate: z.string().optional(),
      commit: z.looseObject({ sha: z.string() }).optional(),
      status: z.looseObject({ qualityGateStatus: z.string().optional() }).optional(),
    }),
  ),
});

const gateSchema = z.looseObject({
  projectStatus: z.looseObject({
    status: z.string(),
    conditions: z
      .array(
        z.looseObject({
          status: z.string(),
          metricKey: z.string(),
          comparator: z.string().optional(),
          errorThreshold: z.string().optional(),
          actualValue: z.string().optional(),
        }),
      )
      .default([]),
  }),
});

export type PullGate = { kind: "pending"; reason: string } | { kind: "pass" } | { kind: "fail"; reasons: string[] };

function fileOf(component: string, projectKey: string): string {
  return component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : component;
}

/**
 * One look at a pull request's quality gate. `pending` until SonarQube has analysed `headSha`. `OK` passes;
 * anything else fails, with the failed conditions and the new issues as plain reasons.
 */
export async function pullRequestGate(
  c: SonarClient,
  projectKey: string,
  pullRequest: number,
  headSha: string,
): Promise<PullGate> {
  const pulls = parse(
    pullsSchema,
    await c.get("/api/project_pull_requests/list", { project: projectKey }),
    "pull requests",
  );
  const pr = pulls.pullRequests.find((p) => p.key === String(pullRequest));
  if (!pr) return { kind: "pending", reason: "SonarQube has no analysis of the pull request yet" };
  // Only an analysis of this very commit counts: a pull request's older green gate is not this try's.
  if (!pr.commit?.sha) return { kind: "pending", reason: "SonarQube names no commit for its analysis" };
  if (pr.commit.sha !== headSha) {
    return { kind: "pending", reason: `SonarQube analysed ${pr.commit.sha.slice(0, 7)}, not ${headSha.slice(0, 7)}` };
  }
  const status = parse(
    gateSchema,
    await c.get("/api/qualitygates/project_status", { projectKey, pullRequest: String(pullRequest) }),
    "quality gate",
  ).projectStatus;
  if (status.status === "OK") return { kind: "pass" };
  const reasons: string[] = [];
  if (status.status === "NONE") reasons.push("G7: the pull request has no SonarQube quality gate");
  for (const cond of status.conditions) {
    if (cond.status !== "ERROR") continue;
    reasons.push(conditionReason(cond));
  }
  const issues = parse(
    issuesSchema,
    await c.get("/api/issues/search", {
      componentKeys: projectKey,
      pullRequest: String(pullRequest),
      resolved: "false",
      ps: "100",
    }),
    "issues",
  );
  for (const i of issues.issues) {
    reasons.push(`G7: new issue ${i.rule} at ${fileOf(i.component, projectKey)}:${i.line ?? 1}: ${i.message}`);
  }
  if (reasons.length === 0) reasons.push(`G7: quality gate is ${status.status}`);
  return { kind: "fail", reasons };
}

/** One failed gate condition as feedback; the threshold part leaves out what SonarQube did not send. */
export function conditionReason(cond: {
  metricKey: string;
  actualValue?: string | null | undefined;
  comparator?: string | null | undefined;
  errorThreshold?: string | null | undefined;
}): string {
  const threshold = [cond.comparator, cond.errorThreshold].filter((p) => p !== undefined && p !== null && p !== "");
  return `G7: quality gate condition ${cond.metricKey} failed: ${cond.actualValue ?? "?"} (${threshold.join(" ")})`;
}

/** The pause before the next look: grows with the time already waited, from 15 s up to 5 min. */
export function nextPauseMs(waitedMs: number): number {
  return Math.min(5 * 60_000, Math.max(15_000, Math.round(waitedMs / 3)));
}

/** Looks until the analysis of `headSha` is there, with growing pauses, up to `GATE_WAIT_MS`. */
export async function waitForPullRequestGate(
  c: SonarClient,
  o: {
    projectKey: string;
    pullRequest: number;
    headSha: string;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
  },
  maxMs = GATE_WAIT_MS,
): Promise<PullGate | { kind: "not_reached"; reason: string }> {
  const start = o.now();
  for (;;) {
    let gate: PullGate;
    try {
      gate = await pullRequestGate(c, o.projectKey, o.pullRequest, o.headSha);
    } catch (error) {
      gate = { kind: "pending", reason: (error as Error).message };
    }
    if (gate.kind !== "pending") return gate;
    const waited = o.now() - start;
    if (waited >= maxMs) return { kind: "not_reached", reason: `gate not reached: ${gate.reason}` };
    await o.sleep(Math.min(nextPauseMs(waited), maxMs - waited));
  }
}

// ---------------------------------------------------------------- Tirion's read-only access

export const SONAR_MCP_URL = "https://api.sonarcloud.io/mcp";
export const SONAR_MCP_TOOLS = ["get_project_quality_gate_status", "search_sonar_issues_in_projects"] as const;
/** The variable that carries the token into one Tirion run (passed by name, never by value). */
export const SONAR_TOKEN_VAR = "SONAR_TOKEN";

/** `--mcp-config` for one run: SonarQube's MCP server, two read tools allowed, nothing else. */
export function sonarMcpConfig(org: string): string {
  return JSON.stringify({
    sonarqube: {
      transport: "http",
      url: SONAR_MCP_URL,
      bearer_token_env_var: SONAR_TOKEN_VAR,
      http_headers: { SONARQUBE_ORG: org },
      enabled_tools: [...SONAR_MCP_TOOLS],
      permissions: { default: "Allow" },
      required: true,
    },
  });
}

/** The SonarQube organization of a target: its `sonarOrg`, else the owner of its mirror. */
export function sonarOrgOf(target: Pick<Target, "sonarOrg" | "mirrorRepo">): string | undefined {
  return target.sonarOrg ?? target.mirrorRepo?.split("/")[0];
}

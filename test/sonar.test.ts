import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { openLedger } from "../src/ledger.js";
import {
  bombIssueKeys,
  bombMessage,
  bombsReport,
  conditionReason,
  GATE_WAIT_MS,
  issueStatus,
  linkBombIssues,
  nextPauseMs,
  pullRequestGate,
  SONAR_RULE,
  SonarError,
  sonarClient,
  sonarMcpConfig,
  sonarOrgOf,
  waitForPullRequestGate,
} from "../src/sonar.js";

describe("conditionReason", () => {
  it("writes comparator and threshold, and leaves out the missing ones without a stray space", () => {
    expect(conditionReason({ metricKey: "m", actualValue: "3", comparator: "GT", errorThreshold: "1" })).toBe(
      "G7: quality gate condition m failed: 3 (GT 1)",
    );
    expect(conditionReason({ metricKey: "m", actualValue: "3", comparator: "GT" })).toBe(
      "G7: quality gate condition m failed: 3 (GT)",
    );
    expect(conditionReason({ metricKey: "m", errorThreshold: "1" })).toBe("G7: quality gate condition m failed: ? (1)");
    expect(conditionReason({ metricKey: "m", comparator: "", errorThreshold: null })).toBe(
      "G7: quality gate condition m failed: ? ()",
    );
  });

  it("keeps whitespace inside the actual value (no regex over the whole text)", () => {
    expect(conditionReason({ metricKey: "m", actualValue: "a  )", comparator: "LT", errorThreshold: "2" })).toBe(
      "G7: quality gate condition m failed: a  ) (LT 2)",
    );
  });
});

type Route = (params: URLSearchParams) => { status?: number; body?: unknown; hang?: boolean };

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A stand-in SonarQube: routes by path, records every request and its Authorization header. */
async function stand(routes: Record<string, Route>) {
  const seen: { path: string; params: URLSearchParams; auth: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    seen.push({ path: url.pathname, params: url.searchParams, auth: req.headers.authorization });
    const route = routes[url.pathname];
    const out = route ? route(url.searchParams) : { status: 404, body: {} };
    if (out.hang) return;
    res.writeHead(out.status ?? 200, { "content-type": "application/json" });
    res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? {}));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // A generous timeout: on a loaded host a local answer can take longer than a short one. Only the timeout
  // test below uses a short client of its own, against a route that never answers.
  return { client: sonarClient({ token: "test-token-123", baseUrl: base, timeoutMs: 10_000 }), seen, base };
}

const KEY = "ayushgade06_pd-gym-pass";
const pulls = (sha: string | undefined) => () => ({
  body: {
    pullRequests: sha === undefined ? [] : [{ key: "7", commit: { sha }, analysisDate: "2026-12-21T10:00:00Z" }],
  },
});

describe("the SonarQube pull-request gate (G7)", () => {
  it("passes on OK, with the token only in the Authorization header", async () => {
    const s = await stand({
      "/api/project_pull_requests/list": pulls("abc123"),
      "/api/qualitygates/project_status": () => ({ body: { projectStatus: { status: "OK", conditions: [] } } }),
    });
    expect(await pullRequestGate(s.client, KEY, 7, "abc123")).toEqual({ kind: "pass" });
    expect(s.seen.every((r) => r.auth === "Bearer test-token-123")).toBe(true);
    expect(s.seen.map((r) => r.params.toString()).join(" ")).not.toContain("test-token");
    expect(s.seen[1]?.params.get("pullRequest")).toBe("7");
  });

  it("fails on ERROR with the failed conditions and the new issues as feedback", async () => {
    const s = await stand({
      "/api/project_pull_requests/list": pulls("abc123"),
      "/api/qualitygates/project_status": () => ({
        body: {
          projectStatus: {
            status: "ERROR",
            conditions: [
              {
                status: "ERROR",
                metricKey: "new_reliability_rating",
                comparator: "GT",
                errorThreshold: "1",
                actualValue: "3",
              },
              { status: "OK", metricKey: "new_coverage" },
            ],
          },
        },
      }),
      "/api/issues/search": (p) => ({
        body: {
          issues:
            p.get("pullRequest") === "7"
              ? [
                  {
                    key: "AZ1",
                    rule: "javascript:S2871",
                    component: `${KEY}:test/pass.test.js`,
                    line: 9,
                    message: "Sort with a compare",
                  },
                ]
              : [],
        },
      }),
    });
    expect(await pullRequestGate(s.client, KEY, 7, "abc123")).toEqual({
      kind: "fail",
      reasons: [
        "G7: quality gate condition new_reliability_rating failed: 3 (GT 1)",
        "G7: new issue javascript:S2871 at test/pass.test.js:9: Sort with a compare",
      ],
    });
  });

  it("names a gate with no conditions and no issues", async () => {
    const s = await stand({
      "/api/project_pull_requests/list": pulls("abc123"),
      "/api/qualitygates/project_status": () => ({ body: { projectStatus: { status: "NONE" } } }),
      "/api/issues/search": () => ({ body: { issues: [] } }),
    });
    expect(await pullRequestGate(s.client, KEY, 7, "abc123")).toEqual({
      kind: "fail",
      reasons: ["G7: the pull request has no SonarQube quality gate"],
    });
  });

  it("waits while the analysis is late or of another commit, then reads it", async () => {
    let calls = 0;
    const s = await stand({
      "/api/project_pull_requests/list": () => {
        calls++;
        if (calls === 1) return pulls(undefined)();
        if (calls === 2) return pulls("old0000")();
        return pulls("abc123")();
      },
      "/api/qualitygates/project_status": () => ({ body: { projectStatus: { status: "OK" } } }),
    });
    const clock = { t: 0 };
    const pauses: number[] = [];
    const out = await waitForPullRequestGate(s.client, {
      projectKey: KEY,
      pullRequest: 7,
      headSha: "abc123",
      now: () => clock.t,
      sleep: async (ms) => {
        pauses.push(ms);
        clock.t += ms;
      },
    });
    expect(out).toEqual({ kind: "pass" });
    expect(pauses).toEqual([15_000, 15_000]);
  });

  it("never counts a green gate of another commit, or of an analysis that names no commit", async () => {
    const ok = () => ({ body: { projectStatus: { status: "OK", conditions: [] } } });
    const old = await stand({
      "/api/project_pull_requests/list": pulls("old0000"),
      "/api/qualitygates/project_status": ok,
    });
    expect(await pullRequestGate(old.client, KEY, 7, "abc1234")).toEqual({
      kind: "pending",
      reason: "SonarQube analysed old0000, not abc1234",
    });
    const bare = await stand({
      "/api/project_pull_requests/list": () => ({ body: { pullRequests: [{ key: "7" }] } }),
      "/api/qualitygates/project_status": ok,
    });
    expect(await pullRequestGate(bare.client, KEY, 7, "abc1234")).toEqual({
      kind: "pending",
      reason: "SonarQube names no commit for its analysis",
    });
    expect([...old.seen, ...bare.seen].some((r) => r.path === "/api/qualitygates/project_status")).toBe(false);
  });

  it("gives up after 30 minutes with growing pauses: gate not reached", async () => {
    const s = await stand({ "/api/project_pull_requests/list": pulls(undefined) });
    const clock = { t: 0 };
    const pauses: number[] = [];
    const out = await waitForPullRequestGate(s.client, {
      projectKey: KEY,
      pullRequest: 7,
      headSha: "abc123",
      now: () => clock.t,
      sleep: async (ms) => {
        pauses.push(ms);
        clock.t += ms;
      },
    });
    expect(out).toEqual({
      kind: "not_reached",
      reason: "gate not reached: SonarQube has no analysis of the pull request yet",
    });
    expect(pauses.reduce((a, b) => a + b, 0)).toBe(GATE_WAIT_MS);
    expect(pauses.at(-2)).toBeGreaterThan(pauses[0] as number);
    expect(nextPauseMs(0)).toBe(15_000);
    expect(nextPauseMs(GATE_WAIT_MS)).toBe(300_000);
  });

  it("turns HTTP errors, timeouts, bad JSON, bad shapes and a missing token into SonarError", async () => {
    const s = await stand({
      "/a": () => ({ status: 401 }),
      "/b": () => ({ hang: true }),
      "/c": () => ({ body: "not json" }),
      "/api/project_pull_requests/list": () => ({ body: { nope: 1 } }),
    });
    await expect(s.client.get("/a", {})).rejects.toThrow("/a: HTTP 401");
    const short = sonarClient({ token: "test-token-123", baseUrl: s.base, timeoutMs: 300 });
    await expect(short.get("/b", {})).rejects.toThrow("/b: timed out");
    await expect(s.client.get("/c", {})).rejects.toThrow("/c: not JSON");
    await expect(pullRequestGate(s.client, KEY, 7, "x")).rejects.toThrow(/unexpected pull requests answer/);
    await expect(sonarClient({ token: undefined, baseUrl: s.base }).get("/a", {})).rejects.toThrow(SonarError);
  });
});

describe("bombs as SonarQube issues", () => {
  const target = parseConfig({
    targets: [
      {
        id: "gym-pass",
        origin: "local:samples/gym-pass",
        licence: "Apache-2.0",
        baseImage: "node:22-bookworm",
        install: "true",
        test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
        mirrorRepo: "ayushgade06/pd-gym-pass",
        sonarKey: KEY,
      },
    ],
  }).targets[0] as ReturnType<typeof parseConfig>["targets"][number];

  function ledgerWithBombs() {
    const l = openLedger(":memory:");
    const save = (breakUtc: string, status: Parameters<typeof l.saveBomb>[0]["status"], tests: string[]) =>
      l.saveBomb({ shiftId: "s1", targetId: "gym-pass", breakUtc, status, tests, at: "2026-12-21T00:00:00Z" }).bomb;
    const pass = save("2027-03-14T09:30:00Z", "diagnosed", ["a current pass is valid"]);
    l.updateBomb(pass.id, { file: "test/pass.test.js", line: 7 }, "x");
    const renew = save("2027-03-01T00:00:00Z", "needs_human", ["an annual pass expires on the same day next year"]);
    l.recordProbe(
      {
        id: "p1",
        probe_key: "k1",
        shift_id: "s1",
        target_id: "gym-pass",
        tree_sha: "t",
        at_utc: "2027-03-01T00:00:00Z",
        purpose: "bisect",
        scope: "",
        repetition: 0,
        status: "fail",
        tests: 6,
        failed: 1,
        duration_ms: 1,
        clock_seen: null,
        container_id: null,
        started_at: "x",
        finished_at: "x",
      },
      [{ testId: "an annual pass expires on the same day next year", message: "m", file: "test/renew.test.js" }],
    );
    const nowhere = save("2027-10-30T01:00:00Z", "confirmed", ["tomorrow's class starts at the same London hour"]);
    save("2027-01-19T18:51:48Z", "dismissed", ["cache"]);
    const merged = save("2027-03-01T18:00:00Z", "merged", ["a recent visit is counted"]);
    save("2027-01-01T00:00:00Z", "suspected", ["card"]);
    return { l, pass, renew, nowhere, merged };
  }

  it("reports every confirmed or later bomb that is not merged or dismissed", () => {
    const { l, pass, renew, nowhere } = ledgerWithBombs();
    const { report, unplaced } = bombsReport(l, "gym-pass");
    expect(report.rules).toEqual([
      expect.objectContaining({
        id: "time-bomb",
        engineId: "postdated",
        cleanCodeAttribute: "LOGICAL",
        impacts: [{ softwareQuality: "RELIABILITY", severity: "HIGH" }],
      }),
    ]);
    expect(report.issues).toEqual([
      {
        ruleId: "time-bomb",
        primaryLocation: {
          message: `Time bomb: fails from 2027-03-01T00:00:00Z (1 test). Postdated bomb ${renew.id}`,
          filePath: "test/renew.test.js",
          textRange: { startLine: 1 },
        },
      },
      {
        ruleId: "time-bomb",
        primaryLocation: {
          message: `Time bomb: fails from 2027-03-14T09:30:00Z (1 test). Postdated bomb ${pass.id}`,
          filePath: "test/pass.test.js",
          textRange: { startLine: 7 },
        },
      },
    ]);
    expect(unplaced).toEqual([nowhere.id]);
    expect(bombMessage({ id: "b123456", break_utc: "x" }, 2)).toBe(
      "Time bomb: fails from x (2 tests). Postdated bomb b123456",
    );
  });

  it("finds the issue key of each bomb and stores it", async () => {
    const { l, pass, renew } = ledgerWithBombs();
    const s = await stand({
      "/api/issues/search": (p) => {
        if (p.get("issues"))
          return { body: { issues: [{ key: p.get("issues"), rule: SONAR_RULE, component: KEY, status: "CLOSED" }] } };
        return {
          body: {
            issues: [
              {
                key: "AZ-pass",
                rule: SONAR_RULE,
                component: `${KEY}:test/pass.test.js`,
                message: bombMessage(pass, 1),
              },
              { key: "AZ-other", rule: SONAR_RULE, component: KEY, message: "something else" },
            ],
          },
        };
      },
    });
    expect(await bombIssueKeys(s.client, KEY)).toEqual(new Map([[pass.id, "AZ-pass"]]));
    expect(s.seen[0]?.params.get("rules")).toBe("external_postdated:time-bomb");
    expect(s.seen[0]?.params.get("componentKeys")).toBe(KEY);
    expect(await linkBombIssues(s.client, l, target, "2026-12-21T00:00:00Z")).toBe(1);
    expect(l.getBomb(pass.id)?.sonar_issue).toBe("AZ-pass");
    expect(l.getBomb(renew.id)?.sonar_issue).toBeNull();
    expect((await issueStatus(s.client, "AZ-pass"))?.status).toBe("CLOSED");
    expect(await linkBombIssues(s.client, l, { ...target, sonarKey: undefined }, "x")).toBe(0);
  });
});

describe("Tirion's read-only SonarQube access", () => {
  it("allows the two read tools of SonarQube's MCP server, with the token named, never given", () => {
    expect(JSON.parse(sonarMcpConfig("ayushgade06"))).toEqual({
      sonarqube: {
        transport: "http",
        url: "https://api.sonarcloud.io/mcp",
        bearer_token_env_var: "SONAR_TOKEN",
        http_headers: { SONARQUBE_ORG: "ayushgade06" },
        enabled_tools: ["get_project_quality_gate_status", "search_sonar_issues_in_projects"],
        permissions: { default: "Allow" },
        required: true,
      },
    });
    expect(sonarOrgOf({ mirrorRepo: "ayushgade06/pd-gym-pass" })).toBe("ayushgade06");
    expect(sonarOrgOf({ mirrorRepo: "a/b", sonarOrg: "org" })).toBe("org");
  });
});

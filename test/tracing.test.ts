import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceEvent } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeTracing, ensureProjectName, jobSpan, tracedFileSink, tracingStatus } from "../src/tracing.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await closeTracing();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "pd-trace-"));
  dirs.push(d);
  return d;
}

describe("tracing status and project name", () => {
  it("is off without both keys and names the project when on", () => {
    expect(tracingStatus({})).toBe("off (FI_API_KEY/FI_SECRET_KEY not set)");
    expect(tracingStatus({ FI_API_KEY: "a" })).toBe("off (FI_API_KEY/FI_SECRET_KEY not set)");
    expect(tracingStatus({ FI_API_KEY: "a", FI_SECRET_KEY: "b", FI_PROJECT_NAME: "postdated" })).toBe(
      "on (project postdated)",
    );
    const env: Record<string, string | undefined> = {};
    ensureProjectName(env);
    expect(env.FI_PROJECT_NAME).toBe("postdated");
    const mine = { FI_PROJECT_NAME: "mine" };
    ensureProjectName(mine);
    expect(mine.FI_PROJECT_NAME).toBe("mine");
  });
});

describe("job spans", () => {
  it("records one started and one finished event per job, with ids and outcome only", async () => {
    const events: TraceEvent[] = [];
    let t = 1_000;
    const value = await jobSpan(
      { record: (e) => void events.push(e) },
      { kind: "sweep probe", targetId: "gym", subject: "2027-01-01" },
      async () => {
        t += 250;
        return "fail";
      },
      (v) => v,
      () => t,
    );
    expect(value).toBe("fail");
    expect(events.map((e) => e.kind)).toEqual(["run.started", "run.finished"]);
    expect(events[0]?.data).toMatchObject({ agentId: "crew-sweep-probe", targetId: "gym", subject: "2027-01-01" });
    expect(events[1]?.data).toMatchObject({ outcome: "fail", durationMs: 250, status: "ok" });
    expect(new Set(events.map((e) => e.traceId)).size).toBe(1);
  });

  it("records a failed run and rethrows; a sink that throws never stops the job", async () => {
    const events: TraceEvent[] = [];
    await expect(
      jobSpan({ record: (e) => void events.push(e) }, { kind: "fix", targetId: "gym", subject: "b1" }, async () => {
        throw new TypeError("boom");
      }),
    ).rejects.toThrow("boom");
    expect(events.at(-1)).toMatchObject({ kind: "run.failed", data: { outcome: "TypeError" } });
    const broken = {
      record: () => {
        throw new Error("disk full");
      },
    };
    expect(await jobSpan(broken, { kind: "end", targetId: "g", subject: "b" }, async () => 7)).toBe(7);
    expect(await jobSpan(undefined, { kind: "end", targetId: "g", subject: "b" }, async () => 8)).toBe(8);
  });

  it("builds no network client without the keys", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const sink = tracedFileSink(join(dir(), "trace.json"), {});
    await jobSpan(sink, { kind: "recheck", targetId: "gym", subject: "2027-01-01" }, async () => "ok");
    await closeTracing();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("posts a job's span to Future AGI with the key header and no secret in the body", async () => {
    const posts: { url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        posts.push({ url: req.url ?? "", headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const env: Record<string, string | undefined> = {
        FI_API_KEY: "fake-fi-api-value-1",
        FI_SECRET_KEY: "fake-fi-secret-value-2",
        FI_BASE_URL: `http://127.0.0.1:${port}`,
      };
      const sink = tracedFileSink(join(dir(), "trace.json"), env);
      expect(env.FI_PROJECT_NAME).toBe("postdated");
      await jobSpan(sink, { kind: "bisect", targetId: "gym", subject: "2027-01-01" }, async () => "done");
      await closeTracing();
      const post = posts.find((p) => p.url === "/tracer/v1/traces");
      expect(post).toBeDefined();
      expect(post?.headers["x-api-key"]).toBe("fake-fi-api-value-1");
      expect(post?.body).not.toContain("fake-fi-api-value-1");
      expect(post?.body).not.toContain("fake-fi-secret-value-2");
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
});

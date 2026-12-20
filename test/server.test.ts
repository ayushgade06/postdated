import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { HOST, PortInUseError, probePort, startServer } from "../src/server.js";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((done) => s.listen(0, HOST, done));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((done) => s.close(() => done()));
  return port;
}

describe("startServer", () => {
  it("answers GET /healthz, a JSON 404 otherwise, and is the lock for a second instance", async () => {
    const port = await freePort();
    const server = await startServer(port, () => ({ ok: true, shift: "s1", lastHeartbeat: "t" }));
    try {
      const health = await fetch(`http://${HOST}:${port}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, shift: "s1", lastHeartbeat: "t" });
      const missing = await fetch(`http://${HOST}:${port}/nope`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: { code: "not_found", message: "No route for GET /nope" } });
      const post = await fetch(`http://${HOST}:${port}/healthz`, { method: "POST" });
      expect(post.status).toBe(404);
      const second = startServer(port, () => ({ ok: true, shift: null, lastHeartbeat: null }));
      await expect(second).rejects.toBeInstanceOf(PortInUseError);
      await expect(second).rejects.toThrow(
        `Another Postdated is already running (port ${port} is in use). Stop it with: postdated stop`,
      );
      expect(await probePort(port)).toEqual({
        state: "postdated",
        health: { ok: true, shift: "s1", lastHeartbeat: "t" },
      });
    } finally {
      await server.close();
    }
    expect(await probePort(port)).toEqual({ state: "free" });
  });

  it("tells another program on the port from a Postdated", async () => {
    const port = await freePort();
    const other = createServer((_req, res) => res.end("hello"));
    await new Promise<void>((done) => other.listen(port, HOST, done));
    try {
      expect(await probePort(port)).toEqual({ state: "other" });
    } finally {
      await new Promise<void>((done) => other.close(() => done()));
    }
  });

  it("passes on errors other than a taken port", async () => {
    await expect(startServer(70_000, () => ({ ok: true, shift: null, lastHeartbeat: null }))).rejects.toThrow();
  });
});

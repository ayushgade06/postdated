import { createServer, get, type Server, type ServerResponse } from "node:http";
import { z } from "zod";

export const HOST = "127.0.0.1";

export interface Health {
  ok: boolean;
  shift: string | null;
  lastHeartbeat: string | null;
}

export class PortInUseError extends Error {
  override name = "PortInUseError";
  constructor(readonly port: number) {
    super(`Another Postdated is already running (port ${port} is in use). Stop it with: postdated stop`);
  }
}

export interface LockServer {
  port: number;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * The lock: one data folder, one port. Answers only `GET /healthz`.
 * Rejects with {@link PortInUseError} when the port is taken.
 */
export function startServer(port: number, health: () => Health): Promise<LockServer> {
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/healthz") return send(res, 200, health());
    send(res, 404, { error: { code: "not_found", message: `No route for ${req.method} ${path}` } });
  });
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "EADDRINUSE" || error.code === "EACCES" ? new PortInUseError(port) : error);
    });
    server.listen(port, HOST, () => {
      server.unref();
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

const healthSchema = z.object({
  ok: z.boolean(),
  shift: z.string().nullable(),
  lastHeartbeat: z.string().nullable(),
});

export type PortState = { state: "free" } | { state: "postdated"; health: Health } | { state: "other" };

/** Asks the port who is there: nobody, a Postdated (its `/healthz` answers), or something else. */
export function probePort(port: number, timeoutMs = 2_000): Promise<PortState> {
  return new Promise((done) => {
    // No agent: a fresh connection each time, so a pooled socket of a server that just closed cannot answer.
    const req = get({ host: HOST, port, path: "/healthz", agent: false, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (body.length < 64 * 1024) body += chunk;
      });
      res.on("end", () => {
        let json: unknown;
        try {
          json = JSON.parse(body);
        } catch {
          json = undefined;
        }
        const parsed = healthSchema.safeParse(json);
        done(parsed.success ? { state: "postdated", health: parsed.data } : { state: "other" });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error: NodeJS.ErrnoException) => {
      done(error.code === "ECONNREFUSED" ? { state: "free" } : { state: "other" });
    });
  });
}

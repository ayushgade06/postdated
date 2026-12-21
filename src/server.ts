import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  type ApiContext,
  bombDetail,
  bombsOf,
  checkEventId,
  checkId,
  daysOf,
  eventsAfter,
  forecastOf,
  HttpError,
  ID_PATTERN,
  listShifts,
  NOT_RUN,
  shiftDetail,
  shiftOf,
  tailStart,
  traceOf,
} from "./api.js";
import { currentReport, reportMarkdown } from "./report.js";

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

/** The API's side of the server. Absent, the server answers only `/healthz` (the lock). */
export interface ServerApi extends ApiContext {
  /** The page's folder; `web/` next to `src/` and `dist/` by default. */
  webDir?: string;
  /** Where an unexpected error is logged with its id. */
  log?: (line: string) => void;
  /** How often a live event stream looks for new events. */
  pollMs?: number;
}

export const DEFAULT_WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));

/** Pages of the single-page app: each is `index.html`. */
export function isPagePath(path: string): boolean {
  const p = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (p === "/" || p === "/report" || p === "/proof") return true;
  const m = /^\/bombs\/([^/]+)$/.exec(p);
  return m !== null && ID_PATTERN.test(m[1] as string);
}

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** A file under the web folder for a URL path, or undefined: no `..`, no hidden names, known types only. */
export function staticFile(webDir: string, path: string): string | undefined {
  if (isPagePath(path)) return join(webDir, "index.html");
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  const parts = decoded.split("/").filter((p) => p !== "");
  if (parts.length === 0 || parts.some((p) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(p))) return undefined;
  if (!TYPES[extname(decoded)]) return undefined;
  const file = join(webDir, ...parts);
  if (!file.startsWith(webDir.endsWith(sep) ? webDir : webDir + sep)) return undefined;
  return existsSync(file) && statSync(file).isFile() ? file : undefined;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, code: string, message: string, headers = {}): void {
  send(res, status, { error: { code, message } }, headers);
}

/** Answers the JSON routes; undefined when no route matches. */
export function apiAnswer(
  ctx: ServerApi,
  path: string,
  query: URLSearchParams,
): { body: unknown; contentType?: string } | undefined {
  const parts = path
    .split("/")
    .filter((p) => p !== "")
    .map((p) => decodeURIComponent(p));
  if (parts[0] !== "api") return undefined;
  const [, a, id, b, ...rest] = parts;
  if (rest.length > 0) return undefined;
  if (a === "backtest" && id === undefined) return { body: NOT_RUN };
  if (a === "forecast" && id === undefined) return { body: forecastOf(ctx.ledger) };
  if (a === "shifts" && id === undefined) return { body: listShifts(ctx.ledger) };
  if (a === "shifts" && id !== undefined && b === undefined) return { body: shiftDetail(ctx, id) };
  if (a === "shifts" && id !== undefined && b === "days") {
    return { body: daysOf(ctx, id, { target: query.get("target"), from: query.get("from"), to: query.get("to") }) };
  }
  if (a === "shifts" && id !== undefined && b === "bombs") return { body: bombsOf(ctx, id) };
  if (a === "bombs" && id !== undefined && b === undefined) return { body: bombDetail(ctx, id) };
  if (a === "shifts" && id !== undefined && b === "trace") return { body: traceOf(ctx, id) };
  if (a === "shifts" && id !== undefined && b === "report") {
    const format = query.get("format") ?? "json";
    if (format !== "json" && format !== "md") {
      throw new HttpError(400, "bad_parameter", `format must be json or md, got "${format.slice(0, 20)}"`);
    }
    const shift = shiftOf(ctx, id);
    const report = currentReport(ctx.ledger, ctx.dataDir, shift.id, ctx.config.model, Date.now());
    return format === "md"
      ? { body: reportMarkdown(report), contentType: "text/markdown; charset=utf-8" }
      : { body: report };
  }
  return undefined;
}

/** Server-sent events of a shift: from `Last-Event-ID` on, or the newest 20 on a first connection. */
function streamEvents(
  ctx: ServerApi,
  req: IncomingMessage,
  res: ServerResponse,
  shiftId: string,
  query: URLSearchParams,
) {
  const shift = shiftOf(ctx, shiftId);
  const header = req.headers["last-event-id"];
  const given = typeof header === "string" && header !== "" ? header : query.get("lastEventId");
  let last = given === null ? tailStart(ctx.ledger, shift.id, 20) : checkEventId(given, "Last-Event-ID");
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write("retry: 3000\n\n");
  const tick = () => {
    for (const e of eventsAfter(ctx.ledger, shift.id, last)) {
      res.write(`id: ${e.id}\nevent: ${e.kind === "day" ? "state" : "log"}\ndata: ${JSON.stringify(e)}\n\n`);
      last = e.id;
    }
  };
  tick();
  const timer = setInterval(() => {
    try {
      tick();
    } catch {
      clearInterval(timer);
      res.end();
    }
  }, ctx.pollMs ?? 1_000);
  timer.unref?.();
  req.on("close", () => clearInterval(timer));
}

function handle(req: IncomingMessage, res: ServerResponse, health: () => Health, api: ServerApi | undefined) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendError(res, 405, "method_not_allowed", `${req.method} is not allowed: this server only reads`, {
      allow: "GET, HEAD",
    });
  }
  if (path === "/healthz") return send(res, 200, health());
  if (!api) return sendError(res, 404, "not_found", `No route for ${req.method} ${path}`);
  try {
    const events = /^\/api\/shifts\/([^/]+)\/events$/.exec(path);
    if (events)
      return streamEvents(
        api,
        req,
        res,
        checkId(decodeURIComponent(events[1] as string), "shift id"),
        url.searchParams,
      );
    const answer = apiAnswer(api, path, url.searchParams);
    if (answer) {
      if (answer.contentType) {
        res.writeHead(200, { "content-type": answer.contentType });
        res.end(String(answer.body));
        return;
      }
      return send(res, 200, answer.body);
    }
    if (!path.startsWith("/api/")) {
      const file = staticFile(api.webDir ?? DEFAULT_WEB_DIR, path);
      if (file) {
        res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
        res.end(readFileSync(file));
        return;
      }
    }
    return sendError(res, 404, "not_found", `No route for ${req.method} ${path}`);
  } catch (error) {
    if (error instanceof HttpError) return sendError(res, error.status, error.code, error.message);
    if (error instanceof URIError) return sendError(res, 400, "bad_parameter", "The path is not valid URL encoding");
    const id = randomBytes(4).toString("hex");
    (api.log ?? ((line) => process.stderr.write(`${line}\n`)))(
      `server error ${id} on ${path}: ${(error as Error).stack ?? String(error)}`,
    );
    if (!res.headersSent) sendError(res, 500, "internal", `Something went wrong on our side (error ${id}). Try again.`);
    else res.end();
  }
}

/**
 * The lock (one data folder, one port) and the read-only API. Only `GET` and `HEAD`: nothing can be changed.
 * Rejects with {@link PortInUseError} when the port is taken.
 */
export function startServer(port: number, health: () => Health, api?: ServerApi): Promise<LockServer> {
  const server: Server = createServer((req, res) => handle(req, res, health, api));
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

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  attachFutureAgiTracing,
  closeFutureAgiTracing,
  FileTraceSink,
  resolveFutureAgiTracingConfig,
  type TraceSink,
} from "@future-agi/omega-core";
import { z } from "zod";
import { costUsd } from "./agents.js";

export const PROJECT_NAME = "postdated";
export const CLOSE_DEADLINE_MS = 3_000;

type Env = Record<string, string | undefined>;

/** `FI_PROJECT_NAME` is `postdated` unless the owner set another. */
export function ensureProjectName(env: Env = process.env): void {
  if (!env.FI_PROJECT_NAME?.trim()) env.FI_PROJECT_NAME = PROJECT_NAME;
}

/** Doctor's line: on with its project, or off. Never a failure. */
export function tracingStatus(env: Env = process.env): string {
  const config = resolveFutureAgiTracingConfig(env);
  return config ? `on (project ${config.projectName ?? PROJECT_NAME})` : "off (FI_API_KEY/FI_SECRET_KEY not set)";
}

/** A file trace sink teed to Future AGI when its keys are set (otherwise the file sink itself). */
export function tracedFileSink(file: string, env: Env = process.env): TraceSink {
  ensureProjectName(env);
  return attachFutureAgiTracing(new FileTraceSink(file), env);
}

export interface JobSpan {
  /** `sweep probe`, `recheck`, `bisect`, `rebisect`, `end`, `diagnose` or `fix`. */
  kind: string;
  targetId: string;
  /** The day or the bomb id. */
  subject: string;
}

/**
 * One span per crew job: a `run.started` named after the job and a `run.finished` (or `run.failed`) with its
 * outcome and duration. Only ids, labels and numbers go in: never a token, a brief or target source.
 */
export async function jobSpan<T>(
  sink: TraceSink | undefined,
  job: JobSpan,
  body: () => Promise<T>,
  outcomeOf: (value: T) => string = () => "done",
  now: () => number = Date.now,
): Promise<T> {
  if (!sink) return body();
  const traceId = randomBytes(16).toString("hex");
  const runId = `job-${randomBytes(8).toString("hex")}`;
  const started = now();
  const event = async (kind: "run.started" | "run.finished" | "run.failed", data: Record<string, string | number>) => {
    try {
      await sink.record({
        id: randomBytes(8).toString("hex"),
        traceId,
        runId,
        kind,
        timestamp: new Date(now()).toISOString(),
        data: { agentId: `crew-${job.kind.replaceAll(" ", "-")}`, ...data },
      });
    } catch {
      // A trace that cannot be written never stops the night.
    }
  };
  await event("run.started", {
    agentName: `${job.kind} ${job.targetId} ${job.subject}`,
    targetId: job.targetId,
    subject: job.subject,
  });
  try {
    const value = await body();
    await event("run.finished", { status: "ok", outcome: outcomeOf(value), durationMs: now() - started });
    return value;
  } catch (error) {
    await event("run.failed", { status: "error", outcome: (error as Error).name, durationMs: now() - started });
    throw error;
  }
}

/** True when the Future AGI keys are set, so spans are also sent there. */
export function futureAgiOn(env: Env = process.env): boolean {
  return Boolean(resolveFutureAgiTracingConfig(env));
}

/** One agent step of the night as the Proof page shows it: ids, outcomes and numbers only. */
export interface TraceStep {
  at: string;
  agent: string;
  subject: string;
  outcome: string;
  durationMs: number | null;
  tokens: number | null;
  costUsd: number | null;
}

const recordSchema = z.object({
  kind: z.string(),
  timestamp: z.string(),
  runId: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function agentName(agentId: string): string {
  if (agentId === "detective") return "Detective";
  if (agentId === "editor") return "Editor";
  if (agentId.startsWith("crew-")) return `crew job: ${agentId.slice(5).replaceAll("-", " ")}`;
  return agentId;
}

/** The last folder of a path when it is a bomb id (Tirion works in `<work>/<target>/<bomb>`). */
function bombOfPath(path: string | undefined): string {
  const last = (path ?? "").split(/[\\/]/).at(-1) ?? "";
  return /^b[0-9a-f]{6}$/.test(last) ? last : "";
}

/**
 * The agent steps of a trace in time order: crew jobs, the Detective, the Editor and Tirion runs, with outcome,
 * duration, and tokens and cost where the model calls recorded them. Briefs, prompts, commands and paths are
 * left out: only the fields named here are read.
 */
export function summarizeTrace(records: readonly unknown[]): TraceStep[] {
  const steps = new Map<string, TraceStep & { model?: string }>();
  let n = 0;
  for (const raw of records) {
    const parsed = recordSchema.safeParse(raw);
    if (!parsed.success) continue;
    const r = parsed.data;
    const d = r.data ?? {};
    const key = r.runId ?? `anon-${n++}`;
    const step = steps.get(key);
    if (r.kind === "run.started" && text(d.agentId)) {
      const subject = [text(d.targetId), text(d.subject)].filter(Boolean).join(" ");
      steps.set(key, {
        at: r.timestamp,
        agent: agentName(d.agentId as string),
        subject: subject || "–",
        outcome: "running",
        durationMs: null,
        tokens: null,
        costUsd: null,
      });
    } else if (r.kind === "subagent.started") {
      steps.set(key, {
        at: r.timestamp,
        agent: text(d.profileName) ?? "Tirion",
        subject: bombOfPath(text(d.cwd)) || "–",
        outcome: "running",
        durationMs: null,
        tokens: null,
        costUsd: null,
      });
    } else if (step && (r.kind === "run.finished" || r.kind === "run.failed")) {
      step.outcome = text(d.outcome) ?? text(d.status) ?? r.kind.slice(4);
      step.durationMs = num(d.durationMs) ?? Date.parse(r.timestamp) - Date.parse(step.at);
    } else if (step && r.kind === "subagent.finished") {
      const exit = num(d.exitCode);
      step.outcome = `${text(d.status) ?? "finished"}${exit === undefined ? "" : ` (exit ${exit})`}`;
      step.durationMs = num(d.durationMs) ?? Date.parse(r.timestamp) - Date.parse(step.at);
    } else if (step && r.kind === "model.requested") {
      const model = text(d.model);
      if (model) step.model = model;
    } else if (step && r.kind === "model.responded") {
      const usage = (d.usage ?? {}) as Record<string, unknown>;
      const tokens = {
        input: num(usage.inputTokens) ?? 0,
        output: (num(usage.outputTokens) ?? 0) + (num(usage.reasoningTokens) ?? 0),
      };
      step.tokens = (step.tokens ?? 0) + tokens.input + tokens.output;
      const cost = step.model ? costUsd(step.model, tokens) : null;
      if (cost !== null) step.costUsd = Math.round(((step.costUsd ?? 0) + cost) * 1_000_000) / 1_000_000;
    }
  }
  return [...steps.values()].map(({ model: _m, ...s }) => s).sort((a, b) => a.at.localeCompare(b.at));
}

/** The records of a trace file; a file cut off by a crash is read line by line. Missing: none. */
export function readTraceFile(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const body = readFileSync(file, "utf8");
  try {
    const all: unknown = JSON.parse(body);
    return Array.isArray(all) ? all : [];
  } catch {
    const out: unknown[] = [];
    for (const line of body.split("\n")) {
      const t = line.trim().replace(/,$/, "");
      if (!t.startsWith("{")) continue;
      try {
        out.push(JSON.parse(t));
      } catch {
        // a half-written line
      }
    }
    return out;
  }
}

/** Flushes spans to Future AGI, waiting at most `deadlineMs`. */
export async function closeTracing(deadlineMs = CLOSE_DEADLINE_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    closeFutureAgiTracing().catch(() => undefined),
    new Promise<void>((done) => {
      timer = setTimeout(done, deadlineMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

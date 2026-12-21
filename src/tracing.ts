import { randomBytes } from "node:crypto";
import {
  attachFutureAgiTracing,
  closeFutureAgiTracing,
  FileTraceSink,
  resolveFutureAgiTracingConfig,
  type TraceSink,
} from "@future-agi/omega-core";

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

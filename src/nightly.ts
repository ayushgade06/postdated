import { resolve } from "node:path";
import { runDueOmegaDurableTaskSchedules } from "@future-agi/omega-core";
import type { Config } from "./config.js";
import { ConfigError } from "./config.js";
import {
  type CrewDeps,
  runShift,
  type Shared,
  type ShiftOptions,
  STOP_FILE,
  shiftConfigSchema,
  shiftEnd,
} from "./crew.js";
import type { Ledger } from "./ledger.js";
import { NIGHT, nightPayloadSchema } from "./queue.js";
import { PortInUseError } from "./server.js";

export const SCHEDULE_ID = "postdated-nightly";
export const TRIGGER_MS = 30_000;
const DAY_MS = 86_400_000;

export interface NightlyOptions extends Omit<ShiftOptions, "shiftId" | "extra"> {
  /** `HH:MM`, host local time. */
  at: string;
}

/** `HH:MM` to hours and minutes; anything else is a usage error. */
export function parseAt(at: string): { hour: number; minute: number } {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
  if (!m) throw new ConfigError(`--at must be HH:MM (00:00 to 23:59), got ${at}`);
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** The most recent `--at` (host local time) at or before `nowMs`. */
export function mostRecentAt(at: string, nowMs: number): number {
  const { hour, minute } = parseAt(at);
  const d = new Date(nowMs);
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute).getTime();
  if (today <= nowMs) return today;
  const y = new Date(nowMs - DAY_MS);
  return new Date(y.getFullYear(), y.getMonth(), y.getDate(), hour, minute).getTime();
}

/**
 * First `lastRunAt`: the most recent `--at` minus 24 h, so tonight is due now, unless tonight's
 * window (`--at` plus `--hours`) has already passed; then the most recent `--at` itself.
 */
export function seedLastRun(at: string, hours: number, nowMs: number): string {
  const recent = mostRecentAt(at, nowMs);
  const windowOver = recent + hours * 3_600_000 <= nowMs;
  return new Date(windowOver ? recent : recent - DAY_MS).toISOString();
}

/** `night-<local YYYY-MM-DD of the due time>`. */
export function nightShiftId(dueMs: number): string {
  const d = new Date(dueMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `night-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localStamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** One trigger: asks Omega's schedule whether the night is due and queues a `night` job if so. */
export async function triggerNightly(
  ledger: Ledger,
  queue: NonNullable<Shared["queue"]>,
  nowMs: number,
): Promise<number> {
  const lastRunAt = ledger.getScheduleLastRun(SCHEDULE_ID) as string;
  const receipt = await runDueOmegaDurableTaskSchedules({
    schedules: [{ scheduleId: SCHEDULE_ID, taskId: "shift", cadence: "daily", lastRunAt }],
    now: new Date(nowMs).toISOString(),
    queue: {
      queueDueTask: async (plan, { scheduleRunKey }) => {
        const dueAt = plan.dueState.nextRunAt ?? new Date(Date.parse(lastRunAt) + DAY_MS).toISOString();
        const { item, deduped } = queue.enqueueNight(scheduleRunKey, { dueAt: new Date(dueAt).toISOString() });
        // A night that was handed out and whose shift is over: move the schedule on, or it would stay due forever.
        if (deduped && item.state === "done") ledger.setScheduleLastRun(SCHEDULE_ID, new Date(dueAt).toISOString());
        return !deduped;
      },
    },
  });
  return receipt.counts.queued;
}

/** `postdated nightly`: stays on, and runs one shift per night at `--at`. */
export async function runNightly(
  ctx: { config: Config; baseDir: string; ledger: Ledger },
  o: NightlyOptions,
  deps: CrewDeps,
): Promise<number> {
  const { config, baseDir, ledger } = ctx;
  parseAt(o.at);
  if (o.hours > config.limits.hours) {
    throw new ConfigError(`--hours ${o.hours} is above limits.hours (${config.limits.hours}) in the config`);
  }
  const stopFile = resolve(baseDir, config.dataDir, STOP_FILE);
  const health = { shift: null as string | null, lastHeartbeat: null as string | null };
  let server: Shared["server"];
  try {
    server = await deps.startServer(o.port ?? config.port, () => ({ ok: true, ...health }), {
      ledger,
      config,
      dataDir: resolve(baseDir, config.dataDir),
    });
  } catch (error) {
    if (error instanceof PortInUseError) {
      deps.out(error.message);
      return 1;
    }
    throw error;
  }
  const queue = deps.openQueue({ dataDir: resolve(baseDir, config.dataDir), tenants: config.targets.map((t) => t.id) });
  let signalled = false;
  const offSignal = deps.onSignal(() => {
    signalled = true;
  });
  const { at: _at, ...shiftOptions } = o;
  try {
    if (!ledger.getScheduleLastRun(SCHEDULE_ID)) {
      ledger.setScheduleLastRun(SCHEDULE_ID, seedLastRun(o.at, o.hours, deps.now()));
    }
    let shown = "";
    let nextTrigger = 0;
    for (;;) {
      if (signalled || deps.fileExists(stopFile)) {
        if (deps.fileExists(stopFile)) deps.removeFile(stopFile);
        deps.out("nightly stopped");
        return 0;
      }
      const shared: Shared = { server, queue, health };

      // A night shift that was cut off is resumed first.
      const newest = ledger.newestShift();
      if (newest?.status === "running" && deps.now() < shiftEnd(newest)) {
        const r = await runShift(ctx, { ...shiftOptions, shiftId: newest.id }, deps, shared);
        const dueAt = shiftConfigSchema.safeParse(JSON.parse(newest.config_json)).data?.dueAt;
        if (r.status === "finished" && dueAt) ledger.setScheduleLastRun(SCHEDULE_ID, dueAt);
        if (r.status !== "finished") return r.code;
        continue;
      }

      if (deps.now() >= nextTrigger) {
        await triggerNightly(ledger, queue, deps.now());
        nextTrigger = deps.now() + TRIGGER_MS;
        const leased = queue.lease("nightly", NIGHT);
        if (leased) {
          const payload = nightPayloadSchema.safeParse(leased.item.payload);
          if (!payload.success) {
            queue.discard(leased.leaseId, "payload does not match the schema");
            continue;
          }
          const dueAt = payload.data.dueAt;
          const shiftId = nightShiftId(Date.parse(dueAt));
          deps.out(`night due at ${localStamp(Date.parse(dueAt))}: shift ${shiftId}`);
          const r = await runShift(ctx, { ...shiftOptions, shiftId, extra: { dueAt } }, deps, {
            ...shared,
            onShift: () => queue.complete(leased.leaseId, { shiftId }),
          });
          if (r.status === "finished") ledger.setScheduleLastRun(SCHEDULE_ID, dueAt);
          if (r.status !== "finished") return r.code;
          continue;
        }
        const next = Date.parse(ledger.getScheduleLastRun(SCHEDULE_ID) as string) + DAY_MS;
        const text = `next night shift at ${localStamp(next)} (host time)`;
        if (text !== shown) deps.out(text);
        shown = text;
      }
      await deps.sleep(deps.timings.tickMs);
    }
  } finally {
    offSignal();
    queue.close();
    await server.close();
  }
}

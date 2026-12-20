import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type LeasedWork,
  type WorkQueue,
  type WorkQueueItem,
  type WorkQueueItemPriority,
} from "@future-agi/omega-core";
import { z } from "zod";

export const QUEUE_FILE = "omega-queue.sqlite";
export const LEASE_MS = 45_000;
export const RENEW_MS = 15_000;
export const SWEEP = "sweep";
export const NIGHT = "night";
export const NIGHTLY_TENANT = "nightly";

export type Priority = WorkQueueItemPriority;
export type { LeasedWork, WorkQueueItem };

export const sweepPayloadSchema = z.strictObject({
  shiftId: z.string().min(1),
  targetId: z.string().min(1),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type SweepPayload = z.infer<typeof sweepPayloadSchema>;

export const nightPayloadSchema = z.strictObject({ dueAt: z.iso.datetime() });
export type NightPayload = z.infer<typeof nightPayloadSchema>;

export interface QueueOptions {
  dataDir: string;
  /** Every target is a tenant with weight 1. */
  tenants: readonly string[];
  now?: () => number;
}

/**
 * Omega's durable queue, in its own SQLite file next to the ledger. Age-up is off
 * (`Infinity`), so the bands set from the calendar stay as they are all night.
 */
export interface Queue {
  raw: WorkQueue;
  enqueueSweep(p: SweepPayload, priority: Priority): { deduped: boolean };
  enqueueNight(key: string, p: NightPayload): { item: WorkQueueItem; deduped: boolean };
  lease(workerId: string, kind: string): LeasedWork | undefined;
  renew(leaseId: string): void;
  complete(leaseId: string, result?: Record<string, string | number | boolean>): void;
  fail(leaseId: string, error: string, retryInMs?: number): void;
  discard(leaseId: string, reason: string): void;
  defer(leaseId: string, reason: string): void;
  /** Puts back every lease held by a crew that no longer runs (the port lock proves it). Returns how many. */
  reclaimOrphans(kind: string): number;
  /** Sweep jobs of one shift that are still queued or leased. */
  pending(shiftId: string): number;
  close(): void;
}

export function sweepKey(p: SweepPayload): string {
  return `${p.shiftId}|${p.targetId}|${p.day}`;
}

export function openQueue(o: QueueOptions): Queue {
  mkdirSync(o.dataDir, { recursive: true });
  const raw = createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath: join(o.dataDir, QUEUE_FILE) }),
    leaseVisibilityMs: LEASE_MS,
    ageUpMs: Number.POSITIVE_INFINITY,
    tenantWeights: Object.fromEntries(o.tenants.map((t) => [t, 1])),
    ...(o.now ? { now: o.now } : {}),
  });
  const ofShift = (item: WorkQueueItem, shiftId: string) =>
    item.kind === SWEEP && (item.payload as { shiftId?: unknown }).shiftId === shiftId;
  return {
    raw,
    enqueueSweep: (p, priority) => {
      const { deduped } = raw.enqueue({
        idempotencyKey: sweepKey(p),
        kind: SWEEP,
        payload: { ...p },
        priority,
        tenantId: p.targetId,
        maxAttempts: 3,
      });
      return { deduped };
    },
    enqueueNight: (key, p) =>
      raw.enqueue({
        idempotencyKey: key,
        kind: NIGHT,
        payload: { ...p },
        priority: "critical",
        tenantId: NIGHTLY_TENANT,
        maxAttempts: 3,
      }),
    lease: (workerId, kind) => raw.lease(workerId, { kind }),
    renew: (leaseId) => {
      raw.renewLease(leaseId);
    },
    complete: (leaseId, result) => {
      raw.complete(leaseId, result ? { result } : {});
    },
    fail: (leaseId, error, retryInMs) => {
      raw.fail(leaseId, error, { retryable: true, ...(retryInMs === undefined ? {} : { retryInMs }) });
    },
    discard: (leaseId, reason) => {
      raw.fail(leaseId, reason, { retryable: false });
    },
    defer: (leaseId, reason) => {
      raw.defer(leaseId, reason);
    },
    reclaimOrphans: (kind) => {
      const held = raw.list({ state: "leased", kind });
      if (held.length === 0) return 0;
      const latest = Math.max(...held.map((i) => i.leaseExpiresAt ?? 0));
      return raw.expireLeases({ now: latest + 1 }).filter((i) => i.kind === kind).length;
    },
    pending: (shiftId) =>
      raw.list({ state: "queued" }).filter((i) => ofShift(i, shiftId)).length +
      raw.list({ state: "leased" }).filter((i) => ofShift(i, shiftId)).length,
    close: () => raw.close?.(),
  };
}

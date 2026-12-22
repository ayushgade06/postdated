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
/** The crew's own queue: Omega's event table name is fixed, so a second queue needs its own file. */
export const CREW_QUEUE_FILE = "omega-crew.sqlite";
export const CREW = "crew";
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

const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const tests = z.array(z.string().min(1)).min(1);
const base = { shiftId: z.string().min(1), targetId: z.string().min(1) };

/** One step of the crew: recheck a failing day, bisect it, bisect again later, find the end. */
export const crewPayloadSchema = z.discriminatedUnion("step", [
  // `after`: the bomb whose end handed the day back; it keeps the keys of this round apart from the first one.
  z.strictObject({ step: z.literal("recheck"), ...base, day, tests, after: z.string().min(1).optional() }),
  z.strictObject({
    step: z.literal("bisect"),
    ...base,
    day,
    tests,
    hi: instant,
    lo: instant.optional(),
    after: z.string().min(1).optional(),
  }),
  z.strictObject({ step: z.literal("rebisect"), ...base, bombId: z.string().min(1), lo: instant, hi: instant }),
  z.strictObject({ step: z.literal("end"), ...base, bombId: z.string().min(1) }),
  z.strictObject({ step: z.literal("diagnose"), ...base, bombId: z.string().min(1) }),
  z.strictObject({ step: z.literal("fix"), ...base, bombId: z.string().min(1), try: z.number().int().positive() }),
  // After a diff: the time gate (G1 to G5), then push and pull request, the SonarQube gate (G7), the merge.
  z.strictObject({ step: z.literal("gate"), ...base, bombId: z.string().min(1), try: z.number().int().positive() }),
  z.strictObject({ step: z.literal("publish"), ...base, bombId: z.string().min(1), try: z.number().int().positive() }),
  z.strictObject({
    step: z.literal("sonar"),
    ...base,
    bombId: z.string().min(1),
    try: z.number().int().positive(),
    /** When the wait for the pull request's analysis began (epoch ms). */
    since: z.number().int().nonnegative(),
  }),
  z.strictObject({ step: z.literal("merge"), ...base, bombId: z.string().min(1), try: z.number().int().positive() }),
]);
export type CrewPayload = z.infer<typeof crewPayloadSchema>;

export interface QueueOptions {
  dataDir: string;
  /** The SQLite file in `dataDir`; the sweep queue by default. */
  file?: string;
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
  /** A crew step under its own key; `notBefore` holds it back until then (epoch ms). */
  enqueueCrew(key: string, p: CrewPayload, priority: Priority, notBefore?: number): { deduped: boolean };
  lease(workerId: string, kind: string): LeasedWork | undefined;
  renew(leaseId: string): void;
  complete(leaseId: string, result?: Record<string, string | number | boolean>): void;
  /** Fails one attempt; the returned job is `queued` again, or `dead` when that was its last. */
  fail(leaseId: string, error: string, retryInMs?: number): WorkQueueItem;
  discard(leaseId: string, reason: string): void;
  defer(leaseId: string, reason: string, retryInMs?: number): void;
  /** Puts back every lease held by a crew that no longer runs (the port lock proves it). Returns how many. */
  reclaimOrphans(kind: string): number;
  /** Sweep and crew jobs of one shift (of one target, when given) that are still queued or leased. */
  pending(shiftId: string, targetId?: string): number;
  close(): void;
}

export function sweepKey(p: SweepPayload): string {
  return `${p.shiftId}|${p.targetId}|${p.day}`;
}

export function openQueue(o: QueueOptions): Queue {
  mkdirSync(o.dataDir, { recursive: true });
  const raw = createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath: join(o.dataDir, o.file ?? QUEUE_FILE) }),
    leaseVisibilityMs: LEASE_MS,
    ageUpMs: Number.POSITIVE_INFINITY,
    tenantWeights: Object.fromEntries(o.tenants.map((t) => [t, 1])),
    ...(o.now ? { now: o.now } : {}),
  });
  const ofShift = (item: WorkQueueItem, shiftId: string, targetId?: string) =>
    (item.kind === SWEEP || item.kind === CREW) &&
    (item.payload as { shiftId?: unknown }).shiftId === shiftId &&
    (targetId === undefined || item.tenantId === targetId);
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
    enqueueCrew: (key, p, priority, notBefore) => {
      const { deduped } = raw.enqueue({
        idempotencyKey: key,
        kind: CREW,
        // A JSON round trip drops optional fields that are undefined.
        payload: JSON.parse(JSON.stringify(p)) as Record<string, string | string[] | number>,
        priority,
        tenantId: p.targetId,
        maxAttempts: 5,
        ...(notBefore === undefined ? {} : { notBefore }),
      });
      return { deduped };
    },
    lease: (workerId, kind) => raw.lease(workerId, { kind }),
    renew: (leaseId) => {
      raw.renewLease(leaseId);
    },
    complete: (leaseId, result) => {
      raw.complete(leaseId, result ? { result } : {});
    },
    fail: (leaseId, error, retryInMs) =>
      raw.fail(leaseId, error, { retryable: true, ...(retryInMs === undefined ? {} : { retryInMs }) }),
    discard: (leaseId, reason) => {
      raw.fail(leaseId, reason, { retryable: false });
    },
    defer: (leaseId, reason, retryInMs) => {
      raw.defer(leaseId, reason, retryInMs === undefined ? {} : { retryInMs });
    },
    reclaimOrphans: (kind) => {
      const held = raw.list({ state: "leased", kind });
      if (held.length === 0) return 0;
      const latest = Math.max(...held.map((i) => i.leaseExpiresAt ?? 0));
      return raw.expireLeases({ now: latest + 1 }).filter((i) => i.kind === kind).length;
    },
    pending: (shiftId, targetId) =>
      raw.list({ state: "queued" }).filter((i) => ofShift(i, shiftId, targetId)).length +
      raw.list({ state: "leased" }).filter((i) => ofShift(i, shiftId, targetId)).length,
    close: () => raw.close?.(),
  };
}

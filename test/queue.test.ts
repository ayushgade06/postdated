import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEASE_MS, NIGHT, openQueue, type Queue, SWEEP, sweepKey } from "../src/queue.js";

const dirs: string[] = [];
const queues: Queue[] = [];
afterEach(() => {
  for (const q of queues.splice(0)) q.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pd-queue-"));
  dirs.push(dir);
  const clock = { t: 1_000_000 };
  const open = () => {
    const q = openQueue({ dataDir: join(dir, "data"), tenants: ["gym", "other"], now: () => clock.t });
    queues.push(q);
    return q;
  };
  return { clock, open };
}

const job = (day: string, targetId = "gym", shiftId = "s1") => ({ shiftId, targetId, day });

describe("openQueue", () => {
  it("dedupes a job enqueued twice, even after it is done", () => {
    const q = setup().open();
    expect(q.enqueueSweep(job("2027-01-01"), "low").deduped).toBe(false);
    expect(q.enqueueSweep(job("2027-01-01"), "low").deduped).toBe(true);
    const l = q.lease("w", SWEEP);
    q.complete(l?.leaseId as string, { kept: true });
    expect(q.enqueueSweep(job("2027-01-01"), "high").deduped).toBe(true);
    expect(q.raw.list({ state: "done" })[0]?.result).toEqual({ kept: true });
    expect(sweepKey(job("2027-01-01"))).toBe("s1|gym|2027-01-01");
  });

  it("serves high before normal before low, whatever the order they came in", () => {
    const q = setup().open();
    q.enqueueSweep(job("2027-01-03"), "low");
    q.enqueueSweep(job("2027-01-02"), "normal");
    q.enqueueSweep(job("2027-01-01"), "high");
    const order = [1, 2, 3].map(() => {
      const l = q.lease("w", SWEEP) as NonNullable<ReturnType<Queue["lease"]>>;
      q.complete(l.leaseId);
      return (l.item.payload as { day: string }).day;
    });
    expect(order).toEqual(["2027-01-01", "2027-01-02", "2027-01-03"]);
    expect(q.lease("w", SWEEP)).toBeUndefined();
  });

  it("keeps the bands however long a job waits (age-up is off)", () => {
    const { clock, open } = setup();
    const q = open();
    q.enqueueSweep(job("2027-01-03"), "low");
    clock.t += 24 * 3_600_000;
    q.enqueueSweep(job("2027-01-01"), "high");
    expect(q.lease("w", SWEEP)?.item.payload).toEqual(job("2027-01-01"));
  });

  it("gives an expired lease back to the next lease, from a reopened file", () => {
    const { clock, open } = setup();
    const first = open();
    first.enqueueSweep(job("2027-01-01"), "low");
    const held = first.lease("dead", SWEEP);
    expect(held).toBeDefined();
    first.close();
    queues.splice(0);
    const q = open();
    expect(q.lease("w", SWEEP)).toBeUndefined(); // still leased
    clock.t += LEASE_MS + 1;
    const again = q.lease("w", SWEEP);
    expect(again?.item.idempotencyKey).toBe("s1|gym|2027-01-01");
    expect(again?.item.attempts).toBe(1);
    expect(() => q.complete(held?.leaseId as string)).toThrow();
  });

  it("reclaims the leases of a crew that is gone, at once", () => {
    const { open } = setup();
    const first = open();
    expect(first.reclaimOrphans(SWEEP)).toBe(0);
    first.enqueueSweep(job("2027-01-01"), "low");
    first.lease("dead", SWEEP);
    expect(first.pending("s1")).toBe(1);
    first.close();
    queues.splice(0);
    const q = open();
    expect(q.reclaimOrphans(SWEEP)).toBe(1);
    expect(q.lease("w", SWEEP)?.item.state).toBe("leased");
  });

  it("renews, fails with a backoff, defers and discards", () => {
    const { clock, open } = setup();
    const q = open();
    q.enqueueSweep(job("2027-01-01"), "low");
    q.enqueueSweep(job("2027-01-02", "other"), "low");
    q.enqueueSweep(job("2027-01-03", "gym", "s2"), "low");
    expect(q.pending("s1")).toBe(2);
    const a = q.lease("w", SWEEP) as NonNullable<ReturnType<Queue["lease"]>>;
    clock.t += 30_000;
    q.renew(a.leaseId);
    clock.t += 30_000;
    q.fail(a.leaseId, "void", 60_000);
    const b = q.lease("w", SWEEP) as NonNullable<ReturnType<Queue["lease"]>>;
    q.defer(b.leaseId, "stopped");
    const c = q.lease("w", SWEEP) as NonNullable<ReturnType<Queue["lease"]>>;
    q.discard(c.leaseId, "old shift");
    expect(q.raw.list({ state: "failed" })).toHaveLength(1);
    const d = q.lease("w", SWEEP);
    expect(d?.item.idempotencyKey).not.toBe(a.item.idempotencyKey); // a waits for its backoff
    if (d) q.complete(d.leaseId);
    expect(q.lease("w", SWEEP)).toBeUndefined();
    clock.t += 60_000;
    expect(q.lease("w", SWEEP)?.item.idempotencyKey).toBe(a.item.idempotencyKey);
    q.fail(q.raw.list({ state: "leased" })[0]?.leaseId as string, "again");
  });

  it("queues night jobs as critical, under their own tenant and kind", () => {
    const q = setup().open();
    const first = q.enqueueNight("k", { dueAt: "2026-12-20T22:00:00.000Z" });
    expect(first).toMatchObject({ deduped: false, item: { kind: NIGHT, priority: "critical", tenantId: "nightly" } });
    expect(q.enqueueNight("k", { dueAt: "2026-12-20T22:00:00.000Z" }).deduped).toBe(true);
    expect(q.lease("w", SWEEP)).toBeUndefined();
    expect(q.lease("w", NIGHT)).toBeDefined();
  });
});

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main, realCommandDeps } from "../src/cli.js";
import { dataFile, exportSite, recordingPage } from "../src/export.js";
import { type Fixture, fixtureConfig, fixtureLedger, forgeOldMerge, SHIFT } from "./ledger-fixture.js";

const fixtures: Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    try {
      f.ledger.close();
    } catch {
      // already closed
    }
    rmSync(f.dir, { recursive: true, force: true });
  }
});

describe("export", () => {
  it("writes the page, fonts, every API answer and deep-link copies", () => {
    const f = fixtureLedger();
    fixtures.push(f);
    const out = join(f.dir, "site");
    const files = exportSite({
      ledger: f.ledger,
      config: fixtureConfig(),
      dataDir: f.dataDir,
      out,
      now: () => Date.parse("2026-12-28T09:00:00Z"),
    });
    const expected = [
      "index.html",
      "app.js",
      "style.css",
      "fonts/special-elite-latin-400-normal.woff2",
      "fonts/special-elite-LICENSE.txt",
      "report/index.html",
      "proof/index.html",
      `bombs/${f.ids.merged}/index.html`,
      "data/healthz.json",
      "data/shifts.json",
      `data/shifts/${SHIFT}.json`,
      `data/shifts/${SHIFT}/days.json`,
      `data/shifts/${SHIFT}/days-gym.json`,
      `data/shifts/${SHIFT}/days-beacon.json`,
      `data/shifts/${SHIFT}/bombs.json`,
      `data/shifts/${SHIFT}/events.json`,
      `data/shifts/${SHIFT}/report.json`,
      `data/shifts/${SHIFT}/report.md`,
      `data/bombs/${f.ids.merged}.json`,
      `data/bombs/${f.ids.falseAlarm}.json`,
      `data/shifts/${SHIFT}/trace.json`,
      "data/forecast.json",
    ];
    for (const file of expected) {
      expect(files).toContain(file);
      expect(existsSync(join(out, file))).toBe(true);
    }
    const root = readFileSync(join(out, "index.html"), "utf8");
    expect(root).toContain('<base href="./" />');
    expect(root).toContain('data-mode="recording"');
    expect(readFileSync(join(out, "report", "index.html"), "utf8")).toContain('<base href="../" />');
    expect(readFileSync(join(out, "bombs", f.ids.merged, "index.html"), "utf8")).toContain('<base href="../../" />');
    const shifts = JSON.parse(readFileSync(join(out, "data", "shifts.json"), "utf8"));
    expect(shifts.map((s: { id: string }) => s.id)).toEqual([SHIFT]);
    expect(JSON.parse(readFileSync(join(out, "data", "shifts", SHIFT, "days-gym.json"), "utf8"))).toHaveLength(375);
    const events = JSON.parse(readFileSync(join(out, "data", "shifts", SHIFT, "events.json"), "utf8"));
    expect(events.some((e: { kind: string }) => e.kind === "shift.back")).toBe(true);
    expect(events.some((e: { kind: string }) => e.kind === "probe.start")).toBe(false);
    expect(files).not.toContain("data/backtest.json");
    expect(JSON.parse(readFileSync(join(out, "data", "forecast.json"), "utf8"))).toMatchObject({
      status: "empty",
      items: [],
    });
    // Every link in the page is relative: nothing starts with "/" except the base that the export rewrote.
    expect(root).not.toMatch(/(href|src)="\/(?!\/)/);
  });

  it("records a false merge as left for a person, in the report and the bombs", () => {
    const f = fixtureLedger();
    fixtures.push(f);
    forgeOldMerge(f);
    const out = join(f.dir, "site");
    exportSite({ ledger: f.ledger, config: fixtureConfig(), dataDir: f.dataDir, out, now: () => 0 });
    const read = (rel: string) => readFileSync(join(out, "data", "shifts", SHIFT, rel), "utf8");
    const bombs = JSON.parse(read("bombs.json"));
    expect(bombs.find((b: { id: string }) => b.id === f.ids.merged).status).toBe("needs_human");
    const md = read("report.md");
    expect(md).toContain("Nothing was fixed tonight.");
    expect(md).toContain(
      "The crew's log line at 06:00:00 UTC on 28 December 2026 that the bug in gym (planted sample) that breaks on 14 March 2027 was merged is wrong",
    );
    const shift = JSON.parse(readFileSync(join(out, "data", "shifts", `${SHIFT}.json`), "utf8"));
    expect(shift.bombs.merged).toBeUndefined();
  });

  it("records a merge whose bug is still in the product as merged, not fixed, in the report and the bombs", () => {
    const f = fixtureLedger();
    fixtures.push(f);
    f.ledger.updateBomb(f.ids.merged, { in_test: 0 }, "2026-12-28T07:00:00.000Z");
    const out = join(f.dir, "site");
    exportSite({ ledger: f.ledger, config: fixtureConfig(), dataDir: f.dataDir, out, now: () => 0 });
    const read = (rel: string) => readFileSync(join(out, "data", "shifts", SHIFT, rel), "utf8");
    expect(JSON.parse(read("bombs.json")).find((b: { id: string }) => b.id === f.ids.merged)).toMatchObject({
      status: "merged",
      bugStillInProduct: true,
    });
    const report = JSON.parse(read("report.json"));
    expect(report.facts.merged).toEqual([]);
    expect(report.facts.mergedNotFixed).toHaveLength(1);
    const md = read("report.md");
    expect(md).toContain("Nothing was fixed tonight.");
    expect(md).toContain("### Merged, but the bug is still there");
    const bomb = JSON.parse(readFileSync(join(out, "data", "bombs", `${f.ids.merged}.json`), "utf8"));
    expect(bomb.bugStillInProduct).toBe(true);
  });

  it("names the files the page asks for and rewrites the base for depth", () => {
    expect(dataFile("api/shifts/s1/days?target=gym")).toBe("data/shifts/s1/days-gym.json");
    expect(dataFile("/api/bombs/b1")).toBe("data/bombs/b1.json");
    expect(dataFile("healthz")).toBe("data/healthz.json");
    expect(recordingPage('<html data-mode="live"><base href="/" />', 2)).toBe(
      '<html data-mode="recording"><base href="../../" />',
    );
  });

  it("refuses an unknown shift and an empty ledger", () => {
    const f = fixtureLedger();
    fixtures.push(f);
    const o = {
      ledger: f.ledger,
      config: fixtureConfig(),
      dataDir: f.dataDir,
      out: join(f.dir, "site"),
      now: Date.now,
    };
    expect(() => exportSite({ ...o, shiftId: "nope" })).toThrow("No shift nope");
    f.ledger.db.exec("DELETE FROM shifts");
    expect(() => exportSite(o)).toThrow("No shift yet");
  });

  it("postdated export --out lists what it wrote", async () => {
    const f = fixtureLedger();
    fixtures.push(f);
    f.ledger.close();
    const target = (id: string) => ({
      id,
      origin: "local:sample",
      licence: "Apache-2.0",
      baseImage: "node:22-bookworm",
      install: "true",
      test: "node --test --test-reporter-destination=$PD_JUNIT {files}",
    });
    writeFileSync(
      join(f.dir, "postdated.config.json"),
      JSON.stringify({ dataDir: "runs", targets: [target("gym"), target("beacon")] }),
    );
    let out = "";
    let err = "";
    const io = { out: (t: string) => (out += t), err: (t: string) => (err += t) };
    expect(await main(["export", "--out", "site", "--shift", SHIFT], io, undefined, f.dir, realCommandDeps)).toBe(0);
    expect(out).toContain("data/shifts.json\n");
    expect(out).toMatch(/wrote \d+ files to /);
    expect(await main(["export"], io, undefined, f.dir, realCommandDeps)).toBe(1);
    expect(err).toContain("export needs --out <dir>");
    expect(await main(["export", "--out", "x", "--shift", "BAD"], io, undefined, f.dir, realCommandDeps)).toBe(1);
  });
});

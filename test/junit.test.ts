import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JunitError, looksLikePath, parseJunit, relativePath } from "../src/junit.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/junit/${name}`, import.meta.url), "utf8");

describe("parseJunit on real vitest output", () => {
  it("reads a mixed run: files from classname, nested names, failure and skip", () => {
    const r = parseJunit(fixture("linux-vitest-mixed.xml"));
    expect(r).toMatchObject({ tests: 5, failed: 1, skipped: 1 });
    expect(r.cases.map((c) => [c.id, c.status])).toEqual([
      ["test/mixed.test.ts > math > adds", "pass"],
      ["test/mixed.test.ts > math > compares dates", "fail"],
      ["test/mixed.test.ts > math > later", "skip"],
      ["test/mixed.test.ts > top level passes", "pass"],
      ["test/pass.test.ts > only passes", "pass"],
    ]);
    expect(r.cases[1]?.message).toBe("expected 2027 to be 2026 // Object.is equality");
    expect(r.cases[1]?.file).toBe("test/mixed.test.ts");
  });

  it("reads a passing run", () => {
    const r = parseJunit(fixture("linux-vitest-pass.xml"));
    expect(r).toMatchObject({ tests: 1, failed: 0, skipped: 0 });
    expect(r.cases[0]?.id).toBe("test/pass.test.ts > only passes");
  });
});

describe("parseJunit on real node --test output (Node 22)", () => {
  it("reads suites and top-level cases; Node 22 writes no file, so ids are names", () => {
    const r = parseJunit(fixture("linux-node-mixed.xml"));
    expect(r).toMatchObject({ tests: 5, failed: 1, skipped: 1 });
    // Suites come after the root's own cases.
    expect(r.cases.map((c) => [c.id, c.status])).toEqual([
      ["top level", "pass"],
      ["only passes", "pass"],
      ["adds", "pass"],
      ["expires", "fail"],
      ["later", "skip"],
    ]);
    expect(r.cases.every((c) => c.file === null)).toBe(true);
    expect(r.cases[3]?.message).toContain("2027 !== 2026");
  });

  it("reads a passing run", () => {
    expect(parseJunit(fixture("linux-node-pass.xml"))).toMatchObject({ tests: 1, failed: 0 });
  });

  it("uses the file attribute of newer Node versions, relative to the workdir", () => {
    const xml = `<testsuites><testsuite name="s"><testcase name="a" classname="s" file="/w/test/x.test.js"/>
      <testcase name="b" classname="s" file="C:\\work\\gym\\test\\y.test.js"/></testsuite></testsuites>`;
    const r = parseJunit(xml, "C:\\work\\gym");
    expect(r.cases.map((c) => c.id)).toEqual(["test/x.test.js > a", "test/y.test.js > b"]);
  });
});

describe("parseJunit on pytest-style output", () => {
  it("handles failure, error with text only, skipped and missing file", () => {
    const r = parseJunit(fixture("pytest.xml"));
    expect(r).toMatchObject({ tests: 5, failed: 2, skipped: 1 });
    expect(r.cases.map((c) => [c.id, c.status, c.message])).toEqual([
      ["tests/test_pass.py > test_valid", "pass", null],
      ["tests/test_pass.py > test_expired", "fail", "AssertionError: assert False"],
      ["test_connect", "fail", "fixture 'db' not found"],
      ["test_later", "skip", "not yet"],
      ["test_ok", "pass", null],
    ]);
  });
});

describe("parseJunit structure", () => {
  it("accepts a bare <testsuite> root and nested suites, taking the file from a suite", () => {
    const xml = `<testsuite name="root"><testsuite name="test/a.test.js"><testsuite name="inner">
      <testcase name="deep"><failure>boom</failure></testcase></testsuite></testsuite>
      <testcase name="flat"/></testsuite>`;
    const r = parseJunit(xml);
    expect(r.cases.map((c) => [c.id, c.status, c.message])).toEqual([
      ["flat", "pass", null],
      ["test/a.test.js > deep", "fail", "boom"],
    ]);
  });

  it("takes the file attribute of a suite", () => {
    const xml = `<testsuites><testsuite name="x" file="/w/spec/b.spec.ts"><testcase name="t"/></testsuite></testsuites>`;
    expect(parseJunit(xml).cases[0]?.id).toBe("spec/b.spec.ts > t");
  });

  it("keeps duplicate ids apart", () => {
    const xml = `<testsuite name="s"><testcase name="t"/><testcase name="t"/></testsuite>`;
    expect(parseJunit(xml).cases.map((c) => c.id)).toEqual(["t", "t #2"]);
  });

  it("reads an empty <testsuites/> as zero tests", () => {
    expect(parseJunit("<testsuites/>")).toEqual({ tests: 0, failed: 0, skipped: 0, cases: [] });
  });

  it("uses an empty name when the testcase has none, and an empty failure gives no message", () => {
    const r = parseJunit(`<testsuite><testcase><failure/></testcase></testsuite>`);
    expect(r.cases[0]).toMatchObject({ name: "", status: "fail", message: null });
  });
});

describe("parseJunit errors", () => {
  it.each([
    ["empty.xml", /empty/],
    ["truncated.xml", /broken/],
  ])("%s throws a JunitError", (name, pattern) => {
    expect(() => parseJunit(fixture(name))).toThrow(JunitError);
    expect(() => parseJunit(fixture(name))).toThrow(pattern);
  });

  it("rejects XML that is not JUnit", () => {
    expect(() => parseJunit("<html><body/></html>")).toThrow(/no <testsuites>/);
  });

  it("rejects text that is not XML", () => {
    expect(() => parseJunit("PD_EXIT 0")).toThrow(JunitError);
  });
});

describe("path helpers", () => {
  it.each([
    ["test/a.test.ts", true],
    ["a.test.js", true],
    ["C:\\x\\y", true],
    ["math", false],
    ["tests.test_pass", false],
  ])("looksLikePath(%s) = %s", (value, expected) => {
    expect(looksLikePath(value)).toBe(expected);
  });

  it("makes paths relative only when inside the workdir", () => {
    expect(relativePath("/w/test/a.js", ["/w/"])).toBe("test/a.js");
    expect(relativePath("/elsewhere/a.js", ["/w"])).toBe("/elsewhere/a.js");
  });
});

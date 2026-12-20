import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";

export class JunitError extends Error {
  override name = "JunitError";
}

export type CaseStatus = "pass" | "fail" | "skip";

export interface JunitCase {
  id: string;
  file: string | null;
  name: string;
  status: CaseStatus;
  message: string | null;
}

export interface JunitReport {
  tests: number;
  failed: number;
  skipped: number;
  cases: JunitCase[];
}

const ARRAY_TAGS = new Set(["testsuite", "testcase", "failure", "error", "skipped"]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

/** An outcome element: `<failure message="..">text</failure>`, `<skipped/>` (parsed as "") and so on. */
const outcomeSchema = z.union([
  z.string(),
  z.looseObject({ message: z.string().optional(), "#text": z.string().optional() }),
]);

const caseSchema = z.looseObject({
  name: z.string().default(""),
  classname: z.string().optional(),
  file: z.string().optional(),
  failure: z.array(outcomeSchema).optional(),
  error: z.array(outcomeSchema).optional(),
  skipped: z.array(outcomeSchema).optional(),
});

interface SuiteNode {
  name?: unknown;
  file?: unknown;
  testsuite?: unknown;
  testcase?: unknown;
}

const PATH_EXT = /\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|rs|php|cs|swift)$/;

/** True for `test/a.test.ts`, `C:\x\y.js`, `a.test.js`; false for `math`, `tests.test_pass`. */
export function looksLikePath(value: string): boolean {
  return /[\\/]/.test(value) || PATH_EXT.test(value);
}

/** Forward slashes, and relative to the workdir (`/w/` or the given dir) when inside it. */
export function relativePath(path: string, workdirs: string[]): string {
  const p = path.replaceAll("\\", "/");
  for (const dir of workdirs) {
    const d = dir.replaceAll("\\", "/").replace(/\/?$/, "/");
    if (p.startsWith(d)) return p.slice(d.length);
  }
  return p;
}

function outcomeMessage(outcome: z.infer<typeof outcomeSchema> | undefined): string | null {
  if (outcome === undefined) return null;
  if (typeof outcome === "string") return outcome.trim() || null;
  const text = outcome.message?.trim() || outcome["#text"]?.trim();
  return text || null;
}

function asArray(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function pathOf(value: unknown): string | null {
  return typeof value === "string" && value !== "" && looksLikePath(value) ? value : null;
}

/**
 * Parses JUnit XML as written by vitest, `node --test` and pytest. Throws a
 * `JunitError` on empty, broken or unrecognised input.
 */
export function parseJunit(xml: string, workdir?: string): JunitReport {
  if (xml.trim() === "") throw new JunitError("JUnit XML is empty");
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new JunitError(`JUnit XML is broken: ${valid.err.msg} (line ${valid.err.line})`);
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch (error) {
    throw new JunitError(`JUnit XML is broken: ${(error as Error).message}`);
  }
  const workdirs = ["/w/", ...(workdir ? [workdir] : [])];
  const roots: SuiteNode[] = [];
  if (doc.testsuites !== undefined) {
    // `<testsuites/>` parses as "", which is a valid run with no tests.
    roots.push(typeof doc.testsuites === "object" && doc.testsuites ? (doc.testsuites as SuiteNode) : {});
  } else if (doc.testsuite !== undefined) {
    for (const s of asArray(doc.testsuite)) roots.push(typeof s === "object" && s ? (s as SuiteNode) : {});
  } else {
    throw new JunitError("JUnit XML has no <testsuites> or <testsuite> root");
  }

  const cases: JunitCase[] = [];
  const seen = new Map<string, number>();
  const walk = (suite: SuiteNode, suiteFile: string | null): void => {
    const here = pathOf(suite.file) ?? pathOf(suite.name) ?? suiteFile;
    for (const raw of asArray(suite.testcase)) {
      const parsed = caseSchema.safeParse(typeof raw === "object" && raw ? raw : {});
      if (!parsed.success) throw new JunitError(`JUnit testcase is malformed: ${parsed.error.issues[0]?.message}`);
      const c = parsed.data;
      const rawFile = pathOf(c.file) ?? pathOf(c.classname) ?? here;
      const file = rawFile === null ? null : relativePath(rawFile, workdirs);
      const failure = c.failure?.[0] ?? c.error?.[0];
      let status: CaseStatus = "pass";
      let message: string | null = null;
      if (c.failure || c.error) {
        status = "fail";
        message = outcomeMessage(failure);
      } else if (c.skipped) {
        status = "skip";
        message = outcomeMessage(c.skipped[0]);
      }
      const base = file ? `${file} > ${c.name}` : c.name;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      cases.push({ id: count === 1 ? base : `${base} #${count}`, file, name: c.name, status, message });
    }
    for (const child of asArray(suite.testsuite)) {
      if (typeof child === "object" && child) walk(child as SuiteNode, here);
    }
  };
  for (const root of roots) walk(root, null);

  return {
    tests: cases.length,
    failed: cases.filter((c) => c.status === "fail").length,
    skipped: cases.filter((c) => c.status === "skip").length,
    cases,
  };
}

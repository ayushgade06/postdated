import { z } from "zod";
import { git, type OnLockRemoved, tryGit } from "./gitlock.js";
import type { RunFn } from "./targets.js";
import type { GateCheck } from "./timegate.js";

export class ForgeError extends Error {
  override name = "ForgeError";
}

export function branchOf(bombId: string): string {
  return `postdated/${bombId}`;
}

/** The trailer that ties a commit to one try, so a push replayed after a crash is recognised. */
export function tryTrailer(bombId: string, number: number): string {
  return `Postdated-Try: ${bombId}-${number}`;
}

async function gh(run: RunFn, args: string[], input?: string): Promise<string> {
  const r = await run("gh", args, input === undefined ? undefined : { input });
  if (r.code !== 0)
    throw new ForgeError(
      `gh ${args[0]} ${args[1] ?? ""} failed: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`,
    );
  return r.stdout;
}

export interface PushInput {
  run: RunFn;
  /** The bomb's worktree (its repo's `origin` is the mirror). */
  tree: string;
  bombId: string;
  number: number;
  /** The one line after `Fix time bomb <id>: `. */
  summary: string;
  /** The try's patch against the mirror's `main`. */
  diffPath: string;
  /** Told of each stale git lock that was removed. */
  onLock?: OnLockRemoved;
}

/**
 * Pushes one commit for the try to `postdated/<bomb>` (force-with-lease). When the remote branch already
 * holds this try's commit, nothing is pushed. Returns the pushed commit.
 */
export async function pushTry(p: PushInput): Promise<{ sha: string; pushed: boolean }> {
  const branch = branchOf(p.bombId);
  const trailer = tryTrailer(p.bombId, p.number);
  const inTree = (args: string[]) => git(p.run, p.tree, args, p.onLock);
  const held = await pushedSha(p.run, p.tree, p.bombId, p.number, p.onLock);
  if (held) return { sha: held, pushed: false };
  await inTree(["reset", "--hard", "--quiet", "origin/main"]);
  await inTree(["clean", "-fdxq"]);
  await inTree(["apply", "--whitespace=nowarn", p.diffPath]);
  await inTree(["add", "--all"]);
  await inTree(["commit", "--quiet", "-m", `Fix time bomb ${p.bombId}: ${p.summary}`, "-m", trailer]);
  const sha = (await inTree(["rev-parse", "HEAD"])).trim();
  await inTree(["push", "--quiet", `--force-with-lease=refs/heads/${branch}`, "origin", `HEAD:refs/heads/${branch}`]);
  return { sha, pushed: true };
}

/**
 * The commit of this try on the mirror's `postdated/<bomb>`, after a fetch; undefined when the branch is missing
 * or holds another try. A fetch also brings the mirror's `main` up to date as `origin/main`.
 */
export async function pushedSha(
  run: RunFn,
  tree: string,
  bombId: string,
  number: number,
  onLock?: OnLockRemoved,
): Promise<string | undefined> {
  await git(run, tree, ["fetch", "--prune", "origin"], onLock);
  const remote = await tryGit(
    run,
    tree,
    ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branchOf(bombId)}`],
    onLock,
  );
  if (remote.code !== 0) return undefined;
  const sha = remote.stdout.trim();
  const message = await git(run, tree, ["log", "-1", "--format=%B", sha], onLock);
  return message.includes(tryTrailer(bombId, number)) ? sha : undefined;
}

/** The pushed commit of one try and the worktree to check the mirror's `main` in. */
export interface TryHead {
  run: RunFn;
  sha: string;
  tree: string;
  onLock?: OnLockRemoved | undefined;
}

/** A commit on the mirror's `main` as last fetched; one the clone does not have is not on it. */
async function onMain(head: TryHead, oid: string): Promise<boolean> {
  return (
    (await tryGit(head.run, head.tree, ["merge-base", "--is-ancestor", oid, "origin/main"], head.onLock)).code === 0
  );
}

const OID = z.string().regex(/^[0-9a-f]{4,64}$/);
const mergeCommit = z.looseObject({ oid: OID }).nullable().optional();
const prListSchema = z.array(
  z.looseObject({
    number: z.number().int(),
    url: z.string(),
    state: z.string(),
    headRefOid: z.string().optional(),
    mergeCommit,
  }),
);
const prViewSchema = z.looseObject({
  number: z.number().int().optional(),
  url: z.string().optional(),
  state: z.string(),
  mergedAt: z.string().nullable().optional(),
  headRefOid: z.string().optional(),
  mergeCommit,
  comments: z.array(z.looseObject({ body: z.string() })).optional(),
});

function parseJson<T>(schema: z.ZodType<T>, text: string, what: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ForgeError(`gh gave no JSON for ${what}`);
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ForgeError(`unexpected gh answer for ${what}`);
  return r.data;
}

export interface Pull {
  number: number;
  url: string;
  /** `OPEN`, `MERGED` or `CLOSED`, as GitHub says. */
  state: string;
}

/** A merged pull request is this try's only when it merged this try's commit into the mirror's `main` as it is now. */
async function carriesTry(
  p: { headRefOid?: string | undefined; mergeCommit?: { oid: string } | null | undefined },
  head: TryHead,
): Promise<boolean> {
  const oid = p.mergeCommit?.oid;
  return p.headRefOid === head.sha && oid !== undefined && (await onMain(head, oid));
}

/**
 * The open pull request of the bomb's branch, else a merged one that carries this try (a crew killed after the
 * merge); closed ones are ignored, and so is a merged one from before the mirror's `main` was reset.
 */
export async function findPull(run: RunFn, repo: string, bombId: string, head: TryHead): Promise<Pull | undefined> {
  const list = parseJson(
    prListSchema,
    await gh(run, [
      "pr",
      "list",
      "-R",
      repo,
      "--head",
      branchOf(bombId),
      "--state",
      "all",
      "--json",
      "number,url,state,headRefOid,mergeCommit",
    ]),
    "pr list",
  );
  const open = list.find((p) => p.state === "OPEN");
  if (open) return { number: open.number, url: open.url, state: open.state };
  for (const p of list) {
    if (p.state === "MERGED" && (await carriesTry(p, head))) return { number: p.number, url: p.url, state: p.state };
  }
  return undefined;
}

/** Reuses the branch's open pull request (its body brought up to date) or opens one. */
export async function openPull(
  run: RunFn,
  o: { repo: string; bombId: string; title: string; body: string; head: TryHead },
): Promise<Pull & { created: boolean }> {
  const found = await findPull(run, o.repo, o.bombId, o.head);
  if (found?.state === "MERGED") return { ...found, created: false };
  if (found) {
    await gh(run, ["pr", "edit", "-R", o.repo, String(found.number), "--title", o.title, "--body-file", "-"], o.body);
    return { ...found, created: false };
  }
  const out = await gh(
    run,
    [
      "pr",
      "create",
      "-R",
      o.repo,
      "--base",
      "main",
      "--head",
      branchOf(o.bombId),
      "--title",
      o.title,
      "--body-file",
      "-",
    ],
    o.body,
  );
  const url = out
    .trim()
    .split("\n")
    .reverse()
    .find((l) => /\/pull\/\d+$/.test(l.trim()))
    ?.trim();
  const number = Number(/\/pull\/(\d+)$/.exec(url ?? "")?.[1]);
  if (!url || !Number.isInteger(number) || number <= 0)
    throw new ForgeError("gh pr create printed no pull request URL");
  return { number, url, state: "OPEN", created: true };
}

/** Rewrites a pull request's body (open or merged). */
export async function editPullBody(run: RunFn, repo: string, number: number, body: string): Promise<void> {
  await gh(run, ["pr", "edit", "-R", repo, String(number), "--body-file", "-"], body);
}

export async function viewPull(
  run: RunFn,
  repo: string,
  number: number,
  fields = "number,url,state,mergedAt,headRefOid,mergeCommit",
): Promise<z.infer<typeof prViewSchema>> {
  return parseJson(
    prViewSchema,
    await gh(run, ["pr", "view", "-R", repo, String(number), "--json", fields]),
    "pr view",
  );
}

function short(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : "nothing";
}

/**
 * Merges the try's pull request with a merge commit, only while its head is the try's commit. A pull request
 * GitHub already says merged counts only when it carries this try onto the mirror's `main` (a crew killed after
 * the merge); after a merge its merge commit must be on `main`. Anything else is an error, never "merged".
 */
export async function mergePull(
  run: RunFn,
  repo: string,
  number: number,
  head: TryHead,
): Promise<{ mergedAt: string; merged: boolean }> {
  const before = await viewPull(run, repo, number);
  if (before.headRefOid !== head.sha) {
    throw new ForgeError(`pull request ${number} holds ${short(before.headRefOid)}, not this try's ${short(head.sha)}`);
  }
  const reached = async (v: typeof before) => {
    await git(run, head.tree, ["fetch", "--prune", "origin"], head.onLock);
    return carriesTry(v, head);
  };
  if (before.state === "MERGED") {
    if (before.mergedAt && (await reached(before))) return { mergedAt: before.mergedAt, merged: false };
    throw new ForgeError(`pull request ${number} says merged, but its merge commit is not on main`);
  }
  if (before.state !== "OPEN") throw new ForgeError(`pull request ${number} is ${before.state}`);
  await gh(run, ["pr", "merge", "-R", repo, String(number), "--merge", "--match-head-commit", head.sha]);
  const after = await viewPull(run, repo, number);
  if (after.state !== "MERGED" || !after.mergedAt)
    throw new ForgeError(`pull request ${number} is ${after.state} after merge`);
  if (!(await reached(after)))
    throw new ForgeError(`pull request ${number} merged, but its merge commit is not on main`);
  return { mergedAt: after.mergedAt, merged: true };
}

/** Comments once: a comment holding `marker` already there is not written again. */
export async function commentOnce(
  run: RunFn,
  repo: string,
  number: number,
  marker: string,
  body: string,
): Promise<boolean> {
  const view = await viewPull(run, repo, number, "state,comments");
  if ((view.comments ?? []).some((c) => c.body.includes(marker))) return false;
  await gh(run, ["pr", "comment", "-R", repo, String(number), "--body-file", "-"], `${body}\n\n<!-- ${marker} -->`);
  return true;
}

// ---------------------------------------------------------------- texts

/**
 * Text from target output (test names, messages, model findings) made safe for a pull request: no links, no
 * `@` mentions and no cross-repository references, so nothing points at an original project.
 */
export function safeText(text: string): string {
  return text
    .replaceAll(/\b(?:https?|ftp):\/\/\S+/gi, "[link removed]")
    .replaceAll(/\bwww\.\S+/gi, "[link removed]")
    .replaceAll(/\b[\w.-]+\/[\w.-]+#\d+\b/g, "[reference removed]")
    .replaceAll(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1")
    .replaceAll(/(^|\s)#(\d+)\b/g, "$1no. $2");
}

const RESULT_WORD: Record<GateCheck["result"], string> = { pass: "pass", fail: "fail", not_run: "not run" };

export const CHECK_NAMES: Record<GateCheck["id"], string> = {
  G1: "whole suite passes today",
  G2: "bomb's tests pass around the break",
  G3: "no new failure on risky days",
  G4: "bomb's tests pass 100 years ahead",
  G5: "diff rules",
  G6: "(not built yet)",
  G7: "SonarQube quality gate",
};

export interface PullBodyInput {
  bombId: string;
  breakUtc: string;
  failures: readonly { testId: string; message: string | null }[];
  finding: string | undefined;
  checks: readonly GateCheck[];
  tries: number;
}

export function pullTitle(bombId: string, breakUtc: string): string {
  return `Fix time bomb ${bombId}: tests fail from ${breakUtc}`;
}

export function pullBody(b: PullBodyInput): string {
  const cell = (s: string) => safeText(s).replaceAll("|", "\\|").replaceAll("\n", "<br>");
  const rows = (["G1", "G2", "G3", "G4", "G5", "G6", "G7"] as const).map((id) => {
    const c = b.checks.find((x) => x.id === id);
    return `| ${id} | ${CHECK_NAMES[id]} | ${c ? RESULT_WORD[c.result] : "pending"} | ${c?.detail ? cell(c.detail.slice(0, 500)) : ""} |`;
  });
  return [
    "## What broke",
    "",
    `The tests below pass with the clock one second before ${b.breakUtc} and fail from ${b.breakUtc} on.`,
    "",
    ...b.failures
      .slice(0, 20)
      .map((f) => `- \`${cell(f.testId)}\`${f.message ? `: ${cell(f.message.split("\n")[0] ?? "")}` : ""}`),
    "",
    "## The Detective's finding",
    "",
    b.finding ? safeText(b.finding) : "(none)",
    "",
    "## Gate",
    "",
    "| Check | What | Result | Detail |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    `Tries: ${b.tries}`,
    "",
    "Found and fixed by Postdated. Fix written by Tirion.",
    "",
  ].join("\n");
}

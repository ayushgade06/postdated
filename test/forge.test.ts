import { describe, expect, it } from "vitest";
import {
  branchOf,
  commentOnce,
  ForgeError,
  findPull,
  mergePull,
  openPull,
  pullBody,
  pullTitle,
  pushTry,
  safeText,
  tryTrailer,
} from "../src/forge.js";
import type { SpawnOutcome } from "../src/probe.js";
import type { RunFn } from "../src/targets.js";
import { fakeGh } from "./fake-gh.js";

const REPO = "ayushgade06/pd-gym-pass";

/** A stand-in `git` (remote branches in memory) and `gh` together. */
function world() {
  const remote = new Map<string, { sha: string; message: string }>();
  /** Commits on the mirror's `main`. */
  const main = new Set<string>();
  const gh = fakeGh(REPO, {
    headSha: (head) => remote.get(head)?.sha ?? "none",
    onMerge: (p) => {
      const oid = `c0ffee${p.number}`;
      main.add(oid);
      return oid;
    },
  });
  const pushes: string[][] = [];
  let message = "";
  let n = 0;
  const ok = (stdout = ""): SpawnOutcome => ({ code: 0, stdout, stderr: "" });
  const git = (args: string[]): SpawnOutcome => {
    const [, , cmd, ...rest] = args;
    switch (cmd) {
      case "rev-parse": {
        if (rest[0] === "HEAD") return ok(`sha${n}\n`);
        const branch = (rest.at(-1) as string).replace("refs/remotes/origin/", "");
        const r = remote.get(branch);
        return r ? ok(`${r.sha}\n`) : { code: 1, stdout: "", stderr: "" };
      }
      case "merge-base":
        return main.has(rest[1] as string) ? ok() : { code: 1, stdout: "", stderr: "" };
      case "log":
        return ok([...remote.values()].find((r) => r.sha === rest.at(-1))?.message ?? "");
      case "commit":
        n++;
        message = rest.filter((_, i) => rest[i - 1] === "-m").join("\n\n");
        return ok();
      case "push": {
        pushes.push(args);
        const ref = (rest.at(-1) as string).split(":refs/heads/")[1] as string;
        remote.set(ref, { sha: `sha${n}`, message });
        return ok();
      }
      default:
        return ok();
    }
  };
  const run: RunFn = async (command, args, options) => (command === "gh" ? gh.run(args, options?.input) : git(args));
  const push = () =>
    pushTry({
      run,
      tree: "/w/b1",
      bombId: "b1a2b3c",
      number: 1,
      summary: "fixed date, inside a test",
      diffPath: "/d/1.diff",
    });
  const head = (sha: string) => ({ run, sha, tree: "/w/b1" });
  const open = (sha: string) =>
    openPull(run, { repo: REPO, bombId: "b1a2b3c", title: "t", body: "b", head: head(sha) });
  return { gh, run, remote, main, pushes, push, head, open };
}

describe("the forge", () => {
  it("pushes one commit, opens a pull request on the mirror and merges it", async () => {
    const w = world();
    expect(await w.push()).toEqual({ sha: "sha1", pushed: true });
    expect(w.remote.get("postdated/b1a2b3c")?.message).toBe(
      "Fix time bomb b1a2b3c: fixed date, inside a test\n\nPostdated-Try: b1a2b3c-1",
    );
    expect(w.pushes[0]).toEqual([
      "-C",
      "/w/b1",
      "push",
      "--quiet",
      "--force-with-lease=refs/heads/postdated/b1a2b3c",
      "origin",
      "HEAD:refs/heads/postdated/b1a2b3c",
    ]);
    const pull = await openPull(w.run, {
      repo: REPO,
      bombId: "b1a2b3c",
      title: pullTitle("b1a2b3c", "2027-03-14T09:30:00Z"),
      body: "body",
      head: w.head("sha1"),
    });
    expect(pull).toEqual({ number: 1, url: `https://github.com/${REPO}/pull/1`, state: "OPEN", created: true });
    expect(w.gh.pulls[0]?.title).toBe("Fix time bomb b1a2b3c: tests fail from 2027-03-14T09:30:00Z");
    expect(await mergePull(w.run, REPO, 1, w.head("sha1"))).toEqual({ mergedAt: "2026-12-21T11:00:00Z", merged: true });
    expect(w.gh.calls.filter((c) => c[0] === "pr").every((c) => c[2] === "-R" && c[3] === REPO)).toBe(true);
    expect(w.gh.calls.find((c) => c[1] === "merge")).toEqual([
      "pr",
      "merge",
      "-R",
      REPO,
      "1",
      "--merge",
      "--match-head-commit",
      "sha1",
    ]);
  });

  it("ignores a merged pull request from before the mirror's main was reset, and opens one for the new try", async () => {
    const w = world();
    await w.push();
    await w.open("sha1");
    await mergePull(w.run, REPO, 1, w.head("sha1"));
    w.main.clear(); // main reset to its snapshot: the old merge is gone from it
    const second = await pushTry({
      run: w.run,
      tree: "/w/b1",
      bombId: "b1a2b3c",
      number: 2,
      summary: "s",
      diffPath: "d",
    });
    expect(second.sha).toBe("sha2");
    // Not even the same commit merged before counts once its merge left main.
    expect(await findPull(w.run, REPO, "b1a2b3c", w.head("sha1"))).toBeUndefined();
    expect(await w.open("sha2")).toMatchObject({ number: 2, state: "OPEN", created: true });
    await expect(mergePull(w.run, REPO, 1, w.head("sha2"))).rejects.toThrow(
      "pull request 1 holds sha1, not this try's sha2",
    );
    expect(await mergePull(w.run, REPO, 2, w.head("sha2"))).toMatchObject({ merged: true });
    expect(w.gh.calls.filter((c) => c[1] === "merge").map((c) => c[4])).toEqual(["1", "2"]);
  });

  it("refuses to merge a head that is not the try's, and a merge that did not reach main", async () => {
    const w = world();
    await w.push();
    await w.open("sha1");
    await expect(mergePull(w.run, REPO, 1, w.head("sha9"))).rejects.toThrow(
      "pull request 1 holds sha1, not this try's sha9",
    );
    expect(w.gh.calls.some((c) => c[1] === "merge")).toBe(false);
    // GitHub refuses too when the branch moved between the look and the merge.
    w.remote.set("postdated/b1a2b3c", { sha: "sha7", message: "" });
    const moved = { ...w.head("sha7") };
    const racing: RunFn = async (command, args, options) => {
      if (command === "gh" && args[1] === "merge") w.remote.set("postdated/b1a2b3c", { sha: "sha8", message: "" });
      return w.run(command, args, options);
    };
    await expect(mergePull(racing, REPO, 1, { ...moved, run: racing })).rejects.toThrow(/Head branch was modified/);
    w.remote.set("postdated/b1a2b3c", { sha: "sha7", message: "" });
    const lost = fakeGh(REPO, { headSha: () => "sha7", onMerge: () => "dead01" });
    const run: RunFn = async (command, args, options) =>
      command === "gh" ? lost.run(args, options?.input) : w.run(command, args, options);
    await openPull(run, { repo: REPO, bombId: "b1a2b3c", title: "t", body: "b", head: { ...moved, run } });
    await expect(mergePull(run, REPO, 1, { ...moved, run })).rejects.toThrow(
      "pull request 1 merged, but its merge commit is not on main",
    );
    await expect(mergePull(run, REPO, 1, { ...moved, run })).rejects.toThrow(
      "pull request 1 says merged, but its merge commit is not on main",
    );
  });

  it("finishes after a crash between push and pull request without pushing again", async () => {
    const w = world();
    await w.push();
    w.gh.failNext.add("pr create");
    const open = () => w.open("sha1");
    await expect(open()).rejects.toThrow(ForgeError);
    // The crew comes back: the same try is already on the branch.
    expect(await w.push()).toEqual({ sha: "sha1", pushed: false });
    expect(w.pushes).toHaveLength(1);
    expect((await open()).created).toBe(true);
    expect((await open()).created).toBe(false);
    expect(w.gh.pulls).toHaveLength(1);
    expect(w.gh.calls.filter((c) => c[1] === "edit")).toHaveLength(1);
  });

  it("finishes after a crash between pull request and merge without merging twice", async () => {
    const w = world();
    await w.push();
    await w.open("sha1");
    await mergePull(w.run, REPO, 1, w.head("sha1"));
    // Killed after the merge, before the ledger row: the same try finds its own merge and merges nothing.
    expect(await w.open("sha1")).toMatchObject({ number: 1, state: "MERGED", created: false });
    expect(await mergePull(w.run, REPO, 1, w.head("sha1"))).toEqual({
      mergedAt: "2026-12-21T11:00:00Z",
      merged: false,
    });
    expect(w.gh.calls.filter((c) => c[1] === "merge")).toHaveLength(1);
    expect(w.gh.pulls).toHaveLength(1);
  });

  it("pushes a new try over an older one", async () => {
    const w = world();
    await w.push();
    const second = await pushTry({
      run: w.run,
      tree: "/w/b1",
      bombId: "b1a2b3c",
      number: 2,
      summary: "s",
      diffPath: "/d/2.diff",
    });
    expect(second).toEqual({ sha: "sha2", pushed: true });
    expect(w.remote.get(branchOf("b1a2b3c"))?.message).toContain(tryTrailer("b1a2b3c", 2));
  });

  it("ignores closed pull requests, refuses to merge one, and comments once", async () => {
    const w = world();
    await w.push();
    await w.open("sha1");
    (w.gh.pulls[0] as { state: string }).state = "CLOSED";
    expect(await findPull(w.run, REPO, "b1a2b3c", w.head("sha1"))).toBeUndefined();
    await expect(mergePull(w.run, REPO, 1, w.head("sha1"))).rejects.toThrow("pull request 1 is CLOSED");
    expect(await commentOnce(w.run, REPO, 1, "m-1", "a person must review")).toBe(true);
    expect(await commentOnce(w.run, REPO, 1, "m-1", "a person must review")).toBe(false);
    expect(w.gh.pulls[0]?.comments).toEqual(["a person must review\n\n<!-- m-1 -->"]);
  });

  it("reports gh failures and answers it cannot read", async () => {
    const w = world();
    w.gh.failNext.add("pr list");
    await expect(findPull(w.run, REPO, "b1", w.head("x"))).rejects.toThrow(
      "gh pr list failed: pr list: connection reset",
    );
    const odd: RunFn = async () => ({ code: 0, stdout: "Created\n", stderr: "" });
    await expect(findPull(odd, REPO, "b1", w.head("x"))).rejects.toThrow("gh gave no JSON for pr list");
    const list: RunFn = async (_c, args) => ({ code: 0, stdout: args[1] === "list" ? "[]" : "done\n", stderr: "" });
    await expect(
      openPull(list, { repo: REPO, bombId: "b1", title: "t", body: "b", head: w.head("x") }),
    ).rejects.toThrow(/no pull request URL/);
    const bad: RunFn = async () => ({ code: 0, stdout: '[{"number":"x"}]', stderr: "" });
    await expect(findPull(bad, REPO, "b1", w.head("x"))).rejects.toThrow("unexpected gh answer for pr list");
    const failGit: RunFn = async () => ({ code: 128, stdout: "", stderr: "fatal: no remote" });
    await expect(
      pushTry({ run: failGit, tree: "/w", bombId: "b1", number: 1, summary: "s", diffPath: "d" }),
    ).rejects.toThrow("git fetch failed: fatal: no remote");
  });
});

describe("pull request texts", () => {
  it("drops links, mentions and references to other repositories from target text", () => {
    expect(safeText("see https://github.com/someone/orig/issues/4 and www.x.org, @alice, other/repo#12, #5")).toBe(
      "see [link removed] and [link removed] alice, [reference removed], no. 5",
    );
  });

  it("holds what broke, the finding, the gate table, the tries and the signature", () => {
    const body = pullBody({
      bombId: "b1a2b3c",
      breakUtc: "2027-03-14T09:30:00Z",
      failures: [{ testId: "a current pass is valid", message: "Expected true | got false\nstack" }],
      finding: "fixed date, inside a test (test/pass.test.js:7). See https://example.com @bob",
      checks: [
        { id: "G1", result: "pass", detail: "" },
        { id: "G5", result: "fail", detail: "G5: skip added\nG5: x" },
        { id: "G6", result: "not_run", detail: "not built yet" },
      ],
      tries: 2,
    });
    expect(body).toContain("fail from 2027-03-14T09:30:00Z on");
    expect(body).toContain("- `a current pass is valid`: Expected true \\| got false");
    expect(body).toContain("fixed date, inside a test (test/pass.test.js:7). See [link removed] bob");
    expect(body).toContain("| G1 | whole suite passes today | pass |  |");
    expect(body).toContain("| G5 | diff rules | fail | G5: skip added<br>G5: x |");
    expect(body).toContain("| G6 | (not built yet) | not run | not built yet |");
    expect(body).toContain("| G7 | SonarQube quality gate | pending |  |");
    expect(body).toContain("Tries: 2");
    expect(body).toContain("Found and fixed by Postdated. Fix written by Tirion.");
    expect(body).not.toMatch(/https?:\/\//);
  });
});

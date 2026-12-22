import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Target } from "../src/config.js";
import { prepareWorktree, resetWorktree } from "../src/fixer.js";
import { pushTry } from "../src/forge.js";
import {
  clearStaleLocks,
  GitError,
  GitLockError,
  git,
  indexLocks,
  isLockFailure,
  STALE_LOCK_MS,
  tryGit,
} from "../src/gitlock.js";
import { openLedger } from "../src/ledger.js";
import { realSpawn } from "../src/probe.js";
import { syncBombsFile } from "../src/sonar.js";
import type { RunFn } from "../src/targets.js";
import { makeMirror } from "./git-mirror.js";

const run: RunFn = (command, args, options) => realSpawn(command, args, options).done;

beforeAll(() => {
  for (const who of ["AUTHOR", "COMMITTER"]) {
    process.env[`GIT_${who}_NAME`] ??= "pd";
    process.env[`GIT_${who}_EMAIL`] ??= "pd@example.com";
  }
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "pd-lock-"));
  dirs.push(dir);
  return dir;
}

async function worktree() {
  const dir = folder();
  const url = makeMirror(dir);
  const tree = await prepareWorktree(run, { workDir: join(dir, "work"), targetId: "gym", bombId: "b1", url });
  const [own, shared] = indexLocks(tree) as [string, string];
  return { tree, repo: join(dir, "work", "gym", "repo"), own, shared };
}

function lock(path: string, ageMs: number): void {
  writeFileSync(path, "");
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
}

const OLD = STALE_LOCK_MS + 60_000;

describe("git locks", () => {
  it("finds the lock of a worktree and of the repo it belongs to, where git itself puts them", async () => {
    const w = await worktree();
    const gitDir = execFileSync("git", ["-C", w.tree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
    lock(join(gitDir, "index.lock"), 0);
    expect(existsSync(w.own)).toBe(true);
    expect(indexLocks(w.repo)).toEqual([w.shared]);
    expect(indexLocks(join(w.tree, "test"))).toEqual([]);
    const odd = folder();
    writeFileSync(join(odd, ".git"), "nonsense");
    expect(indexLocks(odd)).toEqual([]);
  }, 60_000);

  it("removes stale locks before a git call and says which", async () => {
    const w = await worktree();
    lock(w.own, OLD);
    lock(w.shared, OLD);
    writeFileSync(join(w.tree, "test", "pass.test.js"), "changed");
    const removed: string[] = [];
    await resetWorktree(run, w.tree, (p) => removed.push(p));
    expect(removed).toEqual([w.own, w.shared]);
    expect(existsSync(w.own) || existsSync(w.shared)).toBe(false);
    expect(readFileSync(join(w.tree, "test", "pass.test.js"), "utf8")).not.toBe("changed");
    await clearStaleLocks(w.tree, (p) => removed.push(p));
    expect(removed).toHaveLength(2);
  }, 60_000);

  it("leaves a fresh lock held by a live git alone, and fails as a lock failure", async () => {
    const w = await worktree();
    const held = openSync(w.own, "wx");
    try {
      const removed: string[] = [];
      const error = await resetWorktree(run, w.tree, (p) => removed.push(p)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GitLockError);
      expect(isLockFailure((error as Error).message)).toBe(true);
      expect(removed).toEqual([]);
      expect(existsSync(w.own)).toBe(true);
    } finally {
      closeSync(held);
    }
  }, 60_000);

  it("leaves the shared lock alone while a git of the crew runs in the repo, however old it is", async () => {
    const w = await worktree();
    lock(w.shared, OLD);
    let finish = () => {};
    const slow: RunFn = async () => {
      lock(w.shared, OLD); // its own lock, taken after the clean-up
      await new Promise<void>((done) => {
        finish = done;
      });
      return { code: 0, stdout: "", stderr: "" };
    };
    const running = tryGit(slow, w.repo, ["gc"]);
    await clearStaleLocks(w.tree);
    expect(existsSync(w.shared)).toBe(true);
    finish();
    await running;
    await clearStaleLocks(w.tree);
    expect(existsSync(w.shared)).toBe(false);
  }, 60_000);

  it("clears stale locks for the forge's push and the report sync too", async () => {
    const w = await worktree();
    const removed: string[] = [];
    const onLock = (p: string) => removed.push(p);
    const diffPath = join(w.tree, "..", "b1.diff");
    writeFileSync(
      diffPath,
      "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+x\n",
    );
    lock(w.own, OLD);
    expect((await pushTry({ run, tree: w.tree, bombId: "b1", number: 1, summary: "s", diffPath, onLock })).pushed).toBe(
      true,
    );
    expect(removed).toEqual([w.own]);

    const ledger = openLedger(":memory:");
    try {
      const workDir = join(w.repo, "..", "..");
      const target = { id: "gym" } as Target;
      const url = execFileSync("git", ["-C", w.repo, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
      execFileSync("git", ["-C", url, "config", "receive.denyCurrentBranch", "updateInstead"]);
      const sync = () => syncBombsFile({ run, ledger, target, workDir, url, onLock });
      expect((await sync()).kind).toBe("pushed");
      const main = indexLocks(join(workDir, "gym", "main"))[0] as string;
      lock(main, OLD);
      expect((await sync()).kind).toBe("unchanged");
      expect(removed).toEqual([w.own, main]);
    } finally {
      ledger.close();
    }
  }, 60_000);

  it("runs the calls on one folder one after the other, also after a failure", async () => {
    const dir = folder();
    const order: string[] = [];
    const slow: RunFn = async (_c, args) => {
      const name = args.at(-1) as string;
      order.push(`${name} starts`);
      await new Promise((done) => setTimeout(done, 5));
      order.push(`${name} ends`);
      return { code: name === "a" ? 1 : 0, stdout: "", stderr: "fatal: no remote\nmore" };
    };
    const [a, b] = await Promise.allSettled([git(slow, dir, ["a"]), git(slow, dir, ["b"])]);
    expect(order).toEqual(["a starts", "a ends", "b starts", "b ends"]);
    expect(b.status).toBe("fulfilled");
    const reason = (a as PromiseRejectedResult).reason as Error;
    expect(reason).toBeInstanceOf(GitError);
    expect(reason).not.toBeInstanceOf(GitLockError);
    expect(reason.message).toBe("git a failed: fatal: no remote");
  });
});

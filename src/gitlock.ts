import { readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SpawnOutcome } from "./probe.js";
import type { RunFn } from "./targets.js";

/**
 * The one place that runs git for the crew and knows about its locks. Calls on one worktree run one after the
 * other, so an `index.lock` found before a call is never the crew's own: it is left over, or another program's.
 */

/** No git holds an index lock this long on a worktree of ours: an older one belongs to a process that is gone. */
export const STALE_LOCK_MS = 2 * 60_000;

/** Called with the path of each stale lock that was removed. */
export type OnLockRemoved = (path: string) => void;

export class GitError extends Error {
  override name = "GitError";
}

/** Git could not take the index lock of a worktree: that worktree's problem, not the night's. */
export class GitLockError extends GitError {
  override name = "GitLockError";
}

export function isLockFailure(text: string): boolean {
  return /index\.lock': File exists/i.test(text);
}

function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** The index lock of the worktree at `cwd`, then that of the repo it belongs to; none when it is no worktree yet. */
export function indexLocks(cwd: string): string[] {
  try {
    const dotGit = join(cwd, ".git");
    if (statSync(dotGit).isDirectory()) return [join(realPath(dotGit), "index.lock")];
    const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
    if (!gitDir) return [];
    const own = realPath(resolve(cwd, gitDir.trim()));
    // `<repo>/.git/worktrees/<name>`
    return [join(own, "index.lock"), join(dirname(dirname(own)), "index.lock")];
  } catch {
    return [];
  }
}

/** The last git job of each folder; a folder in here may have a git of ours running. */
const tails = new Map<string, Promise<void>>();

function inTurn<T>(cwd: string, job: () => T | Promise<T>): Promise<T> {
  const key = realPath(cwd);
  const mine = (tails.get(key) ?? Promise.resolve()).then(job);
  const tail = mine.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return mine;
}

function removeStale(cwd: string, onRemoved: OnLockRemoved | undefined): void {
  for (const [i, lock] of indexLocks(cwd).entries()) {
    // The shared repo's lock may be held by a git of ours that runs in the repo folder itself.
    if (i > 0 && tails.has(dirname(dirname(lock)))) continue;
    try {
      // File times are the host's, so this is the real clock, never the crew's.
      if (Date.now() - statSync(lock).mtimeMs <= STALE_LOCK_MS) continue;
      rmSync(lock);
    } catch {
      continue; // gone already, or still open in another program (Windows): left alone
    }
    onRemoved?.(lock);
  }
}

/** Removes the stale index locks of a worktree and of its repo. */
export function clearStaleLocks(cwd: string, onRemoved?: OnLockRemoved): Promise<void> {
  return inTurn(cwd, () => removeStale(cwd, onRemoved));
}

/** Runs git in `cwd` once stale locks are out of the way; the caller reads the exit code. */
export function tryGit(run: RunFn, cwd: string, args: string[], onRemoved?: OnLockRemoved): Promise<SpawnOutcome> {
  return inTurn(cwd, () => {
    removeStale(cwd, onRemoved);
    return run("git", ["-C", cwd, ...args]);
  });
}

/** As `tryGit`, but a failure throws: `GitLockError` when an index lock was in the way, else `GitError`. */
export async function git(run: RunFn, cwd: string, args: string[], onRemoved?: OnLockRemoved): Promise<string> {
  const r = await tryGit(run, cwd, args, onRemoved);
  if (r.code === 0) return r.stdout;
  const text = (r.stderr || r.stdout).trim();
  const message = `git ${args[0]} failed: ${text.split("\n")[0] ?? ""}`;
  throw isLockFailure(text) ? new GitLockError(message) : new GitError(message);
}

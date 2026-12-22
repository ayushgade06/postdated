import type { SpawnOutcome } from "../src/probe.js";

export interface FakePull {
  number: number;
  head: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  title: string;
  body: string;
  mergedAt: string | null;
  comments: string[];
  /** Set when merged: the head it merged and its merge commit; an open pull request follows its branch. */
  headRefOid?: string;
  mergeCommit?: string | null;
}

export interface FakeGhOptions {
  /** The commit a branch holds now, as GitHub sees it. */
  headSha?: (head: string) => string;
  /** Merges on the mirror; returns the merge commit. */
  onMerge?: (p: FakePull) => string;
}

/** A stand-in `gh` for one mirror: pull requests in memory, every call recorded, failures on demand. */
export function fakeGh(repo: string, o: FakeGhOptions = {}) {
  const headSha = o.headSha ?? (() => "abc123");
  const headOf = (p: FakePull) => p.headRefOid ?? headSha(p.head);
  const pulls: FakePull[] = [];
  const calls: string[][] = [];
  const failNext = new Set<string>();
  const ok = (stdout = ""): SpawnOutcome => ({ code: 0, stdout, stderr: "" });
  const url = (n: number) => `https://github.com/${repo}/pull/${n}`;
  const run = (args: string[], input?: string): SpawnOutcome => {
    calls.push(args);
    const verb = `${args[0]} ${args[1]}`;
    if (failNext.delete(verb)) return { code: 1, stdout: "", stderr: `${verb}: connection reset` };
    if (args[2] !== "-R" || args[3] !== repo) return { code: 1, stdout: "", stderr: `wrong repo ${args[3]}` };
    const byNumber = () => pulls.find((p) => p.number === Number(args[4]));
    switch (verb) {
      case "pr list": {
        const head = args[args.indexOf("--head") + 1];
        return ok(
          JSON.stringify(
            pulls
              .filter((p) => p.head === head)
              .map((p) => ({
                number: p.number,
                url: url(p.number),
                state: p.state,
                headRefOid: headOf(p),
                mergeCommit: p.mergeCommit ? { oid: p.mergeCommit } : null,
              })),
          ),
        );
      }
      case "pr create": {
        const p: FakePull = {
          number: pulls.length + 1,
          head: args[args.indexOf("--head") + 1] as string,
          state: "OPEN",
          title: args[args.indexOf("--title") + 1] as string,
          body: input ?? "",
          mergedAt: null,
          comments: [],
        };
        pulls.push(p);
        return ok(`Creating pull request\n${url(p.number)}\n`);
      }
      case "pr edit": {
        const p = byNumber();
        if (p) p.body = input ?? p.body;
        return ok();
      }
      case "pr view": {
        const p = byNumber();
        if (!p) return { code: 1, stdout: "", stderr: "no pull request" };
        return ok(
          JSON.stringify({
            number: p.number,
            url: url(p.number),
            state: p.state,
            mergedAt: p.mergedAt,
            headRefOid: headOf(p),
            mergeCommit: p.mergeCommit ? { oid: p.mergeCommit } : null,
            comments: p.comments.map((body) => ({ body })),
          }),
        );
      }
      case "pr merge": {
        const p = byNumber();
        const match = args.indexOf("--match-head-commit");
        if (p && match > 0 && args[match + 1] !== headOf(p)) {
          return { code: 1, stdout: "", stderr: "Head branch was modified. Review and try the merge again." };
        }
        if (p) {
          p.headRefOid = headOf(p);
          p.mergeCommit = o.onMerge ? o.onMerge(p) : `fe00${p.number}`;
          p.state = "MERGED";
          p.mergedAt = "2026-12-21T11:00:00Z";
        }
        return ok();
      }
      case "pr comment": {
        byNumber()?.comments.push(input ?? "");
        return ok();
      }
      default:
        return { code: 1, stdout: "", stderr: `unknown gh ${verb}` };
    }
  };
  return { pulls, calls, failNext, run, url, headOf };
}

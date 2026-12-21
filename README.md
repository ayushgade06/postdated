# Postdated

**An overnight agent crew that runs your test suite on every day of next year, finds the exact second it breaks, and fixes it before that day comes.**

<!-- Year Map picture goes here after the official night: docs/yearmap.png -->

Some builds break with nobody touching the code: a date written into a test or a config simply passes. Postdated finds those days before they arrive. At night it runs a project's tests on every day of the next two years in sealed containers with a shifted clock, pins each failure to the second, has Tirion write the fix, and merges it only when its own time gate and SonarQube both pass.

One real example from this repository's first runs: [harmonic-beacon-webapp](https://github.com/AlterMundi/harmonic-beacon-webapp) at commit `505788531203` has 16 tests that pass at `2026-12-31T23:59:59Z` and fail from **`2027-01-01T00:00:00Z`**: two test files give a session ticket a fixed expiry of New Year 2027. Postdated found that second twice, ten minutes apart, before the day came.

## Where to find everything

| What                   | Where                                                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public repository      | this one, Apache-2.0                                                                                                                                                                                 |
| SonarQube quality gate | [sonarcloud.io: ayushgade06_postdated](https://sonarcloud.io/project/overview?id=ayushgade06_postdated) (checked on every pull request)                                                              |
| Agents on Omega        | [`src/queue.ts`](src/queue.ts), [`src/crew.ts`](src/crew.ts), [`src/nightly.ts`](src/nightly.ts), [`src/agents.ts`](src/agents.ts), [`src/fixer.ts`](src/fixer.ts), [`src/report.ts`](src/report.ts) |
| Six-hour log           | `runs/<shift>/night-shift.log` and `log.jsonl` (added after the official run)                                                                                                                        |
| Plug test              | the **Proof** page, and "Pull the plug yourself" below                                                                                                                                               |
| Morning report         | **The Postdate** page                                                                                                                                                                                |
| Build evidence         | [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md): every Tirion session and every SonarQube finding                                                                                                           |

## How it works

1. **Traveller** (sweep). Omega's durable work queue holds one job per target and day. Each job runs the target's suite in Docker with `--network none`, non-root, all capabilities dropped, and libfaketime freezing the clock at noon UTC of that day. The first line inside the container prints the clock it sees; a probe whose clock does not match is void.
2. **Rechecker and bisector.** A failing day is re-run three times (flaky tests are dismissed), then bisected to the second with probes scoped to the failing files. A second bisect at least ten minutes later must land on the same second; a moving instant is dismissed as an artefact.
3. **Detective** (Omega model agent). Reads the failing tests and the code they import as fenced data, and returns a checked finding: class of bomb, root cause, whether the fault is in a test or in product code, and a repair strategy. Spend is recorded in the ledger against a hard budget.
4. **Fixer** (Tirion under Omega's supervisor). One git worktree per bomb on a snapshot mirror of the project. Tirion runs headless with the shell, web and publishing tools denied (the run fails closed if the deny list did not apply), with read-only access to SonarQube's issues.
5. **Gatekeeper.** The time gate G1–G5: the whole suite passes today; the bomb's tests pass one second before and after the break; no new failure on risky days; they pass 100 years ahead; and diff rules (no test removed or skipped, no assertion dropped, no dependency change, no later date typed in). Then SonarQube's quality gate on the pull request (G7). Fixes that touch only tests are merged; fixes that touch product code stay open for a person.
6. **Editor** (Omega model agent). Writes the morning report from ledger facts only; every number it writes is checked against the ledger, and a failed check falls back to a template that says so.

Every step is written to a SQLite ledger before its lease is completed, so a hard kill costs at most the probes that were running. On restart the crew counts "repeated" from the ledger's own events: it must read 0.

## Pull the plug yourself

```sh
git clone https://github.com/ayushgade06/postdated && cd postdated
npm ci && npm run build
node dist/cli.js prepare --target gym-pass
node dist/cli.js shift --hours 1 --days 120 --target gym-pass
```

Open http://127.0.0.1:2027, kill the process any way you like (Ctrl+C, closing the terminal, `docker kill`), then run the last command again. The page and the log show `back on. N days kept, 0 repeated`. Needs Docker; fixing needs a Tirion login, a mirror and keys (see `.env.example`), and is skipped without them.

## Honest limits

See [`docs/LIMITS.md`](docs/LIMITS.md). In short: only time-driven failures are found; the clock is frozen at chosen instants, so a bomb shorter than the probe spacing can hide between them until a neighbour fails; time zones other than the target's configured one are not swept; G6 (a second fixer reviewing the fix) is not built; fixes are merged only on snapshot mirrors, never on the original projects, and nothing is ever sent to their maintainers.

## Built with

- **[Tirion](https://github.com/tirioncode/tirion)** wrote all of Postdated's code from milestone briefs, headless (`tirion --prompt @brief --mode build`), and fixed every SonarQube finding. Sessions are listed in [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md).
- **Omega** (`@future-agi/omega-core` 1.8.3): work queues, the daily schedule, the subagent supervisor that runs Tirion, the Detective and Editor agents, and traces.
- **SonarQube Cloud**: quality gate on every pull request here and on every fix pull request on the mirrors; time bombs are reported to it as external issues.
- **Other AI tool: Claude Code** (Anthropic) wrote the milestone briefs, reviewed Tirion's work, ran the checks, and wrote this README and the build log entries marked as its own.

## Credits

- [libfaketime](https://github.com/wolfcw/libfaketime) (GPL-2.0, used as a system library inside the containers, not distributed here) shifts the clock.
- Prior art: [jetlag](https://github.com/OmShiv/jetlag) (MIT) runs tests under other time zones and a set of tricky dates; [chronos](https://github.com/Molret/chronos) (MIT) gives Linux sandboxes a clock you control. Postdated adds every day of a year, the exact second, the fix, the proof and the gate.
- Target projects, used as snapshot mirrors under their own licences: [harmonic-beacon-webapp](https://github.com/AlterMundi/harmonic-beacon-webapp) (Apache-2.0), [project-room](https://github.com/Uuriko/project-room) (Apache-2.0). `samples/gym-pass` is our own planted sample; every bomb in it is labelled as planted.
- Fonts: Big Shoulders Display, Special Elite, Newsreader (SIL Open Font License), bundled with their licences.

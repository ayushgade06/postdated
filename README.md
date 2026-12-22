# Postdated

**An overnight agent crew that runs your test suite on every day of next year, finds the exact second it breaks, and fixes it before that day comes.**

![The Year Map of the official night: one square per day, failing days marked](docs/yearmap.png)

Some builds break with nobody touching the code: a date written into a test or a config simply passes. Postdated finds those days before they arrive. At night it runs a project's tests on every day of the next two years in sealed containers with a shifted clock, pins each failure to the second, has Tirion write the fix, and merges it only when its own time gate and SonarQube both pass.

One real example from this repository's first runs: [harmonic-beacon-webapp](https://github.com/AlterMundi/harmonic-beacon-webapp) at commit `505788531203` has 16 tests that pass at `2026-12-31T23:59:59Z` and fail from **`2027-01-01T00:00:00Z`**: two test files give a session ticket a fixed expiry of New Year 2027. Postdated found that second twice, ten minutes apart, before the day came.

## The official night

One shift, `s-20261221-095335`: Monday 21 December 2026, 15:23 IST, to Tuesday 22 December, 01:23 IST. It ran three targets on 740 dates each and ended by itself. These numbers come from the crew's ledger and log, checked again afterwards against GitHub:

| | |
| --- | --- |
| Days decided | **1,934 of 2,220** (risky days and every seventh day first; 1 day void, 285 never reached) |
| Longest stretch with nobody touching it | **6.54 hours**, 15:35 to 22:07 IST |
| Plug test | window closed 22:09, started again 22:26: `back on. 1,102 days kept, 0 repeated, 2 interrupted days run again` |
| Probes run twice | **0** |
| Time bombs confirmed to the second | **9**: 3 in real projects, 6 of the ones we planted in `gym-pass` |
| Suspects dismissed | 8 (7 flaky tests, 1 file-age false alarm) |
| Fixes merged on the mirrors | **2**: [project-room #2](https://github.com/ayushgade06/pd-project-room/pull/2) (real project) and [gym-pass #5](https://github.com/ayushgade06/pd-gym-pass/pull/5) (planted) |
| Fixes left for a person | 2, because they change product code: [gym-pass #4](https://github.com/ayushgade06/pd-gym-pass/pull/4) and [#6](https://github.com/ayushgade06/pd-gym-pass/pull/6) |
| Not fixed | 5: see below |

The three real bombs:

| Project | Breaks at (UTC) | Tests | What the crew did |
| --- | --- | --- | --- |
| project-room | 2027-01-01 00:00:00 | 4 | Fixed and merged on the mirror |
| harmonic-beacon-webapp | 2027-01-01 00:00:00 | 16 | Fix written, but its gate never ran (stale git lock) |
| harmonic-beacon-webapp | 2027-08-05 00:00:00 | 13 | Three tries, all rejected by the time gate, parked |

### What went wrong that night

- **The log claims three merges. Two happened.** At 16:49 the crew logged a merge of gym-pass pull request #1 (bomb `bdeb118`). That pull request had been merged that morning by a development check, and the mirror was reset before the night. The crew took the old merge for its own, so the new fix never reached `main`. We count two. The log is published as the crew wrote it.
- **A stale git lock blocked the most important fix.** A Tirion run left an `index.lock` behind at 16:58, the gate for `bc6f389` failed six times, and the job was given up without telling anyone.
- **We touched one file, after the quiet stretch.** At 22:10, during the plug test and with the crew down, we deleted that empty lock file. It changed nothing: the job was already dead.
- **The quiet stretch starts 11.5 minutes late.** The crew wrote no heartbeat while it prepared its targets, so we do not count that time.
- **285 days were never decided.** The machine was shared with other builds for the first hours.

The fixes for these came after the night and are listed in [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md).

## Judging criteria and where the proof is

| Criterion | Evidence |
| --- | --- |
| Tirion and SonarQube (25) | [Quality gate on `main`](https://sonarcloud.io/project/overview?id=ayushgade06_postdated). [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md) names every Tirion session and the SonarQube findings it fixed (S2871, S5443, S4335, S5850, S8786). The night's own Tirion runs are in [`runs/s-20261221-095335/tirion/`](runs/s-20261221-095335/tirion) |
| Omega (25) | Work queues in [`src/queue.ts`](src/queue.ts), daily schedule in [`src/nightly.ts`](src/nightly.ts), model agents in [`src/agents.ts`](src/agents.ts), the supervisor that runs Tirion in [`src/fixer.ts`](src/fixer.ts). Every agent step of the night: [`runs/s-20261221-095335/trace.json`](runs/s-20261221-095335/trace.json) |
| Both together (20) | [project-room #2](https://github.com/ayushgade06/pd-project-room/pull/2): Omega's crew pinned the second and filed it in SonarQube, Tirion wrote the fix, the SonarQube gate turned down try 1, Tirion tried again, the gate passed and the crew merged. Log lines 15:32 to 16:10. The gate objected to the time-bomb issue the crew had filed itself; try 2 is the same fix with a comment, so this shows the loop working, not SonarQube catching a bad fix |
| Would a real team leave this running? (20) | [`night-shift.log`](runs/s-20261221-095335/night-shift.log): 6.54 hours untouched, a hard stop, 0 repeated. Six fix tries were turned down, product code was never merged alone, and the section above says what failed |
| Demo video (10) | Link added with the submission |

## Where to find everything

| What                   | Where                                                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public repository      | this one, Apache-2.0                                                                                                                                                                                 |
| SonarQube quality gate | [sonarcloud.io: ayushgade06_postdated](https://sonarcloud.io/project/overview?id=ayushgade06_postdated) (checked on every pull request)                                                              |
| Agents on Omega        | [`src/queue.ts`](src/queue.ts), [`src/crew.ts`](src/crew.ts), [`src/nightly.ts`](src/nightly.ts), [`src/agents.ts`](src/agents.ts), [`src/fixer.ts`](src/fixer.ts), [`src/report.ts`](src/report.ts) |
| Six-hour log           | [`runs/s-20261221-095335/night-shift.log`](runs/s-20261221-095335/night-shift.log) (readable) and [`log.jsonl`](runs/s-20261221-095335/log.jsonl) (every event)                                                                                        |
| Plug test              | the **Proof** page, and "Pull the plug yourself" below                                                                                                                                               |
| Morning report         | **The Postdate** page, and [`runs/s-20261221-095335/report.md`](runs/s-20261221-095335/report.md). The shift ended before 07:00, so we ran `postdated report` by hand the next morning                                                |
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

See [`docs/LIMITS.md`](docs/LIMITS.md), and "What went wrong that night" above. In short: traces stayed in local files, because Future AGI access was still on the early-access list; only time-driven failures are found; the clock is frozen at chosen instants, so a bomb shorter than the probe spacing can hide between them until a neighbour fails; time zones other than the target's configured one are not swept; G6 (a second fixer reviewing the fix) is not built; fixes are merged only on snapshot mirrors, never on the original projects, and nothing is ever sent to their maintainers.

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

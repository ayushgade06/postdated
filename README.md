# Postdated

**An overnight agent crew that runs your test suite on every day of next year, finds the exact second it breaks, and fixes it before that day comes.**

**[Watch the demo](https://youtu.be/IP2YuTh6RcE)** (2:36).

**[See the recorded night in your browser](https://ayushgade06.github.io/postdated/)**: the Year Map, the morning report, the proof page and every bomb. It is a recording of 22 December 2026, not a live run.

![The Year Map at the end of the official night: 2,220 days decided, 10 bombs confirmed, 6 merged, 4 left for a person](docs/yearmap.png)

<sub>The live page at 22:16 IST on 22 December. One square is one day over all three projects; a day stays red while a bomb left for a person still breaks it. `?` marks a flaky day.</sub>

Some builds break with nobody touching the code: a date written into a test or a config simply passes. Postdated finds those days before they arrive. At night it runs a project's tests on every day of the next two years in sealed containers with a shifted clock, pins each failure to the second, has Tirion write the fix, and merges it only when its own time gate and SonarQube both pass.

One real example from this repository's first runs: [harmonic-beacon-webapp](https://github.com/AlterMundi/harmonic-beacon-webapp) at commit `505788531203` has 16 tests that pass at `2026-12-31T23:59:59Z` and fail from **`2027-01-01T00:00:00Z`**: two test files give a session ticket a fixed expiry of New Year 2027. Postdated found that second twice, ten minutes apart, before the day came.

## The official night

One shift, `s-20261222-065212`: Tuesday 22 December 2026, 12:22 to 22:22 IST. Three targets, 740 dates each, no database left over from an earlier run. It ended by itself. These numbers come from the crew's ledger and log, checked again afterwards against GitHub:

|                                         |                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Days decided                            | **2,220 of 2,220**, 0 void                                                                                                      |
| Longest stretch with nobody touching it | **6.28 hours**, 12:22 to 18:38 IST                                                                                              |
| Plug test, on film                      | window closed at 18:43:22, same command again at 18:44:23: `back on. 1,433 days kept, 0 repeated, 2 interrupted days run again` |
| Probes run twice                        | **0** of 2,703                                                                                                                  |
| Time bombs confirmed to the second      | **10**: 3 in real projects, 7 that we planted in `gym-pass`                                                                     |
| Suspects dismissed                      | 4 (3 flaky tests, 1 instant that moved with the start time)                                                                     |
| Fixes merged on the mirrors             | **6**: all 3 real bombs and 3 planted ones. **5 are proper fixes, 1 is not**: see below                                         |
| Left for a person                       | 4 planted ones: 3 fixes that change product code, 1 with no safe automatic fix                                                  |
| Fix tries turned down                   | 4 of 13: 2 by the time gate, 2 by SonarQube                                                                                     |

The three real bombs, all found, fixed and merged by the crew alone:

| Project                | Breaks at (UTC)     | Tests | Fix                                                                                                                                                |
| ---------------------- | ------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| harmonic-beacon-webapp | 2027-01-01 00:00:00 | 16    | [pull request #1](https://github.com/ayushgade06/pd-harmonic-beacon-webapp/pull/1), first try                                                      |
| project-room           | 2027-01-01 00:00:00 | 4     | [pull request #1](https://github.com/ayushgade06/pd-project-room-2/pull/1), second try                                                             |
| harmonic-beacon-webapp | 2027-08-05 00:00:00 | 13    | [pull request #2](https://github.com/ayushgade06/pd-harmonic-beacon-webapp/pull/2), second try: the time gate saw try 1 still fail 100 years ahead |

### What went wrong that night

- **One merge did not fix the bug.** [gym-pass #6](https://github.com/ayushgade06/pd-gym-pass-2/pull/6) (planted): the Detective said the bug is in product code. Try 1 changed that code and SonarQube turned it down for missing coverage. Try 2 only pinned the test to a fixed date. Every gate passed, the crew merged it, and the bug is still in `src/classes.js`. The crew's rule trusted fixes that touch only tests. Since [pull request #14](https://github.com/ayushgade06/postdated/pull/14) it leaves such a fix for a person.
- **The morning report has two slips.** It lists that merge under "Fixed overnight", and its headline says "login tests" where the 16 tests are contribution and tapestry route tests. Both are still in [`report.md`](runs/s-20261222-065212/report.md), which stays as the crew wrote it.
- **One test was left out after the restart.** When harmonic-beacon was prepared again, a telemetry test failed one of three control runs at the current time, so the crew excluded it from then on.
- **The report came before the end.** It was due at 20:52, so it says 1,939 days decided. The last day was decided at about 21:46. The [recorded page](https://ayushgade06.github.io/postdated/report/) works its numbers out again from the finished ledger, so it says 2,220; `report.md` is what the crew wrote at 20:52.
- **We redesigned the report page after the night.** It was hard to read for a newcomer. [Pull request #17](https://github.com/ayushgade06/postdated/pull/17) changed the layout and the wording around the facts, and moved the bad merge out of "Fixed overnight". The headline and the lead are still the Editor's own words, and the run's data is the same. The plug test recording shows the page as it was that night.
- **An earlier night came first.** `s-20261221-095335` (21 December) decided 1,934 of 2,220 days and merged 2 fixes, while its log claimed 3. We fixed what it showed us and ran again on fresh mirrors: [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md).

The plug test was done by a script that Claude Code started at our request: it closed the crew's window, waited a minute and ran the same command again. Nothing else was touched during the shift.

## Judging criteria and where the proof is

| Criterion                                  | Evidence                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tirion and SonarQube (25)                  | [Quality gate on `main`](https://sonarcloud.io/project/overview?id=ayushgade06_postdated). [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md) names every Tirion session and the SonarQube findings it fixed (S2871, S5443, S4335, S5850, S8786). The night's 13 Tirion runs: [`runs/s-20261222-065212/tirion/`](runs/s-20261222-065212/tirion)                                                 |
| Omega (25)                                 | Work queues in [`src/queue.ts`](src/queue.ts), daily schedule in [`src/nightly.ts`](src/nightly.ts), model agents in [`src/agents.ts`](src/agents.ts), the supervisor that runs Tirion in [`src/fixer.ts`](src/fixer.ts). Every agent step of the night: [`trace.json`](runs/s-20261222-065212/trace.json)                                                                            |
| Both together (20)                         | [project-room #1](https://github.com/ayushgade06/pd-project-room-2/pull/1): Omega's crew pinned the second and filed it in SonarQube, Tirion wrote the fix, the gate turned down try 1, Tirion tried again, the gate passed and the crew merged. The gate objected to the time-bomb issue the crew had filed itself, so this shows the loop working, not SonarQube catching a bad fix |
| Would a real team leave this running? (20) | [`night-shift.log`](runs/s-20261222-065212/night-shift.log): 6.28 hours untouched, a hard stop, 0 repeated, every day decided. Product code was never merged without a person, and the section above says what failed                                                                                                                                                                 |
| Demo video (10)                            | [2:36 on YouTube](https://youtu.be/IP2YuTh6RcE)                                                                                                                                                                                                                                                                                                                                       |

## Where to find everything

| What                   | Where                                                                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public repository      | this one, Apache-2.0                                                                                                                                                                                                        |
| SonarQube quality gate | [sonarcloud.io: ayushgade06_postdated](https://sonarcloud.io/project/overview?id=ayushgade06_postdated) (checked on every pull request)                                                                                     |
| Agents on Omega        | [`src/queue.ts`](src/queue.ts), [`src/crew.ts`](src/crew.ts), [`src/nightly.ts`](src/nightly.ts), [`src/agents.ts`](src/agents.ts), [`src/fixer.ts`](src/fixer.ts), [`src/report.ts`](src/report.ts)                        |
| Six-hour log           | [`runs/s-20261222-065212/night-shift.log`](runs/s-20261222-065212/night-shift.log) (readable) and [`log.jsonl`](runs/s-20261222-065212/log.jsonl) (every event)                                                             |
| Plug test              | the [**Proof** page](https://ayushgade06.github.io/postdated/proof/), and "Pull the plug yourself" below                                                                                                                    |
| Morning report         | [**The Postdate** page](https://ayushgade06.github.io/postdated/report/), and [`runs/s-20261222-065212/report.md`](runs/s-20261222-065212/report.md). Written by the crew itself at 20:52 IST, the time we set for this run |
| Build evidence         | [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md): every Tirion session and every SonarQube finding                                                                                                                                  |

## How it works

1. **Traveller** (sweep). Omega's durable work queue holds one job per target and day. Each job runs the target's suite in Docker with `--network none`, non-root, all capabilities dropped, and libfaketime freezing the clock at noon UTC of that day. The first line inside the container prints the clock it sees; a probe whose clock does not match is void.
2. **Rechecker and bisector.** A failing day is re-run three times (flaky tests are dismissed), then bisected to the second with probes scoped to the failing files. A second bisect at least ten minutes later must land on the same second; a moving instant is dismissed as an artefact.
3. **Detective** (Omega model agent). Reads the failing tests and the code they import as fenced data, and returns a checked finding: class of bomb, root cause, whether the fault is in a test or in product code, and a repair strategy. Spend is recorded in the ledger against a hard budget.
4. **Fixer** (Tirion under Omega's supervisor). One git worktree per bomb on a snapshot mirror of the project. Tirion runs headless with the shell, web and publishing tools denied (the run fails closed if the deny list did not apply), with read-only access to SonarQube's issues.
5. **Gatekeeper.** The time gate G1–G5: the whole suite passes today; the bomb's tests pass one second before and after the break; no new failure on risky days; they pass 100 years ahead; and diff rules (no test removed or skipped, no assertion dropped, no dependency change, no later date typed in). Then SonarQube's quality gate on the pull request (G7). Fixes that touch only tests are merged; fixes that touch product code stay open for a person, and so does a test-only fix for a bug the Detective found in product code.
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

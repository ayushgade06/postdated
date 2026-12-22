# Known limits

- **Disk pause does not free space.** Below `limits.minFreeGb` the crew stops leasing and checks again
  every 60 s, but it removes nothing: old `postdated/<id>:<tree>` images and build cache stay until
  removed by hand (`docker image rm`, `docker builder prune`).
- **The process runner is Linux only.** It needs libfaketime (`apt-get install faketime`) and process
  groups; on Windows and macOS use the docker runner. The crash test therefore runs only on Linux (CI).
- **Leftover process groups are only cleaned on Linux.** The `procs` table is filled by the process
  runner, which only exists there.
- **Interrupted probes run again from the start.** A probe killed by a crash or a stop is not resumed;
  its day is probed again under the same probe key.
- **The crash test does not kill during a bisect.** The M3 crash test (real CLI, Linux) still kills only
  during the sweep; a crash in the middle of a bisect is covered by a unit test with a fake clock
  (`test/bisector.test.ts`), which counts that only the missing probes run.
- **A rebisect waits real minutes.** `--until-done` keeps the crew up until every `rebisect` (10 min by
  default, `limits.rebisectMinutes`) has run, so even a tiny window takes at least that long once a day fails.
- **An unscoped bisect runs the whole suite.** Node 22's JUnit output names no test file, so those probes use
  the target's `testFiles`: exact, only slower.
- **The live Detective has not run yet.** No `ANTHROPIC_API_KEY` was set on the night host, so the M5 live check
  wrote the two findings by hand (marked so in `root_cause`) and ran only the real Tirion; the no-key path parked
  the bomb as designed. The Detective's JSON for the other gym-pass bombs is still to be produced. Its code path is
  covered by tests with Omega's scripted model.
- **G6 is not built.** Every gate records G6 as `not_run` ("not built yet"), never as passed.
- **G5 reads the diff text only.** It counts `test(`/`it(`/`describe(`, skips and `assert`/`expect(` per changed
  test file and looks for later dates in added lines. A test that changes its own input instead (the live renew.js
  fix moves a purchase on 29 February to the 28th) passes G5; that fix also touched product code, so it was left
  for a person and not merged.
- **The gates cannot see where the bug is.** A test pinned to a fixed date passes G1 to G7 while the wrong date logic
  stays in product code (b4e873c). Only the Detective's `in_test` catches that: with `in_test` false a test-only try
  is left for a person, not merged; a bomb without a finding (`in_test` null) is merged as before.
- **Bombs without a known file are not in `bombs.json`.** Node 22's JUnit names no test file, so a bomb with no
  Detective `file` and no failure that names a file is left out of the SonarQube report (on gym-pass: the card and
  classes bombs). External issues on test files do show up in SonarQube Cloud (checked live: `test/pass.test.js`
  and `test/visits.test.js`).
- **Tirion's SonarQube use is not itemised.** The fix runs carry SonarQube's MCP server (two read tools) and the
  token by variable name; Tirion's result file counts tool calls but does not name them, so the night log cannot
  say whether Tirion actually read SonarQube in a run.
- **`postdated ship` waits in the foreground.** It sleeps between SonarQube looks (up to 30 minutes); the crew
  instead defers the `sonar` job and comes back.
- **A session store written with another key stops Tirion.** Omega's encrypted `tirion-sessions.json` cannot be
  opened with a different `OMEGA_STORE_KEY`; the M5 store in `runs/m5-live` could not, so the M6 live check ran on
  a copy of that data folder (`runs/m6-live`) with a fresh store.
- **Tirion can outlive its exit.** On Windows a `tirion.exe` child kept running for some seconds after Tirion
  exited 0; the supervisor's timeout and cancel stop only the direct child.
- **Fix tests need git outside a sandbox.** The fixer, chain and `fix` command tests clone a local git repo; inside
  Tirion's Windows shell sandbox `git clone` of a local path fails ("Could not read from remote repository"), so
  run `npm test` there with the sandbox off. CI is not affected.
- **The plan limit is recognised by its text.** Tirion 0.5.0's help names no exit code or field for a plan limit;
  Postdated looks for limit words in the result JSON and stderr, and a reset time in a `reset*`/`retry_after` field
  or an ISO time in the error.
- **The number check proves presence, not meaning.** Every number in the Editor's text must occur somewhere in the
  facts, so a made-up number is caught, but a real number used for the wrong thing passes (live: "Four more bombs
  remain open" where 4 is the try count and 5 bombs are open).
- **The weather marks a month red from its first failing day.** Bombs that stay broken for months (gym-pass's card
  and renewal bombs) make every month "storm 1".
- **The live view polls.** The event stream reads the ledger once a second, so a line reaches the page up to a second
  late; the page then reloads days and bombs at most every 3 seconds.
- **The raw trace is not exported.** Omega's `trace.json` holds Tirion's full briefs and command lines, so the Proof
  page and the export show only the step list (agent, subject, outcome, duration, tokens, cost); the raw file stays in
  `runs/<shift>/`. Tirion's own token use is in its result file, not in the trace, so its rows have no tokens.
- **Whether traces went to Future AGI is known only for M7 shifts.** Older shifts have no `trace.sink` event; the
  page says it was not recorded.
- **The page was not checked in a browser by the builder.** Each page answers 200 with the right content type, and
  `web/app.js` loads in Node under the unit tests, but the console and the layout are for the owner to review.
- **Two gatekeeper chain tests are flaky under load on Windows.** With the whole suite in parallel, the fake clock in
  `test/gatekeeper.test.ts` can reach the shift's end before real `git` finishes, and the bomb stays `gated`. This
  also happens on `main`; the file passes on its own.
- **A night that was stopped by hand is not run again.** `postdated nightly` resumes a night shift that
  was cut off (still `running`), but a night stopped with `postdated stop` stays stopped; the schedule
  moves on to the next night.

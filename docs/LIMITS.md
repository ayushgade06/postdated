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
- **A night that was stopped by hand is not run again.** `postdated nightly` resumes a night shift that
  was cut off (still `running`), but a night stopped with `postdated stop` stays stopped; the schedule
  moves on to the next night.

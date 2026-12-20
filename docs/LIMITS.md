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
- **A night that was stopped by hand is not run again.** `postdated nightly` resumes a night shift that
  was cut off (still `running`), but a night stopped with `postdated stop` stays stopped; the schedule
  moves on to the next night.

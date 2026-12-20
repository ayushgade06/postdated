# Architecture of the night

## Two stores

- **Omega's work queue** (`<dataDir>/omega-queue.sqlite`, `@future-agi/omega-core`) owns the _work_: which
  `(shift, target, day)` jobs are queued, leased or done. One job per day per target, key
  `<shift>|<target>|<day>`, tenant = target, priority from the calendar (risky days `high`, every seventh
  day `normal`, the rest `low`; age-up is off so the bands hold all night). Every change is an event in
  its SQLite log, replayed on open. Night jobs (`kind: night`) for `postdated nightly` live in the same
  file under their own kind and tenant.
- **The ledger** (`<dataDir>/postdated.db`) owns what we _learned_: shifts, targets, every probe with its
  failures, and the events (`log.jsonl` is a copy of them). `PRAGMA synchronous = FULL`, so a probe row is
  on disk before its lease is completed.

After a crash the two can disagree (the probe is in the ledger, but its lease was never completed).
**The ledger wins.**

## The crash rule

A worker that leases a job looks in the ledger first:

1. A decisive probe (pass or fail) of the family (target, tree, instant, time zone, scope; any
   repetition, from any shift or `check`) already exists: complete the lease, run nothing. The day is _kept_.
2. The family already has 2 void or timeout probes: complete it as void.
3. Otherwise write `probe.start`, run the probe, write the probe row, write `probe.finish`, then
   complete the lease. A first void or timeout fails the lease with a 60 s backoff so it runs once more.

A kill at any point either loses a probe that never reached the ledger (it runs again, under the same
probe key, because the repetition number is the count of probes already recorded) or leaves a recorded
probe with an open lease (rule 1 completes it without running anything). The probe key is `UNIQUE`, so a
second insert of the same probe is impossible.

At start-up the crew holds the port lock (`127.0.0.1:2027` by default; one data folder, one port), so any
lease still marked `leased` belongs to a crew that is gone: it is expired at once instead of after 45 s.
Leftover containers carry `postdated.home=<8 hex of sha256 of the data folder>` and are removed; on Linux,
process groups listed in `procs` are killed after `/proc` shows they are still our probe script.

## How "0 repeated" is measured

The unique key alone would hide a repeated run (the second insert is silently ignored), so the proof
comes from events. Every probe writes `probe.start` before it runs and `probe.finish` after its row is
written, both with the probe key in `data_json`.

- **Repeated** = `probe.start` events whose key already had a `probe.finish` earlier (any shift).
  A repeated run is wasted work; the crash test asserts it is 0.
- **Interrupted** = `probe.start` events of the shift whose next event for the same key is not a
  `probe.finish` (killed, then run again under the same key, or never again). The crash test allows at
  most one per worker per kill.

## Bisect and confirm (the crew queue)

A second Omega queue, `<dataDir>/omega-crew.sqlite` (Omega's event table name is fixed, so it needs its own
file), holds the crew's steps, kind `crew`, same tenants. Workers lease from it first and from the sweep
queue only when no crew step is ready, so bombs are pinned early in the night. `--until-done` waits for both
queues, including crew steps whose `notBefore` is still ahead.

- **Covered.** A failing test T of target X at instant t is covered when a bomb of X (any status) holds T,
  broke at or before t and has not ended by t, or when T was dismissed as flaky in this shift. A sweep day
  whose failing tests are all covered queues nothing.
- **Sweep → recheck** (`<shift>|recheck|<target>|<day>`, high): the day is re-run up to 3 times, scoped to
  the tests' files (the whole suite when a test has no file, as with Node 22's JUnit). A test that passes
  once is flaky (a `dismissed` bomb, "passes on re-run"); the rest go to `bisect`.
- **Bisect**: `lo` is the latest instant before the day where the ledger says none of the tests fail
  (bisect probes are left out, so a replay asks the same instants), else the last placebo. On `found`, the
  tests failing at the break form a `suspected` bomb (`b` + 6 hex of sha256(`<target>|<break>`)); the others
  get another `bisect` from that second. A `rebisect` is queued with `notBefore` = now + `rebisectMinutes`.
- **Rebisect** repeats the search with repetition 1 (nothing of the first is reused). Same second:
  `confirmed`. Another second, or `hi` passing, or `lo` failing: `dismissed`. A file-age test fails relative
  to the real clock, so its instant moves by the minutes between the two searches.
- **End**: after confirmation, if a later decided day passes, `bisectEnd` finds `end_utc`; later failing
  days are handed back to the rechecker (they were covered while the end was unknown).

Each step queues the next one before it completes its own lease, then logs the handoff. Every crew probe
is keyed like a sweep probe and checked in the ledger first, so a crash mid-bisect replays the recorded
probes and runs only the missing ones. A void crew probe moves to the next repetition slot (+100).

## Why not Omega's workflow runner

Omega also has durable workflows that record which steps finished. Using them would give two sources of
truth about what is finished: the workflow journal and the ledger. A crash between the two writes would
then need a third rule to settle. With the queue only holding _work_ and the ledger holding _results_,
there is one place to ask "is this day done?", and the queue is just a fair, durable to-do list.

`postdated nightly` uses only Omega's schedule planner (`runDueOmegaDurableTaskSchedules`): it computes
whether a daily run is due and a run key from the due time, so every trigger in the same night gives the
same key, and the queue's dedupe turns many triggers into one night job.

# Architecture of the night

## Two stores

- **Omega's work queue** (`<dataDir>/omega-queue.sqlite`, `@future-agi/omega-core`) owns the *work*: which
  `(shift, target, day)` jobs are queued, leased or done. One job per day per target, key
  `<shift>|<target>|<day>`, tenant = target, priority from the calendar (risky days `high`, every seventh
  day `normal`, the rest `low`; age-up is off so the bands hold all night). Every change is an event in
  its SQLite log, replayed on open. Night jobs (`kind: night`) for `postdated nightly` live in the same
  file under their own kind and tenant.
- **The ledger** (`<dataDir>/postdated.db`) owns what we *learned*: shifts, targets, every probe with its
  failures, and the events (`log.jsonl` is a copy of them). `PRAGMA synchronous = FULL`, so a probe row is
  on disk before its lease is completed.

After a crash the two can disagree (the probe is in the ledger, but its lease was never completed).
**The ledger wins.**

## The crash rule

A worker that leases a job looks in the ledger first:

1. A decisive probe (pass or fail) of the family (target, tree, instant, time zone, scope; any
   repetition, from any shift or `check`) already exists: complete the lease, run nothing. The day is *kept*.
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

## Why not Omega's workflow runner

Omega also has durable workflows that record which steps finished. Using them would give two sources of
truth about what is finished: the workflow journal and the ledger. A crash between the two writes would
then need a third rule to settle. With the queue only holding *work* and the ledger holding *results*,
there is one place to ask "is this day done?", and the queue is just a fair, durable to-do list.

`postdated nightly` uses only Omega's schedule planner (`runDueOmegaDurableTaskSchedules`): it computes
whether a daily run is due and a run key from the due time, so every trigger in the same night gives the
same key, and the queue's dedupe turns many triggers into one night job.

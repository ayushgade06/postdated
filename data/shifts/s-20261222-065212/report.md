# The Postdate

**Friday 1 January 2027**

_Delivered 2026-12-22T15:22:07.179Z · shift s-20261222-065212_

## harmonic-beacon login tests would fail at 2027-01-01 00:00:00 UTC; fix merged

At 2027-01-01T00:00:00Z, harmonic-beacon fixtures with a hard-coded expiresAt would expire, so resolveRoomViewer would return 401 on every request. Pull request 1 is merged. A second fixture bomb in project-room, with a claim expiry at the same instant, is also merged via pull request 1.

The crew ran the tests of 3 projects on every day up to 30 December 2028.

**10** date bugs found · **5** fixed · **1** merged but not fixed · **4** waiting for you

## Needs you

1. **Review pull request #1**

   gym-pass (planted sample) · breaks on 1 January 2027, 00:00 UTC · 1 test

   weekCode prefixes the calendar year (getUTCFullYear) to the ISO week number instead of using the ISO week-year. On 2027-01-01 the ISO week is 53 of 2026, so the code becomes 2027-W53 and sorts after 2027-W01 for the following week.

   Review pull request #1 and merge or close it: the fix changes product code.

   [Open pull request #1](https://github.com/ayushgade06/pd-gym-pass-2/pull/1) · details: bomb `bdfb953`

2. **Review pull request #4**

   gym-pass (planted sample) · breaks on 1 March 2027, 00:00 UTC · 1 test

   annualExpiry adds a fixed 365 days to the purchase time. When the following year contains 29 Feb (purchases from 2027-03-01 to 2028-03-01), the expiry lands one day early instead of on the same calendar day next year.

   Review pull request #4 and merge or close it: the fix changes product code.

   [Open pull request #4](https://github.com/ayushgade06/pd-gym-pass-2/pull/4) · details: bomb `bc67cf6`

3. **Fix it by hand**

   gym-pass (planted sample) · breaks on 30 October 2027, 01:00 UTC · 1 test

   sameTimeTomorrow adds a fixed 24 hours to the timestamp, but a local day is 23 or 25 hours on UK clock-change days. From 2027-10-30T01:00Z, when the next 24 hours cross the UK DST end, tomorrow's class lands one local hour off.

   Read the finding on its bomb page and fix it by hand.

   details: bomb `b0fbb21`

4. **Review pull request #5**

   gym-pass (planted sample) · breaks on 1 January 2028, 00:00 UTC · 1 test

   weekCode prefixes the calendar year (getUTCFullYear) to an ISO week number. On 2028-01-01 the date still belongs to ISO week 52 of 2027, so it is coded 2028-W52 and sorts after 2028-W01 for the next week.

   Review pull request #5 and merge or close it: the fix changes product code.

   [Open pull request #5](https://github.com/ayushgade06/pd-gym-pass-2/pull/5) · details: bomb `bf080ac`

## Fixed overnight

| Project | Breaks on | Tests | Fix | Details |
| --- | --- | --- | --- | --- |
| harmonic-beacon | 1 January 2027, 00:00 UTC | 16 | [pull request #1](https://github.com/ayushgade06/pd-harmonic-beacon-webapp/pull/1) | bomb `bc6f389` |
| project-room | 1 January 2027, 00:00 UTC | 4 | [pull request #1](https://github.com/ayushgade06/pd-project-room-2/pull/1) | bomb `bf1d0cd` |
| harmonic-beacon | 5 August 2027, 00:00 UTC | 13 | [pull request #2](https://github.com/ayushgade06/pd-harmonic-beacon-webapp/pull/2) | bomb `bbfdc2d` |
| gym-pass _(planted test)_ | 1 March 2027, 18:00 UTC | 1 | [pull request #2](https://github.com/ayushgade06/pd-gym-pass-2/pull/2) | bomb `b9a91d1` |
| gym-pass _(planted test)_ | 14 March 2027, 09:30 UTC | 1 | [pull request #3](https://github.com/ayushgade06/pd-gym-pass-2/pull/3) | bomb `bdeb118` |

_A planted test is a bug we put in ourselves, in our own sample project, to test the crew._

## What went wrong

### Merged, but the bug is still there

- The fix for the bug in gym-pass (planted sample) that breaks on 27 March 2027 was merged in [pull request #6](https://github.com/ayushgade06/pd-gym-pass-2/pull/6), but it only changed the test. The bug is still in `src/classes.js`: a person must fix it (bomb `b4e873c`).

### Fixes we turned down

- project-room, breaks on 1 January 2027: SonarQube turned down the first fix (reliability of the new code, and 1 more reason).
- gym-pass (planted sample), breaks on 1 March 2027: our time check turned down the first fix. 1 test still failed on 29 February 2028.
- gym-pass (planted sample), breaks on 27 March 2027: SonarQube turned down the first fix (test coverage of the new code).
- harmonic-beacon, breaks on 5 August 2027: our time check turned down the first fix. 5 tests still failed 100 years ahead.

_The full detail of each try is on its bomb page._

### False alarms

4 false alarms were dismissed.

- A failure on gym-pass (planted sample) at 21 January 2027, 06:57:58 UTC was dismissed: the failing moment moved each time we searched for it, so the date was not the cause.
  - Which tests: a file written just now is fresh for 30 days
  - Moments found: 06:57:58 UTC on 21 January 2027, then 07:15:46 UTC on 21 January 2027
- 3 tests on harmonic-beacon failed once and passed when run again, so we dismissed them.
  - Which tests: src/lib/__tests__/livekit-target-monitor.test.ts > LiveKit target-side monitor > writes bounded, credential-free target telemetry and a final summary; src/app/session/[id]/__tests__/page.test.tsx > applies authoritative 6→9→12 capacity heartbeats without reconnecting or replacing the room; src/components/session/__tests__/ThumbnailSender.test.tsx > ThumbnailSender > switches the tapestry camera explicitly without requesting or changing audio

### The night itself

- The crew restarted at 13:14:36 UTC on 22 December 2026.
- The check that a second fixer reviews the fix was not run on any try: not built yet.

## The weather

Each month shows when its tests would first fail if nothing were fixed: a red umbrella means the tests would fail from that day on.

Red from 1 January.

| Jan | Feb | Mar | Apr | May | Jun | Jul | Aug | Sep | Oct | Nov | Dec |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 | ☂ 1 |

_☂ storm (first failing day) · ~ false alarm only · ☀ clear · – not in the window_

## The numbers

| What | Number |
| --- | --- |
| Days checked | 2,220 of 2,220 (63 of them answered by a test run already on record, for example from pinning down a bug or checking a fix) |
| Test runs | 3,284 (583 to check fixes) |
| Stopped half-way and run again | 2 |
| Run twice | 0 |
| Fixes tried | 13 |
| Restarts | 1 |

_Written by the Editor (model anthropic:claude-sonnet-5-5); every number checked against the ledger._

The words were written at 15:22 UTC, before the shift ended. The numbers are the final ones.

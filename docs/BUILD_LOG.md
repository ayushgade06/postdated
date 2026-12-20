# Build log

One line per notable step: date, what was done, notes.

- 2026-12-20 · M1 · Repo skeleton: TypeScript (strict, ESM), Vitest with v8 coverage (lcov), Biome, scripts `build`/`test`/`lint`/`typecheck`.
- 2026-12-20 · M1 · `src/calendar.ts`: window days (default 375), risky days (1 Jan, 29 Feb, month ends, 1 Apr, EU/US clock changes, 2038-01-19), sweep order; unit tests.
- 2026-12-20 · M1 · `postdated doctor`: node, docker, tirion, SONAR_TOKEN (presence only), free disk; tests use stand-ins.
- 2026-12-20 · M1 · CI workflow (lint, typecheck, test with coverage, SonarQube Cloud scan) and `sonar-project.properties`.
- 2026-12-20 · M1 · Known issue: dependencies could not be installed in the build session (no network), so `package-lock.json` is not committed yet and tests have not run through Vitest. `npm ci` in CI needs the lock file.
- 2026-12-20 · M1 · Fix-up: `package-lock.json` committed; lint clean (no assignment in expressions, Biome formatting); `npm test` runs Vitest with coverage and writes `coverage/lcov.info` (45 tests pass); typecheck clean; `.tirion/` and `.agents/` ignored.
- 2026-12-20 · M1 · SonarQube Cloud found rule typescript:S2871 (CRITICAL, quality gate failed on reliability) in `src/calendar.ts`: `riskyDaysOfYear` sorted with no compare function. Tirion fixed it with an explicit `(a, b) => a.localeCompare(b)` and added a test that checks the days come out in date order. Issue: https://sonarcloud.io/project/issues?id=ayushgade06_postdated&open=AaKULpcYPz3OZibHkFY1
- 2026-12-20 · M2 · Dependencies: `zod` 4.6.7 (validates config and every other outside input, as AGENTS.md requires) and `fast-xml-parser` 5.12.1 (parses JUnit XML from target test runs; zero dependencies, no native code). Exact versions.

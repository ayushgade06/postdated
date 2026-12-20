# Build log

One line per notable step: date, what was done, notes.

- 2026-12-20 · M1 · Repo skeleton: TypeScript (strict, ESM), Vitest with v8 coverage (lcov), Biome, scripts `build`/`test`/`lint`/`typecheck`.
- 2026-12-20 · M1 · `src/calendar.ts`: window days (default 375), risky days (1 Jan, 29 Feb, month ends, 1 Apr, EU/US clock changes, 2038-01-19), sweep order; unit tests.
- 2026-12-20 · M1 · `postdated doctor`: node, docker, tirion, SONAR_TOKEN (presence only), free disk; tests use stand-ins.
- 2026-12-20 · M1 · CI workflow (lint, typecheck, test with coverage, SonarQube Cloud scan) and `sonar-project.properties`.
- 2026-12-20 · M1 · Known issue: dependencies could not be installed in the build session (no network), so `package-lock.json` is not committed yet and tests have not run through Vitest. `npm ci` in CI needs the lock file.
- 2026-12-20 · M1 · Fix-up: `package-lock.json` committed; lint clean (no assignment in expressions, Biome formatting); `npm test` runs Vitest with coverage and writes `coverage/lcov.info` (45 tests pass); typecheck clean; `.tirion/` and `.agents/` ignored.

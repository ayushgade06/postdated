import assert from "node:assert/strict";
import { test } from "node:test";
import { recentVisits } from "../src/visits.js";

// PLANTED BOMB 2 (rolling window, bug in the test): a fixed visit compared
// with the real clock leaves the 90-day window at 2027-03-01T18:00:00Z.
test("a recent visit is counted", () => {
  const visits = [{ member: "m-1", at: "2026-12-01T18:00:00Z" }];
  assert.equal(recentVisits(visits, new Date()).length, 1);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { weekCode } from "../src/card.js";

// PLANTED BOMB 3 (rollover, bug in the product): fails from
// 2027-01-01T00:00:00Z until 2027-01-04T00:00:00Z, and again from
// 2028-01-01T00:00:00Z until 2028-01-03T00:00:00Z.
test("next week's card code sorts after this week's", () => {
  const now = new Date();
  const nextWeek = new Date(now.getTime() + 7 * 86_400_000);
  assert.ok(weekCode(now) < weekCode(nextWeek), `${weekCode(now)} should sort before ${weekCode(nextWeek)}`);
});

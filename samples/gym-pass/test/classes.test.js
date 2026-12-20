import assert from "node:assert/strict";
import { test } from "node:test";
import { localHour, sameTimeTomorrow } from "../src/classes.js";

// PLANTED BOMB 5 (clock change, bug in the product): fails from
// 2027-03-27T01:00:00Z until 2027-03-28T01:00:00Z and from
// 2027-10-30T01:00:00Z until 2027-10-31T01:00:00Z (UK clock changes).
test("tomorrow's class starts at the same London hour", () => {
  const now = new Date();
  assert.equal(localHour(sameTimeTomorrow(now), "Europe/London"), localHour(now, "Europe/London"));
});

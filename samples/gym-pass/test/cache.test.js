import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isFresh } from "../src/cache.js";

// PLANTED FALSE ALARM (bomb 6): file times come from the real clock while
// Date.now() is shifted, so under a shifted clock this fails from about
// (real time of the run + 30 days). The instant moves with the real time:
// it is not a time bomb, and Postdated must dismiss it.
test("a file written just now is fresh for 30 days", () => {
  const dir = mkdtempSync(join(tmpdir(), "gym-cache-"));
  try {
    const file = join(dir, "members.json");
    writeFileSync(file, "[]");
    assert.equal(isFresh(file, 30 * 86_400_000), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

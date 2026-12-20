import { statSync } from "node:fs";

/** True when `file` was written less than `maxAgeMs` ago. */
export function isFresh(file, maxAgeMs) {
  return Date.now() - statSync(file).mtimeMs < maxAgeMs;
}

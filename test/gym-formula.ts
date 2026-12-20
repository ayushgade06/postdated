import { toSeconds } from "../src/bisect.js";
import type { ProbeRequest, ProbeResult } from "../src/probe.js";
import { failing, result, type World } from "./crew-harness.js";

const s = (instant: string) => toSeconds(instant);
const inside = (at: string, from: string, until?: string) => s(at) >= s(from) && (!until || s(at) < s(until));

export const CACHE = "a file written just now is fresh for 30 days";

/** The gym-pass sample's rules (its README), as a formula. Ids are bare names, as Node 22 writes them. */
export function gymPassFails(atUtc: string, realNowMs: number): string[] {
  const out: string[] = [];
  if (inside(atUtc, "2027-03-14T09:30:00Z")) out.push("a current pass is valid");
  if (inside(atUtc, "2027-03-01T18:00:00Z")) out.push("a recent visit is counted");
  if (
    inside(atUtc, "2027-01-01T00:00:00Z", "2027-01-04T00:00:00Z") ||
    inside(atUtc, "2028-01-01T00:00:00Z", "2028-01-03T00:00:00Z")
  ) {
    out.push("next week's card code sorts after this week's");
  }
  if (inside(atUtc, "2027-03-01T00:00:00Z", "2028-03-01T00:00:00Z")) {
    out.push("an annual pass expires on the same day next year");
  }
  if (
    inside(atUtc, "2027-03-27T01:00:00Z", "2027-03-28T01:00:00Z") ||
    inside(atUtc, "2027-10-30T01:00:00Z", "2027-10-31T01:00:00Z")
  ) {
    out.push("tomorrow's class starts at the same London hour");
  }
  // The file was written at the real time of the run; file times stay on the real clock.
  if (s(atUtc) * 1000 - realNowMs > 30 * 86_400_000) out.push(CACHE);
  return out;
}

/** A stand-in probe of the sample; `w.clock` is the real clock of the run. */
export function gymProbe(req: ProbeRequest, w: World): ProbeResult {
  const ids = gymPassFails(req.atUtc, w.clock.t);
  return ids.length > 0 ? failing(req, ids) : result(req);
}

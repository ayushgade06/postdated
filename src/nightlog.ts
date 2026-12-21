import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { EventRow, Ledger } from "./ledger.js";

export type Who = "system" | "traveller" | "detective" | "fixer" | "gatekeeper";

/** `HH:MM` in the host's local time. */
export function localClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The host's time zone, with its offset from UTC at `ms`: `Asia/Kolkata, UTC+05:30`. */
export function zoneName(ms: number, zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const offset = -new Date(ms).getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${zone}, UTC${sign}${hh}:${mm}`;
}

/** One line for a person: `HH:MM  who          what`. */
export function formatLine(ms: number, who: Who, what: string): string {
  return `${localClock(ms)}  ${who.padEnd(13)}${what}`;
}

export function count(n: number): string {
  return n.toLocaleString("en-US");
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

export function shiftDir(dataDir: string, shiftId: string): string {
  return join(dataDir, shiftId);
}

/**
 * Appends every event row of a shift to `<dataDir>/<shift>/log.jsonl` right after
 * the row is written. Rows without a shift are not logged to a file.
 */
export function attachEventLog(ledger: Ledger, dataDir: string): void {
  ledger.onEvent((row: EventRow) => {
    if (!row.shift_id || !/^[A-Za-z0-9._-]+$/.test(row.shift_id)) return;
    const dir = shiftDir(dataDir, row.shift_id);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(row)}\n`);
  });
}

export interface NightLog {
  line(who: Who, what: string): void;
}

/** `<dataDir>/<shift>/night-shift.log`, written line by line; each line is also passed to `echo`. */
export function openNightLog(
  dataDir: string,
  shiftId: string,
  now: () => number,
  echo: (line: string) => void = () => {},
): NightLog {
  const dir = shiftDir(dataDir, shiftId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "night-shift.log");
  return {
    line: (who, what) => {
      const text = formatLine(now(), who, what);
      appendFileSync(file, `${text}\n`);
      echo(text);
    },
  };
}

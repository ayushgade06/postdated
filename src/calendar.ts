/**
 * Pure date helpers for the sweep. Every day is a UTC calendar day written as
 * `YYYY-MM-DD`. Nothing here reads the clock: callers pass the start day.
 */

export type IsoDay = string;

export const DEFAULT_WINDOW_DAYS = 375;

/** The 32-bit `time_t` limit: 2038-01-19T03:14:07Z. */
export const Y2038_DAY: IsoDay = "2038-01-19";

const DAY_MS = 86_400_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parses `YYYY-MM-DD` and rejects anything that is not a real calendar day. */
export function parseDay(day: IsoDay): Date {
  const match = ISO_DAY.exec(day);
  if (!match) throw new RangeError(`Not a YYYY-MM-DD day: ${day}`);
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new RangeError(`Not a real calendar day: ${day}`);
  }
  return date;
}

export function formatDay(date: Date): IsoDay {
  return date.toISOString().slice(0, 10);
}

export function addDays(day: IsoDay, n: number): IsoDay {
  return formatDay(new Date(parseDay(day).getTime() + n * DAY_MS));
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Every day of the window, starting with `start` itself. */
export function windowDays(start: IsoDay, days: number = DEFAULT_WINDOW_DAYS): IsoDay[] {
  if (!Number.isInteger(days) || days < 0) throw new RangeError(`Bad window length: ${days}`);
  const first = parseDay(start).getTime();
  return Array.from({ length: days }, (_, i) => formatDay(new Date(first + i * DAY_MS)));
}

function utcDay(year: number, month: number, day: number): IsoDay {
  return formatDay(new Date(Date.UTC(year, month - 1, day)));
}

/** The n-th (1-based) given weekday of a month; n = -1 means the last one. */
function nthWeekday(year: number, month: number, weekday: number, n: number): IsoDay {
  if (n === -1) {
    const last = new Date(Date.UTC(year, month, 0));
    const back = (last.getUTCDay() - weekday + 7) % 7;
    return utcDay(year, month, last.getUTCDate() - back);
  }
  const first = new Date(Date.UTC(year, month - 1, 1));
  const ahead = (weekday - first.getUTCDay() + 7) % 7;
  return utcDay(year, month, 1 + ahead + (n - 1) * 7);
}

const SUNDAY = 0;

/**
 * Days on which clocks change. UTC itself never changes, so only Europe
 * (last Sunday of March and October) and the US (second Sunday of March,
 * first Sunday of November) contribute.
 */
export function clockChangeDays(year: number): IsoDay[] {
  return [
    nthWeekday(year, 3, SUNDAY, 2), // US starts
    nthWeekday(year, 3, SUNDAY, -1), // Europe starts
    nthWeekday(year, 10, SUNDAY, -1), // Europe ends
    nthWeekday(year, 11, SUNDAY, 1), // US ends
  ];
}

/** Risky days of one calendar year, sorted, without duplicates. */
export function riskyDaysOfYear(year: number): IsoDay[] {
  const days = new Set<IsoDay>([utcDay(year, 1, 1), utcDay(year, 4, 1)]);
  if (isLeapYear(year)) days.add(utcDay(year, 2, 29));
  for (let month = 1; month <= 12; month++) days.add(utcDay(year, month + 1, 0));
  for (const day of clockChangeDays(year)) days.add(day);
  if (year === 2038) days.add(Y2038_DAY);
  return [...days].sort((a, b) => a.localeCompare(b));
}

/** Risky days from `from` to `to`, both included, sorted, without duplicates. */
export function riskyDays(from: IsoDay, to: IsoDay): IsoDay[] {
  parseDay(from);
  parseDay(to);
  const result: IsoDay[] = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
    for (const day of riskyDaysOfYear(year)) {
      if (day >= from && day <= to) result.push(day);
    }
  }
  return result;
}

/**
 * The order in which the window is swept: risky days first, then every 7th
 * day counted from the start, then the rest. Each day appears exactly once.
 */
export function sweepOrder(start: IsoDay, days: number = DEFAULT_WINDOW_DAYS): IsoDay[] {
  const all = windowDays(start, days);
  if (all.length === 0) return [];
  const order = new Set<IsoDay>(riskyDays(all[0] as IsoDay, all[all.length - 1] as IsoDay));
  for (let i = 0; i < all.length; i += 7) order.add(all[i] as IsoDay);
  for (const day of all) order.add(day);
  return [...order];
}
